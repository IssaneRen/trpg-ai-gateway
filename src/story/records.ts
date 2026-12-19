import type { DatabaseSync } from "node:sqlite";
import { reject } from "../auth/accounts.js";
import { labels } from "./ratings.js";
import { stories } from "./stories.js";
import { forRun } from "./edition.js";
import type { Turn } from "./game.js";

export function storyRecords(db:DatabaseSync, actor:string, admin:boolean, params:URLSearchParams) {
  const all=params.get("scope")==="all";
  if(all && !admin) reject(403,"需要管理员权限");
  const owner=all ? params.get("owner") : actor;
  const storyFilter=params.get("story");
  const filter=(owner===null ? "" : " AND owner=?")+(storyFilter ? " AND story=?" : "");
  const args=[...(owner===null ? [] : [owner]),...(storyFilter ? [storyFilter] : [])];
  const run=params.get("run"), revision=params.get("revision");
  if(run!==null || revision!==null) {
    const row=run!==null ? db.prepare("SELECT * FROM story_runs WHERE runId=?"+filter).get(run,...args)
      : db.prepare("SELECT * FROM story_runs WHERE (revision=? OR legacyRevision=?)"+filter).get(revision,revision,...args);
    if(!row) reject(404,"游玩记录不存在或已更新，请返回列表");
    const turns=JSON.parse(String(row.turns)) as Turn[];
    const story=forRun(stories.find(item=>item.id===row.story)!,turns[0]);
    return {canDelete:admin,revision:row.revision,owner:row.owner,story:story.id,title:story.title,labels:labels(story.id),number:row.number,runId:row.runId,archived:!!turns.at(-1)?.ending,
      opening:story.opening+(story.privateOpening?.text ?? ""),turns};
  }
  const page=Number(params.get("page") || "1");
  if(!Number.isSafeInteger(page) || page<1 || page>1000000) reject(400,"页码无效");
  const rows=db.prepare(`SELECT owner,story,runId,number,revision,json_array_length(turns) AS rounds,
    updated AS at,json_extract(turns,'$[#-1].ending') AS ending
    FROM story_runs WHERE 1=1`+filter+" ORDER BY at DESC,owner,story,number DESC LIMIT 21 OFFSET ?").all(...args,(page-1)*20);
  return {canDelete:admin,page,storyTitle:stories.find(s=>s.id===storyFilter)?.title,more:rows.length>20,rows:rows.slice(0,20).map(row=>({...row,title:stories.find(s=>s.id===row.story)?.title ?? row.story}))};
}

export function deleteStoryRecord(db:DatabaseSync, admin:boolean, params:URLSearchParams) {
  if(!admin) reject(403,"需要管理员权限");
  const run=params.get("run"), revision=params.get("revision");
  if(!run || !revision) reject(400,"请选择具体的对话记录");
  const removed=db.prepare("DELETE FROM story_runs WHERE runId=? AND revision=? RETURNING owner,story,runId").get(run,revision);
  if(!removed) {
    if(db.prepare("SELECT 1 FROM story_runs WHERE runId=?").get(run)) reject(409,"这局又有了新进度，请刷新查看后再删除。");
    reject(404,"这局记录已经删除，请返回列表。");
  }
  return removed;
}
