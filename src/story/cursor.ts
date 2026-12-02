import { fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiProvider } from "../types.js";

export function cursorClient(apiKey:string, model:string):AiProvider {
  return {async chat({messages,signal}) {
    signal?.throwIfAborted();
    const cwd=await mkdtemp(join(tmpdir(),"story-cursor-"));
    try {
      const content=await new Promise<string>((resolve,reject)=>{
        const child=fork(new URL("./cursor-worker.js",import.meta.url),[],{
          cwd,execArgv:[],env:{PATH:process.env.PATH},signal,killSignal:"SIGKILL",
          stdio:["ignore","ignore","ignore","ipc"]
        });
        let reply:string | undefined;
        child.once("message",value=>{ if(typeof value==="string") reply=value; });
        child.once("error",reject);
        child.once("exit",code=>{
          if(code===0 && reply) resolve(reply);
          else reject(new Error("Cursor 未返回正文"));
        });
        child.send({apiKey,model,messages},error=>{if(error) reject(error);});
      });
      return {content};
    } finally { await rm(cwd,{recursive:true,force:true,maxRetries:3}); }
  }};
}
