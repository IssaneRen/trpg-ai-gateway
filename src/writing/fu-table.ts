import { randomUUID } from "node:crypto";
import { imageSize } from "image-size";
import type { DatabaseSync } from "node:sqlite";
import {
  mergeUpdates,
  decodeUpdate,
  diffUpdate,
  Doc,
  applyUpdate,
  encodeStateAsUpdate,
} from "yjs";
import { reject } from "../auth/accounts.js";

const maxImageBytes = 1024 * 1024;
const maxLibraryBytes = 80 * maxImageBytes;

function imageType(bytes: Uint8Array) {
  if (!bytes.length || bytes.length > maxImageBytes) reject(413, "单张图片不能超过 1 MB，且不能为空");
  const types = new Map([["png", "image/png"], ["jpg", "image/jpeg"], ["webp", "image/webp"], ["gif", "image/gif"]]);
  try {
    const { type, width, height } = imageSize(bytes);
    const mime = types.get(type || "");
    if (mime && width && height && width * height <= 64_000_000) return mime;
  } catch { /* Invalid or incomplete header. */ }
  reject(400, "请上传有效的 PNG、JPEG、WebP 或 GIF 图片（最多 6400 万像素）");
}

function atlasAssets(snapshot: Uint8Array) {
  const doc = new Doc();
  try {
    applyUpdate(doc, snapshot);
    const ids = new Set<string>();
    for (const layer of doc.getMap<{asset: string}>("atlasLayers").values()) {
      if (typeof layer?.asset !== "string") reject(400, "地图图层格式错误");
      ids.add(layer.asset);
    }
    return ids;
  } finally {
    doc.destroy();
  }
}

export class FuTables {
  readonly maxImageBytes = maxImageBytes;
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS fu_tables(owner TEXT PRIMARY KEY, rev INTEGER NOT NULL DEFAULT 0, snapshot BLOB, title TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS fu_archives(owner TEXT NOT NULL, episode INTEGER NOT NULL, name TEXT NOT NULL,
        createdAt TEXT NOT NULL, version INTEGER NOT NULL, snapshot BLOB NOT NULL, PRIMARY KEY(owner, episode));
      CREATE TABLE IF NOT EXISTS fu_assets(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, uploader TEXT NOT NULL, name TEXT NOT NULL,
        mime TEXT NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL);
      CREATE INDEX IF NOT EXISTS fu_assets_usage ON fu_assets(owner,uploader);
      CREATE TABLE IF NOT EXISTS fu_members(owner TEXT NOT NULL, member TEXT NOT NULL, PRIMARY KEY(owner, member));`);
    if (!db.prepare("SELECT name FROM pragma_table_info('fu_tables') WHERE name='title'").get())
      db.exec("ALTER TABLE fu_tables ADD COLUMN title TEXT NOT NULL DEFAULT ''");
  }

  list(user: string) {
    return this.db
      .prepare(
        `SELECT t.owner, t.title, a.nickname FROM fu_tables t JOIN accounts a ON a.id=t.owner AND a.deleted=0
      WHERE t.owner=? OR EXISTS(SELECT 1 FROM fu_members m WHERE m.owner=t.owner AND m.member=?) ORDER BY a.nickname`,
      )
      .all(user, user);
  }

  create(user: string) {
    this.db
      .prepare("INSERT OR IGNORE INTO fu_tables(owner) VALUES(?)")
      .run(user);
  }

  check(owner: string, user: string) {
    const row = this.db
      .prepare(
        `SELECT rev FROM fu_tables JOIN accounts ON accounts.id=owner AND accounts.deleted=0 WHERE owner=?
      AND (owner=? OR EXISTS (SELECT 1 FROM fu_members WHERE owner=? AND member=?))`,
      )
      .get(owner, user, owner, user);
    if (!row) reject(403, "没有这张共写桌的权限");
    return Number(row.rev);
  }

  members(owner: string) {
    return this.db
      .prepare("SELECT member FROM fu_members WHERE owner=? ORDER BY member")
      .all(owner)
      .map((row) => row.member);
  }

  setMembers(owner: string, ids: unknown) {
    if (
      !Array.isArray(ids) ||
      ids.length > 12 ||
      ids.some(
        (id) => typeof id !== "string" || !/^[a-z0-9._-]{1,64}$/.test(id),
      )
    )
      reject(400, "请填写有效账号 ID");
    for (const id of ids) {
      if (
        !this.db
          .prepare("SELECT 1 FROM accounts WHERE id=? AND deleted=0")
          .get(id)
      )
        reject(400, "有账号不存在，请核对 ID");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM fu_members WHERE owner=?").run(owner);
      for (const id of new Set(ids))
        if (id !== owner)
          this.db.prepare("INSERT INTO fu_members VALUES(?,?)").run(owner, id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  snapshot(owner: string) {
    return this.db
      .prepare("SELECT snapshot FROM fu_tables WHERE owner=?")
      .get(owner)?.snapshot as Uint8Array | null;
  }

  changes(owner: string, vector: string | null) {
    let bytes = this.snapshot(owner);
    if (bytes && vector) {
      if (vector.length > 4096) reject(400, "状态向量过长");
      try {
        bytes = diffUpdate(bytes, Buffer.from(vector, "base64"));
      } catch {
        reject(400, "状态向量无效");
      }
    }
    return Buffer.from(bytes || []).toString("base64");
  }

  assets(owner: string, user: string) {
    this.check(owner, user);
    const items = this.db.prepare("SELECT id,uploader,name,size FROM fu_assets WHERE owner=? ORDER BY rowid DESC").all(owner);
    const used = items.reduce((sum, item) => sum + (item.uploader === user ? Number(item.size) : 0), 0);
    return { items, used, limit: maxLibraryBytes };
  }

  asset(owner: string, user: string, id: string) {
    this.check(owner, user);
    const row = this.db.prepare("SELECT mime,data FROM fu_assets WHERE owner=? AND id=?").get(owner, id);
    if (!row) reject(404, "素材不存在");
    return { mime: String(row.mime), data: row.data as Uint8Array };
  }

  uploadAsset(owner: string, user: string, name: string, bytes: Uint8Array) {
    const mime = imageType(bytes);
    const id = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.check(owner, user);
      const usage = this.db.prepare("SELECT COALESCE(SUM(size),0) AS used FROM fu_assets WHERE owner=? AND uploader=?").get(owner, user)!;
      if (Number(usage.used) + bytes.length > maxLibraryBytes) reject(413, "你在本桌的素材不能超过 80 MB");
      this.db.prepare("INSERT INTO fu_assets(id,owner,uploader,name,mime,size,data) VALUES(?,?,?,?,?,?,?)")
        .run(id, owner, user, name.trim().slice(0, 160) || "未命名图片", mime, bytes.length, bytes);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { id };
  }

  removeAsset(owner: string, user: string, id: string) {
    this.check(owner, user);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Inspect the live Yjs map, since old updates can still contain removed IDs.
      const candidates = this.db.prepare(`SELECT snapshot FROM fu_tables WHERE owner=? AND instr(snapshot,?)>0
        UNION ALL SELECT snapshot FROM fu_archives WHERE owner=? AND instr(snapshot,?)>0`);
      const bytes = Buffer.from(id);
      for (const row of candidates.iterate(owner, bytes, owner, bytes)) {
        if (atlasAssets(row.snapshot as Uint8Array).has(id))
          reject(409, "这张图片仍用于世界地图草稿或历史阶段，无法删除");
      }
      const result = this.db.prepare("DELETE FROM fu_assets WHERE owner=? AND id=? AND (uploader=? OR owner=?)")
        .run(owner, id, user, user);
      if (!result.changes) reject(403, "素材不存在或没有删除权限");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  archives(owner: string) {
    return this.db.prepare("SELECT episode,name,createdAt,version FROM fu_archives WHERE owner=? ORDER BY episode DESC").all(owner);
  }

  archive(owner: string, episode: number) {
    const row = this.db.prepare("SELECT episode,name,createdAt,version,snapshot FROM fu_archives WHERE owner=? AND episode=?").get(owner,episode);
    if (!row) reject(404, "存档不存在");
    return {...row, snapshot: Buffer.from(row.snapshot as Uint8Array).toString("base64")};
  }

  saveArchive(owner: string, user: string, input: unknown) {
    if (!input || typeof input !== "object") reject(400, "存档请求格式错误");
    const {mode, name, rev, episode, version} = input as Record<string, unknown>;
    if ((mode !== "create" && mode !== "update") || typeof name !== "string" || name.length > 160 ||
        !Number.isSafeInteger(rev) || !Number.isSafeInteger(episode) || !Number.isSafeInteger(version)) reject(400, "存档参数无效");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.check(owner, user) !== rev) reject(409, "草稿已变化，请同步后再保存");
      const last = this.db.prepare("SELECT episode,version,name FROM fu_archives WHERE owner=? ORDER BY episode DESC LIMIT 1").get(owner);
      if ((last?.episode ?? 0) !== episode || (last?.version ?? 0) !== version) reject(409, "团友刚保存了新版本，请核对最新一次存档");
      const snapshot = this.snapshot(owner);
      if (!snapshot || (mode === "update" && !last)) reject(400, "还没有可保存的记录");
      if (last && this.db.prepare("SELECT 1 FROM fu_archives WHERE owner=? AND episode=? AND snapshot=?")
        .get(owner,last.episode,snapshot)) reject(409, "草稿内容与最新存档一致");
      if (mode === "update") {
        this.db.prepare("UPDATE fu_archives SET name=?,version=version+1,snapshot=? WHERE owner=? AND episode=?")
          .run(name.trim() || last!.name, snapshot, owner, last!.episode);
      } else {
        const next = Number(episode) + 1;
        const now = new Date();
        const row = this.db.prepare("SELECT t.title,a.nickname FROM fu_tables t JOIN accounts a ON a.id=t.owner WHERE owner=?").get(owner)!;
        const stamp = new Intl.DateTimeFormat("sv-SE", {timeZone:"Asia/Shanghai", dateStyle:"short", timeStyle:"short"}).format(now);
        const defaultName = (row.title || row.nickname + "的共写桌") + " · " + stamp + " · 第" + next + "集";
        this.db.prepare("INSERT INTO fu_archives(owner,episode,name,createdAt,version,snapshot) VALUES(?,?,?,?,1,?)")
          .run(owner,next,name.trim() || defaultName,now.toISOString(),snapshot);
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    return this.archives(owner);
  }

  append(owner: string, user: string, delta: Uint8Array) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rev = this.check(owner, user);
      const previous = this.snapshot(owner);
      try {
        decodeUpdate(delta);
      } catch {
        reject(400, "无效的协作更新");
      }
      let merged = previous ? mergeUpdates([previous, delta]) : delta;
      // Reclaim deleted content before applying the room quota.
      if (merged.length > 2 * 1024 * 1024) {
        const compact = new Doc();
        try {
          applyUpdate(compact, merged);
          merged = encodeStateAsUpdate(compact);
        } finally {
          compact.destroy();
        }
      }
      if (merged.length > 2 * 1024 * 1024)
        reject(413, "这张桌的便笺与地图已达到容量上限");
      if (Buffer.from(merged).includes("atlasLayers")) {
        const exists = this.db.prepare("SELECT 1 FROM fu_assets WHERE owner=? AND id=?");
        for (const id of atlasAssets(merged)) {
          if (!exists.get(owner, id)) reject(409, "世界地图引用的素材已失效，请移除该图层");
        }
      }
      this.db
        .prepare("UPDATE fu_tables SET rev=?,snapshot=? WHERE owner=?")
        .run(rev + 1, merged, owner);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
