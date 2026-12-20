import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import type { ProviderChatRequest } from "../types.js";
import { type Campaign, validateCampaign } from "./campaign.js";
import { StoryGame } from "./game.js";
import { storyProviders } from "./providers.js";
import { storyRecords } from "./records.js";
import { stories, type Story } from "./stories.js";

function draft(name:string) {
  return {opening:name+"开场",premise:name+"处境",choices:["问价","听听","稍等"],cast:name+"人物",direction:name+"私有指示"};
}

function setup(id:string) {
  const db=new DatabaseSync(":memory:");
  const index=stories.findIndex(s=>s.id===id);
  const original=stories[index];
  const script:Story={...original,...draft("第二版")};
  delete script.privateOpening;
  stories[index]=script;
  const chat=vi.fn(async(_request:ProviderChatRequest)=>({content:JSON.stringify({
    text:"店主报了价。",choices:["买下","还价","看看别家"],trigger:"",progress:1,consequences:0,closure:0,
    effects:{bond:0,risk:0,resource:0,reason:"暂时没买"}
  })}));
  const game=new StoryGame(db,storyProviders({chat},"test",{}),{});
  const current=()=>game.catalog("reader").find(s=>s.id===id)!;
  async function play(fields:Record<string,unknown>) {
    const {runId,revision}=current();
    const games=await game.play("reader",{story:id,runId,revision,...fields},()=>{});
    return games.find(s=>s.id===id)!;
  }
  function publish(campaign?:Campaign) {
    script.editions={"2":{...draft("第二版"),campaign:script.campaign}};
    Object.assign(script,draft("第三版"),{edition:3,campaign,privateOpening:{knownBy:"本人",text:"新版私下经历"}});
  }
  return {script,current,play,publish,chat,game,
    read:(run:string)=>storyRecords(db,"reader",false,new URLSearchParams({run})),
    close:()=>{stories[index]=original;db.close();}};
}

function withReplies() {
  const s=setup("affair");
  s.publish();
  s.script.openingResponses=s.script.choices.map(action=>({
    action,text:action+"的专属答复",choices:["再问一次","还价","稍等"],progress:1,consequences:2,closure:0,
    guidance:{"稍等":action+"后先等收摊","还价":"另一条路才知道底价"},
    effects:{bond:1,risk:0,resource:-1,reason:"摊主愿意多等一会儿"}
  }));
  return s;
}

test("首选即时回传对应的正文，普通评分照常生效，下一轮只带已选分支",async()=>{
  const s=withReplies();
  try {
    expect(JSON.stringify(s.current())).not.toMatch(/专属答复|等收摊|底价/);
    const events:unknown[]=[];
    await s.game.play("reader",{story:"affair",revision:s.current().revision,action:" 问价 "},()=>{},undefined,e=>events.push(e));
    expect(events).toEqual([{type:"reset"},{type:"delta",text:"问价的专属答复"}]);
    const first=s.current();
    expect(first.turns[0]).toMatchObject({edition:3,action:"问价",text:"问价的专属答复",
      score:{progress:1,consequences:2,closure:0},rating:{delta:{bond:1,risk:0,resource:-1}}});
    expect(JSON.stringify(s.read(first.runId!))).not.toMatch(/稍等的专属答复|等收摊|底价/);
    expect(s.chat).not.toHaveBeenCalled();
    await s.play({action:"稍等"});
    expect(s.chat).toHaveBeenCalledOnce();
    const messages=JSON.stringify(s.chat.mock.calls[0][0].messages);
    expect(messages).toContain("问价的专属答复");
    expect(messages).toContain("问价后先等收摊");
    expect(messages).not.toMatch(/稍等的专属答复|稍等后先等收摊|底价|第三版私有指示|第三版人物/);
  } finally {s.close();}
});

test("自选、改写后的选项和第三轮沿用整本剧本，不误用第二轮说明",async()=>{
  const s=withReplies();
  try {
    await s.play({action:"问价"});
    await s.play({action:"toString"});
    await s.play({action:"还价"});
    await s.play({restart:true});
    await s.play({action:"听听"});
    await s.play({regenerate:1});
    await s.play({action:"还价"});
    expect(s.chat).toHaveBeenCalledTimes(4);
    for(const [request] of s.chat.mock.calls) {
      expect(request.messages[0].content).toContain("第三版私有指示");
      expect(JSON.stringify(request.messages)).not.toMatch(/等收摊|底价/);
    }
  } finally {s.close();}
});

test("首轮重写交给作者并注明已知事实，自由输入不套用相似选项",async()=>{
  const s=withReplies();
  try {
    await s.play({action:"听听"});
    const rewritten=await s.play({regenerate:1});
    expect(rewritten.turns).toHaveLength(1);
    expect(rewritten.turns[0]).toMatchObject({edition:3,text:"店主报了价。"});
    expect(JSON.stringify(s.chat.mock.calls[0][0].messages)).toContain("听听的专属答复");
    await s.play({restart:true});
    await s.play({action:"问价，再看看别家"});
    expect(s.chat).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(s.chat.mock.calls[1][0].messages)).not.toContain("专属答复");
  } finally {s.close();}
});

test("普通剧本的首轮重写、续写、回看保持旧版，另开新局使用当前版",async()=>{
  const s=setup("affair");
  try {
    const first=await s.play({action:"问价"});
    expect(first.turns[0].edition).toBe(2);
    s.publish();
    const rewritten=await s.play({regenerate:1});
    expect(rewritten.opening).toBe("第二版开场");
    expect(rewritten.turns[0].edition).toBe(2);
    expect(JSON.stringify(rewritten)).not.toMatch(/第三版|新版私下经历|私有指示|editions/);
    await s.play({action:"还价"});
    for(const [request] of s.chat.mock.calls.slice(1)) {
      expect(request.messages[0].content).toContain("第二版私有指示");
      expect(JSON.stringify(request.messages)).not.toContain("新版私下经历");
    }
    await s.play({restart:true});
    const fresh=await s.play({action:"问价",edition:2});
    expect(fresh.opening).toBe("第三版开场新版私下经历");
    expect(fresh.turns[0].edition).toBe(3);
    expect(s.read(first.runId!)).toMatchObject({opening:"第二版开场"});
    expect(JSON.stringify(s.read(first.runId!))).not.toMatch(/第三版|新版私下经历|私有指示|editions/);
  } finally {s.close();}
});

function campaign(name:string):Campaign {
  const move=(action:string)=>({action,text:name+"记录。",scene:"desk",reason:"核实",delta:{risk:0},reaction:false as const});
  const task=(id:string)=>({...move(id),clue:{id,label:id,detail:name+id}});
  const c:Campaign={
    version:1,start:"pier",anchors:["记录"],sealed:["秘密"],
    dimensions:[{key:"risk",initial:25,label:"风险",meaning:"失误",scale:"谨慎"}],thresholds:[{key:"risk",max:30}],
    phases:[{title:name,objective:"核实",moves:[task("查票"),task("查证"),move("猜测"),move("搁置")]}],
    submit:{...move("交卷"),result:"完成"},close:move("合上"),lost:move("失败"),withdraw:move("离开"),
    repeat:move("重复"),blocked:move("受阻")
  };
  validateCampaign(c,20);
  return c;
}

test("分幕规则版本与行动名相同时，仍按首回合版号选择对应分幕正文",async()=>{
  const s=setup("ferry-clock");
  try {
    s.script.campaign=campaign("旧");
    await s.play({action:"查票"});
    s.publish(campaign("新"));
    const rewrite=await s.play({regenerate:1});
    expect(rewrite.turns[0]).toMatchObject({edition:2,text:"旧记录。"});
    expect((await s.play({action:"查证"})).turns[1].text).toBe("旧记录。");
    await s.play({restart:true});
    expect((await s.play({action:"查票"})).turns[0]).toMatchObject({edition:3,text:"新记录。"});
  } finally {s.close();}
});

test("历史稿缺失时仍能回看已存正文，拒绝套用新版覆盖旧局",async()=>{
  const s=setup("affair");
  try {
    const first=await s.play({action:"问价"});
    s.publish();
    delete s.script.editions;
    expect(s.read(first.runId!)).toMatchObject({turns:first.turns});
    expect(s.current().opening).not.toContain("新版私下经历");
    await expect(s.play({regenerate:1})).rejects.toMatchObject({statusCode:409});
    expect(s.current().turns).toEqual(first.turns);
    expect(s.chat).toHaveBeenCalledOnce();
    expect((await s.play({restart:true})).opening).toContain("第三版");
  } finally {s.close();}
});
