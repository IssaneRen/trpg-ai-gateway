import { createHash } from "node:crypto";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { reject } from "../auth/accounts.js";

type Obj = Record<string, unknown>;
type Actor = { id: string; admin: boolean };
type Doc = { config: Obj; revision: number; primary: boolean };
function presets(root: string) {
  const dir = join(root,"video-presets");
  return existsSync(dir) || process.env.NODE_ENV === "production" ? dir : join(process.cwd(),"video-presets");
}
const effects = ["none","flash","shake","tear"];
const invalid = (): never => reject(400,"配置或脚本字段不合法");
function obj(v: unknown): Obj {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Obj : invalid();
}
function list(v: unknown, max: number, min = 1): unknown[] {
  return Array.isArray(v) && v.length >= min && v.length <= max ? v : invalid();
}
function str(v: unknown, max: number, required = false): string {
  return typeof v === "string" && v.length <= max && (!required || v.trim()) ? v : invalid();
}
function num(v: unknown, min: number, max: number): number {
  return typeof v === "number" && v >= min && v <= max ? v : invalid();
}
function id(v: unknown) {
  return /^[a-zA-Z0-9_-]{1,80}$/.test(str(v,80)) ? String(v) : invalid();
}
function picture(value: unknown) {
  const pic = obj(value);
  if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(str(pic.src,8388660))) invalid();
  if (pic.frames !== undefined && pic.frames !== 36) invalid();
}
function music(v: unknown, allowTier = false) {
  const value = str(v,16*1024*1024);
  if (!(allowTier && value === "tier") && !/^(audrey|klein|carter|san|a|b|c|d|synth|silent)$/.test(value)
    && !/^data:audio\/[\w.+-]+;base64,[A-Za-z0-9+/]+=*$/.test(value)) invalid();
}
// 与工作室的原配乐目录一致。服务端独立计算实际使用的节拍和锁版快照。
const originalBpm = new Map([["audrey",128],["klein",105],["carter",105],["san",92]]);
function playbackSettings(settings: Obj, script: Obj): Obj {
  if (settings.format !== "kline") {
    if (script.score !== undefined || script.scoreId !== undefined) invalid();
    return settings;
  }
  const original = id(script.scoreId ?? script.id);
  const bpm = originalBpm.get(original);
  if (script.scoreId !== undefined && (!bpm || script.scoreId === null)) invalid();
  if (script.score !== undefined) {
    const score = obj(script.score);
    music(score.music);
    return {...settings, music:score.music, bpm:num(score.bpm,30,300)};
  }
  return bpm ? {...settings, music:original, bpm} : settings;
}

export function validate(config: Obj) {
  id(config.id);
  str(config.name,120,true);
  const map = config.format === "map";
  if (!map && config.format !== "kline") invalid();
  num(config.bpm,30,300);
  music(config.music,map);
  str(config.header,200);
  str(config.footer,400);
  const thresholds = new Set<number>();
  for (const entry of list(config.tiers,40,map ? 1 : 0)) {
    const t = obj(entry);
    const min = num(t.min,-100000,100000);
    if (thresholds.has(min)) reject(400,"分值下限不能重复");
    thresholds.add(min);
    str(t.label,80,true);
    str(t.icon,40,true);
    if (!/^#[a-f\d]{6}$/i.test(str(t.color,7)) || !effects.includes(str(t.effect,10))) invalid();
    music(t.music);
  }
  const ids = new Set<string>();
  for (const item of list(config.scripts,100)) {
    const s = obj(item);
    const key = id(s.id);
    if (ids.has(key)) invalid();
    ids.add(key);
    str(s.name,160,true);
    if (s.aspect !== undefined && (map || !["classic","3:4","9:16","1:1","16:9","4:3"].includes(str(s.aspect,10)))) invalid();
    if (s.category !== undefined) {
      if (map) invalid();
      str(s.category,24,true);
    }
    num(s.opening,0,1e15);
    if (!["1921","1925","custom"].includes(str(s.geo,10))) invalid();
    if (s.background && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(str(s.background,8*1024*1024))) invalid();
    let beats = 0;
    for (const card of ["intro","outro"]) {
      beats += num(s[card+"Beats"] ?? 0,0,128);
      str(s[card+"Text"] ?? "",4000);
    }
    if (s.hook !== undefined) {
      if (map || !s.introBeats) invalid();
      for (const pic of list(s.hook,3)) picture(pic);
    }
    for (const row of list(s.segments,500)) {
      const e = obj(row);
      str(e.title,200,true);
      str(e.text,8000);
      str(e.source,4000);
      num(e.value,-1e15,1e15);
      const span = num(e.beats,0.125,128);
      beats += span;
      if (e.live !== undefined) {
        if (map) invalid();
        const live = obj(e.live);
        picture(live);
        beats += num(live.beats,1,32);
        if (live.caption !== undefined) str(live.caption,30);
        if (live.leadBeats !== undefined) num(live.leadBeats,0,span);
        if (live.music !== undefined && !/^data:audio\/[\w.+-]+;base64,[A-Za-z0-9+/]+=*$/.test(str(live.music,16777300))) invalid();
      }
      if (!effects.includes(str(e.effect,10))) invalid();
      num(e.x,0,1000);
      num(e.y,0,1000);
      for (const shape of list(e.shapes,150,0)) str(shape,100);
      if (e.polygon !== undefined) for (const point of list(e.polygon,2048,0)) {
        for (const coord of list(point,2,2)) num(coord,0,1000);
      }
    }
    const active = playbackSettings(config,s);
    const bpm = num(s.lock ? obj(obj(s.lock).settings).bpm : active.bpm,30,300);
    if (beats * 60 / bpm > 600) reject(400,"单个视频最长 10 分钟");
  }
}

export async function audioFile(root: string, name: string) {
  if (!/^(audrey|klein|carter|san|a|b|c|d)\.mp3$/.test(name)) reject(404,"曲目不存在");
  return readFile(join(presets(root),name)).catch(()=>reject(404,"曲目不存在"));
}

export class VideoStudio {
  private defaults: Doc[];
  constructor(private db: DatabaseSync, root: string) {
    this.defaults = JSON.parse(readFileSync(join(presets(root),"defaults.json"),"utf8"))
      .map((config: Obj) => ({config,revision:0,primary:true}));
    db.exec(`CREATE TABLE IF NOT EXISTS video_configs (
      id TEXT PRIMARY KEY, format TEXT NOT NULL, revision INTEGER NOT NULL,
      payload TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS video_defaults (format TEXT PRIMARY KEY, id TEXT NOT NULL)`);
  }
  read() {
    const docs = new Map(this.defaults.map(d=>[d.config.id,d]));
    const primary = new Map(this.defaults.map(d=>[d.config.format,d.config.id]));
    for (const row of this.db.prepare("SELECT * FROM video_defaults").all()) primary.set(row.format,row.id);
    for (const row of this.db.prepare("SELECT * FROM video_configs").all()) {
      docs.set(row.id,{config:JSON.parse(String(row.payload)),revision:Number(row.revision),primary:false});
    }
    return [...docs.values()].map(d=>({...d,primary:primary.get(d.config.format)===d.config.id}));
  }
  save(actor: Actor, input: unknown) {
    if (!actor.admin) reject(403,"仅 KP 可发布");
    const body = obj(input);
    const config = obj(body.config);
    validate(config);
    const key = id(config.id);
    const format = str(config.format,10);
    const { scripts, ...defaults } = config;
    const rows = (scripts as unknown[]).map(obj);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const old = this.read().find(d=>d.config.id===key);
      const revision = old?.revision ?? 0;
      if (body.revision !== revision || (old && old.config.format !== format))
        reject(409,"内置版本已变更，请先导出草稿再重新载入");
      const previous = (old?.config.scripts as Obj[] | undefined) ?? [];
      for (const s of previous) {
        if (s.lock && !isDeepStrictEqual(s,rows.find(r=>r.id===s.id)))
          reject(409,"不能修改或移除已锁版的脚本，请复制后修改");
      }
      for (const s of rows) {
        if ("lock" in s && !previous.some(r=>r.id===s.id && r.lock)) reject(400,"不能导入锁版状态");
      }
      if (body.lock !== undefined) {
        const lock = obj(body.lock);
        const s = rows.find(r=>r.id===lock.scriptId);
        if (!s || s.lock) reject(409,"脚本不存在或已锁版");
        const settings = playbackSettings(defaults,s);
        const digest = createHash("sha256").update(JSON.stringify({settings,script:s})).digest("hex");
        if (lock.digest !== digest || !/^[a-f0-9]{64}$/.test(str(lock.videoHash,64)))
          reject(409,"脚本或配置已更改，请重新生成视频");
        s.lock = {settings,digest,videoHash:lock.videoHash,by:actor.id,at:new Date().toISOString()};
      }
      const serialized = JSON.stringify(config);
      if (Buffer.byteLength(serialized)>28*1024*1024) reject(413,"配置含锁版快照最多 28 MB");
      this.db.prepare(`INSERT INTO video_configs VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload,
        updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
        .run(key,format,revision+1,serialized,actor.id,new Date().toISOString());
      if (body.primary === true) this.db.prepare("INSERT OR REPLACE INTO video_defaults VALUES(?,?)").run(format,key);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.read();
  }
}
