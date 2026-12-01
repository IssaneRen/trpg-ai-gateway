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

export class FuTables {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS fu_tables(owner TEXT PRIMARY KEY, rev INTEGER NOT NULL DEFAULT 0, snapshot BLOB, title TEXT NOT NULL DEFAULT '');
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
