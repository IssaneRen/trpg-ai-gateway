import { rmSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { hashToken, type TokenHashRecord } from "./auth/tokens.js";
import { createApp } from "./server.js";
import type { RuntimeConfig } from "./config.js";
import type { AiProvider, ProviderChatRequest } from "./types.js";

const config: RuntimeConfig = {
  port: 0,
  allowedOrigin: "https://main.example.com",
  wikiEntriesDir: "/unused",
  npcRootDir: "/unused",
  chatMemoryRootDir: "/unused",
  analyticsRootDir: "/unused",
  analyticsMaxEvents: 20000,
  contentRootDir: "/unused",
  contentUploadRootDir: "/unused",
  contentUploadBaseUrl: "/content-assets",
  contentMaxUploadBytes: 1024 * 1024,
  contentMaxImportBytes: 8 * 1024 * 1024,
  workbenchRootDir: "/unused",
  moduleClueContentRootDir: "/unused",
  moduleClueVisibilityRootDir: "/unused",
  tokenHashPepper: "test-pepper",
  supportedPlayerIds: ["pl.cici"],
  tokenHashRecords: [],
  ai: {
    baseUrl: "https://unused.example.com",
    model: "unused",
    apiKey: "unused"
  },
  qqChatbot: {
    playerMap: {},
    adminQqIds: []
  }
};
const keeperToken = "fixture-keeper-token";

class FakeProvider implements AiProvider {
  calls: ProviderChatRequest[] = [];
  constructor(private readonly responses: string[] = ["NPC reply"]) {}

  async chat(request: ProviderChatRequest) {
    this.calls.push(request);
    return { content: this.responses.shift() ?? "NPC reply" };
  }
}

function tokenRecord(
  token: string,
  playerId: string,
  displayName: string,
  isKeeper = false,
  pepper = config.tokenHashPepper
): TokenHashRecord {
  return {
    playerId,
    displayName,
    isKeeper,
    tokenHash: hashToken(token, pepper)
  };
}

function createFixture(overrides: Partial<RuntimeConfig> = {}) {
  const root = mkdtempSync(join(tmpdir(), "trpg-ai-gateway-server-"));
  const wikiEntriesDir = join(root, "wiki");
  const npcRootDir = join(root, "npcs");
  const chatMemoryRootDir = join(root, "chat-memory");
  const analyticsRootDir = join(root, "analytics");
  const contentRootDir = join(root, "content");
  const contentUploadRootDir = join(root, "content-uploads");
  const workbenchRootDir = join(root, "workbench");
  const moduleClueContentRootDir = join(root, "module-clue-content");
  const moduleClueVisibilityRootDir = join(root, "module-clue-visibility");
  const npcDir = join(npcRootDir, "char.claire");
  mkdirSync(wikiEntriesDir, { recursive: true });
  mkdirSync(join(npcDir, "players"), { recursive: true });
  mkdirSync(join(chatMemoryRootDir, "char.claire", "players", "pl.cici"), { recursive: true });
  mkdirSync(join(chatMemoryRootDir, "char.claire", "players", "pl.leina"), { recursive: true });
  mkdirSync(analyticsRootDir, { recursive: true });
  mkdirSync(join(contentRootDir, "blog", "posts"), { recursive: true });
  mkdirSync(join(contentRootDir, "wiki", "entities", "entries"), { recursive: true });
  mkdirSync(contentUploadRootDir, { recursive: true });
  writeFileSync(join(contentRootDir, "blog", "index.json"), "[]\n");
  writeFileSync(join(contentRootDir, "wiki", "entities", "players.json"), "[]\n");
  writeFileSync(join(contentRootDir, "wiki", "entities", "modules.json"), "[]\n");
  writeFileSync(
    join(contentRootDir, "wiki", "index.json"),
    JSON.stringify({ players: [], modules: [], entries: [], lookup: { entryIdByName: {}, playerIdByName: {}, moduleIdByName: {} } })
  );
  mkdirSync(join(moduleClueContentRootDir, "naimen-prologue"), { recursive: true });
  mkdirSync(join(moduleClueVisibilityRootDir, "naimen-prologue"), { recursive: true });
  mkdirSync(join(moduleClueContentRootDir, "drafts"), { recursive: true });
  writeFileSync(
    join(npcDir, "npc.json"),
    JSON.stringify(
      {
        id: "char.claire",
        displayName: "克莱儿",
        role: "NPC",
        tone: "谨慎"
      },
      null,
      2
    )
  );
  const lockedNpcDir = join(npcRootDir, "char.locked");
  mkdirSync(lockedNpcDir, { recursive: true });
  writeFileSync(
    join(lockedNpcDir, "npc.json"),
    JSON.stringify(
      {
        id: "char.locked",
        displayName: "锁定 NPC",
        role: "NPC",
        tone: "沉默",
        supportedPlayerIds: ["pl.leina"]
      },
      null,
      2
    )
  );
  writeFileSync(
    join(npcDir, "ai-context.json"),
    JSON.stringify({ privateDirective: "AI 私有上下文" }, null, 2)
  );
  writeFileSync(
    join(moduleClueContentRootDir, "naimen-prologue", "clues.json"),
    JSON.stringify(
      {
        moduleId: "naimen-prologue",
        moduleName: "奈面序章",
        clues: [
          {
            id: "arrival",
            title: "抵达奈面町",
            summary: "一切记录从抵达开始。",
            detail: "公开给 Cici 的抵达记录。",
            tags: ["序章"],
            thumbnail: "/wiki/images/naimen/arrival.jpg",
            order: 1,
            reveals: ["hidden-letter", "station-clock"],
            revealReasons: {
              "hidden-letter": "抵达后发现只对莱纳开放的密信。",
              "station-clock": "抵达现场能直接看到停摆的站钟。"
            }
          },
          {
            id: "hidden-letter",
            title: "不可见的密信",
            summary: "莱纳才能看到的密信摘要。",
            detail: "这段内容不应该出现在 Cici 的响应里。",
            tags: ["密信"],
            thumbnail: "/wiki/images/naimen/letter.jpg",
            order: 2,
            reveals: ["station-clock"]
          },
          {
            id: "station-clock",
            title: "停摆的站钟",
            summary: "站钟停在同一个时刻。",
            detail: "Cici 可以看到的站钟细节。",
            tags: ["时间"],
            order: 3,
            reveals: []
          }
        ]
      },
      null,
      2
    )
  );
  writeFileSync(
    join(moduleClueVisibilityRootDir, "naimen-prologue", "visibility.json"),
    JSON.stringify(
      {
        version: 1,
        clues: {
          arrival: ["pl.cici"],
          "hidden-letter": ["pl.leina"],
          "station-clock": ["pl.cici"]
        }
      },
      null,
      2
    )
  );
  mkdirSync(join(moduleClueContentRootDir, "keeper-archive"), { recursive: true });
  mkdirSync(join(moduleClueVisibilityRootDir, "keeper-archive"), { recursive: true });
  writeFileSync(
    join(moduleClueContentRootDir, "keeper-archive", "clues.json"),
    JSON.stringify(
      {
        moduleId: "keeper-archive",
        moduleName: "KP 档案",
        clues: [
          {
            id: "keeper-note",
            title: "KP 备忘",
            summary: "只有 KP 和莱纳可以看见。",
            tags: ["管理"],
            order: 1,
            reveals: []
          }
        ]
      },
      null,
      2
    )
  );
  writeFileSync(
    join(moduleClueVisibilityRootDir, "keeper-archive", "visibility.json"),
    JSON.stringify(
      {
        version: 1,
        clues: {
          "keeper-note": ["pl.leina"]
        }
      },
      null,
      2
    )
  );
  mkdirSync(join(moduleClueContentRootDir, "default-visibility"), { recursive: true });
  writeFileSync(
    join(moduleClueContentRootDir, "default-visibility", "clues.json"),
    JSON.stringify(
      {
        moduleId: "default-visibility",
        moduleName: "默认可见性测试",
        clues: [
          {
            id: "entry",
            title: "默认入口",
            summary: "未配置 visibility 时默认对所有 PL 可见。",
            tags: ["入口"],
            order: 1,
            isInitial: true,
            reveals: ["secret"]
          },
          {
            id: "configured-entry",
            title: "显式入口",
            summary: "即使是入口，也应以 visibility 显式配置为准。",
            tags: ["入口"],
            order: 2,
            isInitial: true,
            reveals: []
          },
          {
            id: "secret",
            title: "默认隐藏",
            summary: "未配置 visibility 时不应该默认对 PL 可见。",
            tags: ["隐藏"],
            order: 3,
            reveals: []
          }
        ]
      },
      null,
      2
    )
  );
  mkdirSync(join(moduleClueVisibilityRootDir, "default-visibility"), { recursive: true });
  writeFileSync(
    join(moduleClueVisibilityRootDir, "default-visibility", "visibility.json"),
    JSON.stringify(
      {
        version: 1,
        clues: {
          "configured-entry": ["pl.leina"]
        }
      },
      null,
      2
    )
  );

  const runtimeConfig: RuntimeConfig = {
    ...config,
    wikiEntriesDir,
    npcRootDir,
    chatMemoryRootDir,
    analyticsRootDir,
    contentRootDir,
    contentUploadRootDir,
    workbenchRootDir,
    moduleClueContentRootDir,
    moduleClueVisibilityRootDir,
    supportedPlayerIds: ["pl.cici", "pl.leina"],
    tokenHashRecords: [
      tokenRecord("cici-token", "pl.cici", "Cici"),
      tokenRecord("leina-token", "pl.leina", "莱纳"),
      tokenRecord(keeperToken, "kp", "kp大人", true)
    ],
    ...overrides
  };

  return {
    root,
    npcRootDir,
    chatMemoryRootDir,
    analyticsRootDir,
    contentRootDir,
    contentUploadRootDir,
    moduleClueContentRootDir,
    moduleClueVisibilityRootDir,
    config: runtimeConfig
  };
}

describe("createApp content admin APIs", () => {
  it("requires a keeper token for every admin content route", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const missing = await fetch(`${baseUrl}/api/admin/content/overview`);
      expect(missing.status).toBe(401);

      const player = await fetch(`${baseUrl}/api/admin/content/overview`, {
        headers: { authorization: "Bearer cici-token" }
      });
      expect(player.status).toBe(403);

      const keeper = await fetch(`${baseUrl}/api/admin/content/overview`, {
        headers: { authorization: `Bearer ${keeperToken}` }
      });
      expect(keeper.status).toBe(200);
      expect(await keeper.json()).toEqual({ blogs: [], wikiEntries: [], players: [], modules: [] });
    });
  });

  it("lets keepers create and read blog and Wiki documents", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const headers = {
        authorization: `Bearer ${keeperToken}`,
        "content-type": "application/json"
      };
      const blog = {
        id: "runtime-post",
        title: "运行时文章",
        tags: ["博客"],
        renderMode: "markdown",
        createdAt: "2026-08-25T00:00:00.000Z",
        updatedAt: "2026-08-25T00:00:00.000Z",
        markdown: "# 无需重新部署"
      };
      const blogSave = await fetch(`${baseUrl}/api/admin/content/blog/runtime-post`, {
        method: "PUT",
        headers,
        body: JSON.stringify(blog)
      });
      expect(blogSave.status).toBe(200);
      expect(await blogSave.json()).toMatchObject({ id: "runtime-post", title: "运行时文章" });

      const blogRead = await fetch(`${baseUrl}/api/admin/content/blog/runtime-post`, {
        headers: { authorization: `Bearer ${keeperToken}` }
      });
      expect(blogRead.status).toBe(200);
      expect(await blogRead.json()).toMatchObject({ markdown: "# 无需重新部署\n" });

      const wiki = {
        id: "event.runtime",
        category: "event",
        displayName: "运行时事件",
        summary: "后台写入。",
        content: [{ type: "secret-panel", hiddenMode: "collapse", playerIds: [], blocks: [] }],
        createdAt: "2026-08-25T00:00:00.000Z",
        updatedAt: "2026-08-25T00:00:00.000Z"
      };
      const wikiSave = await fetch(`${baseUrl}/api/admin/content/wiki/event.runtime`, {
        method: "PUT",
        headers,
        body: JSON.stringify(wiki)
      });
      expect(wikiSave.status).toBe(200);
      expect(await wikiSave.json()).toMatchObject({ id: "event.runtime" });

      const overview = await fetch(`${baseUrl}/api/admin/content/overview`, {
        headers: { authorization: `Bearer ${keeperToken}` }
      });
      expect(await overview.json()).toMatchObject({
        blogs: [{ id: "runtime-post", title: "运行时文章" }],
        wikiEntries: [{ id: "event.runtime", displayName: "运行时事件" }]
      });
    });
  });

  it("uploads images and round-trips a ZIP backup for keepers", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const authorization = { authorization: `Bearer ${keeperToken}` };
      const upload = await fetch(`${baseUrl}/api/admin/content/images?fileName=${encodeURIComponent("封面.png")}`, {
        method: "POST",
        headers: { ...authorization, "content-type": "image/png" },
        body: new Uint8Array([137, 80, 78, 71])
      });
      expect(upload.status).toBe(201);
      expect(await upload.json()).toMatchObject({ mimeType: "image/png", size: 4 });

      const exported = await fetch(`${baseUrl}/api/admin/content/export`, { headers: authorization });
      expect(exported.status).toBe(200);
      expect(exported.headers.get("content-type")).toBe("application/zip");
      const archive = await exported.arrayBuffer();
      expect(archive.byteLength).toBeGreaterThan(100);

      const imported = await fetch(`${baseUrl}/api/admin/content/import`, {
        method: "POST",
        headers: { ...authorization, "content-type": "application/zip" },
        body: archive
      });
      expect(imported.status).toBe(200);
      expect(await imported.json()).toMatchObject({ blogPosts: 0, wikiEntries: 0, uploadedFiles: 1 });
    });
  });
});

describe("workbench APIs", () => {
  it("keeps drafts private, publishes only selected works, and encrypts stored data", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const privateUrl = `${baseUrl}/api/admin/workbench`;
      const unauthorized = await fetch(privateUrl);
      expect(unauthorized.status).toBe(401);
      const player = await fetch(privateUrl, { headers: { authorization: "Bearer cici-token" } });
      expect(player.status).toBe(403);
      const kpHeaders = { authorization: `Bearer ${keeperToken}`, "content-type": "application/json" };
      const data = {
        version: 1,
        plans: [{ id: "secret-plan", title: "私人计划", detail: "不能公开", dueDate: "", status: "todo" }],
        learning: [],
        works: [
          { id: "draft", title: "秘密草稿", kind: "novel", summary: "私密", body: "draft secret", coverUrl: "", status: "draft", updatedAt: "2026-09-29" },
          { id: "shared", title: "链接分享", kind: "html", summary: "", body: "shared body", coverUrl: "", status: "unlisted", updatedAt: "2026-09-29" },
          { id: "public", title: "公开作品", kind: "html", summary: "已发布", body: "<h1>Hello</h1>", coverUrl: "", status: "published", updatedAt: "2026-09-29" }
        ]
      };
      const saved = await fetch(privateUrl, { method: "PUT", headers: kpHeaders, body: JSON.stringify(data) });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual(data);
      const disk = await readFile(join(fixture.config.workbenchRootDir, "workbench.v1.enc.json"), "utf8");
      expect(disk).not.toContain("私人计划");
      expect(disk).not.toContain("draft secret");
      const listed = await fetch(`${baseUrl}/api/portfolio`);
      expect(await listed.json()).toEqual([{ id: "public", title: "公开作品", kind: "html", summary: "已发布", coverUrl: "", status: "published", updatedAt: "2026-09-29" }]);
      expect((await fetch(`${baseUrl}/api/portfolio/draft`)).status).toBe(404);
      const shared = await fetch(`${baseUrl}/api/portfolio/shared`);
      expect(shared.headers.get("x-robots-tag")).toContain("noindex");
      expect(await shared.json()).toEqual(data.works[1]);
      expect((await fetch(`${baseUrl}/api/portfolio/public`)).status).toBe(200);
      const reloaded = await fetch(privateUrl, { headers: kpHeaders });
      expect(await reloaded.json()).toEqual(data);
      data.works[1].status = "draft";
      expect((await fetch(privateUrl, { method: "PUT", headers: kpHeaders, body: JSON.stringify(data) })).status).toBe(200);
      expect((await fetch(`${baseUrl}/api/portfolio/shared`)).status).toBe(404);
    });
  });
});

async function withServer<T>(
  runtimeConfig: RuntimeConfig,
  provider: AiProvider,
  fn: (baseUrl: string) => Promise<T>
) {
  const app = createApp(runtimeConfig, { provider });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("server address unavailable");
  try {
    return await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => app.close(() => resolve()));
  }
}

describe("圣诞树交换礼物", () => {
  it("校验真实账号与来源，同一机会的并发请求只抽一次，重启后仍可按请求编号读回", async () => {
    const { Accounts } = await import("./auth/accounts.js");
    const fixture = createFixture();
    try {
      const store = await Accounts.open(fixture.config);
      const [owner,member,other] = await Promise.all(["pine","snow","star"].map(async id => {
        await store.create(id,id,"test-password");
        return {cookie:"__Host-issane=" + await store.login(id,"test-password"),
          "x-christmas-account":id,"content-type":"application/json"};
      }));
      await store.edit("pine",{nickname:"青松",avatar:"data:image/png;base64,AQID"});
      store.db.close();
      const path = "/api/christmas/trees";
      let treePath = "";
      let received = "";
      await withServer(fixture.config,new FakeProvider(),async base => {
        const url = base + path;
        expect((await fetch(url)).status).toBe(401);
        const post = (url:string,headers:Record<string,string>,body:unknown,method="POST") =>
          fetch(url,{method,headers,body:JSON.stringify(body)});
        expect((await post(url,{cookie:owner.cookie,"content-type":"application/json"},{})).status).toBe(403);
        expect((await post(url,{...owner,origin:"https://other.example"},{})).status).toBe(403);
        expect((await post(url,{...owner,"x-christmas-account":"snow"},{})).status).toBe(403);
        const creation = await Promise.all([post(url,owner,{}),post(url,owner,{})]);
        expect(creation.map(r=>r.status).sort()).toEqual([200,409]);
        const {id} = await creation.find(r=>r.ok)!.json();
        treePath = path + "/" + id;
        const tree = base + treePath;
        expect((await fetch(tree,{headers:other})).status).toBe(403);
        expect((await fetch(tree+"/candidates",{headers:owner})).status).toBe(200);
        const avatar = base + "/api/christmas/avatars/pine";
        expect((await fetch(avatar)).status).toBe(401);
        expect((await fetch(avatar,{headers:member})).headers.get("content-type")).toBe("image/png");
        expect((await post(tree+"/members",owner,{ids:["snow"]},"PUT")).status).toBe(200);
        expect((await post(tree+"/drawing",member,{drawing:true},"PUT")).status).toBe(403);
        expect((await post(tree+"/drawing",owner,{drawing:true},"PUT")).status).toBe(200);
        const limit = {account:"snow",limit:1};
        expect((await post(tree+"/gift-limit",member,limit,"PUT")).status).toBe(403);
        expect((await post(tree+"/gift-limit",owner,limit,"PUT")).status).toBe(200);
        const raced = await Promise.all(["a","b"].map(requestId=>post(tree+"/gifts",member,{requestId})));
        expect(raced.map(r=>r.status).sort()).toEqual([200,409]);
        const {gifts} = await raced.find(r=>r.ok)!.json();
        const deletion = {sender:"snow",ids:[gifts[0].id]};
        expect((await post(tree+"/remove-gifts",member,deletion,"PUT")).status).toBe(403);
        expect((await post(tree+"/remove-gifts",owner,deletion,"PUT")).status).toBe(200);
        const pending = await Promise.all([1,2].map(() => post(tree+"/gifts",member,{requestId:"give",sender:"pine"})));
        for (const res of pending) expect(await res.json()).toMatchObject({chances:1,gifts:[{sender:{id:"snow"}}]});
        for (const requestId of ["1","2"]) {
          const response = await post(tree+"/gifts",owner,{requestId,message:"秘密卡片",name:"雪球"});
          expect(await response.text()).not.toMatch(/秘密卡片|雪球/);
        }
        const competing = await Promise.all(["first","second"].map(requestId=>post(tree+"/draw",member,{requestId})));
        expect(competing.map(r=>r.status).sort()).toEqual([200,409]);
        received = competing[0].ok ? "first" : "second";
        const result = await competing.find(r=>r.ok)!.json();
        expect(result).toMatchObject({tree:{giftCount:2,chances:0},draw:{name:"雪球",message:"秘密卡片"}});
        expect(await (await fetch(tree,{headers:owner})).text()).not.toMatch(/秘密卡片|雪球/);
      });
      await withServer(fixture.config,new FakeProvider(),async base => {
        const replay = await fetch(base+treePath+"/draw",{
          method:"POST",headers:member,body:JSON.stringify({requestId:received}),
        });
        expect(await replay.json()).toMatchObject({tree:{giftCount:2,chances:0},draw:{name:"雪球",message:"秘密卡片"}});
      });
    } finally { rmSync(fixture.root,{recursive:true,force:true}); }
  });
});

describe("FU shared writing desks", () => {
  it("isolates shared images and enforces the per-desk, per-uploader quota atomically", async () => {
    const { Accounts } = await import("./auth/accounts.js");
    const fixture = createFixture();
    try {
      const accounts = await Accounts.open(fixture.config);
      const [owner, member, other] = await Promise.all(["gm", "bob", "eve"].map(async id => {
        await accounts.create(id, id, "test-password");
        return { cookie: "__Host-issane=" + await accounts.login(id, "test-password"), "x-fu-account": id };
      }));
      accounts.db.close();
      const desks = "/api/writing/tables";
      const path = desks + "/gm/assets";
      const mb = 1024 * 1024;
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
      const full = Buffer.alloc(mb);
      png.copy(full);
      let id = "";
      await withServer(fixture.config, new FakeProvider(), async base => {
        for (const headers of [owner, member])
          expect((await fetch(base + desks, { method:"POST", headers })).status).toBe(200);
        const invite = (ids: string[]) => fetch(base + desks + "/gm/members", {
          method: "PUT", headers: owner, body: JSON.stringify(ids),
        });
        await invite(["bob", "eve"]);
        const post = (body: BodyInit, headers = member, url = path) =>
          fetch(base + url + "?name=port.png", { method: "POST", headers, body });
        expect((await post("<svg/>")).status).toBe(400);
        expect((await post(Buffer.concat([full, png]))).status).toBe(413);
        id = (await (await post(full)).json()).id;
        const image = path + "/" + id;
        expect((await fetch(base + image)).status).toBe(401);
        expect((await fetch(base + image, { method:"DELETE", headers:other })).status).toBe(403);
        expect((await fetch(base + image.replace("/gm/", "/bob/"), { headers:member })).status).toBe(404);
        for (let n = 1; n < 79; n++) expect((await post(full)).status).toBe(200);
        const race = await Promise.all([post(full), post(full)]);
        expect(race.map(r => r.status).sort()).toEqual([200, 413]);
        expect((await post(png)).status).toBe(413);
        expect((await post(png, owner)).status).toBe(200);
        expect((await post(png, member, desks + "/bob/assets")).status).toBe(200);
        const list = await (await fetch(base + path, { headers:member })).json();
        expect(list.used).toBe(80 * mb);
        expect(list.items).toHaveLength(81);
        expect(list.items[0]).not.toHaveProperty("data");
        expect((await fetch(base + path + "/" + list.items[1].id, { method:"DELETE", headers:member })).status).toBe(200);
        expect((await post(full)).status).toBe(200);
        await invite([]);
        expect((await fetch(base + image, { headers:member })).status).toBe(403);
        expect((await post(png)).status).toBe(403);
        expect((await (await fetch(base + desks + "/gm", { headers:owner })).json()).rev).toBe(0);
      });
      await withServer(fixture.config, new FakeProvider(), async base => {
        const url = base + path + "/" + id;
        const image = await fetch(url, { headers:owner });
        expect(image.headers.get("content-type")).toBe("image/png");
        expect(Buffer.from(await image.arrayBuffer()).equals(full)).toBe(true);
        expect((await fetch(url, { method:"DELETE", headers:owner })).status).toBe(200);
      });
    } finally { rmSync(fixture.root, { recursive:true, force:true }); }
  }, 20000);

  it("freezes synced drafts, serializes competing saves and limits updates to the latest session", async () => {
    const { Accounts } = await import("./auth/accounts.js");
    const Y = await import("yjs");
    const fixture = createFixture();
    try {
      const db = await Accounts.open(fixture.config);
      await db.create("archivist","团长","test-password");
      const headers = {cookie:"__Host-issane="+await db.login("archivist","test-password"),"x-fu-account":"archivist"};
      db.db.close();
      const room = "/api/writing/tables/archivist";
      const url = room + "/archives";
      let firstSnapshot: string;
      await withServer(fixture.config,new FakeProvider(),async base => {
        const post = (path:string, body?: BodyInit) => fetch(base+path,{method:"POST",headers,body});
        const save = (mode:string,rev:number,episode:number,version:number,name="") =>
          post(url,JSON.stringify({mode,rev,episode,version,name}));
        expect((await post("/api/writing/tables")).status).toBe(200);
        expect(await (await fetch(base+url,{headers})).json()).toEqual([]);
        expect((await save("update",0,0,0)).status).toBe(400);
        const draft = new Y.Doc();
        const add = async (note:string) => {
          draft.getText("sessionSummary").insert(0,note);
          expect((await post(room,new Uint8Array(Y.encodeStateAsUpdate(draft)))).status).toBe(200);
        };
        await add("抵达港口");
        expect((await save("create",0,0,0)).status).toBe(409);
        const both = await Promise.all([save("create",1,0,0),save("create",1,0,0)]);
        expect(both.map(r=>r.status).sort()).toEqual([200,409]);
        const first=await (await fetch(base+url+"/1",{headers})).json();
        firstSnapshot=first.snapshot;
        expect(first.name).toMatch(/^团长的共写桌 · .+ · 第1集$/);
        expect((await save("create",1,1,1)).status).toBe(409);
        await add("到灯塔");
        expect((await save("create",2,1,1,"潮声")).status).toBe(200);
        await add("归来");
        expect((await save("update",3,1,1)).status).toBe(409);
        expect((await save("update",3,2,1,"夜归")).status).toBe(200);
        expect((await save("update",3,2,1)).status).toBe(409);
        expect((await fetch(base+url+"/2")).status).toBe(401);
      });
      await withServer(fixture.config,new FakeProvider(),async base => {
        const list=await (await fetch(base+url,{headers})).json();
        expect(list.map((e:{episode:number})=>e.episode)).toEqual([2,1]);
        expect(list[0]).toMatchObject({name:"夜归",version:2});
        const older=await (await fetch(base+url+"/1",{headers})).json();
        expect(older.snapshot).toBe(firstSnapshot);
      });
    } finally { rmSync(fixture.root,{recursive:true,force:true}); }
  });
  it("merges four independent writers, replays retries and enforces membership across restarts", async () => {
    const { Accounts } = await import("./auth/accounts.js");
    const Y = await import("yjs");
    const fixture = createFixture();
    const accounts = await Accounts.open(fixture.config);
    const names = ["owner", "bob", "cici", "dan", "outside"];
    const clients = await Promise.all(names.map(async name => {
      await accounts.create(name, name, "test-password");
      return { cookie: "__Host-issane=" + await accounts.login(name, "test-password"), "x-fu-account": name };
    }));
    accounts.db.close();
    const desks = "/api/writing/tables";
    const path = desks + "/owner";
    const docs = names.slice(0,4).map(name => {
      const doc = new Y.Doc();
      doc.getText("notes").insert(0, name + " ");
      doc.getMap("map").set(name, "mark");
      return doc;
    });
    const updates = docs.map(doc => Buffer.from(Y.encodeStateAsUpdate(doc)));
    await withServer(fixture.config, new FakeProvider(), async base => {
      expect((await fetch(base + path)).status).toBe(401);
      expect((await fetch(base + desks, { method:"POST", headers:clients[0] })).status).toBe(200);
      const members = (headers: typeof clients[number], names: string[]) => fetch(base + path + "/members", {
        method:"PUT", headers, body: JSON.stringify(names),
      });
      expect((await members(clients[0], names.slice(1,4))).status).toBe(200);
      expect((await members(clients[1], ["outside"])).status).toBe(403);
      const write = (i: number, body: Buffer) => fetch(base + path, {method:"POST", headers:clients[i], body:new Uint8Array(body)});
      expect((await write(4,updates[0])).status).toBe(403);
      const writes = await Promise.all(updates.map((update,i) => write(i,update)));
      expect(writes.map(r=>r.status)).toEqual([200,200,200,200]);
      expect((await write(0,updates[0])).status).toBe(200);
      for (const [i,doc] of docs.entries()) {
        const vector = Buffer.from(Y.encodeStateVector(doc)).toString("base64");
        const remote = await (await fetch(base + path + "?vector=" + encodeURIComponent(vector), { headers:clients[i] })).json();
        Y.applyUpdate(doc,Buffer.from(remote.snapshot,"base64"));
        expect(doc.getText("notes").toString().trim().split(" ").sort()).toEqual(names.slice(0,4).sort());
        expect(doc.getMap("map").size).toBe(4);
        expect(await (await fetch(base + path + "?rev=" + remote.rev, {headers:clients[i]})).json()).toEqual({rev:remote.rev});
      }
      expect(new Set(docs.map(doc=>doc.getText("notes").toString())).size).toBe(1);
      expect((await members(clients[0], ["bob","cici"])).status).toBe(200);
      expect((await write(3,updates[3])).status).toBe(403);
      expect((await fetch(base + path, {headers:{...clients[0], "x-fu-account":"bob"}})).status).toBe(403);
    });
    await withServer(fixture.config,new FakeProvider(),async base => {
      expect((await fetch(base + path, {headers:clients[3]})).status).toBe(403);
      const remote = await (await fetch(base + path, {headers:clients[1]})).json();
      const reopened = new Y.Doc();
      Y.applyUpdate(reopened,Buffer.from(remote.snapshot,"base64"));
      expect(reopened.getText("notes").toString()).toBe(docs[0].getText("notes").toString());
    });
  });
});

describe("public music library", () => {
  it("keeps published scores across restarts, deduplicates retries and requires a session to publish", async () => {
    const fixture = createFixture({ workbenchRootDir: mkdtempSync(join(tmpdir(), "music-test-")) });
    const inst = { name: "Bass", wave: "triangle", duty: .5, attack: 0, decay: 0, sustain: 15, release: 3, volume: 15, sweep: 0, vibDepth: 0, vibSpeed: 4, arp: null, noiseShort: false };
    const score = { format: "chiptune-studio", version: 1, title: "测试曲", bpm: 125, speed: 6, instruments: [inst], order: [0],
      patterns: [{ rows: 1, cells: [Array(4).fill([48, 0, null, null, null])] }] };
    const path = "/api/music/songs";
    await withServer(fixture.config, new FakeProvider(), async base => {
      const post = (token: string, body: unknown) => fetch(base + path, { method: "POST", headers: token ? { authorization: "Bearer " + token } : {}, body: JSON.stringify(body) });
      expect((await post("", score)).status).toBe(401);
      expect((await post("invalid-token", score)).status).toBe(401);
      expect((await post("cici-token", {})).status).toBe(400);
      expect((await post("cici-token", score)).status).toBe(200);
      expect((await post("cici-token", score)).status).toBe(200);
    });
    await withServer(fixture.config, new FakeProvider(), async base => {
      expect(await (await fetch(base + path)).json()).toEqual({ songs: [{ id: 1, title: score.title }], more: false });
      expect(await (await fetch(base + path + "/1")).json()).toEqual(score);
    });
  });
});

describe("private reader library", () => {
  it("requires a keeper for the catalog and the file", async () => {
    const fixture = createFixture();
    const id = "a".repeat(64);
    const dir = join(fixture.config.workbenchRootDir, "reader-books", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "book.json"), JSON.stringify({ sha256: id }));
    writeFileSync(join(dir, "body.bin"), "reader-test");
    await withServer(fixture.config, new FakeProvider(), async base => {
      const catalog = base + "/api/admin/reader-books";
      const headers = { authorization: "Bearer " + keeperToken };
      for (const url of [catalog, catalog + "/" + id]) {
        expect((await fetch(url)).status).toBe(401);
        expect((await fetch(url, { headers: { authorization: "Bearer cici-token" } })).status).toBe(403);
      }
      expect(await (await fetch(catalog, { headers })).json()).toEqual([{ sha256: id }]);
      expect(await (await fetch(catalog + "/" + id, { headers })).text()).toBe("reader-test");
    });
  });
});

describe("createApp CORS", () => {
  it("allows preflight requests from the configured origin", async () => {
    const app = createApp(config);
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    const address = app.address();
    if (!address || typeof address === "string") throw new Error("server address unavailable");

    const response = await fetch(`http://127.0.0.1:${address.port}/api/chat`, {
      method: "OPTIONS",
      headers: {
        origin: "https://main.example.com",
        "access-control-request-method": "POST"
      }
    });

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://main.example.com");
    expect(response.headers.get("access-control-allow-methods")).toBe("GET, POST, PUT, DELETE, OPTIONS");
    expect(response.headers.get("access-control-allow-headers")).toBe("content-type, authorization");
    await new Promise<void>((resolve) => app.close(() => resolve()));
  });

  it("allows preflight requests from any configured comma-separated origin", async () => {
    const app = createApp({
      ...config,
      allowedOrigin: "https://issane.cn,https://www.issane.cn"
    });
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    const address = app.address();
    if (!address || typeof address === "string") throw new Error("server address unavailable");

    const response = await fetch(`http://127.0.0.1:${address.port}/api/chat`, {
      method: "OPTIONS",
      headers: {
        origin: "https://www.issane.cn",
        "access-control-request-method": "POST"
      }
    });

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://www.issane.cn");
    await new Promise<void>((resolve) => app.close(() => resolve()));
  });
});

describe("createApp analytics APIs", () => {
  it("records analytics events with the bearer session display name", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/analytics/events`, {
        method: "POST",
        headers: {
          authorization: "Bearer cici-token",
          "content-type": "application/json",
          "user-agent": "Vitest Browser",
          "x-real-ip": "203.0.113.9"
        },
        body: JSON.stringify({
          eventName: "page_view",
          eventTime: "2026-07-09T10:00:00.000Z",
          anonymousId: "anon-cici",
          sessionId: "session-cici",
          pagePath: "/blog",
          pageUrl: "https://main.example.com/blog",
          pageTitle: "博客杂谈",
          referrer: "https://ref.example.com",
          properties: { source: "route" }
        })
      });

      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ ok: true });

      const raw = await readFile(join(fixture.analyticsRootDir, "events.jsonl"), "utf-8");
      const stored = JSON.parse(raw.trim());
      expect(stored).toMatchObject({
        eventName: "page_view",
        eventTime: "2026-07-09T10:00:00.000Z",
        anonymousId: "anon-cici",
        sessionId: "session-cici",
        pagePath: "/blog",
        pageUrl: "https://main.example.com/blog",
        pageTitle: "博客杂谈",
        referrer: "https://ref.example.com",
        properties: { source: "route" },
        playerId: "pl.cici",
        playerDisplayName: "Cici",
        isKeeper: false,
        ip: "203.0.113.9",
        userAgent: "Vitest Browser"
      });
      expect(stored.eventId).toMatch(/^evt_/);
      expect(Date.parse(stored.receivedAt)).toBeGreaterThan(Date.now() - 60000);
    });
  });

  it("summarizes analytics for keeper tokens without exposing raw ip values", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      for (const event of [
        {
          headers: { authorization: "Bearer cici-token" },
          body: {
            eventName: "page_view",
            eventTime: "2026-07-09T10:00:00.000Z",
            anonymousId: "anon-cici",
            sessionId: "session-cici",
            pagePath: "/blog",
            pageTitle: "博客杂谈"
          }
        },
        {
          headers: {},
          body: {
            eventName: "click_blog_card",
            eventTime: "2026-07-09T10:01:00.000Z",
            anonymousId: "anon-guest",
            sessionId: "session-guest",
            pagePath: "/blog",
            properties: { postId: "report.invite-to-dance-20260607" }
          }
        }
      ]) {
        const response = await fetch(`${baseUrl}/api/analytics/events`, {
          method: "POST",
          headers: {
            ...event.headers,
            "content-type": "application/json",
            "x-real-ip": "198.51.100.8"
          },
          body: JSON.stringify(event.body)
        });
        expect(response.status).toBe(202);
      }

      const missing = await fetch(`${baseUrl}/api/analytics/summary`);
      expect(missing.status).toBe(401);

      const player = await fetch(`${baseUrl}/api/analytics/summary`, {
        headers: { authorization: "Bearer cici-token" }
      });
      expect(player.status).toBe(403);

      const keeper = await fetch(`${baseUrl}/api/analytics/summary`, {
        headers: { authorization: `Bearer ${keeperToken}` }
      });
      expect(keeper.status).toBe(200);
      const body = await keeper.json();
      expect(body).toMatchObject({
        totals: {
          events: 2,
          pageViews: 1,
          clicks: 1,
          uniqueVisitors: 2
        },
        topPages: [{ pagePath: "/blog", pv: 1, uv: 1 }],
        topClicks: [{ eventName: "click_blog_card", pv: 1, uv: 1 }],
        players: [{ displayName: "Cici", playerId: "pl.cici", events: 1 }]
      });
      expect(JSON.stringify(body)).not.toContain("198.51.100.8");
      expect(JSON.stringify(body)).not.toContain("ip");
    });
  });

  it("keeps only the most recent analytics events when the retention limit is reached", async () => {
    const fixture = createFixture({ analyticsMaxEvents: 2 });
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      for (const pagePath of ["/first", "/second", "/third"]) {
        const response = await fetch(`${baseUrl}/api/analytics/events`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            eventName: "page_view",
            anonymousId: `anon-${pagePath}`,
            sessionId: `session-${pagePath}`,
            pagePath
          })
        });
        expect(response.status).toBe(202);
      }

      const raw = await readFile(join(fixture.analyticsRootDir, "events.jsonl"), "utf-8");
      const pagePaths = raw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).pagePath);
      expect(pagePaths).toEqual(["/second", "/third"]);
    });
  });
});

describe("createApp module clue APIs", () => {
  it("lists clue modules visible to the bearer session", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const playerResponse = await fetch(`${baseUrl}/api/module-clues`, {
        headers: { authorization: "Bearer cici-token" }
      });
      expect(playerResponse.status).toBe(200);
      expect(await playerResponse.json()).toEqual({
        modules: [
          { id: "naimen-prologue", name: "奈面序章" },
          { id: "default-visibility", name: "默认可见性测试" }
        ]
      });

      const leinaResponse = await fetch(`${baseUrl}/api/module-clues`, {
        headers: { authorization: "Bearer leina-token" }
      });
      expect(leinaResponse.status).toBe(200);
      expect(await leinaResponse.json()).toEqual({
        modules: [
          { id: "keeper-archive", name: "KP 档案" },
          { id: "naimen-prologue", name: "奈面序章" },
          { id: "default-visibility", name: "默认可见性测试" }
        ]
      });

      const keeperResponse = await fetch(`${baseUrl}/api/module-clues`, {
        headers: { authorization: `Bearer ${keeperToken}` }
      });
      expect(keeperResponse.status).toBe(200);
      expect(await keeperResponse.json()).toEqual({
        modules: [
          { id: "keeper-archive", name: "KP 档案" },
          { id: "naimen-prologue", name: "奈面序章" },
          { id: "default-visibility", name: "默认可见性测试" }
        ]
      });
    });
  });

  it("rejects missing bearer tokens when listing clue modules", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/module-clues`);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    });
  });

  it("filters clue payload and tags to the bearer player's visible clues", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/module-clues/naimen-prologue`, {
        headers: { authorization: "Bearer cici-token" }
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.module).toEqual({ id: "naimen-prologue", name: "奈面序章" });
      expect(body.clues.map((clue: { id: string }) => clue.id)).toEqual([
        "arrival",
        "station-clock"
      ]);
      expect(body.edges).toEqual([
        {
          id: "arrival->station-clock",
          source: "arrival",
          target: "station-clock",
          reason: "抵达现场能直接看到停摆的站钟。"
        }
      ]);
      expect(body.tags).toEqual(["序章", "时间"]);
      expect(JSON.stringify(body)).not.toContain("不可见的密信");
      expect(JSON.stringify(body)).not.toContain("莱纳才能看到");
      expect(JSON.stringify(body)).not.toContain("这段内容不应该出现在 Cici");
      expect(JSON.stringify(body)).not.toContain("密信");
      expect(JSON.stringify(body)).not.toContain("letter.jpg");
    });
  });

  it("defaults only initial clues to all supported players when visibility is unset", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const playerResponse = await fetch(`${baseUrl}/api/module-clues/default-visibility`, {
        headers: { authorization: "Bearer cici-token" }
      });
      expect(playerResponse.status).toBe(200);
      const playerBody = await playerResponse.json();
      expect(playerBody.clues.map((clue: { id: string }) => clue.id)).toEqual(["entry"]);
      expect(playerBody.edges).toEqual([]);
      expect(playerBody.tags).toEqual(["入口"]);

      const keeperResponse = await fetch(`${baseUrl}/api/module-clues/default-visibility`, {
        headers: { authorization: `Bearer ${keeperToken}` }
      });
      expect(keeperResponse.status).toBe(200);
      const keeperBody = await keeperResponse.json();
      expect(keeperBody.clues.find((clue: { id: string }) => clue.id === "entry").visiblePlayerIds).toEqual([
        "pl.cici",
        "pl.leina"
      ]);
      expect(keeperBody.clues.find((clue: { id: string }) => clue.id === "configured-entry").visiblePlayerIds).toEqual([
        "pl.leina"
      ]);
      expect(keeperBody.clues.find((clue: { id: string }) => clue.id === "secret").visiblePlayerIds).toEqual([]);
    });
  });

  it("does not expose module metadata when a player requests an invisible clue module directly", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/module-clues/keeper-archive`, {
        headers: { authorization: "Bearer cici-token" }
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "forbidden" });
    });
  });

  it("uses supported player ids, not every token record, for default initial clue visibility metadata", async () => {
    const fixture = createFixture({
      supportedPlayerIds: ["pl.cici"],
      tokenHashRecords: [
        tokenRecord("cici-token", "pl.cici", "Cici"),
        tokenRecord("legacy-token", "pl.legacy", "Legacy"),
        tokenRecord(keeperToken, "kp", "kp大人", true)
      ]
    });

    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/module-clues/default-visibility`, {
        headers: { authorization: `Bearer ${keeperToken}` }
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.clues.find((clue: { id: string }) => clue.id === "entry").visiblePlayerIds).toEqual(["pl.cici"]);
      expect(body.players).toEqual([{ id: "pl.cici", name: "Cici" }]);
    });
  });

  it("returns all clue payload and visibility metadata to keeper tokens", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/module-clues/naimen-prologue`, {
        headers: { authorization: `Bearer ${keeperToken}` }
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.clues.map((clue: { id: string }) => clue.id)).toEqual([
        "arrival",
        "hidden-letter",
        "station-clock"
      ]);
      expect(body.clues.find((clue: { id: string }) => clue.id === "hidden-letter").visiblePlayerIds).toEqual(["pl.leina"]);
      expect(body.tags).toEqual(["序章", "密信", "时间"]);
    });
  });

  it("lets keeper tokens update clue visibility and rejects player tokens", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const playerUpdate = await fetch(`${baseUrl}/api/module-clues/naimen-prologue/visibility/hidden-letter`, {
        method: "PUT",
        headers: { authorization: "Bearer cici-token", "content-type": "application/json" },
        body: JSON.stringify({ playerIds: ["pl.cici"] })
      });
      expect(playerUpdate.status).toBe(403);

      const keeperUpdate = await fetch(`${baseUrl}/api/module-clues/naimen-prologue/visibility/hidden-letter`, {
        method: "PUT",
        headers: { authorization: `Bearer ${keeperToken}`, "content-type": "application/json" },
        body: JSON.stringify({ playerIds: ["pl.cici"] })
      });
      expect(keeperUpdate.status).toBe(200);
      expect(await keeperUpdate.json()).toEqual({ ok: true });

      const refreshed = await fetch(`${baseUrl}/api/module-clues/naimen-prologue`, {
        headers: { authorization: "Bearer cici-token" }
      });
      const body = await refreshed.json();
      expect(body.clues.map((clue: { id: string }) => clue.id)).toEqual([
        "arrival",
        "hidden-letter",
        "station-clock"
      ]);
    });
  });

  it("writes keeper visibility updates only to the visibility root", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/module-clues/naimen-prologue/visibility/hidden-letter`, {
        method: "PUT",
        headers: { authorization: `Bearer ${keeperToken}`, "content-type": "application/json" },
        body: JSON.stringify({ playerIds: ["pl.cici"] })
      });

      expect(response.status).toBe(200);
      const visibility = JSON.parse(
        await readFile(join(fixture.moduleClueVisibilityRootDir, "naimen-prologue", "visibility.json"), "utf-8")
      );
      expect(visibility.clues["hidden-letter"]).toEqual(["pl.cici"]);
      await expect(
        readFile(join(fixture.moduleClueContentRootDir, "naimen-prologue", "visibility.json"), "utf-8")
      ).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("rejects unsafe module and clue path segments", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      for (const moduleId of ["%252E", "%252E%252E", "..%2Fx", "x%2Fy", "x%5Cy"]) {
        const response = await fetch(`${baseUrl}/api/module-clues/${moduleId}`, {
          headers: { authorization: "Bearer cici-token" }
        });
        expect(response.status).toBe(400);
      }

      for (const clueId of ["%252E", "%252E%252E", "..%2Fx", "x%2Fy", "x%5Cy"]) {
        const response = await fetch(`${baseUrl}/api/module-clues/naimen-prologue/visibility/${clueId}`, {
          method: "PUT",
          headers: { authorization: `Bearer ${keeperToken}`, "content-type": "application/json" },
          body: JSON.stringify({ playerIds: ["pl.cici"] })
        });
        expect(response.status).toBe(400);
      }
    });
  });

  it("rejects unknown playerIds and client-submitted playerId in visibility updates", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const unknownPlayer = await fetch(`${baseUrl}/api/module-clues/naimen-prologue/visibility/arrival`, {
        method: "PUT",
        headers: { authorization: `Bearer ${keeperToken}`, "content-type": "application/json" },
        body: JSON.stringify({ playerIds: ["pl.unknown"] })
      });
      expect(unknownPlayer.status).toBe(400);

      const spoofedIdentity = await fetch(`${baseUrl}/api/module-clues/naimen-prologue/visibility/arrival`, {
        method: "PUT",
        headers: { authorization: `Bearer ${keeperToken}`, "content-type": "application/json" },
        body: JSON.stringify({ playerId: "pl.cici", playerIds: ["pl.cici"] })
      });
      expect(spoofedIdentity.status).toBe(400);
    });
  });
});

describe("createApp auth and npc chat APIs", () => {
  it("returns the session for a valid bearer token and hides token material", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/session`, {
        method: "POST",
        headers: { authorization: "Bearer cici-token" }
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ playerId: "pl.cici", displayName: "Cici", isKeeper: false });
      expect(JSON.stringify(body)).not.toContain("token");
    });
  });

  it("returns one unauthorized shape for missing and invalid bearer tokens", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const missing = await fetch(`${baseUrl}/api/session`, { method: "POST" });
      const invalid = await fetch(`${baseUrl}/api/session`, {
        method: "POST",
        headers: { authorization: "Bearer wrong-token" }
      });

      expect(missing.status).toBe(401);
      expect(invalid.status).toBe(401);
      expect(await missing.json()).toEqual({ error: "unauthorized" });
      expect(await invalid.json()).toEqual({ error: "unauthorized" });
    });
  });

  it("rejects token records whose playerId is not supported", async () => {
    const fixture = createFixture({
      supportedPlayerIds: ["pl.cici"],
      tokenHashRecords: [tokenRecord("outsider-token", "pl.outsider", "Outsider")]
    });
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/session`, {
        method: "POST",
        headers: { authorization: "Bearer outsider-token" }
      });

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    });
  });

  it("forbids client-submitted playerId in chat bodies", async () => {
    const fixture = createFixture();
    const provider = new FakeProvider();
    await withServer(fixture.config, provider, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { authorization: "Bearer cici-token", "content-type": "application/json" },
        body: JSON.stringify({ npcId: "char.claire", playerId: "pl.leina", message: "hello" })
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "playerId is not allowed" });
      expect(provider.calls).toHaveLength(0);
    });
  });

  it("forbids keeper tokens from direct npc chat, history, and delete", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const headers = { authorization: `Bearer ${keeperToken}`, "content-type": "application/json" };
      const chat = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({ npcId: "char.claire", message: "hello" })
      });
      const history = await fetch(`${baseUrl}/api/chat/history?npcId=char.claire`, { headers });
      const deleted = await fetch(`${baseUrl}/api/chat/history`, {
        method: "DELETE",
        headers,
        body: JSON.stringify({ npcId: "char.claire" })
      });

      expect(chat.status).toBe(403);
      expect(history.status).toBe(403);
      expect(deleted.status).toBe(403);
    });
  });

  it("lists npcs without exposing ai-context", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/npcs`, {
        headers: { authorization: "Bearer cici-token" }
      });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({
        npcs: [{ id: "char.claire", displayName: "克莱儿", role: "NPC", tone: "谨慎" }]
      });
      expect(JSON.stringify(body)).not.toContain("AI 私有上下文");
    });
  });

  it("filters npcs and chat actions by the bearer player's npc access", async () => {
    const fixture = createFixture();
    const provider = new FakeProvider();
    await withServer(fixture.config, provider, async (baseUrl) => {
      const list = await fetch(`${baseUrl}/api/npcs`, {
        headers: { authorization: "Bearer cici-token" }
      });
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual({
        npcs: [{ id: "char.claire", displayName: "克莱儿", role: "NPC", tone: "谨慎" }]
      });

      const chat = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { authorization: "Bearer cici-token", "content-type": "application/json" },
        body: JSON.stringify({ npcId: "char.locked", message: "有人吗？" })
      });
      expect(chat.status).toBe(403);
      expect(provider.calls).toHaveLength(0);
    });
  });

  it("scopes history to the bearer player, caps limit, rejects traversal, and deletes only that scope", async () => {
    const fixture = createFixture();
    const ciciDir = join(fixture.chatMemoryRootDir, "char.claire", "players", "pl.cici");
    const leinaDir = join(fixture.chatMemoryRootDir, "char.claire", "players", "pl.leina");
    const ciciLines = Array.from({ length: 201 }, (_, index) =>
      JSON.stringify({ timestamp: `t-${index}`, role: "user", content: `cici-${index}` })
    );
    writeFileSync(join(ciciDir, "full_log.log"), `${ciciLines.join("\n")}\n`);
    writeFileSync(join(ciciDir, "current_context.md"), "cici context");
    writeFileSync(
      join(leinaDir, "full_log.log"),
      `${JSON.stringify({ timestamp: "t-other", role: "user", content: "leina secret" })}\n`
    );

    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const history = await fetch(`${baseUrl}/api/chat/history?npcId=char.claire&limit=999`, {
        headers: { authorization: "Bearer cici-token" }
      });
      expect(history.status).toBe(200);
      const historyBody = await history.json();
      expect(historyBody.messages).toHaveLength(200);
      expect(historyBody.messages[0].content).toBe("cici-1");
      expect(JSON.stringify(historyBody)).not.toContain("leina secret");

      const traversal = await fetch(`${baseUrl}/api/chat/history?npcId=../char.claire`, {
        headers: { authorization: "Bearer cici-token" }
      });
      expect(traversal.status).toBe(400);

      const deleted = await fetch(`${baseUrl}/api/chat/history`, {
        method: "DELETE",
        headers: { authorization: "Bearer cici-token", "content-type": "application/json" },
        body: JSON.stringify({ npcId: "char.claire" })
      });
      expect(deleted.status).toBe(200);

      const backups = readdirSync(ciciDir).filter((name) =>
        /^full_log_backup_\d{12}\.log$/.test(name)
      );
      expect(backups).toHaveLength(1);
      await expect(stat(join(ciciDir, "current_context.md"))).rejects.toMatchObject({
        code: "ENOENT"
      });
      expect(await readFile(join(leinaDir, "full_log.log"), "utf-8")).toContain("leina secret");
    });
  });

  it("compresses oversized current context before posting chat", async () => {
    const fixture = createFixture();
    const ciciDir = join(fixture.chatMemoryRootDir, "char.claire", "players", "pl.cici");
    writeFileSync(join(ciciDir, "current_context.md"), `x`.repeat(10 * 1024 * 1024 + 1));
    const provider = new FakeProvider(["compressed context", "after compression reply"]);

    await withServer(fixture.config, provider, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { authorization: "Bearer cici-token", "content-type": "application/json" },
        body: JSON.stringify({ npcId: "char.claire", message: "现在如何？" })
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ content: "after compression reply" });
      expect(provider.calls).toHaveLength(2);
      expect(provider.calls[0].messages[0].content).toContain("压缩");
      const context = await readFile(join(ciciDir, "current_context.md"), "utf-8");
      expect(context.startsWith("compressed context")).toBe(true);
      expect(context).toContain("现在如何？");
    });
  });

  it("requires the internal token for qq chatbot talk", async () => {
    const fixture = createFixture({
      qqChatbot: {
        internalToken: "internal-token",
        playerMap: { "123456789": "pl.cici" },
        adminQqIds: []
      }
    });
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const missing = await fetch(`${baseUrl}/api/internal/qq-chatbot/talk`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ qqUserId: "123456789", npc: "char.claire", message: "hello" })
      });
      const wrong = await fetch(`${baseUrl}/api/internal/qq-chatbot/talk`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-trpg-internal-token": "wrong" },
        body: JSON.stringify({ qqUserId: "123456789", npc: "char.claire", message: "hello" })
      });

      expect(missing.status).toBe(403);
      expect(wrong.status).toBe(403);
    });
  });

  it("lets mapped qq users talk through the same npc player memory scope", async () => {
    const fixture = createFixture({
      qqChatbot: {
        internalToken: "internal-token",
        playerMap: { "123456789": "pl.cici" },
        adminQqIds: []
      }
    });
    const provider = new FakeProvider(["QQ reply"]);
    await withServer(fixture.config, provider, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/internal/qq-chatbot/talk`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-trpg-internal-token": "internal-token" },
        body: JSON.stringify({ qqUserId: "123456789", npc: "克莱儿", message: "你还记得我吗？" })
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        npcId: "char.claire",
        npcDisplayName: "克莱儿",
        playerId: "pl.cici",
        content: "QQ reply"
      });
      expect(provider.calls).toHaveLength(1);

      const log = await readFile(
        join(fixture.chatMemoryRootDir, "char.claire", "players", "pl.cici", "full_log.log"),
        "utf-8"
      );
      expect(log).toContain("你还记得我吗？");
      expect(log).toContain("QQ reply");
    });
  });

  it("returns safe portrait hints for qq chatbot talk", async () => {
    const fixture = createFixture({
      qqChatbot: {
        internalToken: "internal-token",
        playerMap: { "123456789": "pl.cici" },
        adminQqIds: []
      }
    });
    writeFileSync(
      join(fixture.npcRootDir, "char.claire", "npc.json"),
      JSON.stringify(
        {
          id: "char.claire",
          displayName: "克莱儿",
          role: "NPC",
          tone: "谨慎",
          portraitFiles: ["尴尬.jpg", "微笑.png"]
        },
        null,
        2
      )
    );
    const provider = new FakeProvider(["【立绘: 尴尬.jpg】\n我记得。"]);
    await withServer(fixture.config, provider, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/internal/qq-chatbot/talk`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-trpg-internal-token": "internal-token" },
        body: JSON.stringify({ qqUserId: "123456789", npc: "克莱儿", message: "你还记得我吗？" })
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        npcId: "char.claire",
        content: "我记得。",
        portraitFile: "尴尬.jpg"
      });
      expect(provider.calls[0].messages[0].content).toContain("可用差分立绘文件名：尴尬.jpg, 微笑.png");
      expect(provider.calls[0].messages[0].content).toContain("只要当前回复的情绪、语气或场景大致匹配，就尽量选择一张");
    });
  });

  it("keeps npc access checks for qq chatbot talk", async () => {
    const fixture = createFixture({
      qqChatbot: {
        internalToken: "internal-token",
        playerMap: { "123456789": "pl.cici" },
        adminQqIds: []
      }
    });
    const provider = new FakeProvider();
    await withServer(fixture.config, provider, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/internal/qq-chatbot/talk`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-trpg-internal-token": "internal-token" },
        body: JSON.stringify({ qqUserId: "123456789", npc: "char.locked", message: "有人吗？" })
      });

      expect(response.status).toBe(403);
      expect(provider.calls).toHaveLength(0);
    });
  });

  it("lets configured qq admins append common and player npc memory", async () => {
    const fixture = createFixture({
      qqChatbot: {
        internalToken: "internal-token",
        playerMap: {},
        adminQqIds: ["123456789"]
      }
    });
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const headers = { "content-type": "application/json", "x-trpg-internal-token": "internal-token" };
      const common = await fetch(`${baseUrl}/api/internal/qq-chatbot/memory`, {
        method: "POST",
        headers,
        body: JSON.stringify({ adminQqUserId: "123456789", npc: "克莱儿", text: "她记得墓园里的钟声。" })
      });
      const player = await fetch(`${baseUrl}/api/internal/qq-chatbot/memory`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          adminQqUserId: "123456789",
          npc: "char.claire",
          player: "Cici",
          text: "她单独记得 Cici 的承诺。"
        })
      });

      expect(common.status).toBe(200);
      expect(await common.json()).toEqual({ ok: true, npcId: "char.claire" });
      expect(player.status).toBe(200);
      expect(await player.json()).toEqual({ ok: true, npcId: "char.claire", playerId: "pl.cici" });
      await expect(readFile(join(fixture.npcRootDir, "char.claire", "common-memory.md"), "utf-8")).resolves.toContain(
        "她记得墓园里的钟声。"
      );
      await expect(
        readFile(join(fixture.npcRootDir, "char.claire", "players", "pl.cici.memory.md"), "utf-8")
      ).resolves.toContain("她单独记得 Cici 的承诺。");
    });
  });

  it("rejects non-admin qq users from appending npc memory", async () => {
    const fixture = createFixture({
      qqChatbot: {
        internalToken: "internal-token",
        playerMap: {},
        adminQqIds: ["123456789"]
      }
    });
    await withServer(fixture.config, new FakeProvider(), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/internal/qq-chatbot/memory`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-trpg-internal-token": "internal-token" },
        body: JSON.stringify({ adminQqUserId: "987654321", npc: "克莱儿", text: "不应写入。" })
      });

      expect(response.status).toBe(403);
    });
  });
});

describe("统一账号", () => {
  async function seedPlayers(config: RuntimeConfig) {
    const { Accounts } = await import("./auth/accounts.js");
    const db = await Accounts.open({ ...config, tokenHashRecords: [] });
    for (const p of config.tokenHashRecords.filter(p => !p.isKeeper))
      await db.create(p.playerId, p.displayName, "fixture-password");
    db.db.close();
  }

  it("自助注册仅限新普通账号，统计仅限管理员", async () => {
    const fixture = createFixture();
    await withServer(fixture.config, new FakeProvider(), async base => {
      const setup = await fetch(base + "/api/account/setup", {
        method: "POST", headers: {"content-type":"application/json", authorization:"Bearer " + keeperToken},
        body: JSON.stringify({password:"fixture-password"})
      });
      const admin = { "content-type":"application/json", cookie:setup.headers.get("set-cookie")!.split(";")[0] };
      const invites = base + "/api/account/invites";
      const issue = (hours: number, maxUses: number) => fetch(invites, {
        method:"POST", headers:admin, body:JSON.stringify({hours, maxUses})
      });
      expect((await fetch(invites)).status).toBe(401);
      expect((await issue(0, 1)).status).toBe(400);
      expect((await issue(169, 1)).status).toBe(400);
      expect((await issue(1, 1.5)).status).toBe(400);
      const { code, id } = await (await issue(24, 2)).json();
      const post = (id: string, password="fixture-password") => fetch(base + "/api/account/register", {
        method: "POST", headers: {"content-type":"application/json"},
        body: JSON.stringify({id, nickname:"读者", password, role:"admin", isKeeper:true, inviteCode:code})
      });
      const stats = base + "/api/admin/audit?view=visits&days=1";
      expect((await fetch(stats)).status).toBe(401);
      expect((await post("reader", "short")).status).toBe(400);
      expect((await post("pl.cici")).status).toBe(400);
      expect((await post("Admin")).status).toBe(409);
      const result = await post("Reader");
      expect(result.status).toBe(200);
      const headers = {cookie:result.headers.get("set-cookie")!.split(";")[0]};
      expect(await (await fetch(base+"/api/account/me",{headers})).json()).toMatchObject({id:"reader",role:"registered"});
      expect((await post("READER")).status).toBe(409);
      expect(await (await fetch(invites,{headers:admin})).json()).toEqual([
        {id, suffix:code.slice(-5), expiresAt:expect.any(Number), used:1, maxUses:2}
      ]);
      expect((await fetch(invites,{headers})).status).toBe(403);
      expect((await fetch(invites,{method:"POST", headers})).status).toBe(403);
      expect((await fetch(invites+"/"+id,{method:"DELETE", headers})).status).toBe(403);
      expect((await fetch(invites+"/"+id,{method:"DELETE", headers:admin})).status).toBe(200);
      expect((await post("other")).status).toBe(400);
      expect((await fetch(stats,{headers})).status).toBe(403);
      expect((await fetch(base+"/api/account/keeper",{headers})).status).toBe(403);
      for(let i=0;i<4;i++) await post("admin");
      expect((await post("another")).status).toBe(429);
    });
  });

  it("无邀请码不能注册，重启保留名额，并发不能超额，到期立即失效", async () => {
    const fixture = createFixture();
    const { Accounts } = await import("./auth/accounts.js");
    const store = await Accounts.open(fixture.config);
    const shared = store.issueInvite(1, 2);
    const expiring = store.issueInvite(1, 1);
    await store.register("first", "甲", "fixture-password", shared.code);
    store.db.close();
    try {
      await withServer(fixture.config, new FakeProvider(), async base => {
        const post = (id: string, inviteCode?: string) => fetch(base + "/api/account/register", {
          method: "POST", headers: {"content-type":"application/json"},
          body: JSON.stringify({id, nickname:"读者", password:"fixture-password", inviteCode})
        });
        expect((await post("missing")).status).toBe(400);
        const unavailable = async (response: Response) => {
          expect(response.status).toBe(400);
          expect(await response.json()).toEqual({ error: "邀请码无效、已过期或名额已满，请向管理员索取新码" });
        };
        await unavailable(await post("wrong", "unknown"));
        const results = await Promise.all([post("second", shared.code), post("third", shared.code)]);
        expect(results.map(r => r.status).sort()).toEqual([200,400]);
        await unavailable(await post("fourth", shared.code));
        const clock = vi.spyOn(Date, "now").mockReturnValue(expiring.expiresAt);
        try {
          await unavailable(await post("expired", expiring.code));
        } finally {
          clock.mockRestore();
        }
      });
    } finally {
      rmSync(fixture.root, {recursive:true, force:true});
    }
  });

  it("按旧 PL 身份登录，区分访客与管理员，重启不会重置密码或恢复删号", async () => {
    const fixture = createFixture();
    await seedPlayers(fixture.config);
    const account = "/api/account";
    const json = { "content-type": "application/json" };
    let cookie = "";
    let kp = "";
    await withServer(fixture.config, new FakeProvider(), async base => {
      const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        fetch(base + account + path, { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });
      expect((await fetch(base + account + "/keeper")).status).toBe(401);
      expect((await post("/login", { id: "kp", password: "fixture-password" })).status).toBe(401);
      const logged = await post("/login", { id: "pl.cici", password: "fixture-password" });
      const header = logged.headers.get("set-cookie")!;
      expect(header).toContain("HttpOnly");
      expect(header).toContain("Secure");
      cookie = header.split(";")[0];
      const get = (path: string) => fetch(base + path, { headers: { cookie } });
      expect(await (await get(account + "/me")).json()).toMatchObject({ id: "pl.cici", nickname: "Cici", role: "registered" });
      expect((await get(account + "/users")).status).toBe(403);
      expect((await get(account + "/keeper")).status).toBe(403);
      expect((await get("/api/admin/reader-books")).status).toBe(403);
      expect((await get("/api/npcs")).status).toBe(200);
      expect((await post("/setup", { password: "personal" }, { cookie })).status).toBe(403);
      const setup = await post("/setup", { password: "personal" }, { authorization: "Bearer " + keeperToken });
      kp = setup.headers.get("set-cookie")!.split(";")[0];
      expect((await fetch(base + account + "/keeper", { headers: { cookie: kp } })).status).toBe(200);
      expect((await post("/users", { id: "PL.CICI", nickname: "同名", password: "initial" }, { cookie: kp })).status).toBe(409);
      expect((await post("/users", { id: "reader1", nickname: "读者", password: "initial" }, { cookie: kp })).status).toBe(200);
      const edit = (body: unknown) => fetch(base + account + "/me", { method: "PUT", headers: { ...json, cookie }, body: JSON.stringify(body) });
      expect((await edit({ nickname: "新昵称", avatar: "" })).status).toBe(200);
      expect(await (await get(account + "/me")).json()).toMatchObject({ id: "pl.cici", nickname: "新昵称" });
      const chat = await fetch(base + "/api/chat", { method: "POST", headers: { ...json, cookie }, body: JSON.stringify({ npcId: "char.claire", message: "个人会话" }) });
      expect(chat.status).toBe(200);
      expect(await (await get("/api/chat/history?npcId=char.claire")).text()).toContain("个人会话");
      const other = (await post("/login", { id: "pl.leina", password: "fixture-password" })).headers.get("set-cookie")!.split(";")[0];
      expect(await (await fetch(base + "/api/chat/history?npcId=char.claire", {headers:{cookie:other}})).text()).not.toContain("个人会话");
      expect((await edit({ nickname: "新昵称", avatar: "", password: "changed-password" })).status).toBe(200);
      expect((await get(account + "/me")).status).toBe(401);
      expect((await fetch(base + account + "/users/pl.leina", { method: "DELETE", headers: { cookie: kp } })).status).toBe(200);
      expect((await fetch(base + account + "/me", { headers: { cookie: other } })).status).toBe(401);
    });
    await withServer(fixture.config, new FakeProvider(), async base => {
      const login = (id: string, password: string) => fetch(base + account + "/login", { method: "POST", headers: json, body: JSON.stringify({ id, password }) });
      expect((await login("pl.leina", "fixture-password")).status).toBe(401);
      expect((await login("pl.cici", "fixture-password")).status).toBe(401);
      expect((await login("pl.cici", "changed-password")).status).toBe(200);
      expect((await fetch(base + account + "/logout",{method:"POST",headers:{cookie:kp}})).status).toBe(200);
      expect((await fetch(base + account + "/keeper",{headers:{cookie:kp}})).status).toBe(401);
    });
  });

  it("逐段检查战报授权，正文与图片共用同一账号 ID", async () => {
    const fixture = createFixture();
    await seedPlayers(fixture.config);
    writeFileSync(join(fixture.contentRootDir, "wiki/index.json"), JSON.stringify({entries:[{
      relatedEntryIds:["visible","restricted"], relatedEntryAccess:[{entryId:"restricted",playerIds:["pl.cici"]}]
    }]}));
    const publicPath = "/blog/images/report-day/cover.jpg";
    const path = "/blog/images/report-day/detail.jpg";
    const doc = { content: [{ type: "secret-panel", playerIds: ["pl.cici"], blocks: [
      { type: "image", src: path }, { type: "secret-inline", playerIds: [], text: "仅管理员" },
    ] }] };
    writeFileSync(join(fixture.contentRootDir, "wiki/entities/entries/char.sample.json"), JSON.stringify(doc));
    writeFileSync(join(fixture.contentRootDir, "wiki/entities/entries/report.day.json"), JSON.stringify(doc));
    mkdirSync(join(fixture.contentRootDir,"blog/images/report-day"),{recursive:true});
    writeFileSync(join(fixture.contentRootDir,path),"image");
    const ref = join(fixture.contentRootDir, "wiki/entities/entries/cover.json");
    writeFileSync(ref, JSON.stringify({ type: "image", src: publicPath }));
    writeFileSync(join(fixture.contentRootDir,publicPath),"image");
    await withServer(fixture.config, new FakeProvider(), async base => {
      const cover = await fetch(base + publicPath);
      expect(cover.headers.get("cache-control")).toBe("private, no-cache");
      const etag = cover.headers.get("etag")!;
      expect(etag).toBeTruthy();
      const recheck = () => fetch(base + publicPath, { headers: { "if-none-match": etag } });
      const hit = await recheck();
      expect(hit.status).toBe(304);
      expect(await hit.text()).toBe("");
      writeFileSync(join(fixture.contentRootDir,publicPath),"changed");
      expect((await recheck()).status).toBe(200);
      writeFileSync(ref, JSON.stringify({ type: "secret-panel", blocks: [{ type: "image", src: publicPath }] }));
      expect((await recheck()).status).toBe(401);
      const entry = base + "/wiki/entities/entries/report.day.json";
      const index = await fetch(base + "/wiki/index.json");
      expect((await index.json()).entries[0].relatedEntryIds).toEqual(["visible"]);
      const otherDoc = await fetch(base + "/wiki/entities/entries/char.sample.json");
      expect(otherDoc.status).toBe(200);
      expect(await otherDoc.text()).not.toContain("detail.jpg");
      expect(await (await fetch(entry)).text()).not.toContain("detail.jpg");
      expect((await fetch(base + path)).status).toBe(401);
      for (const [id, granted] of [["pl.cici", true], ["pl.leina", false]] as const) {
        const login = await fetch(base + "/api/account/login", {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({id,password:"fixture-password"})});
        const headers = {cookie:login.headers.get("set-cookie")!.split(";")[0]};
        const links = (await (await fetch(base + "/wiki/index.json", {headers})).json()).entries[0].relatedEntryIds;
        expect(links.includes("restricted")).toBe(granted);
        const body = await (await fetch(entry,{headers})).text();
        expect(body.includes("detail.jpg")).toBe(granted);
        expect(body).not.toContain("仅管理员");
        const restricted = await fetch(base+path,{headers});
        expect(restricted.status).toBe(granted ? 200 : 403);
        expect(restricted.headers.get("cache-control")).toContain("no-store");
      }
    });
  });
});

describe("管理员分镜稿", () => {
  it("分别校验目录、读写权限、账号切换、来源、文件名与保存版本", async () => {
    const {Accounts} = await import("./auth/accounts.js");
    const fixture = createFixture();
    try {
      const store = await Accounts.open(fixture.config);
      const [admin,viewer,verified] = await Promise.all(["admin","registered","verified"].map(async id=>{
        await store.create(id,id,"test-password",id);
        return {cookie:"__Host-issane="+await store.login(id,"test-password"),
          "content-type":"application/json","x-video-account":id};
      }));
      store.db.close();
      const path = "/api/video-studio/storyboards";
      const shot = {start:0,end:12,title:"开场",kind:"远景",role:"引入",visual:"街角",notes:"",edit:"",image:"景别 01.jpg"};
      const document = {id:"sample",name:"仅管理员可读的稿件",fps:24,shots:[shot,{...shot,start:12,end:30}],
        captions:[{start:8,end:20,summary:"跨镜说明",text:""}]};
      await withServer(fixture.config,new FakeProvider(),async base=>{
        const url = base + path;
        const post = (headers:Record<string,string>,doc:unknown=document,revision=0) =>
          fetch(url,{method:"POST",headers,body:JSON.stringify({document:doc,revision})});
        expect((await post({...admin,"x-video-account":"viewer"})).status).toBe(403);
        expect((await post({...admin,origin:"https://other.example"})).status).toBe(403);
        expect((await post({"content-type":"application/json",cookie:admin.cookie})).status).toBe(403);
        for (const patch of [{start:1},{end:0},{src:"ignored"},{notes:"data:image/png;base64,AA=="},
          ...["../file.jpg","dir\\file.png","https://a.test/p.png","data:image/png;base64,AA==","file.js"].map(image=>({image}))]) {
          expect((await post(admin,{...document,shots:[{...shot,...patch},document.shots[1]]})).status).toBe(400);
        }
        expect((await post(admin,{...document,captions:[{...document.captions[0],end:31}]})).status).toBe(400);
        expect((await post(admin)).status).toBe(200);
        expect((await post(admin)).status).toBe(409);
        for (const headers of [{},viewer,verified]) {
          const status = "cookie" in headers ? 403 : 401;
          for (const target of [url,url+"/sample"]) expect((await fetch(target,{headers})).status).toBe(status);
          expect((await post(headers)).status).toBe(status);
        }
        expect(await (await fetch(url,{headers:admin})).json()).toMatchObject([{name:document.name,revision:1}]);
        const edit = {...document,name:"第二版"};
        expect((await Promise.all([post(admin,edit,1),post(admin,edit,1)])).map(r=>r.status).sort()).toEqual([200,409]);
      });
      await withServer(fixture.config,new FakeProvider(),async base=>{
        const result = await fetch(base+path+"/sample",{headers:admin});
        expect(result.headers.get("cache-control")).toContain("no-store");
        expect(await result.json()).toMatchObject({revision:2,document:{...document,name:"第二版"}});
      });
    } finally { rmSync(fixture.root,{recursive:true,force:true}); }
  });
});
