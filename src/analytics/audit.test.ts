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

test("按北京时间归日，跨日续玩每天只算一局，两次模型调用仍只算一个操作",async()=>{
  const log=new AuditLog(mkdtempSync(join(tmpdir(),"audit-days-")));
  try {
    for(const at of ["2026-12-01T15:59:59.999Z","2026-12-01T16:00:00.000Z","2026-12-01T16:00:01.000Z"]){
      const id=log.start("story","文游","提交行动",at,"127.0.0.1");
      log.attachStory(id,"amy","stall","书摊","提交行动");
      const client=auditedProvider({chat:async()=>({content:"ok"})},"deepseek","demo");
      if(at.endsWith("01.000Z")) await auditScope.run({log,id},async()=>{
        await client.chat({messages:[]});await client.chat({messages:[]});
      });
    }
    const end=new Date("2026-12-01T17:00:00Z");
    const days=log.daily(new URLSearchParams(),end).days;
    expect(days).toHaveLength(30);
    expect(days[0].day).toBe("2026-11-03");
    const previous=log.daily(new URLSearchParams("end=2026-11-02"),end).days;
    expect(previous.map(row=>row.day).at(-1)).toBe("2026-11-02");
    expect(previous[0].day).toBe("2026-10-04");
    expect(days.slice(-2)).toEqual([
      {day:"2026-12-01",operations:1,stories:1,calls:0},
      {day:"2026-12-02",operations:2,stories:1,calls:2}
    ]);
    expect(days[0]).toMatchObject({operations:0});
    expect(log.page(new URLSearchParams("day=2026-12-02&metric=stories")).rows[0]).toMatchObject({operations:2});
    expect(log.page(new URLSearchParams("day=2026-12-02&metric=calls")).rows[0]).toMatchObject({operations:1});
    expect(()=>log.page(new URLSearchParams("day=2026-02-30"))).toThrow();
  } finally {log.db.close();}
});
