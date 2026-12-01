import {mkdtempSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import type {IncomingMessage} from "node:http";
import {expect,test} from "vitest";
import {AuditLog,auditIp,auditedProvider,auditScope} from "./audit.js";

test("导入历史、服务端快照翻页、会话明细及重开隔离",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"audit-"));
  const stamp="2026-12-01T01:02:03.456Z";
  writeFileSync(join(dir,"events.jsonl"),Array.from({length:24},(_,i)=>JSON.stringify({
    eventId:"evt_"+i,eventName:"page_view",eventTime:stamp,pagePath:"/apps/?secret=redacted",playerId:"a"
  })).join("\n"));
  const log=new AuditLog(dir);
  const page=(params="")=>log.page(new URLSearchParams(params));
  const first=page();
  expect(first.pages).toBe(2); expect(first.rows).toHaveLength(20);
  expect(first.rows[0]).toMatchObject({legacy:1,label:"/apps/",at:stamp});
  const record=(owner:string)=>{
    const id=log.start("story","文游","提交行动",stamp,"2001:db8::1");
    log.identify(id,owner);
    log.attachStory(id,owner,"stall","摆摊","提交行动");log.end(id,200);
    return id;
  };
  const id=record("a");
  for(let i=0;i<23;i++)record("a");
  const group=page("kind=ai").rows[0];
  const key=String((group as Record<string,unknown>).session);
  expect(group).toMatchObject({operations:24,account:"a",ip:"2001:db8::1"});
  const client=auditedProvider({chat:async()=>({content:"private story"})},"deepseek","model");
  await auditScope.run({log,id},()=>client.chat({messages:[]}));
  const second=page("session="+key+"&page=2");
  expect(second.rows).toHaveLength(4);
  expect(second.rows.at(-1)?.calls).toMatchObject([{provider:"deepseek",result:"已返回"}]);
  expect(JSON.stringify(second)).not.toContain("private story");
  record("b");log.newRun("a","stall");record("a");
  expect(page("kind=ai").count).toBe(3);
  const frozen=page("page=2&snapshot="+first.snapshot);
  expect(frozen.count).toBe(24);expect(frozen.rows).toHaveLength(4);
  log.db.close();
  const reopened=new AuditLog(dir);expect(reopened.page(new URLSearchParams()).count).toBe(27);reopened.db.close();
});

test("只从回环代理接受 X-Real-IP，忽略由请求方提供的转发链",()=>{
  const ip=(peer:string,real:string)=>auditIp({socket:{remoteAddress:peer},headers:{"x-real-ip":real,"x-forwarded-for":"203.0.113.100"}} as unknown as IncomingMessage);
  expect(ip("198.51.100.1","203.0.113.1")).toBe("198.51.100.1");
  expect(ip("127.0.0.1","203.0.113.1")).toBe("203.0.113.1");
  expect(ip("127.0.0.1","invalid")).toBe("127.0.0.1");
});
