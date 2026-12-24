import { randomInt, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { reject } from "../auth/accounts.js";

type Actor = { id: string; admin: boolean };
type Person = { id: string; nickname: string; avatar: string };
type Input = Record<string, unknown>;
type Draw = { giftId: string; sender: Person; recipient: Person; createdAt: number; message?: string; name?: string };
type Tree = { id: string; owner: string; theme: string; drawing: number; member: number };

function theme(value: unknown) {
  if (value === "gold" || value === "ice" || value === "night" || value === "pink") return value;
  reject(400, "请选择有效的圣诞树主题");
}

function requestKey(value: unknown) {
  if (typeof value !== "string" || !/^[\w-]{1,100}$/.test(value)) reject(400, "缺少有效的操作编号");
  return value;
}

function person(row: Record<string, unknown>): Person {
  const id = String(row.id);
  return {
    id, nickname: row.deleted ? "已注销" : String(row.nickname),
    avatar: row.hasAvatar && !row.deleted ? "/site-api/api/christmas/avatars/" + encodeURIComponent(id) : "",
  };
}

const profile = "a.id,a.nickname,a.deleted,a.avatar!='' AS hasAvatar";
const treeAccess = `SELECT t.*,
  EXISTS(SELECT 1 FROM christmas_members WHERE tree=t.id AND account=?) AS member
  FROM christmas_trees t`;

export class ChristmasTrees {
  constructor(private db: DatabaseSync) {
    // A gift earns a chance and, once received, is also the immutable draw record.
    db.exec(`CREATE TABLE IF NOT EXISTS christmas_trees(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL UNIQUE REFERENCES accounts(id),
      theme TEXT NOT NULL, drawing INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS christmas_members(
        tree TEXT NOT NULL REFERENCES christmas_trees(id),
        account TEXT NOT NULL REFERENCES accounts(id), PRIMARY KEY(tree,account));
      CREATE TABLE IF NOT EXISTS christmas_gifts(
        id TEXT PRIMARY KEY, tree TEXT NOT NULL REFERENCES christmas_trees(id),
        sender TEXT NOT NULL REFERENCES accounts(id), name TEXT NOT NULL, message TEXT NOT NULL, giveKey TEXT NOT NULL,
        recipient TEXT REFERENCES accounts(id), drawnAt INTEGER, drawKey TEXT,
        CHECK(sender != recipient), UNIQUE(tree,sender,giveKey), UNIQUE(tree,recipient,drawKey));
      CREATE INDEX IF NOT EXISTS christmas_history ON christmas_gifts(tree,drawnAt DESC);
      CREATE TABLE IF NOT EXISTS christmas_limits(
        tree TEXT NOT NULL REFERENCES christmas_trees(id), account TEXT NOT NULL,
        maxGifts INTEGER NOT NULL CHECK(maxGifts>=0), PRIMARY KEY(tree,account));
      CREATE TABLE IF NOT EXISTS christmas_removed(
        tree TEXT NOT NULL REFERENCES christmas_trees(id), sender TEXT NOT NULL,
        giveKey TEXT NOT NULL, PRIMARY KEY(tree,sender,giveKey));`);
  }

  avatar(actor: Actor, id: string) {
    // Only reveal avatars that are visible in the directory, picker or a shared tree.
    const row = this.db.prepare(`SELECT avatar FROM accounts WHERE id=? AND deleted=0 AND
      (? OR id=? OR EXISTS(SELECT 1 FROM christmas_trees WHERE owner IN (?,accounts.id))
       OR EXISTS(SELECT 1 FROM christmas_members m JOIN christmas_members me ON m.tree=me.tree
          WHERE m.account=accounts.id AND me.account=?)
       OR EXISTS(SELECT 1 FROM christmas_gifts g JOIN christmas_members me ON g.tree=me.tree
          WHERE accounts.id IN (g.sender,g.recipient) AND me.account=?))`)
      .get(id, +actor.admin, actor.id, actor.id, actor.id, actor.id);
    const match = /^data:(image\/(?:png|jpeg|webp));base64,([a-z0-9+/]+=*)$/i.exec(String(row?.avatar));
    if (!match) reject(404, "头像不存在");
    return { type: match[1], bytes: Buffer.from(match[2], "base64") };
  }

  private list(actor: Actor) {
    const me = person(this.db.prepare(`SELECT ${profile} FROM accounts a WHERE id=?`).get(actor.id)!);
    const rows = this.db.prepare(`SELECT t.id AS treeId,t.theme,t.drawing,${profile},
        EXISTS(SELECT 1 FROM christmas_members WHERE tree=t.id AND account=?) AS member,
        (SELECT count(*) FROM christmas_gifts WHERE tree=t.id AND recipient IS NULL) AS giftCount,
        (SELECT count(*) FROM christmas_members m JOIN accounts u ON u.id=m.account
          WHERE m.tree=t.id AND u.deleted=0) AS memberCount
      FROM christmas_trees t JOIN accounts a ON t.owner=a.id ORDER BY t.rowid DESC`).all(actor.id);
    return { me, isAdmin: actor.admin, trees: rows.map(row => ({
      id: row.treeId, owner: person(row), theme: row.theme, drawing: !!row.drawing,
      canEnter: actor.admin || !!row.member, giftCount: row.giftCount, memberCount: row.memberCount,
    })) };
  }

  private tree(actor: Actor, id: string) {
    const tree = this.db.prepare(treeAccess + " WHERE t.id=?").get(actor.id, id) as Tree | undefined;
    if (!tree) reject(404, "未找到这棵圣诞树");
    const canManage = actor.admin || actor.id === tree.owner;
    if (!canManage && !tree.member) reject(403, "需要树主邀请");
    return { ...tree, canManage };
  }

  private detail(actor: Actor, id: string) {
    const tree = this.tree(actor, id);
    const rows = this.db.prepare(`SELECT ${profile}, m.account IS NOT NULL AS member
      FROM accounts a LEFT JOIN christmas_members m ON a.id=m.account AND m.tree=?
      WHERE a.id IN (
        SELECT account FROM christmas_members WHERE tree=?
        UNION SELECT sender FROM christmas_gifts WHERE tree=?
        UNION SELECT recipient FROM christmas_gifts WHERE tree=?
      ) ORDER BY a.id=? DESC, a.nickname,a.id`).all(id,id,id,id,tree.owner);
    const people = new Map(rows.map(row => [String(row.id),person(row)]));
    const members = rows.filter(row => row.member && !row.deleted).map(row => people.get(String(row.id))!);
    const gifts: { id: string; sender: Person }[] = [];
    const draws: Draw[] = [];
    const limits = this.limits(id);
    let chances = 0, sentCount = 0;
    const history = this.db.prepare(`SELECT id,sender,recipient,drawnAt,
        CASE WHEN recipient=? THEN name END AS name, CASE WHEN recipient=? THEN message END AS card
      FROM christmas_gifts WHERE tree=? ORDER BY drawnAt DESC,rowid DESC`).all(actor.id,actor.id,id);
    for (const row of history) {
      const sender = people.get(String(row.sender))!;
      if (sender.id === actor.id) { chances++; sentCount++; }
      if (row.recipient === null) {
        gifts.push({id:String(row.id),sender});
      } else {
        const recipient = people.get(String(row.recipient))!;
        const draw: Draw = { giftId:String(row.id),sender,recipient,createdAt:Number(row.drawnAt) };
        if (recipient.id === actor.id) {
          chances--;
          draw.name = String(row.name);
          draw.message = String(row.card);
        }
        draws.push(draw);
      }
    }
    return {
      id, owner:people.get(tree.owner)!, canEnter:true, drawing:!!tree.drawing, theme:tree.theme,
      memberCount:members.length, giftCount:gifts.length, members, gifts:gifts.reverse(), draws,
      chances:Math.max(0,chances), owed:Math.max(0,-chances), canManage:tree.canManage, canGive:!!tree.member,
      sentCount, giftLimit:limits.get(actor.id) ?? limits.get("") ?? null,
      ...(tree.canManage && {limits:Object.fromEntries(limits)}),
    };
  }

  read(actor: Actor, id?: string, action?: string) {
    if (!id) return this.list(actor);
    if (!action) return this.detail(actor,id);
    if (action !== "candidates") reject(404, "接口不存在");
    const tree = this.tree(actor,id);
    if (!tree.canManage) reject(403, "只有树主和管理员可以邀请成员");
    const rows = this.db.prepare(`SELECT ${profile} FROM accounts a
      WHERE deleted=0 AND id!=? ORDER BY nickname,id`).all(tree.owner);
    return {people:rows.map(person)};
  }

  write(actor: Actor, id: string | undefined, action: string | undefined, input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) reject(400, "无效的数据");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const body = input as Input;
      let drawn: string | undefined;
      if (!id) {
        id = randomUUID();
        const result = this.db.prepare("INSERT OR IGNORE INTO christmas_trees(id,owner,theme) VALUES(?,?,?)")
          .run(id,actor.id,theme(body.theme === undefined ? "gold" : body.theme));
        if (!result.changes) reject(409, "你已经有一棵圣诞树了");
        this.db.prepare("INSERT INTO christmas_members(tree,account) VALUES(?,?)").run(id,actor.id);
      } else {
        const tree = this.tree(actor,id);
        if (action === "gifts" || action === "draw") {
          if (!tree.member) reject(403, "需要加入这棵圣诞树");
          const key = requestKey(body.requestId);
          if (action === "gifts") this.give(id,actor.id,key,body);
          else drawn = this.draw(tree,actor.id,key);
        } else {
          if (!tree.canManage) reject(403, "只有树主和管理员可以操作");
          if (action === "members") this.invite(tree,body.ids);
          else if (action === "gift-limit") this.setLimit(tree.id,body);
          else if (action === "remove-gifts") this.removeGifts(tree.id,body);
          else if (action === "theme") {
            this.db.prepare("UPDATE christmas_trees SET theme=? WHERE id=?").run(theme(body.theme),id);
          } else if (action === "drawing") {
            if (typeof body.drawing !== "boolean") reject(400, "抽奖开关无效");
            this.db.prepare("UPDATE christmas_trees SET drawing=? WHERE id=?").run(+body.drawing,id);
          } else reject(404, "接口不存在");
        }
      }
      const tree = this.detail(actor,id);
      this.db.exec("COMMIT");
      return drawn ? {tree,draw:tree.draws.find(d => d.giftId===drawn)!} : tree;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private invite(tree: Tree, ids: unknown) {
    if (!Array.isArray(ids)) reject(400, "请选择成员");
    const exists = this.db.prepare("SELECT 1 FROM accounts WHERE id=? COLLATE BINARY AND deleted=0");
    const add = this.db.prepare("INSERT INTO christmas_members(tree,account) VALUES(?,?)");
    this.db.prepare("DELETE FROM christmas_members WHERE tree=? AND account!=?").run(tree.id,tree.owner);
    for (const id of new Set(ids)) {
      if (id === tree.owner) continue;
      if (typeof id !== "string" || !exists.get(id)) reject(400, "邀请列表中有不可用的账号");
      add.run(tree.id,id);
    }
  }

  // The empty account holds the tree default. Member limits survive re-invitation.
  private limits(tree: string) {
    const rows = this.db.prepare("SELECT account,maxGifts FROM christmas_limits WHERE tree=?").all(tree);
    return new Map(rows.map(row => [String(row.account), Number(row.maxGifts)]));
  }

  private setLimit(tree: string, {account,limit}: Input) {
    if (typeof account !== "string" || (account && !this.db.prepare(
      "SELECT 1 FROM christmas_members WHERE tree=? AND account=?").get(tree,account)))
      reject(400, "请选择本树成员");
    if (limit === null) {
      this.db.prepare("DELETE FROM christmas_limits WHERE tree=? AND account=?").run(tree,account);
      return;
    }
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)
      reject(400, "上限须为非负整数");
    this.db.prepare(`INSERT INTO christmas_limits(tree,account,maxGifts) VALUES(?,?,?)
      ON CONFLICT(tree,account) DO UPDATE SET maxGifts=excluded.maxGifts`).run(tree,account,limit);
  }

  private removeGifts(tree: string, {sender,ids}: Input) {
    if (typeof sender !== "string" || !Array.isArray(ids) || !ids.length)
      reject(400, "请选择待删除的礼物");
    const remove = this.db.prepare(`DELETE FROM christmas_gifts
      WHERE tree=? AND sender=? AND id=? AND recipient IS NULL RETURNING giveKey`);
    const remember = this.db.prepare("INSERT INTO christmas_removed(tree,sender,giveKey) VALUES(?,?,?)");
    for (const id of ids) {
      if (typeof id !== "string") reject(400, "礼物编号无效");
      const row = remove.get(tree,sender,id);
      if (!row) reject(409, "礼物已被抽走或移除，请重新选择");
      // Keep only the request key so a delayed retry cannot recreate the gift.
      remember.run(tree,sender,row.giveKey);
    }
  }

  private give(tree: string, sender: string, key: string, {name = "", message: input = ""}: Input) {
    if (typeof name !== "string" || [...name.trim()].length > 60) reject(400, "礼物名称最多 60 字");
    if (typeof input !== "string" || [...input.trim()].length > 300) reject(400, "贺卡最多 300 字");
    const message = input.trim() || "Merry Christmas";
    const old = this.db.prepare("SELECT name,message FROM christmas_gifts WHERE tree=? AND sender=? AND giveKey=?")
      .get(tree,sender,key);
    if (old && (old.message !== message || old.name !== name.trim())) reject(409, "操作编号已用于另一份礼物");
    if (old) return;
    if (this.db.prepare("SELECT 1 FROM christmas_removed WHERE tree=? AND sender=? AND giveKey=?").get(tree,sender,key))
      reject(409, "这份礼物已被移除");
    const limits = this.limits(tree);
    const limit = limits.get(sender) ?? limits.get("");
    if (limit !== undefined) {
      const row = this.db.prepare("SELECT count(*) AS n FROM christmas_gifts WHERE tree=? AND sender=?").get(tree,sender)!;
      if (Number(row.n) >= limit) reject(409, `已达到送礼上限（${limit} 份）`);
    }
    this.db.prepare("INSERT INTO christmas_gifts(id,tree,sender,name,message,giveKey) VALUES(?,?,?,?,?,?)")
      .run(randomUUID(),tree,sender,name.trim(),message,key);
  }

  private draw(tree: Tree, recipient: string, key: string) {
    const old = this.db.prepare("SELECT id FROM christmas_gifts WHERE tree=? AND recipient=? AND drawKey=?")
      .get(tree.id,recipient,key);
    if (old) return String(old.id);
    if (!tree.drawing) reject(409, "还没有开启抽奖");
    const gifts = this.db.prepare("SELECT id,sender,recipient FROM christmas_gifts WHERE tree=?").all(tree.id);
    const eligible = gifts.filter(g => g.recipient === null && g.sender !== recipient);
    const chances = new Map<string,number>();
    const remaining = new Map<string,number>();
    let total = 0;
    for (const row of gifts) {
      const sender = String(row.sender);
      chances.set(sender,(chances.get(sender) ?? 0)+1);
      if (row.recipient === null) {
        total++;
        remaining.set(sender,(remaining.get(sender) ?? 0)+1);
      } else {
        const receiver = String(row.recipient);
        chances.set(receiver,(chances.get(receiver) ?? 0)-1);
      }
    }
    if ((chances.get(recipient) ?? 0) <= 0) reject(409, "需要先送一份礼物");
    if (!eligible.length) reject(409, "暂时没有其他人送的礼物，机会已保留");

    // If another person's remaining chances require every non-self box,
    // taking one of those boxes would strand that person on the last turn.
    const forced = [...remaining].find(([id,n]) => id !== recipient && n+(chances.get(id) ?? 0) >= total);
    const pool = forced ? eligible.filter(g => g.sender === forced[0]) : eligible;
    const id = String(pool[randomInt(pool.length)].id);
    const change = this.db.prepare(`UPDATE christmas_gifts SET recipient=?,drawKey=?,drawnAt=?
      WHERE id=? AND tree=? AND recipient IS NULL`).run(recipient,key,Date.now(),id,tree.id);
    if (!change.changes) reject(409, "礼物已被领取，请刷新");
    return id;
  }
}
