import {DatabaseSync} from "node:sqlite";
import {expect,test,vi} from "vitest";
import {StoryGame} from "./game.js";
import {storyProviders} from "./providers.js";

function setup(points=1, trigger="") {
  const db=new DatabaseSync(":memory:");
  const output={text:"交接完成。",choices:["继续"],progress:points,consequences:points,closure:points,trigger};
  const chat=vi.fn(async()=>({content:JSON.stringify(output)}));
  const providers=storyProviders({chat},"ds",{});
  const game=new StoryGame(db,providers);
  const story=()=>game.catalog("a")[0];
  const play=(fields:Record<string,unknown>={})=>game.play("a",{story:story().id,revision:story().revision,action:"继续",...fields},()=>{});
  function seed(n:number) {
    db.prepare("INSERT INTO story_games VALUES(?,?,?,?)").run("a",story().id,"old",JSON.stringify(Array.from({length:n},()=>({action:"旧行动",text:"旧章节",choices:[]}))));
  }
  return {db,game,chat,story,play,seed,providers};
}

test("旧版六回合结局可续玩，可以主动收尾和重开，其他账号不可读",async()=>{
  const s=setup();
  s.seed(6);
  await s.play();
  expect(s.story().turns).toHaveLength(7);
  expect(s.story().turns[5].text).toBe("旧章节");
  expect(s.story().ending).toBe("");
  await s.play({finish:true});
  expect(s.story().ending).toBe("玩家主动收尾");
  expect(s.game.catalog("b")[0].turns).toEqual([]);
  await expect(s.play()).rejects.toMatchObject({statusCode:409});
  await s.play({restart:true});expect(s.story().turns).toEqual([]);
});
test.each([[3,30],[0,50]])("每项增量 %i 时正常结局出现在第 %i 回合",async(points,last)=>{
  const s=setup(points);
  for(let n=1;n<=last;n++){
    await s.play();
    expect(Boolean(s.story().ending)).toBe(n===last);
  }
  expect(s.story().turns.at(-1)?.choices).toEqual([]);
});
test("雷点触发可提前结束，切换模型后仍由 DS 写结局",async()=>{
  const s=setup();
  const grok=vi.fn(async()=>({content:JSON.stringify({text:"已完成交接",choices:[],trigger:"双方终止联系并交接完毕",progress:2,consequences:3,closure:3})}));
  s.providers.find(p=>p.id==="grok")!.client={chat:grok};
  await s.play({provider:"grok"});
  expect(grok).toHaveBeenCalledTimes(1);expect(s.chat).toHaveBeenCalledTimes(1);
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
  s.chat.mockResolvedValueOnce({content:JSON.stringify({text:"结束联系",choices:[],trigger:"结束联系",progress:1,consequences:3,closure:3})}).mockRejectedValueOnce(Error("offline"));
  await expect(s.play()).rejects.toMatchObject({statusCode:502});
  expect(s.story().revision).toBe("");
});
test.each([["grok","api.x.ai"],["codex","api.openai.com"]])("通过 %s Responses 协议读取正文",async(id,host)=>{
  const fetchMock=vi.spyOn(globalThis,"fetch").mockResolvedValue(new Response(JSON.stringify({status:"completed",output:[{type:"reasoning"},{type:"message",content:[{type:"output_text",text:"{}"}]}]})));
  try {
    const list=storyProviders({chat:vi.fn()},"ds",{XAI_API_KEY:"test-xai",OPENAI_API_KEY:"test-openai"});
    const s=new StoryGame(new DatabaseSync(":memory:"),list);
    expect(JSON.stringify(s.options())).not.toContain("test-");
    const response=await list.find(p=>p.id===id)!.client!.chat({messages:[{role:"user",content:"test"}]});
    expect(response.content).toBe("{}");
    const [url,init]=fetchMock.mock.calls[0];expect(new URL(String(url)).host).toBe(host);
    expect(JSON.parse(String(init?.body))).toMatchObject({store:false,text:{format:{type:"json_schema",strict:true}}});
  } finally {fetchMock.mockRestore();}
});
test("并发行动只提交一次；跨提供商失败不会悄悄换模型",async()=>{
  const s=setup();
  let finish!: (reply:{content:string})=>void;
  s.chat.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}));
  const first=s.play();
  await expect(s.play()).rejects.toMatchObject({statusCode:409});
  finish({content:JSON.stringify({text:"进站",choices:["继续"],progress:1,consequences:0,closure:0,trigger:""})});
  await first;
  s.providers.find(p=>p.id==="grok")!.client={chat:async()=>{throw Error("不可用")}};
  await expect(s.play({provider:"grok"})).rejects.toMatchObject({statusCode:502});
  expect(s.chat).toHaveBeenCalledTimes(1);
  expect(s.story().turns).toHaveLength(1);
});
