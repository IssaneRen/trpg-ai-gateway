import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { reject } from "../auth/accounts.js";
import { validate } from "./studio.js";

type Entry = {label:string; cue:string; memo:string; music:string};
type Config = {tiers:Entry[]; scripts:{segments:{text:string;title:string}[]}[]};
type RecordRow = {revision:number; payload:string};
function entry(value:unknown):Entry {
  const row = value as Entry;
  if (!row || typeof row.label !== "string" || !row.label.trim() || row.label.length>32 ||
      typeof row.cue !== "string" || row.cue.length>160 ||
      typeof row.memo !== "string" || row.memo.length>800 ||
      typeof row.music !== "string" || row.music.length>3*1024*1024 ||
      (row.music !== "silent" && (!row.cue.trim() || !/^data:audio\/(wav|mpeg);base64,[A-Za-z0-9+/]+=*$/.test(row.music)))) {
    reject(400,"检查档位名、曲名和音频片段");
  }
  return {label:row.label,cue:row.cue,memo:row.memo,music:row.music};
}

// One private draft per account. No writes to video_defaults or shared video_configs.
export class MapMusic {
  constructor(private db: DatabaseSync, private root:string, private owner:string) {
    db.exec("CREATE TABLE IF NOT EXISTS video_map_music (owner TEXT PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL, updated_at TEXT NOT NULL)");
  }
  read():{revision:number; config:Config} {
    const row = this.db.prepare("SELECT revision,payload FROM video_map_music WHERE owner=?").get(this.owner) as RecordRow | undefined;
    const config = JSON.parse(row?.payload ?? readFileSync(join(this.root,"video-presets","lotm-map-music.json"),"utf8"));
    return {revision:row?.revision ?? 0,config};
  }
  save(input:unknown) {
    const body = input as {revision:number; changes:Record<string,unknown>};
    if (!body || !Number.isSafeInteger(body.revision) || !body.changes || typeof body.changes !== "object" ||
        Array.isArray(body.changes) || !Object.keys(body.changes).length) reject(400,"没有可保存的改动");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const {config,revision}=this.read();
      if (revision !== body.revision) reject(409,"其他设备已更新。请先导出当前修改，再刷新查看最新版");
      for (const [key,value] of Object.entries(body.changes)) {
        const i=Number(key);
        if (!Number.isInteger(i) || String(i)!==key || i<0 || i>=config.tiers.length) reject(400,"档位不存在");
        const edit=entry(value);
        Object.assign(config.tiers[i], edit);
        Object.assign(config.scripts[0].segments[i], {title:edit.label,text:edit.cue || "待配乐"});
      }
      validate(config);
      const data=JSON.stringify(config);
      if (Buffer.byteLength(data)>28*1024*1024) reject(413,"整份配置最多 28 MB");
      this.db.prepare("INSERT INTO video_map_music VALUES(?,?,?,?) ON CONFLICT(owner) DO UPDATE SET revision=excluded.revision,payload=excluded.payload,updated_at=excluded.updated_at")
        .run(this.owner,revision+1,data,new Date().toISOString());
      this.db.exec("COMMIT");
      return {revision:revision+1};
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
