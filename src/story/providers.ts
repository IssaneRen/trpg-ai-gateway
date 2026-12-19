import { ProxyAgent, type Dispatcher } from "undici";
import type { AiProvider } from "../types.js";

import { streamCompletion } from "../ai/stream.js";
import { effectsSchema } from "./ratings.js";
import { cursorClient } from "./cursor.js";
import { createOpenAiCompatibleProvider, type OpenAiCompatibleProviderConfig } from "../ai/openai-compatible.js";

export type ModelOption = { id: string; label: string; model: string; client?: AiProvider; prepare?:()=>void };

// Both optional providers support the Responses API. The browser only sees the public catalog.
function responsesClient(url: string, model: string, key: string, dispatcher?: Dispatcher): AiProvider {
  return { async chat({messages,signal,onTextDelta,effectKeys=[]}) {
    const options: RequestInit & {dispatcher?: Dispatcher} = {
      dispatcher,
      method: "POST", signal,
      headers: {authorization: "Bearer " + key, "content-type": "application/json"},
      body: JSON.stringify({model, ...(onTextDelta ? {stream:true} : {}), store:false, input:messages, text:{format:{type:"json_schema",
        name:"story_turn", strict:true, schema:{
          type:"object", additionalProperties:false, required:["text","choices","progress","consequences","closure","trigger","effects"],
          properties:{text:{type:"string"},effects:effectsSchema(effectKeys), choices:{type:"array",items:{type:"string"}},
            progress:{type:"integer"}, consequences:{type:"integer"}, closure:{type:"integer"}, trigger:{type:"string"}}
        }
      }}})
    };
    const response = await fetch(url, options);
    if (!response.ok) throw new Error("提供商请求失败");
    if(onTextDelta)return streamCompletion(response,"responses",onTextDelta);
    const data = await response.json() as {status:string;output?:{type:string;content?:{type:string;text?:string}[]}[]};
    if (data.status !== "completed") throw new Error("生成未完成");
    const content = data.output?.filter(item=>item.type==="message")
      .flatMap(item=>item.content ?? []).filter(item=>item.type==="output_text").map(item=>item.text).join("");
    if (!content) throw new Error("提供商未返回正文");
    return {content};
  }};
}

export function storyProviders(deepseek: AiProvider, model: string, env = process.env, dsConfig?: OpenAiCompatibleProviderConfig): ModelOption[] {
  const optional = (id:string, label:string, model:string, url:string, key?:string, dispatcher?:Dispatcher): ModelOption =>
    ({id,label,model,client:key?.trim() ? responsesClient(url,model,key.trim(),dispatcher) : undefined});
  const cursorModels = [...new Set((env.STORY_CURSOR_MODELS || "").split(",").map(id=>id.trim()).filter(Boolean))];
  const cursorKey = env.CURSOR_API_KEY?.trim();
  const backup = env.STORY_DEEPSEEK_BACKUP_MODEL?.trim();
  const proxyUrl = env.STORY_OPENAI_PROXY_URL?.trim();
  const openAiProxy = proxyUrl && env.OPENAI_API_KEY?.trim() ? new ProxyAgent(proxyUrl) : undefined;
  const authors: ModelOption[] = [
    {id:"deepseek",label:"DeepSeek",model,client:deepseek},
    ...(dsConfig && backup && backup!==model ? [{
      id:"deepseek-backup",label:"DeepSeek · "+backup,model:backup,client:createOpenAiCompatibleProvider({...dsConfig,model:backup})
    }] : []),
    ...(cursorModels.length ? cursorModels.map((id,index)=>{
      const client=cursorKey ? cursorClient(cursorKey,id) : undefined;
      return {
        id:index ? "cursor/"+id : "cursor",label:"Cursor · "+id,model:id,client,prepare:client?.prepare
      };
    }) : [{id:"cursor",label:"Cursor",model:""}]),
    optional("grok","Grok",env.STORY_GROK_MODEL || "grok-4.7","https://api.x.ai/v1/responses",env.XAI_API_KEY),
    optional("codex","OpenAI Codex",env.STORY_CODEX_MODEL || "gpt-6.2-sol","https://api.openai.com/v1/responses",env.OPENAI_API_KEY,openAiProxy)
  ];
  // Older installations can run the gateway without importing the Pi runtime.
  const [major,minor] = process.versions.node.split(".").map(Number);
  if (env.STORY_PI === "0" || major < 22 || (major === 22 && minor < 19)) return authors;
  for (const author of authors) {
    const {client,id,model} = author;
    if (client) author.client = {async chat(request) {
      if (!request.jsonResponse) return client.chat(request);
      const {runStoryTurn} = await import("./pi.js");
      return runStoryTurn(client,id,model,request);
    }};
  }
  return authors;
}
export type StoryProviders = ReturnType<typeof storyProviders>;
