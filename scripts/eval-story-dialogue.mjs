// Run from a built gateway with its normal provider configuration loaded.
// Only synthetic histories in a fresh in-memory database are used.
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const built = (file) => import(pathToFileURL(resolve("dist", file)));
const { StoryGame } = await built("story/game.js");
const { insertRun } = await built("story/runs.js");
const { loadRuntimeConfig } = await built("config.js");
const { createOpenAiCompatibleProvider } = await built("ai/openai-compatible.js");
const { storyProviders } = await built("story/providers.js");
const { ai } = loadRuntimeConfig();
const [providerId, selectedCase, mode] = process.argv.slice(2);
if (mode && (mode !== "--continue" || selectedCase !== "wedding")) throw Error("连续回合用法：模型编号 wedding --continue");
const author = storyProviders(createOpenAiCompatibleProvider(ai),ai.model,process.env,ai)
  .find(p => p.id === providerId && p.client);
if (!author) throw Error("请指定已启用的文游模型编号");
const cases = [
  {id:"wedding",story:"affair",history:[
    ["我问小满是不是还想试菜。","小满说：「菜我认，那天的事我不认。」阿岑把菜单搁下。"],
    ["我说今晚不用定菜。","小满说：「不定菜我认。你拿吃饭搪塞我，我不认。」服务员还在门口。"]
  ],action:"我请服务员先出去，问小满：你还愿意跟我回家吗？我等她回答。"},
  {id:"moving",story:"porter",history:[
    ["我把原单念给客户听。","客户说：「二十箱书我认，饭桌另收钱我不认。」老葛站在桌边。"]
  ],action:"我说桌子留楼下，招呼老葛先搬书。"},
  {id:"ferry",story:"ferry-clock",history:[],action:"我跟船长走回缆桩，只问他当时站哪儿、从这里看得到哪只钟。"},
  {id:"island",story:"letter",history:[],action:"我照原话写下那只碗，把笔停住，问阿婆第二句想写什么。"}
];
const batch = cases.filter(c => !selectedCase || c.id === selectedCase);
if (!batch.length) throw Error("用例不存在");
for (const c of batch) {
  const db = new DatabaseSync(":memory:");
  try {
    const game = new StoryGame(db,[author],{});
    const history = c.history.map(([action,text]) => ({action,text,choices:[]}));
    insertRun(db,"fixture",c.story,"fixture-run","fixture-revision",JSON.stringify(history),null);
    const actions = [c.action];
    if (mode) actions.push("我只给阿岑发消息：别说那晚我住你家的事。我收起手机，问小满想怎么走。","我亲口告诉小满：我那晚住在阿岑家。我等她回应。");
    let revision = "fixture-revision";
    for (const [index,action] of actions.entries()) {
      const result = await game.play("fixture",{story:c.story,runId:"fixture-run",revision,action,provider:author.id},()=>{});
      const run = result.find(s => s.id === c.story);
      const turn = run.turns.at(-1);
      console.log(JSON.stringify({case:c.id,step:index+1,model:author.model,action,text:turn.text,choices:turn.choices}));
      revision = run.revision;
    }
  } catch {
    process.exitCode=1;
    console.log(JSON.stringify({case:c.id,model:author.model,error:"未成功生成完整回合"}));
  } finally { db.close(); }
}
