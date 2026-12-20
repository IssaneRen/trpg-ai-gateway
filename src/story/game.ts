import { readFileSync } from "node:fs";
import matter from "gray-matter";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { reject } from "../auth/accounts.js";
import type { AiProvider, ChatMessage } from "../types.js";
import type { ModelOption, StoryProviders } from "./providers.js";
import { applyRating, ratingFor, valuesFor, dimensionLabels, labels, type Values, ratingPrompt, replyEffects, standardRules, type Rating } from "./ratings.js";
import {previewText,type StoryPreview} from "./preview.js";
import { initializeRuns,insertRun } from "./runs.js";
import { stories, type StoryGoal, type OpeningResponse } from "./stories.js";
import { forRun } from "./edition.js";
import { campaignTurn, instruction, menu, stageFor, validateCampaign, writingBoundary, type Stage } from "./campaign.js";

export type Score = { progress:number; consequences:number; closure:number };
export type Turn = { edition?:number; stage?:Stage; resolvedAction?:string; discovered?:boolean; at?:string; rating?:Rating; action:string; text:string; choices:string[]; score?:Score; ending?:string; provider?:string; preference?:string };
const initial: Score = {progress:0, consequences:0, closure:0};
const earliestEndingRound = 15;
const limit = 20;
for(const {campaign,editions} of stories) {
  if(campaign)validateCampaign(campaign,limit);
  for(const draft of Object.values(editions ?? {}))if(draft.campaign)validateCampaign(draft.campaign,limit);
}
const fictionSkill=matter(readFileSync(new URL("../../skills/story-fiction/SKILL.md",import.meta.url),"utf8")).content.trim();
if(!fictionSkill) throw Error("文游写作 skill 为空");
type EnabledModel = ModelOption & {client:AiProvider};
type StoryReply = Record<string, unknown> & {text:string};

async function generate(author: EnabledModel, messages: ChatMessage[], effectKeys:string[], preview?:StoryPreview, disconnect?:AbortSignal, alreadyWriting=false):Promise<StoryReply> {
  const idle = new AbortController();
  const signal = disconnect ? AbortSignal.any([idle.signal,disconnect]) : idle.signal;
  const expire=()=>idle.abort(new DOMException("正文输出超时","TimeoutError"));
  const firstNarrativeMs=author.id==="grok" || /^grok(?:-|$)/i.test(author.model) ? 90_000 : 60_000;
  const timer=alreadyWriting ? undefined : setTimeout(expire,firstNarrativeMs);
  try {
    signal.throwIfAborted();
    const onTextDelta = previewText(event=>{
      if(signal.aborted)return;
      if(event.type==="delta" && event.text.trim())clearTimeout(timer);
      preview?.(event);
    });
    const reply=await author.client.chat({messages,signal,effectKeys,onTextDelta,privateContent:true,jsonResponse:true});
    signal.throwIfAborted();
    const data=JSON.parse(reply.content);
    if (typeof data?.text !== "string" || !data.text.trim() || data.text.length > 6000)
      throw new Error("模型未返回有效正文");
    return data;
  } finally {clearTimeout(timer);}
}

// Read only recent narration from the selected run. A reminder affects the next
// prompt; it never edits the transcript or interrupts streamed prose.
function dialogueReminder(turns:Turn[]) {
  const earlierLines=new Set<string>();
  const recentSpeech:string[]=[];
  const counterclaim=/我认(?!为|识|得|真|出|清|定|同).{0,90}我不认(?!为|识|得|同)/u;
  for(const turn of turns.slice(-3)) {
    const lines=Array.from(turn.text.matchAll(/[「“"]([^」”"\n]{1,240})[」”"]/gu),match=>match[1].trim());
    // Also cover unquoted Chinese dialogue written after a speaker's colon.
    const speech=lines.length ? lines : Array.from(turn.text.matchAll(/[：:]([^\n]{1,240})/gu),match=>match[1].trim());
    recentSpeech.push(...speech);
    if(counterclaim.test(recentSpeech.join(" ")) || speech.some(line=>line.length>=6 && earlierLines.has(line)))
      return "前几轮用过相近的说法。保留人物已表达的意思。这一次把让步和驳斥的两截话整个拿掉，换一句只在此刻派得上用场的话。对方是在等个答复，第一句就答；对方已经动手，就写这件事办得怎么样。说完可以停。玩家点名要求复述原话时照录。";
    for(const line of speech)earlierLines.add(line);
  }
}
// Keep the two subjects and their polarity without teaching the next turn the
// exact cadence. Touch only a complete quoted declarative pair in this form.
const pairedStatement=/[「“"]([^「」“"，,；;。！？!?\n]{1,45}?)[，,]?我认(?:了)?[，,。；;]\s*(?:但是|可是|不过|但|可)?([^「」“"，,；;。！？!?\n]{1,45}?)[，,]?我不认[。.]?[」”"]/gu;
const waitsForReply=/(?:^|[，。；！？：,;!?]\s*)(?:我)?(?:停下来|留下来|留在原地|安静地)?等(?:待)?[^，。；！？：,;!?]{0,4}(?:回答|回应|答复|开口)[。！.!\s]*$/u;

export function addPoints(previous:Score, data:Record<string,unknown>):Score {
  function increment(key:keyof Score, cap:number) {
    const value = data[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 3)
      reject(502,"本回合评分格式有误，请重试。");
    return Math.min(cap, previous[key]+value);
  }
  return {progress:increment("progress",40),consequences:increment("consequences",30),closure:increment("closure",30)};
}

function goalMet(goal:StoryGoal, values:Values, discovered:boolean) {
  return (!goal.discovery || discovered) && Object.entries(goal.minimums).every(([key,min])=>values[key]>=min);
}

function chapter(previous:Score, round:number, result:StoryReply, previousValues:Values, rules:typeof standardRules, goal?:StoryGoal, discovered=false) {
  const score=addPoints(previous,result);
  const text=result.text.trim();
  const choices=Array.isArray(result.choices) ? result.choices.filter((s:unknown)=>typeof s==="string" && s.trim() && s.length<=360).slice(0,3) : [];
  if(typeof result.trigger!=="string" || result.trigger.length>300) reject(502,"雷点判定格式有误，请重试。");
  let effects=replyEffects(result);
  if(goal?.discovery) {
    if(!effects || typeof effects!=="object" || !("goalFound" in effects) || (effects.goalFound!==0 && effects.goalFound!==1))
      reject(502,"缺少有效的搜索结果");
    const {goalFound,...deltas}=effects;
    discovered ||= goalFound===1;
    effects=deltas;
  }
  const rating=applyRating(previousValues,effects,false,rules);
  let ending="";
  if(result.trigger.trim()) ending="触发雷点："+result.trigger.trim();
  else if(round>=earliestEndingRound && goal && goalMet(goal,rating.values,discovered)) ending="达成目标："+goal.title;
  else if(round>=limit) ending="达到 "+limit+" 回合上限";
  else if(!goal && round>=earliestEndingRound && score.progress+score.consequences+score.closure>=80) ending="剧情成熟度达到 80 分";
  if(!ending && !choices.length) reject(502,"模型未生成可选行动，请重试。");
  if(!ending && new Set(choices.map((choice:string)=>choice.trim())).size!==3) reject(502,"需要三个不同的行动选项");
  return {score,text,choices,ending,rating,discovered};
}

function openingChapter(reply:OpeningResponse, values:Values, rules:typeof standardRules, goal?:StoryGoal) {
  return chapter(initial,1,{...reply,trigger:""},values,rules,goal);
}

// A published branch must be playable before the first customer opens it.
for(const story of stories) {
  const {dimensions,rules}=ratingFor(story.id);
  for(const draft of [story,...Object.values(story.editions ?? {})]) {
    if(!draft.openingResponses)continue;
    const answers=draft.openingResponses;
    if(draft.campaign || answers.length!==3 || draft.choices.length!==3 ||
      !draft.choices.every(a=>answers.some(r=>r.action===a)) || new Set(draft.choices).size!==3)
      throw Error("开场行动与对应段落不匹配："+story.id);
    for(const r of answers) {
      if(!r.text.trim() || r.choices.length!==3 ||
        [r.action,...r.choices].some(a=>!a || a!==a.trim() || a.length>360 || instruction(a)))
        throw Error("开场选项无效："+story.id);
      if(r.guidance && Object.entries(r.guidance).some(([choice,hint])=>
        !r.choices.includes(choice) || typeof hint!=="string" || !hint.trim()))
        throw Error("后续场景与可选行动不匹配："+story.id);
      openingChapter(r,valuesFor(dimensions),rules,story.goal);
    }
  }
}

export class StoryGame {
  private busy = new Set<string>();
  constructor(private db:DatabaseSync, private providers:StoryProviders, private env=process.env,
    legacySession?:(owner:string,story:string)=>string|undefined) {
    initializeRuns(db,legacySession);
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
    return stories.map(script=>{
      const {id}=script;
      const count=Number(this.db.prepare("SELECT COUNT(*) AS n FROM story_runs WHERE owner=? AND story=?").get(owner,id)?.n ?? 0);
      const selected=id===selectedStory && runId;
      const row=selected
        ? this.db.prepare("SELECT * FROM story_runs WHERE owner=? AND story=? AND runId=?").get(owner,id,runId!)
        : this.db.prepare("SELECT * FROM story_runs WHERE owner=? AND story=? ORDER BY number DESC LIMIT 1").get(owner,id);
      if(selected && !row) reject(404,"这局游戏不存在或不属于当前账号");
      const turns:Turn[]=JSON.parse(String(row?.turns ?? "[]"));
      const {title,genre,role,premise,opening,privateOpening,choices,redLine,goal,campaign}=forRun(script,turns[0]);
      const story={id,title,genre,role,premise,opening:opening+(privateOpening?.text ?? ""),choices,redLine};
      const last=turns.at(-1);
      const base=ratingFor(story.id);
      const rules=base.rules;
      // Leave games that already have unstructured turns on their original rules.
      const scripted=campaign && (!last || last.stage?.version===campaign.version) ? campaign : undefined;
      const dimensions=scripted?.dimensions ?? base.dimensions;
      const savedRating=last?.stage && !scripted ? last.rating : undefined;
      const values=savedRating?.values ?? valuesFor(dimensions,last?.rating?.values);
      const stage=last?.stage ?? (scripted && stageFor(scripted,values));
      if(scripted) {
        story.redLine=scripted.withdraw.action;
        story.choices=menu(scripted,stageFor(scripted,values),0,earliestEndingRound);
      }
      const route=this.order(story.id);
      // Before routes existed, DeepSeek was the default for every story.
      const saved=last?.preference ?? (last?.provider==="deepseek" ? "" : last?.provider);
      return {...story,...(stage ? {stage} : {}),...(goal ? {goal:{title:goal.title,minimums:goal.minimums,discovery:goal.discovery?.label,discovered:turns.some(t=>t.discovered)}} : {}),runId:row ? String(row.runId) : null,number:Number(row?.number ?? 0),runCount:count,earliestEndingRound,limit,rules,legacyLabels:labels(story.id),labels:savedRating?.labels ?? dimensionLabels(dimensions),values,revision:String(row?.revision ?? ""),turns,score:last?.score ?? initial,
        ending:last?.ending ?? "",provider:route.find(p=>p.id===saved)?.id ?? route[0].id};
    });
  }
  async play(owner:string,body:Record<string,unknown>,checkSession:()=>void, attachRun?:(id:string)=>void, preview?:StoryPreview, disconnect?:AbortSignal) {
    if(this.busy.has(owner)) reject(409,"上一回合正在写作，请稍候。");
    if(body.runId!=null && (typeof body.runId!=="string" || !body.runId)) reject(400,"游戏编号无效");
    const story=this.catalog(owner,String(body.story),body.runId as string|undefined).find(item=>item.id===body.story);
    if(!story) reject(404,"剧本不存在");
    const setting=forRun(stories.find(item=>item.id===story.id)!,story.turns[0]);
    const edition=story.turns.length ? story.turns[0].edition : setting.edition ?? 2;
    const campaign=story.stage && setting.campaign;
    const dimensions=campaign?.dimensions ?? ratingFor(story.id).dimensions;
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
      const prepareTurn=()=>{
        if(!rewrite && story.ending) reject(409,"本局已完结。");
        const finish=rewrite ? rewrite.ending==="玩家主动收尾" : body.finish===true;
        const action=finish ? "在这里为故事收尾" : rewrite?.action ?? body.action;
        if(typeof action!=="string" || !action.trim() || action.length>360) reject(400,"请输入 1 至 360 字的行动。");
        const route=this.order(story.id);
        const selected=route.find(option=>option.id===(body.provider ?? story.provider));
        if(!selected) reject(400,"所选提供商尚未配置，请选择已启用的模型。");
        const backupAuthor=route.find(option=>option.model!==selected.model);
        if((edition!==undefined && edition!==(setting.edition ?? 2)) || (story.stage && story.stage.version!==campaign?.version))
          reject(409,"本局需要对应版本的剧情文件，已保留原进度。");
        if(!finish && instruction(action))reject(400,"请只写角色在现场能做的行动。规则、评分和结局由剧本判定。");
        return {finish,action,route,selected,backupAuthor};
      };
      if(!fresh && campaign) {
        const {finish,action,route,selected,backupAuthor}=prepareTurn();
        const stage=stageFor(campaign,story.values,story.turns.at(-1)?.stage?.clues);
        let author=selected;
        const result=await campaignTurn({
          campaign,stage,action:action.trim(),finish,turns:story.turns,values:story.values,rules:story.rules,
          resolvedAction:rewrite?.resolvedAction,
          earliest:earliestEndingRound,limit,premise:story.premise,role:story.role,preview,
          compose:async messages=>{
            // The player already has the authored beat. A slow writer must not stall it.
            const budget=AbortSignal.timeout(10_000);
            const signal=disconnect ? AbortSignal.any([disconnect,budget]) : budget;
            for(const writer of [selected,backupAuthor]) {
              if(!writer || signal.aborted)break;
              try {
                const reply=await generate(writer,messages,["move"],undefined,signal);
                author=writer;
                return reply;
              } catch {
                disconnect?.throwIfAborted();
                checkSession();
              }
            }
          }
        });
        disconnect?.throwIfAborted();
        story.turns.push({...result,rating:{...result.rating,labels:story.labels},at:new Date().toISOString(),
          action:action.trim(),provider:author.id,preference:selected.id===route[0].id ? "" : selected.id});
      } else if(!fresh) {
        const {finish,action,route,selected,backupAuthor}=prepareTurn();
        const rubric=ratingPrompt(dimensions);
        const keys=dimensions.map(d=>d.key);
        let retried=false;
        let locked:EnabledModel | undefined;
        async function write<T>(primary:EnabledModel, backup:EnabledModel | undefined, messages:ChatMessage[],
          validate:(result:StoryReply)=>T, failure:string, effectKeys=keys) {
          const attempt=async(author:EnabledModel)=>{
            disconnect?.throwIfAborted();
            const continuing=!!locked;
            let separator=continuing;
            if(!continuing)preview?.({type:"reset"});
            return validate(await generate(author,messages,effectKeys,event=>{
              if(event.type!=="delta")return;
              if(event.text.trim())locked=author;
              preview?.({type:"delta",text:(separator ? "\n\n" : "")+event.text});
              separator=false;
            },disconnect,continuing));
          };
          const canRetry=backup && !retried;
          try { return {value:await attempt(primary),author:primary}; }
          catch { if(locked)reject(502,"本回合生成中断，原进度已保留，可重新生成。"); if(!canRetry) reject(502,failure); }
          checkSession();
          retried=true;
          try { return {value:await attempt(backup),author:backup}; }
          catch { reject(502,failure); }
        }
        const round=story.turns.length+1;
        const opening=round===1 && !finish ? setting.openingResponses?.find(r=>r.action===action.trim()) : undefined;
        // Only the authored page and its exact choice can narrow the writer's brief.
        const first=story.turns[0];
        const notes=round===2 && !finish ? setting.openingResponses?.find(r=>
          r.action===first.action && r.text===first.text)?.guidance : undefined;
        const note=notes && Object.hasOwn(notes,action.trim()) ? notes[action.trim()] : undefined;
        const offered=story.turns.at(-1)?.choices ?? setting.choices;
        const delivery=dialogueReminder(story.turns);
        const preserveWords=finish || /原话|原句|原文|逐字|一字不|复述|复读|重复|照[抄录读念]|证词|口供|引[述用]|刚才.{0,8}怎么说/u.test(action) || /推理|调查|代笔人/u.test(setting.genre+setting.role);
        const history=story.turns.map(turn=>{
          const retelling=delivery && !preserveWords ? turn.text.replace(pairedStatement,"〔转述：说话人接受“$1”，对“$2”有异议。〕") : turn.text;
          return retelling===turn.text ? {玩家实际行动:turn.action,当时的正文:turn.text}
            : {玩家实际行动:turn.action,当时的经过含转述:retelling};
        });
        const context={...(setting.goal ? {本局目标:setting.goal.title,达标数值:setting.goal.minimums} : {}),玩家身份:setting.role,处境:setting.premise,开场:setting.opening,
          ...(setting.privateOpening ? {私下背景:{开场知情人:setting.privateOpening.knownBy,事实:setting.privateOpening.text,
            使用条件:"其他人物只从本局当面听到或看到的事出发。怀疑可以问出缘由；提及隐情里的地点、经过或当事人，需要本局先有她获知该细节的具体事件。"}} : {}),
          ...(opening && rewrite ? {重写依据:opening.text,要求:"保留这段里查到的事实及知情范围，只重写表达。"} : {}),
          历史:history,
          状态名称:story.labels,当前状态:story.values,回合:round,最早常规收尾回合:earliestEndingRound,回合上限:limit,本回合行动:action.trim(),
          行动来源:finish ? "主动收尾" : offered.includes(action.trim()) ? "选择菜单中的这一个行动" : "玩家亲自写的行动与意图",
          ...(delivery ? {本轮对白提醒:delivery} : {}),
          ...(waitsForReply.test(action.trim()) ? {停笔位置:"玩家把话交给对方了。直接从对方开口或做决定写起。让玩家听完就知道对方怎么想。即使回答是暂时没想好，也用她平时说话的口气说出来，到这里交回下一步。"} : {})};
        const brief=note ? "本场只用玩家已读到的事实和本轮指定的结果。" :
          setting.direction+"\n人物在开场时的打算和见闻（后来发生的事以本局经历为准）："+setting.cast;
        const system=writingBoundary+"\n你是中文互动小说作者，用第二人称写眼前的戏。剧本《"+setting.title+"》。"+brief+
          " 旧存档已写过结局时，承接其后果继续。以本回合行动决定叙事速度和关注点；自由输入里和既定事实相容的人物配合、时间推进、场景转换要在本轮有实际结果。先让被问到的人按当前处境作出回应，写到玩家下一次真正能插手之处。评分依据在正文写完后填写；日常问答允许零变化。数值本身不触发雷点。普通回合不要擅自完结。以JSON对象回复，第一个字段为text，先写正文。\n"+fictionSkill+"\n";
        let ending=finish ? "玩家主动收尾" : "";
        const goal=setting.goal;
        let discovered=story.turns.some(t=>t.discovered);
        const discovery=goal?.discovery;
        const chapterKeys=discovery ? [...keys,"goalFound"] : keys;
        let rating:Rating|undefined;
        let score=story.score, text="", choices:string[]=[];
        let author=selected;
        if(opening && !rewrite) {
          ({score,text,choices,rating,discovered}=openingChapter(opening,story.values,story.rules,goal));
          disconnect?.throwIfAborted();
          checkSession();
          preview?.({type:"reset"});
          preview?.({type:"delta",text});
          disconnect?.throwIfAborted();
        } else if(!finish) {
          const failure=route.length>1 ? "续写失败，进度已保留。请在「续写作者」中手动换个模型再试。" : "续写失败，当前仅启用一个模型，进度已保留，请稍后再试。";
          const reply=await write(selected,backupAuthor,[{role:"system",content:system+rubric+
            (discovery ? " 此外 effects 必须包含单独事件字段 goalFound（整数）。"+discovery.rule+" 本轮实际满足填1，其余填0。此前找到："+(discovered?"是":"否")+"。已找到的人继续留在剧情中。" : "")+
            " 普通回合必须返回这个完整结构，字段名逐一照写：{\"text\":\"剧情\",\"choices\":[\"行动一\",\"行动二\",\"行动三\"],\"progress\":0,\"consequences\":0,\"closure\":0,\"trigger\":\"\",\"effects\":" + JSON.stringify({...Object.fromEntries(chapterKeys.map(key=>[key,0])),reason:"评分依据"}) + "}。progress、consequences、closure是本轮带来的目标推进、选择产生的后果、已回收线索或承诺，每项为0至3整数（无0，轻微1，显著2，决定性3）。"+
            " trigger平时返回空字符串。唯一雷点："+setting.redLine+" 只有本轮已经发生且全部条件满足才用一句话写明事实；设想、玩笑、否定、普通挫折均不触发。不可自行编造雷点来结束。"+
            (note ? "\n本轮结果已由剧本确定。把它写成眼前一小段戏，约九十到一百六十字。说定的事情本轮要做完，不能改口或临时加条件。没交代的事留给玩家，下一步只从已读到的事情里选。\n"+note : "")},
            {role:"user",content:JSON.stringify(context)}],result=>chapter(score,round,result,story.values,story.rules,goal,discovered),failure,chapterKeys);
          ({score,text,choices,ending,rating,discovered}=reply.value);
          author=reply.author;
        }
        if(ending) {
          checkSession();
          const achieved=goal && goalMet(goal,rating?.values ?? story.values,discovered);
          const outcome=goal ? {本剧目标:goal.title,目标结果:achieved?"条件已满足":"条件尚未全部满足",已确认找到目标:discovery ? discovered : undefined} : {};
          const chapterText=locked ? text : "";
          const finale=await write(locked ?? author,locked ? undefined : backupAuthor,[{role:"system",content:system+
            " 现在写终章。承接本轮后果，具体交代人物、目标和未了事项。返回含text和effects的JSON对象，不再给选项。按最终呈现的全回合剧情相对回合开始时的状态评分。"+(goal?"按给出的目标结果写终章。未达成时如实写已走到哪一步。":"")+rubric},
            {role:"user",content:JSON.stringify({...context,本轮后果:text,收尾原因:ending,评分:score,...outcome})}],result=>({text:result.text.trim(),rating:goal ? rating : applyRating(story.values,replyEffects(result),false,story.rules)}),"结局生成失败，进度已保留，请重试或切换续写作者。");
          text=finale.value.text;
          // For a goal-driven ending the chapter (or last saved turn when the
          // player stops) already determined its outcome. Keep that score.
          if(!goal) rating=finale.value.rating;
          else rating ??= applyRating(story.values,{...Object.fromEntries(keys.map(key=>[key,0])),reason:"主动收尾，沿用最后一次行动的状态。"},false,story.rules);
          if(chapterText)text=chapterText+"\n\n"+text;
          author=finale.author;
          choices=[];
        }
        story.turns.push({...(discovered ? {discovered:true} : {}),rating:{...rating!,labels:story.labels},at:new Date().toISOString(),action:action.trim(),text,choices,score,ending,provider:author.id,preference:selected.id===route[0].id ? "" : selected.id});
      }
      if(!fresh && story.turns.length===1 && edition)story.turns[0].edition=edition;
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
