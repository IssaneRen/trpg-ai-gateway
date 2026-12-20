// From a built gateway, pinned to in-memory saves. No model requests without an explicit flag.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { StoryGame } from "../dist/story/game.js";
import { stories } from "../dist/story/stories.js";
import { instruction } from "../dist/story/campaign.js";
import { storyProviders } from "../dist/story/providers.js";
import { loadRuntimeConfig } from "../dist/config.js";
import { createOpenAiCompatibleProvider } from "../dist/ai/openai-compatible.js";

const [mode,...ids]=process.argv.slice(2);
const live=mode==="--live";
assert(!mode || live, "不带参数可离线检查。要调用真实模型，请加 --live 并指定剧本编号或 all。");
assert(!live || ids.length && ids.every(id=>id==="all" || stories.some(s=>s.id===id && !s.campaign)), "请指定普通剧本，分幕剧本请用 eval-story-campaign.mjs");
const db=new DatabaseSync(":memory:");
try {
  const prompts=[];
  const offline=new StoryGame(db,[{id:"deepseek",model:"offline",label:"离线",client:{
    async chat({messages,effectKeys}) {
      prompts.push(messages);
      const effects=Object.fromEntries(effectKeys.map(key=>[key,0]));
      return {content:JSON.stringify({text:"离线检查",choices:["再看看","问一问","暂时等一等"],trigger:"",
        progress:0,consequences:0,closure:0,effects:{...effects,reason:"测试"}})};
    }
  }}],{});
  const owner="opening-evaluation", catalog=offline.catalog(owner);
  let responses=0,briefs=0;
  for(const story of catalog) {
    const source=stories.find(s=>s.id===story.id);
    assert.equal(story.opening,source.opening+(source.privateOpening?.text ?? ""));
    assert.deepEqual(story.choices,source.choices);
    assert.equal(new Set(story.choices).size,3);
    assert(story.choices.every(a=>a.trim() && a.length<=360 && !instruction(a)),story.id);
    for(const key of ["cast","direction","editions","original","campaign","privateOpening","openingResponses"])assert(!(key in story));
    for(const [i,r] of (source.openingResponses ?? []).entries()) {
      const events=[];
      const start=(reader,preview)=>offline.play(reader,
        {story:story.id,revision:story.revision,action:r.action,provider:story.provider},()=>{},undefined,preview);
      const games=await start("branch-"+story.id+"-"+i,e=>events.push(e));
      assert.equal(prompts.length,0);
      const result=games.find(s=>s.id===story.id);
      const [turn]=result.turns;
      assert.deepEqual(events,[{type:"reset"},{type:"delta",text:r.text}]);
      assert.equal(turn.edition,source.edition ?? 2);
      assert.equal(turn.text,r.text);
      assert.deepEqual(turn.choices,r.choices);
      assert.equal(turn.rating.reason,r.effects.reason);
      assert.equal(!!turn.discovered,r.effects.goalFound===1);
      assert(!result.ending && !("openingResponses" in result));
      responses++;
      for(const [action,note] of Object.entries(r.guidance ?? {})) {
        const reader="brief-"+briefs++;
        const first=(await start(reader)).find(s=>s.id===story.id);
        const next=await offline.play(reader,{story:story.id,revision:first.revision,runId:first.runId,action},()=>{});
        assert.equal(prompts.length,1);
        const messages=prompts.pop();
        assert(messages[0].content.includes(note));
        for(const key of ["cast","direction"])if(source[key])assert(!messages[0].content.includes(source[key]));
        assert(JSON.stringify(next).indexOf(note)===-1);
      }
    }
  }
  console.log(JSON.stringify({openings:catalog.length,choices:catalog.length*3,responses,followUps:responses*3,briefs,live}));
  if(live) {
    const ai=loadRuntimeConfig().ai;
    const authors=storyProviders(createOpenAiCompatibleProvider(ai),ai.model,process.env,ai);
    const game=new StoryGame(db,authors,process.env);
    for(const story of game.catalog(owner).filter(s=>!s.stage && (ids.includes("all") || ids.includes(s.id)))) {
      let action=story.choices[0];
      try {
        let current=story;
        if(stories.find(s=>s.id===story.id).openingResponses) {
          const first=await game.play(owner,{story:story.id,revision:story.revision,action,provider:story.provider},()=>{});
          current=first.find(s=>s.id===story.id);
          action=current.turns[0].choices[0];
        }
        const start=performance.now();
        const games=await game.play(owner,{story:story.id,revision:current.revision,runId:current.runId,action,provider:current.provider},()=>{});
        const result=games.find(s=>s.id===story.id);
        const turn=result.turns.at(-1);
        assert.equal(result.turns.length,current.turns.length+1);
        assert(turn.text && turn.choices.length===3 && !result.ending);
        assert(turn.choices.every(choice=>!instruction(choice)));
        console.log(JSON.stringify({id:story.id,round:result.turns.length,model:authors.find(p=>p.id===turn.provider).model,
          ms:Math.round(performance.now()-start),action,text:turn.text,choices:turn.choices}));
      }catch(e){
        console.log(JSON.stringify({id:story.id,failed:true,status:e.statusCode}));
        process.exitCode=1;
      }
    }
  }
} finally { db.close(); }
