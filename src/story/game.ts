import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { reject } from "../auth/accounts.js";
import type { AiProvider, ChatMessage } from "../types.js";
import type { ModelOption, StoryProviders } from "./providers.js";
import { stories } from "./stories.js";

type Score = { progress:number; consequences:number; closure:number };
type Turn = { action:string; text:string; choices:string[]; score?:Score; ending?:string; provider?:string; preference?:string };
const initial: Score = {progress:0, consequences:0, closure:0};
const limit = 50;
type EnabledModel = ModelOption & {client:AiProvider};
type StoryReply = Record<string, unknown> & {text:string};

async function generate(client: AiProvider, messages: ChatMessage[], timeout:number):Promise<StoryReply> {
  const reply=await client.chat({messages,signal:AbortSignal.timeout(timeout),privateContent:true,jsonResponse:true});
  const data=JSON.parse(reply.content);
  if (typeof data?.text !== "string" || !data.text.trim() || data.text.length > 6000)
    throw new Error("模型未返回有效正文");
  return data;
}

function addPoints(previous:Score, data:Record<string,unknown>):Score {
  function increment(key:keyof Score, cap:number) {
    const value = data[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 3)
      reject(502,"本回合评分格式有误，请重试。");
    return Math.min(cap, previous[key]+value);
  }
  return {progress:increment("progress",40),consequences:increment("consequences",30),closure:increment("closure",30)};
}

function chapter(previous:Score, round:number, result:StoryReply) {
  const score=addPoints(previous,result);
  const text=result.text.trim();
  const choices=Array.isArray(result.choices) ? result.choices.filter((s:unknown)=>typeof s==="string" && s.trim() && s.length<=360).slice(0,3) : [];
  if(typeof result.trigger!=="string" || result.trigger.length>300) reject(502,"雷点判定格式有误，请重试。");
  let ending="";
  if(result.trigger.trim()) ending="触发雷点："+result.trigger.trim();
  else if(round>=limit) ending="达到第 50 回合";
  else if(round>=30 && score.progress+score.consequences+score.closure>=80) ending="剧情成熟度达到 80 分";
  if(!ending && !choices.length) reject(502,"模型未生成可选行动，请重试。");
  return {score,text,choices,ending};
}

export class StoryGame {
  private busy = new Set<string>();
  constructor(private db:DatabaseSync, private providers:StoryProviders, private env=process.env) {
    db.exec("CREATE TABLE IF NOT EXISTS story_games (owner TEXT, story TEXT, revision TEXT NOT NULL, turns TEXT NOT NULL, PRIMARY KEY(owner,story))");
  }
  private order(story:string) {
    const key="STORY_ROUTE_"+story.toUpperCase().replaceAll("-","_");
    const ids=[this.env[key] || "", this.env.STORY_ROUTE || "deepseek"].join(",").split(",").map(id=>id.trim());
    const ordered=[...new Set([...ids,...this.providers.map(p=>p.id)])];
    return ordered.map(id=>this.providers.find(p=>p.id===id)).filter((p):p is EnabledModel=>!!p?.client);
  }
  options() {
    return this.providers.map(({id,label,model,client})=>({id,label,model,enabled:!!client}));
  }
  catalog(owner:string) {
    return stories.map(({direction,...story})=>{
      const row=this.db.prepare("SELECT revision, turns FROM story_games WHERE owner=? AND story=?").get(owner,story.id);
      const turns:Turn[]=JSON.parse(String(row?.turns ?? "[]"));
      const last=turns.at(-1);
      const route=this.order(story.id);
      // Before routes existed, DeepSeek was the default for every story.
      const saved=last?.preference ?? (last?.provider==="deepseek" ? "" : last?.provider);
      return {...story,limit,revision:String(row?.revision ?? ""),turns,score:last?.score ?? initial,
        ending:last?.ending ?? "",provider:route.find(p=>p.id===saved)?.id ?? route[0].id};
    });
  }
  async play(owner:string,body:Record<string,unknown>,checkSession:()=>void) {
    if(this.busy.has(owner)) reject(409,"上一回合正在写作，请稍候。");
    const story=this.catalog(owner).find(item=>item.id===body.story);
    if(!story) reject(404,"剧本不存在");
    if(story.revision!==body.revision) reject(409,"进度已在另一页面更新，请刷新。");
    this.busy.add(owner);
    try {
      if(body.restart===true) {
        if(!story.ending) reject(409,"本局尚未完结。");
        story.turns=[];
      } else {
        if(story.ending || story.turns.length>=limit) reject(409,"本局已完结。");
        const finish=body.finish===true;
        const action=finish ? "在这里为故事收尾" : body.action;
        if(typeof action!=="string" || !action.trim() || action.length>360) reject(400,"请输入 1 至 360 字的行动。");
        const route=this.order(story.id);
        const ds=route.find(option=>option.id==="deepseek")!;
        const selected=finish ? ds : route.find(option=>option.id===(body.provider ?? story.provider));
        if(!selected) reject(400,"所选提供商尚未配置，请选择已启用的模型。");
        const deadline=Date.now()+55000;
        let retried=false;
        async function write<T>(primary:EnabledModel, backup:EnabledModel | undefined, messages:ChatMessage[],
          validate:(result:StoryReply)=>T, failure:string) {
          const attempt=async(author:EnabledModel, budget:number)=>{
            const remaining=Math.min(budget,deadline-Date.now());
            if(remaining<1) reject(502,failure);
            return validate(await generate(author.client,messages,remaining));
          };
          const canRetry=backup && !retried;
          try { return {value:await attempt(primary,canRetry ? 25000 : 55000),author:primary.id}; }
          catch { if(!canRetry) reject(502,failure); }
          checkSession();
          retried=true;
          try { return {value:await attempt(backup,55000),author:backup.id}; }
          catch { reject(502,failure); }
        }
        const round=story.turns.length+1;
        const setting=stories.find(item=>item.id===story.id)!;
        const history=story.turns.map(({action,text})=>({行动:action,后果:text}));
        const context={开场:setting.opening,历史:history,回合:round,本回合行动:action.trim()};
        const system="你是中文互动小说作者。用第二人称写120至220字，有具体行动和后果。剧本《"+setting.title+"》。"+setting.direction+
          " 旧存档可能写过结局，把它作为上一章，承接其后果继续。普通回合不要擅自完结。以JSON对象回复。";
        let ending=finish ? "玩家主动收尾" : "";
        let score=story.score, text="", choices:string[]=[];
        let author=selected.id;
        if(!finish) {
          const backup=route.find(option=>option.model!==selected.model);
          const failure=route.length>1 ? "续写失败，进度已保留。请在「续写作者」中手动换个模型再试。" : "续写失败，当前仅启用一个模型，进度已保留，请稍后再试。";
          const reply=await write(selected,backup,[{role:"system",content:system+
            " text写剧情，choices给三个短行动。progress、consequences、closure是本轮带来的目标推进、选择产生的后果、已回收线索或承诺，每项为0至3整数（无0，轻微1，显著2，决定性3）。"+
            " trigger平时返回空字符串。唯一雷点："+setting.redLine+" 只有本轮已经发生且全部条件满足才用一句话写明事实；设想、玩笑、否定、普通挫折均不触发。不可自行编造雷点来结束。"},
            {role:"user",content:JSON.stringify(context)}],result=>chapter(score,round,result),failure);
          ({score,text,choices,ending}=reply.value);
          author=reply.author;
        }
        if(ending) {
          checkSession();
          const finale=await write(ds,route.find(option=>option.id==="deepseek-backup"),[{role:"system",content:system+
            " 现在写终章。承接本轮后果，具体交代人物、目标和未了事项。只返回含text的JSON对象，不再给选项。"},
            {role:"user",content:JSON.stringify({...context,本轮后果:text,收尾原因:ending,评分:score})}],result=>result.text.trim(),"DeepSeek 暂时无法写结局，进度已保留，请稍后重试。");
          text=finale.value;
          author=finale.author;
          choices=[];
        }
        story.turns.push({action:action.trim(),text,choices,score,ending,provider:author,preference:selected.id===route[0].id ? "" : selected.id});
      }
      checkSession();
      const revision=randomUUID();
      const update=this.db.prepare("INSERT INTO story_games VALUES (?,?,?,?) ON CONFLICT(owner,story) DO UPDATE SET revision=excluded.revision, turns=excluded.turns WHERE revision=?")
        .run(owner,story.id,revision,JSON.stringify(story.turns),story.revision);
      if(!update.changes) reject(409,"进度已改变，请刷新。");
      return this.catalog(owner);
    } finally { this.busy.delete(owner); }
  }
}
