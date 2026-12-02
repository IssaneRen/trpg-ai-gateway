import type { DatabaseSync } from "node:sqlite";
import { reject } from "../auth/accounts.js";
import { labels } from "./ratings.js";
import { stories } from "./stories.js";
import type { Turn } from "./game.js";

export function storyRecords(db:DatabaseSync, actor:string, admin:boolean, params:URLSearchParams) {
  const all=params.get("scope")==="all";
  if(all && !admin) reject(403,"需要管理员权限");
  const owner=all ? params.get("owner") : actor;
  const filter=owner===null ? "" : " AND owner=?";
  const args=owner===null ? [] : [owner];
  const source=`(SELECT owner,story,revision,turns,0 AS archived FROM story_games
    UNION ALL SELECT owner,story,revision,turns,1 AS archived FROM story_archives)`;
  const revision=params.get("revision");
  if(revision!==null) {
    const row=db.prepare("SELECT * FROM "+source+" WHERE revision=?"+filter).get(revision,...args);
    if(!row) reject(404,"游玩记录不存在或已更新，请返回列表");
    const story=stories.find(item=>item.id===row.story)!;
    return {owner:row.owner,story:story.id,title:story.title,labels:labels(story.id),archived:!!row.archived,
      opening:story.opening,turns:JSON.parse(String(row.turns)) as Turn[]};
  }
  const page=Number(params.get("page") || "1");
  if(!Number.isSafeInteger(page) || page<1 || page>1000000) reject(400,"页码无效");
  const rows=db.prepare(`SELECT owner,story,revision,archived,json_array_length(turns) AS rounds,
    json_extract(turns,'$[#-1].at') AS at,json_extract(turns,'$[#-1].ending') AS ending
    FROM `+source+" WHERE json_array_length(turns)>0"+filter+" ORDER BY at DESC,owner,story,revision LIMIT 21 OFFSET ?").all(...args,(page-1)*20);
  return {page,more:rows.length>20,rows:rows.slice(0,20).map(row=>({...row,title:stories.find(s=>s.id===row.story)?.title ?? row.story}))};
}
