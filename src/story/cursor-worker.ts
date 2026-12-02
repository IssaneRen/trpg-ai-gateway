import { Agent, JsonlLocalAgentStore, type AgentOptions } from "@cursor/sdk";
import { join } from "node:path";
import type { ChatMessage } from "../types.js";

process.once("message",async({apiKey,model,messages,stream}:{stream?:boolean;apiKey:string;model:string;messages:ChatMessage[]})=>{
  try {
    const prompt=messages.map(m=>m.content).join("\n\n")+"\n只输出 JSON 正文，不加 Markdown 围栏。";
    const options:AgentOptions={
      apiKey, model:{id:model}, tools:[], disallowedTools:["mcp","task"],
      local:{cwd:process.cwd(),settingSources:[],store:new JsonlLocalAgentStore(join(process.cwd(),"state"))}
    };
    async function streamed(){
      const agent=await Agent.create(options);
      try {
        const run=await agent.send(prompt,{onDelta:({update})=>{
          if(update.type==="text-delta" && update.text)process.send!({delta:update.text});
        }});
        return await run.wait();
      } finally {await agent[Symbol.asyncDispose]();}
    }
    const result=stream ? await streamed() : await Agent.prompt(prompt,options);
    if(result.status!=="finished" || !result.result || result.result.length>32000) process.exit(1);
    process.send!(result.result.trim().replace(/^\x60\x60\x60(?:json)?\s*\n?([\s\S]*?)\s*\x60\x60\x60$/i,"$1"),()=>process.exit(0));
  } catch { process.exit(1); }
});
