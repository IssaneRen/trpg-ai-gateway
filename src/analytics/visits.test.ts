import { test, expect } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readVisits } from "./analytics-store.js";

test("按北京时间和浏览器统计，忽略私人区、KP 与身份事件", async () => {
  const root = await mkdtemp(join(tmpdir(), "visits-"));
  try {
    const common = {receivedAt:"2026-01-02T16:00:00Z",pagePath:"/",anonymousId:"browser",eventName:"page_view"};
    const rows = [
      {...common,receivedAt:"2026-01-02T15:59:59Z",anonymousId:"yesterday"},
      common, {...common,playerId:"reader",pagePath:"/apps/gallery/?private=1"},
      {...common,playerId:"reader",eventName:"click_art"},
      {...common,isKeeper:true}, {...common,pagePath:"/workbench"}, {...common,eventName:"identify"},
    ];
    await writeFile(join(root,"events.jsonl"),rows.map(e=>JSON.stringify(e)).join("\n"));
    const now = new Date("2026-01-02T17:00:00Z");
    const today = await readVisits(root,now,1);
    expect(today).toMatchObject({views:2,accounts:1,actions:1,visitors:1,daily:[{date:"2026-01-03",visitors:1}]});
    expect(JSON.stringify(today)).not.toContain("private");
    expect((await readVisits(root,now,7)).visitors).toBe(2);
  } finally { await rm(root,{recursive:true,force:true}); }
});
