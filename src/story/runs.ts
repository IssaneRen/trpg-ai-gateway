import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

// Import once, atomically. The old tables remain available for migration checks.
export function initializeRuns(db:DatabaseSync, legacySession?:(owner:string,story:string)=>string|undefined) {
  db.exec("BEGIN IMMEDIATE");
  try {
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='story_runs'").get()) {
      db.exec(`CREATE TABLE story_runs(runId TEXT PRIMARY KEY NOT NULL,owner TEXT NOT NULL,story TEXT NOT NULL,
        number INTEGER NOT NULL, revision TEXT NOT NULL,turns TEXT NOT NULL,updated TEXT,legacyRevision TEXT,requestId TEXT,
        UNIQUE(owner,story,number),UNIQUE(owner,story,requestId));
        CREATE INDEX story_runs_recent ON story_runs(owner,story,updated DESC,number DESC)`);
      for(const table of ["story_archives","story_games"]) {
        if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
        for(const row of db.prepare("SELECT owner,story,revision,turns,json_extract(turns,'$[#-1].at') AS updated FROM "+table+" ORDER BY rowid").iterate()) {
          const owner=String(row.owner), story=String(row.story);
          const runId=(table==="story_games" && legacySession?.(owner,story)) || randomUUID();
          insertRun(db,owner,story,runId,String(row.revision),String(row.turns),row.updated===null ? null : String(row.updated),String(row.revision));
        }
      }
    }
    db.exec("COMMIT");
  } catch(error) {db.exec("ROLLBACK");throw error;}
}

export function insertRun(db:DatabaseSync,owner:string,story:string,runId:string,revision:string,turns:string,updated:string|null,legacyRevision:string|null=null,requestId:string|null=null) {
  db.prepare(`INSERT INTO story_runs(runId,owner,story,number,revision,turns,updated,legacyRevision,requestId)
    SELECT ?,?,?,COALESCE(MAX(number),0)+1,?,?,?,?,? FROM story_runs WHERE owner=? AND story=?`)
    .run(runId,owner,story,revision,turns,updated,legacyRevision,requestId,owner,story);
}
