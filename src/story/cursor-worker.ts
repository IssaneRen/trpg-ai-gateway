import { Agent, JsonlLocalAgentStore } from "@cursor/sdk";
import { join } from "node:path";
import type { ChatMessage } from "../types.js";

process.once("message",async({apiKey,model,messages}:{apiKey:string;model:string;messages:ChatMessage[]})=>{
  try {
    const result=await Agent.prompt(messages.map(m=>m.content).join("\n\n")+"\n只输出 JSON 正文，不加 Markdown 围栏。",{
      apiKey, model:{id:model}, tools:[], disallowedTools:["mcp","task"],
      local:{cwd:process.cwd(),settingSources:[],store:new JsonlLocalAgentStore(join(process.cwd(),"state"))}
    });
    if(result.status!=="finished" || !result.result || result.result.length>32000) process.exit(1);
    process.send!(result.result.trim().replace(/^\x60\x60\x60(?:json)?\s*\n?([\s\S]*?)\s*\x60\x60\x60$/i,"$1"),()=>process.exit(0));
  } catch { process.exit(1); }
});
