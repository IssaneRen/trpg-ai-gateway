import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";
import { reject } from "../auth/accounts.js";
import type { AiProvider } from "../types.js";
import type { StoredAnalyticsEvent } from "./analytics-store.js";

export function auditIp(req:IncomingMessage) {
  const peer=req.socket.remoteAddress ?? "";
  const real=req.headers["x-real-ip"];
  // Both production Nginx routes overwrite X-Real-IP. Only accept it from our loopback proxy.
  if (["127.0.0.1","::1","::ffff:127.0.0.1"].includes(peer) && typeof real==="string" && isIP(real)) return real;
  return peer || null;
}

export class AuditLog {
  readonly db:DatabaseSync;
  constructor(dir:string) {
    mkdirSync(dir,{recursive:true,mode:0o700});
    const file=join(dir,"audit.sqlite");
    this.db=new DatabaseSync(file);
    chmodSync(file,0o600);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS records (
        id INTEGER PRIMARY KEY, session TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, action TEXT NOT NULL,
        at TEXT NOT NULL, ip TEXT, account TEXT, status INTEGER, legacy INTEGER DEFAULT 0, eventId TEXT UNIQUE);
      CREATE INDEX IF NOT EXISTS record_session ON records(session,id);
      CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY,record INTEGER NOT NULL,provider TEXT NOT NULL,model TEXT NOT NULL,at TEXT NOT NULL,result TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS record_calls ON calls(record,id);
      CREATE TABLE IF NOT EXISTS story_sessions (account TEXT,story TEXT,session TEXT NOT NULL,PRIMARY KEY(account,story));`);
    if (!this.db.prepare("PRAGMA user_version").get()?.user_version) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const path=join(dir,"events.jsonl");
        if(existsSync(path)) for(const line of readFileSync(path,"utf8").split("\n")) {
          if(line.trim()) this.analytics(JSON.parse(line),true);
        }
        this.db.exec("PRAGMA user_version=1; COMMIT");
      } catch(error) { this.db.exec("ROLLBACK"); this.db.close(); throw error; }
    }
  }
  analytics(e:StoredAnalyticsEvent,legacy=false) {
    // Do not copy URLs with query strings, referrers, request bodies or client-supplied identity properties.
    const page=e.pagePath?.split(/[?#]/)[0]?.slice(0,250) || "/";
    this.db.prepare("INSERT OR IGNORE INTO records(session,kind,label,action,at,ip,account,status,legacy,eventId) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(e.eventId,"web",page,e.eventName.slice(0,100),legacy ? e.eventTime : e.receivedAt,e.ip ?? null,e.playerId ?? null,202,+legacy,e.eventId);
  }
  start(kind:string,label:string,action:string,at:string,ip:string|null) {
    return Number(this.db.prepare("INSERT INTO records(session,kind,label,action,at,ip) VALUES(?,?,?,?,?,?)")
      .run(randomUUID(),kind,label,action,at,ip).lastInsertRowid);
  }
  identify(id:number,account:string) {
    this.db.prepare("UPDATE records SET account=? WHERE id=?").run(account,id);
  }
  attachStory(id:number,account:string,story:string,title:string,action:string) {
    this.db.prepare("INSERT OR IGNORE INTO story_sessions VALUES(?,?,?)").run(account,story,randomUUID());
    this.db.prepare("UPDATE records SET session=(SELECT session FROM story_sessions WHERE account=? AND story=?),label=?,action=? WHERE id=?")
      .run(account,story,title,action,id);
  }
  newRun(account:string,story:string) {
    this.db.prepare("DELETE FROM story_sessions WHERE account=? AND story=?").run(account,story);
  }
  end(id:number,status:number) {
    this.db.prepare("UPDATE records SET status=? WHERE id=?").run(status,id);
  }
  page(params:URLSearchParams) {
    const number=(key:string,fallback:number)=>{
      const raw=params.get(key); if(raw===null) return fallback;
      const value=Number(raw);
      if(!Number.isSafeInteger(value)||value<0||value>Number.MAX_SAFE_INTEGER/20) reject(400,"无效页码");
      return value;
    };
    const latest=Number(this.db.prepare("SELECT coalesce(max(id),0) AS n FROM records").get()!.n);
    const snapshot=Math.min(number("snapshot",latest),latest);
    const session=params.get("session");
    const ai=params.get("kind")==="ai";
    const filter=session ? "id<=? AND session=?" : ai ? "id<=? AND kind!='web'" : "id<=?";
    const args=session ? [snapshot,session] : [snapshot];
    const count=Number(this.db.prepare(`SELECT count(${session ? "*" : "DISTINCT session"}) AS n FROM records WHERE ${filter}`).get(...args)!.n);
    const pages=Math.max(1,Math.ceil(count/20));
    const page=Math.min(Math.max(1,number("page",1)),pages);
    const sql=session ? `SELECT * FROM records WHERE ${filter} ORDER BY id DESC LIMIT 20 OFFSET ?` :
      `SELECT r.*, g.operations FROM (SELECT max(id) AS last,count(*) AS operations FROM records WHERE ${filter}
        GROUP BY session ORDER BY last DESC LIMIT 20 OFFSET ?) g JOIN records r ON r.id=g.last ORDER BY g.last DESC`;
    const rows=this.db.prepare(sql).all(...args,(page-1)*20).map(({eventId,...r})=>({...r,calls:session ?
      this.db.prepare("SELECT provider,model,at,result FROM calls WHERE record=? ORDER BY id").all(r.id) : []}));
    return {snapshot,page,pages,count,rows};
  }
}

export const auditScope=new AsyncLocalStorage<{log:AuditLog;id:number}>();
export function auditedProvider(client:AiProvider,provider:string,model:string):AiProvider {
  return {async chat(request) {
    const ctx=auditScope.getStore();
    if(!ctx) return client.chat(request);
    const db=ctx.log.db;
    const id=db.prepare("INSERT INTO calls(record,provider,model,at,result) VALUES(?,?,?,?,?)")
      .run(ctx.id,provider,model,new Date().toISOString(),"已发起").lastInsertRowid;
    try {
      const reply=await client.chat(request);
      db.prepare("UPDATE calls SET result='已返回' WHERE id=?").run(id);
      return reply;
    } catch(error) {
      db.prepare("UPDATE calls SET result='失败' WHERE id=?").run(id);
      throw error;
    }
  }};
}
