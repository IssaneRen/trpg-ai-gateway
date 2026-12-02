// Run with the gateway environment loaded and its accounts.sqlite path as the argument.
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { createOpenAiCompatibleProvider } from "../dist/ai/openai-compatible.js";
import { addPoints } from "../dist/story/game.js";
import { dimensionLabels, dimensionsFor, valuesFor, validRules, applyRating, replyEffects, ratingPrompt } from "../dist/story/ratings.js";
import { stories } from "../dist/story/stories.js";
import { existsSync } from "node:fs";

const filename=process.argv[2];
if(!filename || !existsSync(filename)) throw Error("请提供现有账号库路径");
const db=new DatabaseSync(filename);
db.exec("PRAGMA busy_timeout=5000");
const apiKey=process.env[process.env.AI_API_KEY_ENV || "DEEPSEEK_API_KEY"];
if(!apiKey) throw Error("未配置网关密钥");
const client=createOpenAiCompatibleProvider({apiKey,model:process.env.AI_MODEL,baseUrl:process.env.AI_BASE_URL});
let updated=0;
try {
  db.exec("CREATE TABLE IF NOT EXISTS story_rating_dimensions(story TEXT PRIMARY KEY,dimensions TEXT NOT NULL)");
  const hasRules=db.prepare("SELECT 1 FROM sqlite_master WHERE name='story_rating_rules'").get();
  for(const table of (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='story_runs'").get() ? ["story_runs"] : ["story_games","story_archives"])) {
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
    for(const row of db.prepare("SELECT * FROM "+table+" WHERE EXISTS (SELECT 1 FROM json_each(turns) WHERE json_type(value,'$.rating') IS NULL)").all()) {
      const turns=JSON.parse(row.turns), story=stories.find(s=>s.id===row.story);
      const dimensions=dimensionsFor(db,row.story);
      const rowRules=hasRules && db.prepare("SELECT stepLimit,softAt FROM story_rating_rules WHERE story=?").get(row.story);
      const rules=validRules(rowRules?.stepLimit,rowRules?.softAt);
      let values=valuesFor(dimensions),score={progress:0,consequences:0,closure:0},count=0;
      for(const [i,turn] of turns.entries()) {
        if(!turn.rating) {
          const messages=[{role:"system",content:"你是中文文游复盘裁判。根据本轮已写下的行动与正文判分，历史只是背景。"+ratingPrompt(dimensions)+" 同时给出本轮剧情推进progress、后果consequences、伏笔回收closure各0至3整数。严格返回JSON对象，含effects及这三个字段。"},
            {role:"user",content:JSON.stringify({剧本:story.title,开场:story.opening,状态名称:dimensionLabels(dimensions),当前状态:values,前情:turns.slice(0,i).map(t=>[t.action,t.text]),行动:turn.action,结果:turn.text})}];
          let lastError;
          for(let attempt=0;attempt<2;attempt++) {
            try {
              const response=await client.chat({messages,signal:AbortSignal.timeout(50000),jsonResponse:true,privateContent:true});
              const data=JSON.parse(response.content);
              const rating={...applyRating(values,replyEffects(data),true,rules),labels:dimensionLabels(dimensions)};
              turn.score ??=addPoints(score,data);
              turn.rating=rating;
              break;
            } catch(e) {lastError=e;}
          }
          if(!turn.rating) throw Error("补评失败，原存档未修改："+lastError?.name);
          count++;
        }
        values=valuesFor(dimensions,turn.rating.values); score=turn.score ?? score;
      }
      const revision=table==="story_archives" ? row.revision : randomUUID();
      const result=db.prepare("UPDATE "+table+" SET turns=?,revision=? WHERE owner=? AND story=? AND revision=? AND turns=?")
        .run(JSON.stringify(turns),revision,row.owner,row.story,row.revision,row.turns);
      if(!result.changes) throw Error("存档正在更新，请重新运行补评");
      updated+=count;
    }
  }
  console.log("已补评回合数",updated);
} finally {db.close();}
