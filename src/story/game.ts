import { readFileSync } from "node:fs";
import matter from "gray-matter";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { reject } from "../auth/accounts.js";
import type { AiProvider, ChatMessage } from "../types.js";
import type { ModelOption, StoryProviders } from "./providers.js";
import { applyRating, dimensionsFor, validatedDimensions, valuesFor, dimensionLabels, labels, type Values, ratingPrompt, replyEffects, standardRules, validRules, type Rating } from "./ratings.js";
import {previewText,type StoryPreview} from "./preview.js";
import { initializeRuns,insertRun } from "./runs.js";
import { stories } from "./stories.js";

export type Score = { progress:number; consequences:number; closure:number };
export type Turn = { at?:string; rating?:Rating; action:string; text:string; choices:string[]; score?:Score; ending?:string; provider?:string; preference?:string };
const initial: Score = {progress:0, consequences:0, closure:0};
const limit = 50;
const fictionSkill=matter(readFileSync(new URL("../../skills/story-fiction/SKILL.md",import.meta.url),"utf8")).content.trim();
if(!fictionSkill) throw Error("文游写作 skill 为空");
const firstNarrativeMs = 60_000;
type EnabledModel = ModelOption & {client:AiProvider};
type StoryReply = Record<string, unknown> & {text:string};

async function generate(client: AiProvider, messages: ChatMessage[], effectKeys:string[], preview?:StoryPreview, disconnect?:AbortSignal, alreadyWriting=false):Promise<StoryReply> {
  const idle = new AbortController();
  const signal = disconnect ? AbortSignal.any([idle.signal,disconnect]) : idle.signal;
  const expire=()=>idle.abort(new DOMException("正文输出超时","TimeoutError"));
  const timer=alreadyWriting ? undefined : setTimeout(expire,firstNarrativeMs);
  try {
    signal.throwIfAborted();
    const onTextDelta = previewText(event=>{
      if(signal.aborted)return;
      if(event.type==="delta" && event.text.trim())clearTimeout(timer);
      preview?.(event);
    });
    const reply=await client.chat({messages,signal,effectKeys,onTextDelta,privateContent:true,jsonResponse:true});
    signal.throwIfAborted();
    const data=JSON.parse(reply.content);
    if (typeof data?.text !== "string" || !data.text.trim() || data.text.length > 6000)
      throw new Error("模型未返回有效正文");
    return data;
  } finally {clearTimeout(timer);}
}

export function addPoints(previous:Score, data:Record<string,unknown>):Score {
  function increment(key:keyof Score, cap:number) {
    const value = data[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 3)
      reject(502,"本回合评分格式有误，请重试。");
    return Math.min(cap, previous[key]+value);
  }
  return {progress:increment("progress",40),consequences:increment("consequences",30),closure:increment("closure",30)};
}

function chapter(previous:Score, round:number, result:StoryReply, previousValues:Values, rules:typeof standardRules) {
  const score=addPoints(previous,result);
  const text=result.text.trim();
  const choices=Array.isArray(result.choices) ? result.choices.filter((s:unknown)=>typeof s==="string" && s.trim() && s.length<=360).slice(0,3) : [];
  if(typeof result.trigger!=="string" || result.trigger.length>300) reject(502,"雷点判定格式有误，请重试。");
  let ending="";
  if(result.trigger.trim()) ending="触发雷点："+result.trigger.trim();
  else if(round>=limit) ending="达到第 50 回合";
  else if(round>=30 && score.progress+score.consequences+score.closure>=80) ending="剧情成熟度达到 80 分";
  if(!ending && !choices.length) reject(502,"模型未生成可选行动，请重试。");
  if(!ending && new Set(choices.map((choice:string)=>choice.trim())).size!==3) reject(502,"需要三个不同的行动选项");
  return {score,text,choices,ending,rating:applyRating(previousValues,replyEffects(result),false,rules)};
}

export class StoryGame {
  private busy = new Set<string>();
  constructor(private db:DatabaseSync, private providers:StoryProviders, private env=process.env,
    legacySession?:(owner:string,story:string)=>string|undefined) {
    initializeRuns(db,legacySession);
    db.exec("CREATE TABLE IF NOT EXISTS story_rating_dimensions(story TEXT PRIMARY KEY,dimensions TEXT NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS story_rating_rules(story TEXT PRIMARY KEY,stepLimit INTEGER NOT NULL,softAt INTEGER NOT NULL,actor TEXT NOT NULL,updated TEXT NOT NULL)");
  }
  rules(story:string) {
    const row=this.db.prepare("SELECT stepLimit,softAt FROM story_rating_rules WHERE story=?").get(story);
    return validRules(row?.stepLimit,row?.softAt) ?? standardRules;
  }
  setRules(body:Record<string,unknown>,actor:string) {
    const rules=validRules(body.stepLimit,body.softAt);
    const story=stories.find(item=>item.id===body.story);
    if(!story || !rules) reject(400,"请检查剧本、单步上限（1～4）与缓冲起点（65～90）");
    const dimensions=body.dimensions===undefined ? undefined : validatedDimensions(body.dimensions);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO story_rating_rules VALUES(?,?,?,?,?) ON CONFLICT(story) DO UPDATE SET stepLimit=excluded.stepLimit,softAt=excluded.softAt,actor=excluded.actor,updated=excluded.updated")
        .run(story.id,rules.stepLimit,rules.softAt,actor,new Date().toISOString());
      if(dimensions) this.db.prepare("INSERT INTO story_rating_dimensions VALUES(?,?) ON CONFLICT(story) DO UPDATE SET dimensions=excluded.dimensions")
        .run(story.id,JSON.stringify(dimensions));
      this.db.exec("COMMIT");
    } catch(error){this.db.exec("ROLLBACK");throw error;}
    return this.settings(story.id);
  }
  settings(story:string) {
    return {...this.rules(story),dimensions:dimensionsFor(this.db,story)};
  }
  private order(story:string) {
    const key="STORY_ROUTE_"+story.toUpperCase().replaceAll("-","_");
    const ids=[this.env[key] || "", this.env.STORY_ROUTE || "deepseek"].join(",").split(",").map(id=>id.trim());
    const ordered=[...new Set([...ids,...this.providers.map(p=>p.id)])];
    return ordered.map(id=>this.providers.find(p=>p.id===id)).filter((p):p is EnabledModel=>!!p?.client);
  }
  prepareAuthor(id:string) {
    this.providers.find(p=>p.id===id)?.prepare?.();
  }
  options() {
    return this.providers.map(({id,label,model,client})=>({id,label,model,enabled:!!client}));
  }
  catalog(owner:string, selectedStory?:string, runId?:string) {
    return stories.map(({id,title,genre,role,premise,opening,choices,redLine})=>{
      const story={id,title,genre,role,premise,opening,choices,redLine};
      const count=Number(this.db.prepare("SELECT MAX(number) AS n FROM story_runs WHERE owner=? AND story=?").get(owner,story.id)?.n ?? 0);
      const selected=story.id===selectedStory && runId;
      const row=selected
        ? this.db.prepare("SELECT * FROM story_runs WHERE owner=? AND story=? AND runId=?").get(owner,story.id,runId!)
        : this.db.prepare("SELECT * FROM story_runs WHERE owner=? AND story=? ORDER BY number DESC LIMIT 1").get(owner,story.id);
      if(selected && !row) reject(404,"这局游戏不存在或不属于当前账号");
      const turns:Turn[]=JSON.parse(String(row?.turns ?? "[]"));
      const last=turns.at(-1);
      const dimensions=dimensionsFor(this.db,story.id);
      const route=this.order(story.id);
      // Before routes existed, DeepSeek was the default for every story.
      const saved=last?.preference ?? (last?.provider==="deepseek" ? "" : last?.provider);
      return {...story,runId:row ? String(row.runId) : null,number:Number(row?.number ?? 0),runCount:count,limit,rules:this.rules(story.id),legacyLabels:labels(story.id),labels:dimensionLabels(dimensions),values:valuesFor(dimensions,last?.rating?.values),revision:String(row?.revision ?? ""),turns,score:last?.score ?? initial,
        ending:last?.ending ?? "",provider:route.find(p=>p.id===saved)?.id ?? route[0].id};
    });
  }
  async play(owner:string,body:Record<string,unknown>,checkSession:()=>void, attachRun?:(id:string)=>void, preview?:StoryPreview, disconnect?:AbortSignal) {
    if(this.busy.has(owner)) reject(409,"上一回合正在写作，请稍候。");
    if(body.runId!=null && (typeof body.runId!=="string" || !body.runId)) reject(400,"游戏编号无效");
    const story=this.catalog(owner,String(body.story),body.runId as string|undefined).find(item=>item.id===body.story);
    if(!story) reject(404,"剧本不存在");
    const dimensions=dimensionsFor(this.db,story.id);
    const rubric=ratingPrompt(dimensions);
    const keys=dimensions.map(d=>d.key);
    const fresh=body.restart===true;
    const round=body.regenerate;
    if(round!==undefined && (fresh || !story.runId || body.runId!==story.runId || typeof round!=="number" || !Number.isInteger(round) || round<1 || round!==story.turns.length))reject(400,"只能重新生成本局的当前回合");
    const rewrite=typeof round==="number" ? story.turns[round-1] : undefined;
    if(fresh && body.requestId!=null && (typeof body.requestId!=="string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(body.requestId))) reject(400,"开局请求编号无效");
    const requestId=fresh && typeof body.requestId==="string" ? body.requestId : null;
    const priorStart=()=>requestId ? this.db.prepare("SELECT runId FROM story_runs WHERE owner=? AND story=? AND requestId=?").get(owner,story.id,requestId) : undefined;
    const existing=priorStart();
    if(existing) {
      const id=String(existing.runId);
      checkSession();attachRun?.(id);return this.catalog(owner,story.id,id);
    }
    let target=fresh ? randomUUID() : story.runId ?? randomUUID();
    if(story.revision!==body.revision) reject(409,"进度已在另一页面更新，请刷新。");
    if(!fresh) attachRun?.(story.runId ?? target);
    if(rewrite && typeof round==="number"){
      story.turns=story.turns.slice(0,round-1);
      const previous=story.turns.at(-1);
      story.score=previous?.score ?? initial;
      const before=rewrite.rating && Object.fromEntries(Object.entries(rewrite.rating.values).map(([key,value])=>[key,value-rewrite.rating!.delta[key]]));
      story.values=valuesFor(dimensions,before ?? previous?.rating?.values);
      story.ending=previous?.ending ?? "";
    }
    this.busy.add(owner);
    try {
      if(!fresh) {
        if(!rewrite && (story.ending || story.turns.length>=limit)) reject(409,"本局已完结。");
        const finish=rewrite ? rewrite.ending==="玩家主动收尾" : body.finish===true;
        const action=finish ? "在这里为故事收尾" : rewrite?.action ?? body.action;
        if(typeof action!=="string" || !action.trim() || action.length>360) reject(400,"请输入 1 至 360 字的行动。");
        const route=this.order(story.id);
        const ds=route.find(option=>option.id==="deepseek")!;
        const selected=finish ? ds : route.find(option=>option.id===(body.provider ?? story.provider));
        if(!selected) reject(400,"所选提供商尚未配置，请选择已启用的模型。");
        const chapterBackup=finish ? undefined : route.find(option=>option.model!==selected.model);
        let retried=false;
        let locked:EnabledModel | undefined;
        async function write<T>(primary:EnabledModel, backup:EnabledModel | undefined, messages:ChatMessage[],
          validate:(result:StoryReply)=>T, failure:string) {
          const attempt=async(author:EnabledModel)=>{
            disconnect?.throwIfAborted();
            const continuing=!!locked;
            let separator=continuing;
            if(!continuing)preview?.({type:"reset"});
            return validate(await generate(author.client,messages,keys,event=>{
              if(event.type!=="delta")return;
              if(event.text.trim())locked=author;
              preview?.({type:"delta",text:(separator ? "\n\n" : "")+event.text});
              separator=false;
            },disconnect,continuing));
          };
          const canRetry=backup && !retried;
          try { return {value:await attempt(primary),author:primary.id}; }
          catch { if(locked)reject(502,"本回合生成中断，原进度已保留，可重新生成。"); if(!canRetry) reject(502,failure); }
          checkSession();
          retried=true;
          try { return {value:await attempt(backup),author:backup.id}; }
          catch { reject(502,failure); }
        }
        const round=story.turns.length+1;
        const setting=stories.find(item=>item.id===story.id)!;
        const history=story.turns.map(({action,text})=>({行动:action,后果:text}));
        const context={状态名称:story.labels,当前状态:story.values,开场:setting.opening,历史:history,回合:round,本回合行动:action.trim()};
        const system="你是中文互动小说作者。用第二人称写120至220字，有具体行动和后果。剧本《"+setting.title+"》。"+setting.direction+
          " 旧存档可能写过结局，把它作为上一章，承接其后果继续。按本剧各维度的含义写出状态造成的取舍。数值本身不触发雷点。普通回合不要擅自完结。以JSON对象回复，第一个字段为text，先写正文。\n"+fictionSkill+"\n";
        let ending=finish ? "玩家主动收尾" : "";
        let rating:Rating;
        let score=story.score, text="", choices:string[]=[];
        let author=selected.id;
        if(!finish) {
          const failure=route.length>1 ? "续写失败，进度已保留。请在「续写作者」中手动换个模型再试。" : "续写失败，当前仅启用一个模型，进度已保留，请稍后再试。";
          const reply=await write(selected,chapterBackup,[{role:"system",content:system+rubric+
            " 普通回合必须返回这个完整结构，字段名逐一照写：{\"text\":\"剧情\",\"choices\":[\"行动一\",\"行动二\",\"行动三\"],\"progress\":0,\"consequences\":0,\"closure\":0,\"trigger\":\"\",\"effects\":" + JSON.stringify({...Object.fromEntries(keys.map(key=>[key,0])),reason:"评分依据"}) + "}。progress、consequences、closure是本轮带来的目标推进、选择产生的后果、已回收线索或承诺，每项为0至3整数（无0，轻微1，显著2，决定性3）。"+
            " trigger平时返回空字符串。唯一雷点："+setting.redLine+" 只有本轮已经发生且全部条件满足才用一句话写明事实；设想、玩笑、否定、普通挫折均不触发。不可自行编造雷点来结束。"},
            {role:"user",content:JSON.stringify(context)}],result=>chapter(score,round,result,story.values,story.rules),failure);
          ({score,text,choices,ending,rating}=reply.value);
          author=reply.author;
        }
        if(ending) {
          checkSession();
          const chapterText=locked ? text : "";
          const finale=await write(locked ?? ds,locked ? undefined : route.find(option=>option.id==="deepseek-backup"),[{role:"system",content:system+
            " 现在写终章。承接本轮后果，具体交代人物、目标和未了事项。返回含text和effects的JSON对象，不再给选项。按最终呈现的全回合剧情相对回合开始时的状态评分。"+rubric},
            {role:"user",content:JSON.stringify({...context,本轮后果:text,收尾原因:ending,评分:score})}],result=>({text:result.text.trim(),rating:applyRating(story.values,replyEffects(result),false,story.rules)}),"DeepSeek 暂时无法写结局，进度已保留，请稍后重试。");
          ({text,rating}=finale.value);
          if(chapterText)text=chapterText+"\n\n"+text;
          author=finale.author;
          choices=[];
        }
        story.turns.push({rating:{...rating!,labels:story.labels},at:new Date().toISOString(),action:action.trim(),text,choices,score,ending,provider:author,preference:selected.id===route[0].id ? "" : selected.id});
      }
      checkSession();
      const revision=randomUUID();
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const updated=new Date().toISOString();
        if(fresh || !story.runId) {
          if(!fresh && this.db.prepare("SELECT 1 FROM story_runs WHERE owner=? AND story=?").get(owner,story.id)) reject(409,"已在另一页面开局，请刷新。");
          const duplicate=priorStart();
          if(duplicate) target=String(duplicate.runId);
          else insertRun(this.db,owner,story.id,target,revision,fresh ? "[]" : JSON.stringify(story.turns),updated,null,requestId);
        } else {
          const update=this.db.prepare("UPDATE story_runs SET revision=?,turns=?,updated=? WHERE owner=? AND story=? AND runId=? AND revision=?")
            .run(revision,JSON.stringify(story.turns),updated,owner,story.id,target,story.revision);
          if(!update.changes) reject(409,"进度已改变，请刷新。");
        }
        this.db.exec("COMMIT");
      } catch(error) {this.db.exec("ROLLBACK");throw error;}
      if(fresh) attachRun?.(target);
      return this.catalog(owner,story.id,target);
    } finally { this.busy.delete(owner); }
  }
}
