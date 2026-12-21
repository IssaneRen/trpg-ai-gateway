import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { reject } from "../auth/accounts.js";

type Chapter = { id: string; title: string; content: string; summary?: string };
type Manuscript = { id: string; title: string; volumes: { chapters: Chapter[] }[] };

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

function validate(book: any): asserts book is Manuscript {
  if (!validId(book?.id) || typeof book.title !== "string" || !book.title.trim() ||
      !Array.isArray(book.volumes) || !Array.isArray(book.outline?.stages) ||
      !Array.isArray(book.outline?.events) || !Array.isArray(book.outline?.threads) ||
      !Array.isArray(book.entities) || !Array.isArray(book.entityLinks) ||
      !Array.isArray(book.ideas) || !book.stats?.history)
    reject(400, "整书数据不完整");
  const ids = new Set<string>();
  for (const vol of book.volumes) {
    if (typeof vol?.title !== "string" || !Array.isArray(vol.chapters)) reject(400, "分卷数据不完整");
    for (const ch of vol.chapters) {
      if (!validId(ch?.id) || ids.has(ch.id) || typeof ch.title !== "string" ||
          typeof ch.content !== "string" || (ch.summary !== undefined && typeof ch.summary !== "string") ||
          (ch.annotations !== undefined && (!Array.isArray(ch.annotations) ||
            ch.annotations.some((a: any) => typeof a?.quote !== "string" || typeof a.note !== "string"))))
        reject(400, "章节数据不完整或编号重复");
      ids.add(ch.id);
    }
  }
}

function chapters(book?: Manuscript) {
  return new Map(book?.volumes.flatMap(v => v.chapters.map(ch => [ch.id, ch] as const)));
}

export class WritingBooks {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS writing_books(
      owner TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL,
      savedAt TEXT NOT NULL, book TEXT NOT NULL, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS writing_chapters(
      owner TEXT NOT NULL, bookId TEXT NOT NULL, chapterId TEXT NOT NULL,
      revision INTEGER NOT NULL, savedAt TEXT NOT NULL, chapter TEXT,
      PRIMARY KEY(owner,bookId,chapterId,revision));`);
  }

  list(owner: string) {
    return this.db.prepare("SELECT id,title,revision,savedAt FROM writing_books WHERE owner=? ORDER BY savedAt DESC").all(owner);
  }

  read(owner: string, id: string) {
    const row = this.db.prepare("SELECT revision,savedAt,book FROM writing_books WHERE owner=? AND id=?").get(owner,id);
    if (!row) reject(404, "未找到云端作品");
    return { revision: Number(row.revision), savedAt: String(row.savedAt), book: JSON.parse(String(row.book)) as Manuscript };
  }

  history(owner: string, id: string, chapter: string) {
    return this.db.prepare(`SELECT revision,savedAt,chapter IS NULL AS removed FROM writing_chapters
      WHERE owner=? AND bookId=? AND chapterId=? ORDER BY revision DESC`).all(owner,id,chapter);
  }

  version(owner: string, id: string, chapter: string, revision: number) {
    const rows = this.db.prepare(`SELECT revision,chapter FROM writing_chapters
      WHERE owner=? AND bookId=? AND chapterId=? AND revision<=? ORDER BY revision DESC LIMIT 2`)
      .all(owner,id,chapter,revision);
    if (rows[0]?.revision !== revision) reject(404, "未找到该章版本");
    return { chapter: JSON.parse(String(rows[0].chapter)), previous: rows[1] ? JSON.parse(String(rows[1].chapter)) : null };
  }

  save(owner: string, input: { book: unknown; revision: number }, savedAt = new Date().toISOString()) {
    const book = input?.book;
    validate(book);
    if (!Number.isSafeInteger(input.revision) || input.revision < 0) reject(400, "缺少云端版本号");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT book,revision,savedAt FROM writing_books WHERE owner=? AND id=?").get(owner,book.id);
      const old: Manuscript | undefined = row && JSON.parse(String(row.book));
      const base = Number(row?.revision ?? 0);
      if (row && isDeepStrictEqual(old,book)) {
        this.db.exec("COMMIT");
        return { revision: base, savedAt: String(row.savedAt), changed: 0, unchanged: true };
      }
      if (base !== input.revision) reject(409, "本机与云端版本不一致。请先导出本机稿，再从书架打开云端版本。");
      const revision = base + 1;
      const before = chapters(old), after = chapters(book);
      let changed = 0;
      const append = this.db.prepare("INSERT INTO writing_chapters(owner,bookId,chapterId,revision,savedAt,chapter) VALUES(?,?,?,?,?,?)");
      for (const id of new Set([...before.keys(),...after.keys()])) {
        const ch = after.get(id);
        if (isDeepStrictEqual(before.get(id),ch)) continue;
        append.run(owner,book.id,id,revision,savedAt,ch ? JSON.stringify(ch) : null);
        changed++;
      }
      this.db.prepare(`INSERT INTO writing_books(owner,id,title,revision,savedAt,book) VALUES(?,?,?,?,?,?)
        ON CONFLICT(owner,id) DO UPDATE SET title=excluded.title,revision=excluded.revision,savedAt=excluded.savedAt,book=excluded.book`)
        .run(owner,book.id,book.title,revision,savedAt,JSON.stringify(book));
      this.db.exec("COMMIT");
      return { revision, savedAt, changed, unchanged: false };
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}
