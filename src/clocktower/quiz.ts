import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { reject } from "../auth/accounts.js";

type Actor = { id: string; name: string; admin: boolean };
type Question = { type: "choice" | "boolean" | "fill" | "short"; prompt: string; options: string[]; multiple: boolean };
type Obj = Record<string, unknown>;
function object(value: unknown): Obj {
  if (!value || typeof value !== "object" || Array.isArray(value)) reject(400, "需要有效的题目数据");
  return value as Obj;
}
function field(value: unknown, max = 8000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) reject(400, "文字为空或超过长度限制");
  return value.trim();
}
function question(input: unknown): Question {
  const {type, prompt, options, multiple} = object(input);
  if (type !== "choice" && type !== "boolean" && type !== "short" && type !== "fill") reject(400, "题型应为 choice、boolean、fill 或 short");
  if (type === "choice" && (!Array.isArray(options) || options.length < 2 || options.length > 26))
    reject(400, "选择题需要 2 至 26 个选项");
  return {type, prompt: field(prompt), multiple: type === "choice" && multiple === true,
    options: type === "boolean" ? ["正确", "错误"] : type === "choice" ? (options as unknown[]).map(v => field(v, 2000)) : []};
}
function answer(q: Question, value: unknown) {
  // An explicitly skipped question occupies its position so subsequent answers keep their question numbers.
  if (value === "") return "";
  if (q.type === "short" || q.type === "fill") return field(value);
  if (!Array.isArray(value) || !value.length || (!q.multiple && value.length !== 1)
      || new Set(value).size !== value.length || value.some(i => !Number.isInteger(i) || i < 0 || i >= q.options.length))
    reject(400, "请选择有效的答案");
  return [...value].sort((a,b) => a-b);
}
export class ClocktowerQuiz {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS quiz_papers(
      id TEXT PRIMARY KEY, title TEXT NOT NULL, questions TEXT NOT NULL, total INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS quiz_runs(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, paper TEXT NOT NULL REFERENCES quiz_papers(id),
      answers TEXT NOT NULL DEFAULT '[]', submitted TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS quiz_active ON quiz_runs(owner) WHERE submitted IS NULL;
      CREATE INDEX IF NOT EXISTS quiz_history ON quiz_runs(submitted DESC,owner);
      CREATE TABLE IF NOT EXISTS quiz_reviews(
      run TEXT NOT NULL, reviewer TEXT NOT NULL, updated TEXT NOT NULL, PRIMARY KEY(run,reviewer));
      CREATE TABLE IF NOT EXISTS quiz_marks(
      id TEXT PRIMARY KEY, run TEXT NOT NULL, reviewer TEXT NOT NULL, question INTEGER NOT NULL,
      verdict TEXT NOT NULL, note TEXT NOT NULL, written TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS quiz_marks_by_review ON quiz_marks(run,reviewer,question);`);
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('quiz_runs') WHERE name='thoughts'").get())
        db.exec("ALTER TABLE quiz_runs ADD COLUMN thoughts TEXT NOT NULL DEFAULT '{}'");
      if (!db.prepare("SELECT 1 FROM pragma_table_info('quiz_papers') WHERE name='instructions'").get())
        db.exec("ALTER TABLE quiz_papers ADD COLUMN instructions TEXT NOT NULL DEFAULT ''");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  private run(id: string) {
    const row = this.db.prepare(`SELECT r.*,p.title,p.questions,p.total,p.instructions FROM quiz_runs r
      JOIN quiz_papers p ON p.id=r.paper WHERE r.id=?`).get(id);
    if (!row) reject(404, "找不到该答卷");
    return {...row, id, owner: String(row.owner), submitted: row.submitted, title: String(row.title),
      thoughts: JSON.parse(String(row.thoughts)) as Record<string,string>,
      questions: JSON.parse(String(row.questions)) as Question[], answers: JSON.parse(String(row.answers)) as unknown[]};
  }
  private active(owner: string) {
    return this.db.prepare(`SELECT r.id, p.title,p.total,json_array_length(r.answers) AS done
      FROM quiz_runs r JOIN quiz_papers p ON p.id=r.paper WHERE r.owner=? AND r.submitted IS NULL`).get(owner) ?? null;
  }
  read(actor: Actor, params: URLSearchParams) {
    switch (params.get("view")) {
      case null:
        return {actor, active: this.active(actor.id), papers: this.db.prepare("SELECT id,title,total FROM quiz_papers ORDER BY rowid").all()};
      case "history":
      case "peers": {
        const mine = params.get("view") === "history";
        const offset = Number(params.get("offset") ?? 0);
        if (!Number.isSafeInteger(offset) || offset < 0) reject(400, "页码无效");
        const rows = this.db.prepare(`SELECT r.id,r.owner,r.submitted,p.title,p.total,a.nickname AS author,
          (SELECT count(*) FROM json_each(r.answers) WHERE value <> '') AS done,
          (SELECT count(*) FROM quiz_reviews WHERE run=r.id) AS reviews,
          EXISTS(SELECT 1 FROM quiz_reviews WHERE run=r.id AND reviewer=?) AS marked
          FROM quiz_runs r JOIN quiz_papers p ON p.id=r.paper JOIN accounts a ON a.id=r.owner
          WHERE r.submitted IS NOT NULL AND r.owner ${mine ? "=" : "!="} ?
          ORDER BY r.submitted DESC,r.rowid DESC LIMIT 31 OFFSET ?`).all(actor.id,actor.id,offset);
        return {rows: rows.slice(0,30), more:rows.length > 30};
      }
      case "run": {
        const run = this.run(field(params.get("id"),64));
        if (!run.submitted && run.owner !== actor.id) reject(404,"找不到该答卷");
        const reviewers = this.db.prepare(`SELECT reviewer,nickname,updated,
          (SELECT count(DISTINCT question) FROM quiz_marks m WHERE m.run=v.run AND m.reviewer=v.reviewer) AS done
          FROM quiz_reviews v JOIN accounts ON id=reviewer WHERE run=? ORDER BY updated DESC`).all(run.id);
        return {run, reviewers};
      }
      case "review": {
        const run = this.run(field(params.get("id"),64));
        const reviewer = field(params.get("reviewer"),64);
        if (!run.submitted || (run.owner !== actor.id && actor.id !== reviewer)) reject(403,"无权读取批改");
        return {marks:this.db.prepare(`SELECT question,verdict,note,written FROM quiz_marks
          WHERE run=? AND reviewer=? ORDER BY rowid`).all(run.id,reviewer)};
      }
      default: reject(404,"页面不存在");
    }
  }
  write(actor: Actor, input: unknown) {
    const body = object(input);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.change(actor, body);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  private change(actor: Actor, b: Obj) {
    if (b.action === "import") {
      if (!actor.admin) reject(403, "需要管理员");
      const id = field(b.source,255);
      const data = object(b.paper);
      const title = field(data.title ?? id.replace(/\.[^.]+$/, ""),160);
      if (!Array.isArray(data.questions) || !data.questions.length || data.questions.length > 500)
        reject(400,"每份试卷需要 1 至 500 道题");
      const questions = data.questions.map(question);
      const instructions = data.instructions === undefined ? "" : field(data.instructions);
      const result = this.db.prepare("INSERT OR IGNORE INTO quiz_papers(id,title,questions,total,instructions) VALUES(?,?,?,?,?)")
        .run(id,title,JSON.stringify(questions),questions.length,instructions);
      if (!result.changes) reject(409,"此文件已导入");
      return {id};
    }
    if (b.action === "start") {
      const paper = field(b.paper,255);
      if (!this.db.prepare("SELECT 1 FROM quiz_papers WHERE id=?").get(paper)) reject(404,"试卷不存在");
      const old = this.active(actor.id);
      if ((old?.id ?? null) !== b.previous) reject(409,"草稿已变化，请回到试卷册重试");
      if (old) {
        if (b.resolve === "continue") return {id:old.id};
        if (b.resolve === "submit") this.submit(String(old.id));
        else if (b.resolve === "discard") this.db.prepare("DELETE FROM quiz_runs WHERE id=?").run(old.id);
        else reject(409,"请先处理已有草稿");
      }
      const id = randomUUID();
      this.db.prepare("INSERT INTO quiz_runs(id,owner,paper) VALUES(?,?,?)").run(id,actor.id,paper);
      return {id};
    }
    const run = this.run(field(b.id,64));
    if (b.action === "mark") {
      if (!run.submitted || run.owner === actor.id) reject(403,"只能批改其他人已提交的答卷");
      const index = Number(b.question);
      if (!Number.isInteger(index) || !run.questions[index]) reject(400,"题号无效");
      const verdict = field(b.verdict,20);
      if (!["correct","revise","comment"].includes(verdict)) reject(400,"批改标记无效");
      const note = b.note ? field(b.note,4000) : "";
      if (verdict === "comment" && !note) reject(400,"请填写批注");
      const key = field(b.key,64);
      const when = new Date().toISOString();
      const existing = this.db.prepare("SELECT run,reviewer,question,verdict,note FROM quiz_marks WHERE id=?").get(key);
      if (existing && (existing.run !== run.id || existing.reviewer !== actor.id || existing.question !== index
          || existing.verdict !== verdict || existing.note !== note)) reject(409,"批注编号冲突");
      if (!existing) {
        this.db.prepare(`INSERT INTO quiz_reviews VALUES(?,?,?) ON CONFLICT(run,reviewer)
          DO UPDATE SET updated=excluded.updated`).run(run.id,actor.id,when);
        this.db.prepare("INSERT INTO quiz_marks VALUES(?,?,?,?,?,?,?)").run(key,run.id,actor.id,index,verdict,note,when);
      }
      return {ok:true};
    }
    if (run.owner !== actor.id) reject(403,"仅答题人可修改草稿");
    if (b.action === "submit" && run.submitted) return {id:run.id};
    if (run.submitted) reject(409,"此答卷已归档");
    if (b.action === "answer") {
      const index = Number(b.question);
      if (!Number.isInteger(index) || !run.questions[index]) reject(400,"题号无效");
      const value = answer(run.questions[index],b.answer);
      const thought = b.thought === undefined || b.thought === "" ? "" : field(b.thought,4000);
      if (index > run.answers.length) reject(409,"请先保存前面的题目");
      const saved = run.answers[index];
      const savedThought = run.thoughts[index] ?? "";
      if (JSON.stringify(saved) !== JSON.stringify(value) || savedThought !== thought) {
        if (saved !== undefined && (JSON.stringify(b.previousAnswer) !== JSON.stringify(saved)
            || b.previousThought !== savedThought)) reject(409,"这道题的答案已改变，请重新打开草稿");
        run.answers[index] = value;
        if (thought) run.thoughts[index] = thought;
        else delete run.thoughts[index];
        this.db.prepare("UPDATE quiz_runs SET answers=?, thoughts=? WHERE id=?")
          .run(JSON.stringify(run.answers),JSON.stringify(run.thoughts),run.id);
      }
      return {done:run.answers.length};
    }
    if (b.action === "submit") {
      this.submit(run.id);
      return {id:run.id};
    }
    reject(400,"操作无效");
  }
  private submit(id: string) {
    this.db.prepare("UPDATE quiz_runs SET submitted=? WHERE id=? AND submitted IS NULL").run(new Date().toISOString(),id);
  }
}
