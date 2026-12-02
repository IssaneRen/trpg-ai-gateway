import { Agent, JsonlLocalAgentStore, type AgentOptions } from "@cursor/sdk";
import { once } from "node:events";
import { join } from "node:path";
import type { ChatMessage } from "../types.js";

process.once("message",async({apiKey,model}:{apiKey:string;model:string})=>{
  try {
    // Register before creating the agent so a cold request can arrive during setup.
    const submission=once(process,"message");
    const options:AgentOptions={
      apiKey,
      model:model==="grok-4.7"
        ? {id:model,params:[{id:"context",value:"256k"},{id:"reasoning_effort",value:"low"},{id:"fast",value:"true"}]}
        : {id:model},
      tools:[],disallowedTools:["mcp","task"],
      local:{cwd:process.cwd(),settingSources:[],store:new JsonlLocalAgentStore(join(process.cwd(),"state"))}
    };
    const agent=await Agent.create(options);
    const [{messages}]=await submission as [{messages:ChatMessage[]}];
    const prompt=messages.map(m=>m.content).join("\n\n")+"\n只输出合法 JSON，不加 Markdown 围栏。正文中的对话使用「」引号。";
    const run=await agent.send(prompt,{onDelta:({update})=>{
      if(update.type==="text-delta" && update.text)process.send!({delta:update.text});
    }});
    const result=await run.wait();
    if(result.status!=="finished" || !result.result || result.result.length>32000) process.exit(1);
    const content=result.result.trim().replace(/^\x60\x60\x60(?:json)?\s*\n?([\s\S]*?)\s*\x60\x60\x60$/i,"$1");
    process.send!(content,()=>process.exit(0));
  } catch {process.exit(1);}
});
// The gateway owns the worker and its temporary workspace.
process.once("disconnect",()=>process.exit(0));
