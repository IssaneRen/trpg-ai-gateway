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
          " 已发生的开场：" + story.opening + "。全篇六回合，根据玩家行动推进，保持人物和物品连续，行动必须有可见后果。第二人称，约120至220字，不要代替玩家做下一步决定。"+
          "输出 JSON 对象，text 是本回合正文，choices 是短行动字符串数组。"+
          (last ? "本回为终章，给出具体结局，choices 为空数组。" : "给出三个可执行的短行动。")}];
        messages.push({role:"user",content:JSON.stringify({
          回合: story.turns.length + 1,
          已发生: story.turns.map(({action,text}) => ({行动:action,后果:text})),
          本回合行动: action,
          返回格式: {text:"续写本回合正文",choices:last ? [] : ["行动一","行动二","行动三"]}
        })});
        let content: string;
        try { content = (await this.provider.chat({messages, signal: AbortSignal.timeout(55000), privateContent: true, jsonResponse: true})).content.trim(); }
        catch { reject(502,"作者暂时断线了，请重试本回合。"); }
        let result;
        try { result = JSON.parse(content); }
        catch { reject(502,"本回合格式有误，请重试。"); }
        const text = typeof result?.text === "string" ? result.text.trim() : "";
        const choices: string[] = Array.isArray(result?.choices) ? result.choices
          .filter((value: unknown) => typeof value === "string" && value.trim() && value.length <= 360).slice(0,3) : [];
        if (!text || text.length > 6000 || (!last && !choices.length)) reject(502,"本回合未生成有效内容，请重试。");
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
