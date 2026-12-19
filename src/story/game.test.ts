import {DatabaseSync} from "node:sqlite";
import {expect,test,vi} from "vitest";
import * as ratings from "./ratings.js";
import {applyRating,replyEffects} from "./ratings.js";
import {insertRun} from "./runs.js";
import {storyRecords,deleteStoryRecord} from "./records.js";
import {StoryGame} from "./game.js";
import {stories} from "./stories.js";
import {storyProviders} from "./providers.js";

const initialValues={bond:50,risk:25,resource:60};
const effects={bond:2,risk:-1,resource:-2,reason:"主动向搭档交代情况换来信任，核对事项用掉时间并降低了风险。"};
function setup(points=1, trigger="", env:NodeJS.ProcessEnv={}) {
  const db=new DatabaseSync(":memory:");
  const output={text:"交接完成。",effects,choices:["继续","观察","询问"],progress:points,consequences:points,closure:points,trigger};
  const chat=vi.fn(async(_request:import("../types.js").ProviderChatRequest)=>({content:JSON.stringify(output)}));
  const providers=storyProviders({chat},"ds",{});
  const game=new StoryGame(db,providers,env);
  const story=()=>game.catalog("a").find(item=>item.id==="affair")!;
  const play=(fields:Record<string,unknown>={})=>game.play("a",{story:story().id,revision:story().revision,action:"继续",...fields},()=>{});
  function seed(n:number) {
    insertRun(db,"a",story().id,"test-run","old",JSON.stringify(Array.from({length:n},()=>({action:"旧行动",text:"旧章节",choices:[]}))),null);
  }
  return {db,game,chat,story,play,seed,providers};
}

test("改稿前的旧局继续使用当时的开场与人物，首轮重写、回看和另开一局互不影响",async()=>{
  const s=setup();
  const script=stories.find(item=>item.id==="affair")!;
  script.original={premise:"旧处境",opening:"旧开场",choices:["旧行动"],cast:"旧角色",direction:"私有旧指示"};
  try {
    s.seed(1);
    const old=s.story();
    expect(old.opening).toContain("旧开场");
    expect(JSON.stringify(old)).not.toContain("私有旧指示");
    await s.play({runId:old.runId,regenerate:1});
    expect(s.story().opening).toBe(old.opening);
    expect(s.chat.mock.calls[0][0].messages[0].content).toContain("私有旧指示");
    await s.play({restart:true});
    await s.play();
    expect(s.story().opening).toContain(script.opening);
    expect(s.story().turns[0].edition).toBe(2);
    expect(storyRecords(s.db,"a",false,new URLSearchParams("run=test-run"))).toMatchObject({opening:old.opening});
  } finally {delete script.original;s.db.close();}
});
test("旧版六回合结局可续玩，可以主动收尾和重开，其他账号不可读",async()=>{
  const s=setup();
  s.seed(6);
  await s.play();
  expect(s.story().turns).toHaveLength(7);
  expect(s.story().turns[5].text).toBe("旧章节");
  expect(s.story().ending).toBe("");
  await s.play({finish:true});
  expect(s.story().ending).toBe("玩家主动收尾");
  expect(s.game.catalog("b").find(item=>item.id==="affair")!.turns).toEqual([]);
  await expect(s.play()).rejects.toMatchObject({statusCode:409});
  await s.play({restart:true});expect(s.story().turns).toEqual([]);
});
test.each([[3,15],[0,20]])("每项增量 %i 时正常结局出现在第 %i 回合",async(points,last)=>{
  const s=setup(points);
  for(let n=1;n<=last;n++){
    await s.play();
    expect(Boolean(s.story().ending)).toBe(n===last);
  }
  expect(s.story().turns.at(-1)?.choices).toEqual([]);
});
test("雷点触发可提前结束，由本回合的作者写结局",async()=>{
  const s=setup();
  const grok=vi.fn(async()=>({content:JSON.stringify({text:"已完成交接",effects,choices:[],trigger:"双方终止联系并交接完毕",progress:2,consequences:3,closure:3})}));
  s.providers.find(p=>p.id==="grok")!.client={chat:grok};
  await s.play({provider:"grok"});
  expect(grok).toHaveBeenCalledTimes(2);expect(s.chat).not.toHaveBeenCalled();
  expect(s.story().ending).toContain("触发雷点");
});
test("拒绝未配置的提供商和旧版本；撤销会话时不写档",async()=>{
  const s=setup();
  await expect(s.play({provider:"codex"})).rejects.toMatchObject({statusCode:400});
  await expect(s.play({revision:"stale"})).rejects.toMatchObject({statusCode:409});
  await expect(s.game.play("a",{story:s.story().id,action:"继续",revision:""},()=>{throw Error("撤销")})).rejects.toThrow("撤销");
  expect(s.story().turns).toHaveLength(0);
});
test("结局生成失败不消耗本回合",async()=>{
  const s=setup(2,"终止联系");
  s.chat.mockResolvedValueOnce({content:JSON.stringify({text:"结束联系",effects,choices:[],trigger:"结束联系",progress:1,consequences:3,closure:3})}).mockRejectedValueOnce(Error("offline"));
  await expect(s.play()).rejects.toMatchObject({statusCode:502});
  expect(s.story().revision).toBe("");
});
test.each([["grok","api.x.ai"],["codex","api.openai.com"]])("通过 %s Responses 协议读取正文",async(id,host)=>{
  const fetchMock=vi.spyOn(globalThis,"fetch").mockResolvedValue(new Response(JSON.stringify({status:"completed",output:[{type:"reasoning"},{type:"message",content:[{type:"output_text",text:"{}"}]}]})));
  try {
    const list=storyProviders({chat:vi.fn()},"ds",{XAI_API_KEY:"test-xai",OPENAI_API_KEY:"test-openai",STORY_OPENAI_PROXY_URL:"http://127.0.0.1:7890"});
    const s=new StoryGame(new DatabaseSync(":memory:"),list);
    expect(JSON.stringify(s.options())).not.toContain("test-");
    const response=await list.find(p=>p.id===id)!.client!.chat({messages:[{role:"user",content:"test"}]});
    expect(response.content).toBe("{}");
    const [url,init]=fetchMock.mock.calls[0];expect(new URL(String(url)).host).toBe(host);
    expect(Boolean((init as {dispatcher?:unknown}).dispatcher)).toBe(id==="codex");
    expect(JSON.parse(String(init?.body))).toMatchObject({store:false,text:{format:{type:"json_schema",strict:true}}});
  } finally {fetchMock.mockRestore();}
});
test("并发行动只提交一次；手动选择的模型失败时只为本轮换作者",async()=>{
  const s=setup();
  let finish!: (reply:{content:string})=>void;
  s.chat.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}));
  const first=s.play();
  await expect(s.play()).rejects.toMatchObject({statusCode:409});
  await vi.waitFor(()=>expect(s.chat).toHaveBeenCalledTimes(1));
  finish({content:JSON.stringify({text:"进站",effects,choices:["继续","观察","询问"],progress:1,consequences:0,closure:0,trigger:""})});
  await first;
  s.providers.find(p=>p.id==="grok")!.client={chat:async()=>{throw Error("不可用")}};
  await s.play({provider:"grok"});
  expect(s.chat).toHaveBeenCalledTimes(2);
  expect(s.story().turns).toHaveLength(2);
  expect(s.story().turns[1].provider).toBe("deepseek");
  expect(s.story().provider).toBe("grok");
});

test("不同剧本按各自配置选择可用作者，评分无效时重做同一回合",async()=>{
  const s=setup(1,"",{STORY_ROUTE_AFFAIR:"cursor,grok,deepseek",STORY_ROUTE_STREAM:"deepseek,grok"});
  const invalid=vi.fn(async(_request:import("../types.js").ProviderChatRequest)=>({content:JSON.stringify({text:"写错了",progress:7})}));
  s.providers.find(p=>p.id==="grok")!.client={chat:invalid};
  expect(s.story().provider).toBe("grok");
  expect(s.game.catalog("a").find(x=>x.id==="stream")?.provider).toBe("deepseek");
  await s.play();
  expect(s.story().score).toEqual({progress:1,consequences:1,closure:1});
  expect(s.story().turns).toHaveLength(1);
  expect(s.story().provider).toBe("grok");
  expect(invalid.mock.lastCall?.[0].messages).toEqual(s.chat.mock.lastCall?.[0].messages);
});

test("主备两次失败保留存档，可手动选择第三个模型",async()=>{
  const s=setup(1,"",{STORY_ROUTE:"grok,codex,deepseek"});
  for(const id of ["grok","codex"]) s.providers.find(p=>p.id===id)!.client={chat:async()=>{throw Error("离线")}};
  await expect(s.play()).rejects.toThrow("手动换个模型");
  expect(s.chat).not.toHaveBeenCalled();
  expect(s.story().revision).toBe("");
  await s.play({provider:"deepseek"});
  expect(s.story().turns).toHaveLength(1);
});

test("首选失败后会话已撤销时不会向备用发送剧情",async()=>{
  const s=setup();
  s.providers.find(p=>p.id==="grok")!.client={chat:async()=>{throw Error("超时")}};
  await expect(s.game.play("a",{story:s.story().id,revision:"",action:"继续",provider:"grok"},
    ()=>{throw Error("已撤销")})).rejects.toThrow("已撤销");
  expect(s.chat).not.toHaveBeenCalled();
  expect(s.story().revision).toBe("");
});

test("Cursor 模型列表去重，可单独选定第二个 Cursor 模型",()=>{
  const authors=storyProviders({chat:vi.fn()},"ds",{CURSOR_API_KEY:"private-test",STORY_CURSOR_MODELS:"first,second,first"});
  const game=new StoryGame(new DatabaseSync(":memory:"),authors,{STORY_ROUTE_AFFAIR:"cursor/second,cursor"});
  expect(game.catalog("a").find(item=>item.id==="affair")!.provider).toBe("cursor/second");
  expect(game.options().filter(a=>a.id.startsWith("cursor")).map(a=>a.model)).toEqual(["first","second"]);
  expect(JSON.stringify(game.options())).not.toContain("private-test");
});

test("已有默认 DS 存档采用新的剧本首选，并保留以前手选的作者",()=>{
  const s=setup(1,"",{STORY_ROUTE:"grok,deepseek"});
  s.providers.find(p=>p.id==="grok")!.client={chat:s.chat};
  for(const [id,provider,expected] of [["affair","deepseek","grok"],["stream","grok","grok"]]){
    insertRun(s.db,"a",id,id,"old",JSON.stringify([{action:"旧行动",text:"旧章节",choices:[],provider}]),null);
    expect(s.game.catalog("a").find(game=>game.id===id)?.provider).toBe(expected);
  }
});

test("主动结局首字前失败时按路由换一次备用型号，并保存一次",async()=>{
  const s=setup();
  s.chat.mockRejectedValueOnce(Error("主模型离线"));
  s.providers.push({id:"deepseek-backup",label:"Pro",model:"pro",client:{chat:async()=>({content:JSON.stringify({text:"已经交接。",effects})})}});
  await s.play({finish:true});
  expect(s.story().turns).toHaveLength(1);
  expect(s.story().turns[0]).toMatchObject({provider:"deepseek-backup",ending:"玩家主动收尾"});
});

test("逐回合保留正负变化、原因和继承状态；旧数据库中的在线覆盖不再参与评分",async()=>{
  const s=setup();
  await s.play({action:"我先核对账目"});
  let last=s.story().turns.at(-1)!;
  expect(last.rating?.values).toEqual({bond:52,risk:24,resource:58});
  expect(last.rating?.delta).toEqual({bond:2,risk:-1,resource:-2});
  s.db.exec("CREATE TABLE story_rating_rules(story TEXT PRIMARY KEY,stepLimit INTEGER,softAt INTEGER); INSERT INTO story_rating_rules VALUES('affair',1,75)");
  s.db.exec("CREATE TABLE story_rating_dimensions(story TEXT PRIMARY KEY,dimensions TEXT); INSERT INTO story_rating_dimensions VALUES('affair','[]')");
  await s.play();
  expect(s.story().values).toEqual({bond:54,risk:23,resource:56});
  expect(s.story().turns[0].rating).toEqual(last.rating);
  expect(JSON.parse(s.chat.mock.lastCall![0].messages[1].content).当前状态).toEqual(last.rating!.values);
  expect(ratings.validRules(9,80)).toBeUndefined();
  expect(replyEffects({effects:{bond:2,risk:-1,resource:-2},reason:effects.reason})).toEqual(effects);
  const extremes=applyRating({bond:99,risk:18,resource:50},{...effects,bond:4,risk:-3});
  expect(extremes.values).toEqual({bond:100,risk:16,resource:48});
  expect(()=>applyRating(initialValues,{...effects,bond:6})).toThrow();
});

test("重开保留已结束的局；玩家列表与详情都由登录账号限定，管理员可以跨账号",async()=>{
  const s=setup();await s.play();await s.play({finish:true});
  const revision=s.story().revision;
  await s.play({restart:true});
  await s.play();
  const list=(id:string,params='')=>storyRecords(s.db,id,false,new URLSearchParams(params));
  expect(list("a")).toMatchObject({rows:[expect.anything(),expect.anything()]});
  expect(list("b","owner=a")).toMatchObject({rows:[]});
  expect(()=>list("b","scope=all")).toThrow();
  expect(()=>list("b","revision="+revision+"&owner=a")).toThrow();
  expect(list("a","revision="+revision)).toMatchObject({archived:true,turns:[expect.anything(),expect.anything()]});
  expect(storyRecords(s.db,"kp",true,new URLSearchParams("scope=all&revision="+revision))).toMatchObject({owner:"a"});
});

test("Cursor Grok 第 89 秒开始出字，之后继续同一作者并保存",async()=>{
  vi.useFakeTimers();
  try {
    const s=setup();
    const cursor=s.providers.find(p=>p.id==="cursor")!;
    cursor.model="grok-4.7";
    cursor.client={chat:async r=>{
      await new Promise(resolve=>setTimeout(resolve,89000));
      r.onTextDelta?.('{"text":"风');
      await new Promise(resolve=>setTimeout(resolve,180000));
      r.onTextDelta?.('落了。"');
      r.signal!.throwIfAborted();
      return {content:JSON.stringify({text:"风落了。",choices:["走","等","问"],progress:1,consequences:1,closure:0,trigger:"",effects})};
    }};
    const play=s.play({provider:"cursor"});
    await vi.advanceTimersByTimeAsync(269000);
    await play;
    expect(s.chat).not.toHaveBeenCalled();
    expect(s.story().turns).toMatchObject([{provider:"cursor",text:"风落了。"}]);
  } finally {vi.useRealTimers();}
});

test.each([["grok",90000],["cursor",60000]] as const)("%s 等待首字 %i 毫秒，心跳和选项不延长等待",async(id,deadline)=>{
  vi.useFakeTimers();
  try {
    const s=setup();
    let feed!:(part:string)=>void;
    let signal!:AbortSignal;
    s.providers.find(p=>p.id===id)!.client={chat:r=>new Promise((_,reject)=>{
      feed=r.onTextDelta!;
      signal=r.signal!;
      signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
    })};
    const play=s.play({provider:id});
    await vi.advanceTimersByTimeAsync(27000);
    feed('{"choices":["观察');
    await vi.advanceTimersByTimeAsync(deadline-27001);
    feed('走廊');
    expect(signal.aborted).toBe(false);
    expect(s.chat).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await play;
    expect(signal.reason.name).toBe("TimeoutError");
    expect(s.chat).toHaveBeenCalledTimes(1);
    expect(s.story().turns).toHaveLength(1);
    expect(s.story().turns[0].provider).toBe("deepseek");
  } finally {vi.useRealTimers();}
});

test("进行中重开、重复提交、独立选择旧局、越权和版本冲突",async()=>{
  const s=setup();
  expect(s.story()).toMatchObject({runCount:0,runId:null});
  const logs:string[]=[];
  await s.play({action:"只属于第一局的事"});
  const first=s.story();
  const start={story:first.id,runId:first.runId,revision:first.revision,restart:true,requestId:crypto.randomUUID()};
  await s.game.play("a",start,()=>{},id=>logs.push(id));
  const second=s.story();
  await s.game.play("a",start,()=>{},id=>logs.push(id));
  expect(logs).toEqual([second.runId,second.runId]);
  expect(second).toMatchObject({number:2,runCount:2,turns:[],values:initialValues});
  expect(second.runId).not.toBe(first.runId);
  expect(s.chat).toHaveBeenCalledTimes(1);
  await s.play({runId:second.runId,action:"第二条路"});
  expect(s.chat.mock.lastCall![0].messages[1].content).not.toContain("只属于第一局的事");
  const result=(await s.play({runId:first.runId,revision:first.revision})).find(item=>item.id==="affair")!;
  expect(result).toMatchObject({runId:first.runId,number:1,runCount:2});
  expect(result.turns).toHaveLength(2);
  expect(s.chat.mock.lastCall![0].messages[1].content).not.toContain("第二条路");
  expect(s.story().turns).toHaveLength(1);
  await expect(s.play({runId:first.runId,revision:first.revision})).rejects.toMatchObject({statusCode:409});
  expect(()=>s.game.catalog("b",first.id,first.runId!)).toThrow();
  await expect(s.game.play("b",{story:first.id,runId:first.runId,revision:result.revision,action:"继续"},()=>{})).rejects.toMatchObject({statusCode:404});
  expect(s.game.catalog("a").find(item=>item.id==="stream")!.runCount).toBe(0);
  expect(storyRecords(s.db,"a",false,new URLSearchParams("run="+first.runId))).toMatchObject({runId:first.runId,number:1});
});

test("旧当前局和历史归档只迁移一次，原版本链接与管理日志会话保留",()=>{
  const db=new DatabaseSync(":memory:");
  db.exec("CREATE TABLE story_games(owner,story,revision,turns); CREATE TABLE story_archives(owner,story,revision,turns)");
  const turns=JSON.stringify([{action:"原行动",text:"原正文",choices:[]}]);
  for(const t of ["story_games","story_archives"]) db.prepare("INSERT INTO "+t+" VALUES(?,?,?,?)").run("a","stream",t,turns);
  const make=()=>new StoryGame(db,storyProviders({chat:vi.fn()},"ds",{}),{},()=>"legacy-session");
  make();const story=make().catalog("a").find(s=>s.id==="stream")!;
  expect(story).toMatchObject({number:2,runCount:2,runId:"legacy-session",turns:JSON.parse(turns)});
  expect(storyRecords(db,"a",false,new URLSearchParams("revision=story_archives"))).toMatchObject({number:1,turns:JSON.parse(turns)});
});

test("已出字后上游报错，保留草稿且不换作者或保存回合",async()=>{
  const s=setup();
  s.providers.find(p=>p.id==="grok")!.client={chat:async r=>{
    r.onTextDelta?.('{"text":"半句');throw Error();
  }};
  const events:unknown[]=[];
  await expect(s.game.play("a",{story:"affair",revision:"",action:"走",provider:"grok"},()=>{},undefined,e=>events.push(e))).rejects.toMatchObject({statusCode:502});
  expect(events).toEqual([{type:"reset"},{type:"delta",text:"半句"}]);
  expect(s.chat).not.toHaveBeenCalled();expect(s.story().turns).toHaveLength(0);
});

test("当前回合原位重写同一行动，分数从上轮起算，失败保留原结果且不能改历史回合",async()=>{
  const s=setup();
  await s.play({action:"查账"});await s.play({action:"问价"});const original=s.story();
  const base={regenerate:2,runId:original.runId,revision:original.revision};
  s.chat.mockRejectedValueOnce(Error("offline"));
  await expect(s.play(base)).rejects.toThrow();
  expect(s.story()).toEqual(original);
  await expect(s.play({...base,regenerate:1})).rejects.toMatchObject({statusCode:400});
  const previousReply=JSON.parse((await s.chat.mock.results[1].value).content);
  s.chat.mockResolvedValueOnce({content:JSON.stringify({...previousReply,text:"你问出了新的价钱。"})});
  const updated=(await s.play({...base,action:"伪造行动"})).find(item=>item.id==="affair")!;
  expect(updated).toMatchObject({runId:original.runId,runCount:1,values:original.values,score:original.score});
  expect(updated.turns).toHaveLength(2);
  expect(updated.turns[0]).toEqual(original.turns[0]);
  expect(updated.turns[1]).toMatchObject({action:"问价",text:"你问出了新的价钱。"});
  expect(JSON.parse(s.chat.mock.lastCall![0].messages[1].content).历史).toHaveLength(1);
  await expect(s.play(base)).rejects.toMatchObject({statusCode:409});
});

test("已出字后触发结局，同一作者流式接写并保留本轮正文",async()=>{
  const s=setup();
  let calls=0;
  s.providers.find(p=>p.id==="grok")!.client={chat:async r=>{
    const text=++calls===1 ? "门开了。" : "你走了出去。";
    r.onTextDelta?.(JSON.stringify({text}));
    return {content:JSON.stringify({text,effects,progress:1,consequences:1,closure:1,choices:[],trigger:"达成雷点"})};
  }};
  const parts:string[]=[];
  await s.game.play("a",{story:"affair",revision:"",action:"走",provider:"grok"},()=>{},undefined,e=>{if(e.type==="delta")parts.push(e.text);});
  expect(calls).toBe(2);expect(s.chat).not.toHaveBeenCalled();
  expect(parts.join("")).toBe("门开了。\n\n你走了出去。");
  expect(s.story().turns[0].text).toBe(parts.join(""));
});

test("每本的维度 JSON 同步进入判分、续局、重写及历史快照",async({onTestFinished})=>{
  const s=setup();
  const rules={stepLimit:3,softAt:80};
  const dimension=(key:string,initial:number)=>({key,label:key+"名称",initial,meaning:key+"代表的后果",scale:"兑现承诺加2，失约减2"});
  const two=[dimension("credit",33),dimension("cash",15)];
  const four=[{...two[0],initial:85,label:"新名称"},dimension("time",20),dimension("room",60),dimension("proof",10)];
  const result=(keys:string[])=>({content:JSON.stringify({text:"她收起账单。",choices:["进门","结账","打电话"],progress:1,consequences:0,closure:0,trigger:"",
    effects:{...Object.fromEntries(keys.map(k=>[k,2])),reason:"她兑现了先前的约定。"}})});
  const source=ratings.ratingFor;
  let dimensions=two;
  const mock=vi.spyOn(ratings,"ratingFor").mockImplementation(id=>id==="affair" ? {rules,dimensions} : source(id));
  onTestFinished(()=>mock.mockRestore());
  expect(s.story().values).toEqual({credit:33,cash:15});
  expect(s.story()).not.toHaveProperty("dimensions");
  expect(s.story()).not.toHaveProperty("direction");
  expect(JSON.stringify(s.story())).not.toContain(two[0].scale);
  s.chat.mockResolvedValueOnce(result(two.map(d=>d.key)));
  await s.play();
  const first=s.story().turns[0];
  expect(first.rating?.values).toEqual({credit:35,cash:17});
  expect(s.chat.mock.lastCall![0].messages[0].content).toContain(two[0].meaning);
  expect(s.chat.mock.lastCall![0].messages[0].content).toContain(two[0].scale);
  expect(s.chat.mock.lastCall![0].messages[0].content).toContain("两个人说话要听得出分别");
  for(const invalid of [[two[0],two[0]],[{...two[0],initial:101}],[{...two[0],key:"constructor"}],[]]){
    expect(()=>ratings.validatedDimensions(invalid)).toThrow();
  }
  dimensions=four;
  expect(s.story().values).toEqual({credit:35,time:20,room:60,proof:10});
  expect(s.story().turns[0]).toEqual(first);
  const ids=four.map(d=>d.key);
  s.chat.mockResolvedValueOnce(result(ids));
  await s.play({regenerate:1,runId:s.story().runId});
  expect(s.story().values).toEqual({credit:35,time:22,room:62,proof:12});
  expect(s.story().turns[0].rating?.labels?.credit).toBe("新名称");
  s.chat.mockResolvedValueOnce(result(ids));
  await s.play({finish:true});
  expect(s.chat.mock.lastCall![0].effectKeys).toEqual(ids);
  expect(s.chat.mock.lastCall![0].messages[0].content).toContain(four[3].meaning);
  expect(s.story().turns[1].rating?.values.proof).toBe(14);
  await s.play({restart:true});
  expect(s.story().values.credit).toBe(85);
});

test("续写和重写区分自选与自写行动，未选选项不进入人物经历",async()=>{
  const s=setup();
  await s.play({action:"等一等"});
  expect(JSON.parse(s.chat.mock.lastCall![0].messages[1].content).行动来源).toBe("选择菜单中的这一个行动");
  const action="我给阿岑使个眼色，去楼下取车。";
  await s.play({action});
  const context=JSON.parse(s.chat.mock.lastCall![0].messages[1].content);
  expect(context).toMatchObject({本回合行动:action,行动来源:"玩家亲自写的行动与意图",历史:[{玩家实际行动:"等一等",当时的正文:"交接完成。"}]});
  expect(JSON.stringify(context.历史)).not.toContain("向前走");
  await s.play({regenerate:2,runId:s.story().runId});
  expect(JSON.parse(s.chat.mock.lastCall![0].messages[1].content)).toEqual(context);
});

test("管理员按局及当前版本删除，保留其他局，玩家不能删除",async()=>{
  const s=setup();
  await s.play();
  const first=s.story();
  const params=new URLSearchParams({run:first.runId!,revision:first.revision});
  expect(()=>deleteStoryRecord(s.db,false,params)).toThrow("管理员");
  await s.play();
  expect(()=>deleteStoryRecord(s.db,true,params)).toThrow("新进度");
  params.set("revision",s.story().revision);
  await s.play({restart:true});
  const second=s.story();
  deleteStoryRecord(s.db,true,params);
  expect(s.story()).toMatchObject({runCount:1,number:2,runId:second.runId});
  expect(()=>storyRecords(s.db,"a",false,params)).toThrow("不存在");
  expect(()=>deleteStoryRecord(s.db,true,params)).toThrow("已经删除");
});

test("旧局中的成对表态触发对白提醒，重写只读取所选回合以前的正文",async()=>{
  const s=setup();
  const seed=(text:string)=>s.db.prepare("UPDATE story_runs SET turns=? WHERE runId='test-run'").run(JSON.stringify([{action:"问打算",text,choices:[]}]));
  s.seed(1);
  seed("她说：「车钱我认，欠你人情我不认。」");
  await s.play();
  const messages=s.chat.mock.lastCall![0].messages;
  expect(JSON.parse(messages[1].content).本轮对白提醒).toContain("保留人物已表达的意思");
  expect(JSON.parse(messages[1].content).历史[0]).toMatchObject({当时的经过含转述:"她说：〔转述：说话人接受“车钱”，对“欠你人情”有异议。〕"});
  expect(s.story().turns[0].text).toBe("她说：「车钱我认，欠你人情我不认。」");
  await s.play({action:"她刚才的原话是什么？"});
  expect(JSON.parse(s.chat.mock.lastCall![0].messages[1].content).历史[0].当时的正文).toBe(s.story().turns[0].text);
  expect(JSON.parse(messages[1].content).开场).not.toContain("只有测试员知道");
  expect(JSON.parse(messages[1].content).私下背景.开场知情人).toBe("测试员");
  expect(s.story().opening).toContain("只有测试员知道");
  expect(s.story()).not.toHaveProperty("privateOpening");
  expect(storyRecords(s.db,"a",false,new URLSearchParams("run=test-run"))).toMatchObject({opening:s.story().opening});
  expect(s.story()).not.toHaveProperty("cast");
  seed("小满：菜钱我认。\n阿岑：你说我欠饭钱，我不认。");
  await s.play({runId:"test-run",regenerate:1});
  expect(JSON.parse(s.chat.mock.lastCall![0].messages[1].content)).not.toHaveProperty("本轮对白提醒");
  seed("小满：菜钱我认。\n阿岑：你说我欠饭钱，我不认。");
  await s.play();
  expect(JSON.parse(s.chat.mock.lastCall![0].messages[1].content)).toHaveProperty("本轮对白提醒");
  seed("她说：「我认识他，我不认识他哥哥。」");
  await s.play();
  expect(JSON.parse(s.chat.mock.lastCall![0].messages[1].content)).not.toHaveProperty("本轮对白提醒");
});

test("等待答复的停笔提示服从玩家最后的决定",async()=>{
  const s=setup();
  await s.play({action:"我问她去不去。我等她回答。"});
  expect(JSON.parse(s.chat.mock.lastCall![0].messages[1].content)).toHaveProperty("停笔位置");
  await s.play({action:"我没等她回答，先去楼下叫车。"});
  expect(JSON.parse(s.chat.mock.lastCall![0].messages[1].content)).not.toHaveProperty("停笔位置");
});

test.each([
  {id:"room-bell",values:{suspense:18},change:{suspense:0,goalFound:0},won:false},
  {id:"room-bell",values:{suspense:15},change:{suspense:1,goalFound:1},won:false},
  {id:"room-bell",values:{suspense:15},change:{suspense:3,goalFound:1},won:true},
  {id:"encore",values:{man:80,cen:80,thrill:59},change:{man:0,cen:0,thrill:0},won:false},
  {id:"encore",values:{man:80,cen:79,thrill:60},change:{man:0,cen:0,thrill:0},won:false},
  {id:"encore",values:{man:80,cen:80,thrill:59},change:{man:0,cen:0,thrill:1},won:true}
])("第15轮按本剧的全部条件判定 $id $values $won",async({id,values,change,won})=>{
  const s=setup();
  const history=Array.from({length:14},()=>({action:"继续",text:"已经发生的事",choices:[],score:{progress:40,closure:30,consequences:30},rating:{values}}));
  insertRun(s.db,"a",id,"new-goal","previous",JSON.stringify(history),null);
  const json=(data:unknown)=>({content:JSON.stringify(data)});
  s.chat.mockResolvedValueOnce(json({text:"事情有了进展。",choices:["走","留","问"],progress:0,closure:0,consequences:0,trigger:"",effects:{...change,reason:"实际行动"}}));
  s.chat.mockResolvedValueOnce(json({text:"终章。",effects:{...Object.fromEntries(Object.keys(values).map(k=>[k,-4])),reason:"收尾"}}));
  const list=await s.game.play("a",{story:id,revision:"previous",runId:"new-goal",action:"继续"},()=>{});
  const run=list.find(g=>g.id===id)!;
  expect(!!run.ending).toBe(won);
  if(won) {
    expect(run.ending).toMatch(/^达成目标/);
    expect(Object.entries(run.goal!.minimums).every(([key,min])=>run.values[key]>=min)).toBe(true);
  }
  expect(list[0].id).toBe("room-bell");
  expect(list[list.findIndex(g=>g.id==="affair")+1].id).toBe("encore");
});

test("找到黄姨能跨回合保存，重写发现回合或另开一局独立判定",async()=>{
  const s=setup();
  let found=1;
  s.chat.mockImplementation(async()=>({content:JSON.stringify({text:"夜班还在继续。",choices:["去看看","问护士","坐下来"],progress:1,closure:1,consequences:1,trigger:"",effects:{goalFound:found,suspense:4,reason:"搜寻结果"}})}));
  const current=()=>s.game.catalog("a").find(g=>g.id==="room-bell")!;
  const play=(extra:Record<string,unknown>={})=>s.game.play("a",{story:"room-bell",action:"去找她",runId:current().runId,revision:current().revision,...extra},()=>{});
  await play();
  expect(current().goal?.discovered).toBe(true);
  found=0; await play({regenerate:1});
  expect(current().goal?.discovered).toBe(false);
  found=1; await play(); found=0; await play();
  expect(current().goal?.discovered).toBe(true);
  expect(current().ending).toBe("");
  await play({restart:true});
  expect(current().goal?.discovered).toBe(false);
});

test("第20轮仍未找到人时按未达标结算，不凭成熟度补发目标",async()=>{
  const s=setup();
  insertRun(s.db,"a","room-bell","last","old",JSON.stringify(Array.from({length:19},()=>({text:"听见动静",action:"询问",choices:[],rating:{values:{suspense:60}}}))),null);
  s.chat.mockResolvedValueOnce({content:JSON.stringify({text:"仍然没有找到她。",choices:[],progress:0,consequences:0,closure:0,trigger:"",effects:{suspense:0,goalFound:0,reason:"只有线索"}})});
  s.chat.mockResolvedValueOnce({content:JSON.stringify({text:"值班的人接下了寻找她的事。"})});
  const run=(await s.game.play("a",{story:"room-bell",runId:"last",revision:"old",action:"查看交班记录"},()=>{}))[0];
  expect(run.ending).toBe("达到 20 回合上限");
  expect(run.goal?.discovered).toBe(false);
  expect(JSON.parse(s.chat.mock.lastCall![0].messages[1].content).目标结果).toBe("条件尚未全部满足");
});

test("超过新上限的旧局在下次行动收尾，重写终章保留此前全部回合",async()=>{
  const s=setup(0);
  s.seed(25);
  const history=s.story().turns;
  await s.play();
  const ended=s.story();
  expect(ended.turns.slice(0,-1)).toEqual(history);
  expect(ended.ending).toBe("达到 20 回合上限");
  await expect(s.play()).rejects.toMatchObject({statusCode:409});
  await s.play({runId:ended.runId,regenerate:26});
  expect(s.story().turns).toHaveLength(26);
  expect(s.story().turns.slice(0,-1)).toEqual(history);
  expect(s.story().ending).toBe(ended.ending);
});

test("主动收尾使用当下选中的作者，重写终章沿用存档中的选择",async()=>{
  const s=setup();
  const grok=vi.fn(async()=>({content:JSON.stringify({text:"戏散了。",effects})}));
  s.providers.find(p=>p.id==="grok")!.client={chat:grok};
  await s.play();
  expect(s.story().provider).toBe("deepseek");
  await s.play({finish:true,provider:"grok"});
  await s.play({runId:s.story().runId,regenerate:2});
  expect(grok).toHaveBeenCalledTimes(2);
  expect(s.chat).toHaveBeenCalledTimes(1);
  expect(s.story().turns).toHaveLength(2);
  expect(s.story().turns[1]).toMatchObject({ending:"玩家主动收尾",provider:"grok",text:"戏散了。"});
});
