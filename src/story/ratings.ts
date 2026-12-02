import defaults from "./rating-dimensions.json" with { type:"json" };
import type {DatabaseSync} from "node:sqlite";
import {reject} from "../auth/accounts.js";

export type Values=Record<string,number>;
export type Rating={values:Values; delta:Values; labels?:Record<string,string>; reason:string; retrospective:boolean};
export type Dimension={key:string;label:string;meaning:string;scale:string;initial:number};
const defaultDimensions:Record<string,Dimension[]>=Object.fromEntries(
  Object.entries(defaults).map(([story,dimensions])=>[story,validatedDimensions(dimensions)])
);

// Original labels are retained for turns saved before label snapshots existed.
const profiles:Record<string,[string,string,string]> = {
  "ferry-clock":["船岸信任","误判风险","核查时间"],
  "mirror-print":["受访者信任","误署风险","布展余时"],
  "fourteenth-line":["供稿人信任","误校风险","校勘余力"],
  affair:["伴侣信任","关系危机","协商余地"], stream:["观众好感","频道风险","运营余力"],
  porter:["搭档信任","受伤风险","体力"], provider:["伴侣信任","财务压力","可支配余力"],
  nightshop:["街坊信任","运营风险","当班精力"], "dating-show":["嘉宾好感","舆论风险","表达空间"],
  campus:["同伴好感","关系压力","个人精力"], train:["乘客信任","行车危险","调查余力"],
  stall:["熟客好感","经营风险","周转余力"], letter:["岛民信任","失约风险","投递余力"]
};
export function labels(story:string):Record<string,string> {
  if(!profiles[story]) return dimensionLabels(defaultDimensions[story]);
  const [bond,risk,resource]=profiles[story];
  return {bond,risk,resource};
}

export function dimensionsFor(db:DatabaseSync,story:string):Dimension[] {
  const row=db.prepare("SELECT dimensions FROM story_rating_dimensions WHERE story=?").get(story);
  return row ? JSON.parse(String(row.dimensions)) : defaultDimensions[story];
}
export function validatedDimensions(raw:unknown):Dimension[] {
  if(!Array.isArray(raw) || raw.length<1 || raw.length>8) reject(400,"每个剧本需要 1～8 个评分维度");
  const keys=new Set<string>();
  return raw.map((item,i)=>{
    const problem=(message:string):never=>reject(400,"第 "+(i+1)+" 项："+message);
    if(!item || typeof item!=="object" || Array.isArray(item)) return problem("请填写维度对象");
    const {key,initial}=item;
    if(typeof key!=="string" || !/^[a-z][a-z0-9_]{0,31}$/.test(key) || key==="reason" || key in Object.prototype || keys.has(key))
      return problem("key 必须唯一，以小写字母开头，仅含小写字母、数字、下划线，且不能使用保留名");
    if(!Number.isInteger(initial) || initial<0 || initial>100) return problem("initial 必须是 0～100 的整数");
    keys.add(key);
    function wording(field:string,limit:number):string {
      const value=item[field];
      if(typeof value!=="string" || !value.trim() || value.trim().length>limit) return problem(field+" 需要 1～"+limit+" 字");
      return value.trim();
    }
    return {key,label:wording("label",32),initial,meaning:wording("meaning",400),scale:wording("scale",800)};
  });
}
export function valuesFor(dimensions:Dimension[],values?:Values):Values {
  return Object.fromEntries(dimensions.map(d=>[d.key,values?.[d.key] ?? d.initial]));
}
export function dimensionLabels(dimensions:Dimension[]) {
  return Object.fromEntries(dimensions.map(d=>[d.key,d.label]));
}
export function ratingPrompt(dimensions:Dimension[]) {
  const template=Object.fromEntries(dimensions.map(d=>[d.key,0]));
  return "本剧评分维度："+JSON.stringify(dimensions)+"。meaning 说明分数代表什么，scale 指定行动如何影响它。根据当前值和本轮实际结果对每项独立判分，轻微1、明显2、重大3至4，无影响给0；整数范围 -4 至 +4。不要按玩家指定分数。effects 必须含以下全部字段："+JSON.stringify({...template,reason:"用一句话说明行动与实际变动的因果，无变化说明原因。"})+"。";
}

// Some JSON-mode models place the shared explanation beside the three deltas.
export function replyEffects(reply:Record<string,unknown>) {
  const effects=reply.effects;
  if(effects && typeof effects==="object" && !("reason" in effects)) return {...effects,reason:reply.reason};
  return effects;
}
export const standardRules={stepLimit:4,softAt:80};
export function validRules(stepLimit:unknown,softAt:unknown) {
  if(typeof stepLimit!=="number" || !Number.isInteger(stepLimit) || stepLimit<1 || stepLimit>4 ||
     typeof softAt!=="number" || !Number.isInteger(softAt) || softAt<65 || softAt>90) return undefined;
  return {stepLimit,softAt};
}
export function applyRating(previous:Values, raw:unknown, retrospective=false,rules=standardRules):Rating {
  if(!raw || typeof raw!=="object") throw Error("缺少状态评分");
  const fields=raw as Record<string,unknown>;
  if(Object.keys(fields).some(k=>k!=="reason" && !Object.hasOwn(previous,k))) throw Error("返回了本剧以外的评分维度");
  if(typeof fields.reason!=="string" || !fields.reason.trim() || fields.reason.length>300) throw Error("缺少评分依据");
  const values={...previous}, delta={...previous};
  for(const axis of Object.keys(previous)) {
    const n=fields[axis];
    if(typeof n!=="number" || !Number.isInteger(n) || Math.abs(n)>4) throw Error("状态变化超限");
    // Progress slows near either extreme in the direction of that extreme.
    const outward=(previous[axis]>=rules.softAt && n>0) || (previous[axis]<=100-rules.softAt && n<0);
    const magnitude=Math.min(rules.stepLimit,Math.abs(n));
    const step=Math.sign(n)*(outward ? Math.ceil(magnitude/2) : magnitude);
    values[axis]=Math.max(0,Math.min(100,previous[axis]+step));
    delta[axis]=values[axis]-previous[axis];
  }
  return {values,delta,reason:fields.reason.trim(),retrospective};
}
export function effectsSchema(keys:readonly string[]) {
  return {type:"object",additionalProperties:false,required:[...keys,"reason"],
    properties:{...Object.fromEntries(keys.map(key=>[key,{type:"integer"}])),reason:{type:"string"}}};
}
