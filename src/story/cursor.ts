import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiProvider, ProviderChatRequest } from "../types.js";

export function cursorClient(apiKey:string, model:string) {
  let spare:ReturnType<typeof start> | undefined;
  function start() {
    const cwd=mkdtempSync(join(tmpdir(),"story-cursor-"));
    const clean=()=>void rm(cwd,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
    let worker:ChildProcess;
    try {
      worker=fork(new URL("./cursor-worker.js",import.meta.url),[],{
        cwd,execArgv:[],env:{PATH:process.env.PATH},stdio:["ignore","ignore","ignore","ipc"]
      });
    } catch(error){clean();throw error;}
    const stop=()=>{worker.kill("SIGKILL");};
    const expiry=setTimeout(()=>{
      if(spare?.worker===worker)spare=undefined;
      stop();
    },90_000);
    let onDelta:ProviderChatRequest["onTextDelta"];
    let reply:string | undefined;
    const result=new Promise<string>((resolve,reject)=>{
      worker.on("message",value=>{
        if(typeof value==="string")reply=value;
        else if(value && typeof value==="object" && "delta" in value && typeof value.delta==="string"){
          try {onDelta?.(value.delta);}catch(error){reject(error);stop();}
        }
      });
      worker.once("error",reject);
      worker.once("close",code=>{
        clearTimeout(expiry);
        if(spare?.worker===worker)spare=undefined;
        clean();
        if(code===0 && reply)resolve(reply);
        else reject(Error("Cursor 未返回正文"));
      });
      worker.send({apiKey,model},error=>{if(error){reject(error);stop();}});
    });
    // An unused prewarmed agent can expire before anyone submits an action.
    void result.catch(()=>{});
    return {worker,async submit({messages,signal,onTextDelta}:ProviderChatRequest){
      clearTimeout(expiry);
      onDelta=onTextDelta;
      signal?.addEventListener("abort",stop,{once:true});
      try {
        signal?.throwIfAborted();
        worker.send({messages},error=>{if(error)stop();});
        return {content:await result};
      } finally {signal?.removeEventListener("abort",stop);stop();}
    }};
  }
  return {
    prepare(){
      if(model==="grok-4.7" && !spare){
        try {spare=start();}catch { /* A submitted action can retry cold. */ }
      }
    },
    async chat(request:ProviderChatRequest) {
      request.signal?.throwIfAborted();
      const session=spare ?? start();
      spare=undefined;
      return session.submit(request);
    }
  } satisfies AiProvider & {prepare():void};
}
