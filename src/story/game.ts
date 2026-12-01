import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { reject } from "../auth/accounts.js";
import type { AiProvider, ChatMessage } from "../types.js";
import { stories } from "./stories.js";

type Turn = { action: string; text: string; choices: string[] };
const limit = 6;

export class StoryGame {
  private busy = new Set<string>();
  constructor(private db: DatabaseSync, private provider: AiProvider) {
    db.exec("CREATE TABLE IF NOT EXISTS story_games (owner TEXT, story TEXT, revision TEXT NOT NULL, turns TEXT NOT NULL, PRIMARY KEY(owner,story))");
  }
  catalog(owner: string) {
    return stories.map(({direction, ...story}) => {
      const row = this.db.prepare("SELECT revision, turns FROM story_games WHERE owner=? AND story=?").get(owner,story.id);
      return {...story, limit, revision: String(row?.revision ?? ""), turns: JSON.parse(String(row?.turns ?? "[]")) as Turn[]};
    });
  }
  async play(owner: string, body: Record<string,unknown>, checkSession: () => void) {
    if (this.busy.has(owner)) reject(409,"上一回合正在写作，请稍候。");
    const story = this.catalog(owner).find(item => item.id === body.story);
    if (!story) reject(404,"剧本不存在");
    if (story.revision !== body.revision) reject(409,"进度已在另一页面更新，请重新打开剧本。");
    this.busy.add(owner);
    try {
      if (body.restart === true && story.turns.length === limit) story.turns = [];
      else {
        if (story.turns.length >= limit) reject(409,"这个故事已经完结。");
        if (typeof body.action !== "string" || !body.action.trim() || body.action.length > 360) reject(400,"请输入 1 至 360 字的行动。");
        const action = body.action.trim();
        const last = story.turns.length + 1 === limit;
        const messages: ChatMessage[] = [{role:"system",content:
          "你是中文互动小说作者。剧本《"+story.title+"》，主角是"+story.role+"。"+stories.find(s=>s.id===story.id)!.direction+
          " 全篇六回合，根据玩家行动推进，保持人物和物品连续，行动必须有可见后果。第二人称，约120至220字，不要代替玩家做下一步决定。"+
          (last ? "本回为终章，给出具体结局，不留选项。" : "正文之后另起三行，每行用「> 」开头写一个可执行的短行动。")},
          {role:"assistant",content:story.opening}];
        for (const turn of story.turns) messages.push({role:"user",content:turn.action},{role:"assistant",content:turn.text});
        messages.push({role:"user",content:action});
        let content: string;
        try { content = (await this.provider.chat({messages, signal: AbortSignal.timeout(55000), privateContent: true})).content.trim(); }
        catch { reject(502,"作者暂时断线了，请重试本回合。"); }
        const lines = content.split(/\r?\n/);
        const choices = lines.filter(s=>/^\s*>/.test(s)).slice(0,3).map(s=>s.replace(/^\s*>\s*/,"").trim()).filter(Boolean);
        const text = lines.filter(s=>!/^\s*>/.test(s)).join("\n").trim();
        if (!text || text.length > 6000) reject(502,"本回合未生成有效正文，请重试。");
        story.turns.push({action,text,choices:last ? [] : choices});
      }
      checkSession();
      const revision = randomUUID();
      const update = this.db.prepare("INSERT INTO story_games VALUES (?,?,?,?) ON CONFLICT(owner,story) DO UPDATE SET revision=excluded.revision, turns=excluded.turns WHERE revision=?")
        .run(owner,story.id,revision,JSON.stringify(story.turns),story.revision);
      if (!update.changes) reject(409,"进度已改变，请刷新。");
      return this.catalog(owner);
    } finally { this.busy.delete(owner); }
  }
}
