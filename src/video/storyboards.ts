import type { DatabaseSync } from "node:sqlite";
import { reject } from "../auth/accounts.js";

type Obj = Record<string,unknown>;
const invalid = (): never => reject(400,"分镜格式错误，请检查稿名、帧范围和文字长度");
function fields(value: unknown, keys: string): Obj {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const allowed = keys.split(" ");
  const obj = value as Obj;
  if (Object.keys(obj).length !== allowed.length || !allowed.every(k=>Object.hasOwn(obj,k))) invalid();
  return obj;
}
function text(value: unknown, limit: number, required = false): string {
  return typeof value === "string" && value.length <= limit && (!required || value.trim())
    && !/data:\s*[^,]*;base64,/i.test(value) ? value : invalid();
}
function number(value: unknown, min: number, max: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : invalid();
}
function rows(value: unknown, min: number): unknown[] {
  return Array.isArray(value) && value.length >= min && value.length <= 2000 ? value : invalid();
}
export function validateStoryboard(value: unknown) {
  const doc = fields(value,"id name fps shots captions");
  const id = text(doc.id,80);
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) invalid();
  const name = text(doc.name,120,true);
  const fps = number(doc.fps,1,120);
  let frames = 0;
  for (const row of rows(doc.shots,1)) {
    const shot = fields(row,"start end title kind visual role notes edit image");
    number(shot.start,frames,frames);
    frames = number(shot.end,frames+1,86400*fps);
    text(shot.title,160,true);
    text(shot.kind,80);
    text(shot.role,160);
    for (const key of ["visual","notes","edit"]) text(shot[key],4000);
    const file = text(shot.image,255);
    if (file && (file !== file.trim() || /[\\/:*?"<>|\x00-\x1f]/.test(file) ||
        !/^.+\.(?:png|jpe?g|webp|avif|gif)$/i.test(file))) {
      reject(400,"图片只填文件名，不能使用路径、网址或内嵌数据");
    }
  }
  let previous = 0;
  for (const row of rows(doc.captions,0)) {
    const cue = fields(row,"start end summary text");
    previous = number(cue.start,previous,frames-1);
    number(cue.end,previous+1,frames);
    text(cue.summary,1000);
    text(cue.text,4000);
  }
  return {id,name};
}

// This table is never read by VideoStudio.read(), which serves every signed-in user.
export class Storyboards {
  constructor(private db: DatabaseSync) {
    db.exec("CREATE TABLE IF NOT EXISTS video_storyboards(id TEXT PRIMARY KEY,name TEXT NOT NULL,document TEXT NOT NULL,revision INTEGER NOT NULL,updated INTEGER NOT NULL)");
  }
  list() {
    return this.db.prepare("SELECT id,name,revision,updated FROM video_storyboards ORDER BY updated DESC,id").all();
  }
  read(id: string) {
    const row = this.db.prepare("SELECT document,revision,updated FROM video_storyboards WHERE id=?").get(id);
    if (!row) reject(404,"找不到分镜稿");
    return {document:JSON.parse(String(row.document)), revision:row.revision, updated:row.updated};
  }
  save(body: unknown) {
    const {document,revision} = fields(body,"document revision");
    const {id,name} = validateStoryboard(document);
    const version = number(revision,0,Number.MAX_SAFE_INTEGER-1);
    const data = JSON.stringify(document);
    if (Buffer.byteLength(data)>2*1024*1024) reject(413,"分镜稿过大");
    const updated = Date.now();
    const result = version === 0
      ? this.db.prepare("INSERT OR IGNORE INTO video_storyboards VALUES(?,?,?,1,?)").run(id,name,data,updated)
      : this.db.prepare("UPDATE video_storyboards SET name=?,document=?,revision=revision+1,updated=? WHERE id=? AND revision=?")
          .run(name,data,updated,id,version);
    if (!result.changes) reject(409,"云端版本已变更，请先导出当前 JSON，再重新载入云端稿件");
    return {id,name,revision:version+1,updated};
  }
}
