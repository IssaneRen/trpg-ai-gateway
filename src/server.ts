import { createHash } from "node:crypto";
import { existsSync, readlinkSync } from "node:fs";
import { readReport, readReportImage, readWikiIndex } from "./content/report-access.js";
import { ModuleDiary } from "./modules/diary.js";
import { ReadingCommunity } from "./reading/community.js";
import { Accounts, reject } from "./auth/accounts.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { authenticateBearerToken, type AuthSession } from "./auth/tokens.js";
import { AuditLog, auditIp, auditScope, auditedProvider } from "./analytics/audit.js";
import { stories } from "./story/stories.js";
import { storyProviders } from "./story/providers.js";
import { createOpenAiCompatibleProvider } from "./ai/openai-compatible.js";
import { ContentStore } from "./content/content-store.js";
import type { BlogPostDocument } from "./content/content-types.js";
import {
  appendAnalyticsEvent,
  readAnalyticsSummary, readVisits,
  validateAnalyticsEventBody
} from "./analytics/analytics-store.js";
import { loadRuntimeConfig, type RuntimeConfig } from "./config.js";
import {
  appendChatTurn,
  compressCurrentContextIfNeeded,
  deleteChatHistory,
  readChatHistory
} from "./memory/chat-memory.js";
import { appendNpcMemory } from "./memory/npc-memory-writer.js";
import {
  listModuleClueSummaries,
  readModuleCluePayload,
  updateModuleClueVisibility,
  validateVisibilityUpdateBody
} from "./memory/module-clue-memory.js";
import { listNpcProfiles, readNpcProfile } from "./memory/npc-memory.js";
import { buildNpcPrompt } from "./prompt/prompt-builder.js";
import { requireQqChatbotInternalToken } from "./qq/qq-chatbot-auth.js";
import { extractQqChatbotPortrait } from "./qq/qq-chatbot-portrait.js";
import { resolveNpcProfileByName, resolvePlayerIdByName, resolveQqPlayerId } from "./qq/qq-chatbot-resolver.js";
import { KeyedSerialQueue } from "./queue/keyed-queue.js";
import type { KnowledgeStore } from "./knowledge/knowledge-store.js";
import { WorkbenchStore } from "./workbench/workbench-store.js";
import type { AiProvider, ChatRequest, ChatResponse } from "./types.js";

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf-8");
  return raw ? JSON.parse(raw) : {};
}

async function readBoundedBody(request: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > maxBytes) {
      throw Object.assign(new Error("request body is too large"), { statusCode: 413 });
    }
    chunks.push(buffer);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function writeJson(
  response: ServerResponse,
  statusCode: number,
  payload: unknown,
  headers: Record<string, string> = {}
) {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers
  });
  response.end(JSON.stringify(payload));
}

function writeBinary(
  response: ServerResponse,
  statusCode: number,
  payload: Uint8Array,
  headers: Record<string, string> = {}
) {
  response.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-length": String(payload.byteLength),
    ...headers
  });
  response.end(Buffer.from(payload));
}

function buildCorsHeaders(request: IncomingMessage, allowedOrigin: string): Record<string, string> {
  const origin = request.headers.origin;
  const allowedOrigins = allowedOrigin
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (origin && allowedOrigins.includes(origin)) {
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
      "access-control-allow-headers": "content-type, authorization"
    };
  }
  return {};
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function validateChatRequest(value: unknown): ChatRequest {
  const candidate = value as Partial<ChatRequest>;
  if (!candidate || typeof candidate !== "object") throw new Error("request body must be JSON");
  if (typeof candidate.playerId === "string") throw new Error("playerId is not allowed");
  if (!candidate.npcId || typeof candidate.npcId !== "string") {
    throw new Error("npcId is required");
  }
  if (!candidate.message || typeof candidate.message !== "string") {
    throw new Error("message is required");
  }

  return {
    npcId: candidate.npcId,
    message: candidate.message,
    temperature: typeof candidate.temperature === "number" ? candidate.temperature : undefined
  };
}

function validateNpcIdBody(value: unknown): { npcId: string } {
  const candidate = value as { npcId?: unknown };
  if (!candidate || typeof candidate !== "object") throw new Error("request body must be JSON");
  if (!candidate.npcId || typeof candidate.npcId !== "string") {
    throw new Error("npcId is required");
  }
  return { npcId: candidate.npcId };
}

function validateQqChatbotTalkBody(value: unknown): {
  qqUserId: string;
  npc: string;
  message: string;
} {
  const candidate = value as { qqUserId?: unknown; npc?: unknown; message?: unknown };
  if (!candidate || typeof candidate !== "object") throw new Error("request body must be JSON");
  if (!candidate.qqUserId || typeof candidate.qqUserId !== "string") {
    throw new Error("qqUserId is required");
  }
  if (!candidate.npc || typeof candidate.npc !== "string") {
    throw new Error("npc is required");
  }
  if (!candidate.message || typeof candidate.message !== "string") {
    throw new Error("message is required");
  }
  return {
    qqUserId: candidate.qqUserId,
    npc: candidate.npc,
    message: candidate.message
  };
}

function validateQqChatbotMemoryBody(value: unknown): {
  adminQqUserId: string;
  npc: string;
  text: string;
  player?: string;
} {
  const candidate = value as { adminQqUserId?: unknown; npc?: unknown; text?: unknown; player?: unknown };
  if (!candidate || typeof candidate !== "object") throw new Error("request body must be JSON");
  if (!candidate.adminQqUserId || typeof candidate.adminQqUserId !== "string") {
    throw new Error("adminQqUserId is required");
  }
  if (!candidate.npc || typeof candidate.npc !== "string") {
    throw new Error("npc is required");
  }
  if (!candidate.text || typeof candidate.text !== "string") {
    throw new Error("text is required");
  }
  if (candidate.player !== undefined && typeof candidate.player !== "string") {
    throw new Error("player must be a string");
  }
  return {
    adminQqUserId: candidate.adminQqUserId,
    npc: candidate.npc,
    text: candidate.text,
    player: candidate.player
  };
}

function legacySession(request: IncomingMessage, config: RuntimeConfig): AuthSession | undefined {
  return authenticateBearerToken(
    request.headers.authorization,
    config.tokenHashRecords,
    config.tokenHashPepper,
    config.supportedPlayerIds
  );
}

function requirePlayerSession(session: AuthSession): void {
  if (session.isKeeper) throw Object.assign(new Error("forbidden"), { statusCode: 403 });
}

function requireKeeperSession(session: AuthSession): void {
  if (!session.isKeeper) throw Object.assign(new Error("forbidden"), { statusCode: 403 });
}

function canAccessNpc(session: AuthSession, supportedPlayerIds: string[] | undefined): boolean {
  return session.isKeeper || !supportedPlayerIds || supportedPlayerIds.includes(session.playerId);
}

function qqChatbotPortraitSystemSuffix(portraitFiles: string[] | undefined): string {
  if (!portraitFiles?.length) {
    return "QQ 回复可选第一行格式：如果需要指定差分立绘，只能从 NPC 配置允许的文件名中选择，并把第一行写成【立绘: 文件名】；正文从下一行开始。";
  }

  return [
    `可用差分立绘文件名：${portraitFiles.join(", ")}`,
    "QQ 回复第一行可选格式：【立绘: 文件名】；正文从下一行开始。",
    "只要当前回复的情绪、语气或场景大致匹配，就尽量选择一张最贴近的差分立绘。",
    "只有在没有任何文件名符合当前情绪或场景时，才不要输出立绘标记。",
    "文件名必须精确使用上方列表中的一个，不能编造、改写或添加路径。"
  ].join("\n");
}

async function requireNpcAccess(config: RuntimeConfig, session: AuthSession, npcId: string): Promise<void> {
  const profile = await readNpcProfile(config.npcRootDir, npcId);
  if (!canAccessNpc(session, profile.supportedPlayerIds)) {
    throw Object.assign(new Error("forbidden"), { statusCode: 403 });
  }
}

function queueKey(npcId: string, playerId: string): string {
  return `${npcId}\0${playerId}`;
}

function decodeRouteSegment(value: string): string {
  return decodeURIComponent(value);
}

function playerDirectory(config: RuntimeConfig) {
  const supportedPlayerIds = new Set(config.supportedPlayerIds);
  return config.tokenHashRecords
    .filter((record) => !record.isKeeper && supportedPlayerIds.has(record.playerId))
    .map((record) => ({ id: record.playerId, name: record.displayName }));
}

function playerSessionFromId(config: RuntimeConfig, playerId: string): AuthSession {
  const supported = new Set(config.supportedPlayerIds);
  const record = config.tokenHashRecords.find((item) => !item.isKeeper && item.playerId === playerId);
  if (!record || !supported.has(record.playerId)) {
    throw Object.assign(new Error("forbidden"), { statusCode: 403 });
  }
  return {
    playerId: record.playerId,
    displayName: record.displayName,
    isKeeper: false
  };
}

export interface CreateAppOptions {
  provider?: AiProvider;
  now?: () => Date;
  contentStore?: ContentStore;
  workbenchStore?: WorkbenchStore;
}

export function createApp(config: RuntimeConfig = loadRuntimeConfig(), options: CreateAppOptions = {}) {
  const provider = auditedProvider(options.provider ?? createOpenAiCompatibleProvider(config.ai), "deepseek", config.ai.model);
  const now = options.now ?? (() => new Date());
  const contentStore =
    options.contentStore ??
    new ContentStore({
      contentRootDir: config.contentRootDir,
      uploadRootDir: config.contentUploadRootDir,
      publicUploadBaseUrl: config.contentUploadBaseUrl,
      maxUploadBytes: config.contentMaxUploadBytes,
      maxImportBytes: config.contentMaxImportBytes,
      trashRootDir: config.contentTrashRootDir
    });
  const queue = new KeyedSerialQueue();
  const contentQueue = new KeyedSerialQueue();
  const workbenchStore = options.workbenchStore ?? new WorkbenchStore(config.workbenchRootDir, config.tokenHashPepper);
  const workbenchQueue = new KeyedSerialQueue();
  let music: Promise<import("./music/music-library.js").MusicLibrary> | undefined;
  function musicLibrary() {
    music ??= import("./music/music-library.js").then(({ MusicLibrary }) =>
      new MusicLibrary(join(config.workbenchRootDir, "music"))).catch(() => {
      music = undefined;
      throw Object.assign(new Error("公开曲库暂不可用。"), { statusCode: 503 });
    });
    return music;
  }
  let knowledge: Promise<KnowledgeStore> | undefined;

  // 在第一次有需要的请求中加载数据库。并发请求共用初始化结果，出错后允许下次重试。
  async function getKnowledgeStore() {
    const root = config.knowledgeRootDir;
    if (!root) return undefined;
    knowledge ??= import("./knowledge/knowledge-store.js").then(({ KnowledgeStore }) => new KnowledgeStore(root)).catch((error: unknown) => {
      knowledge = undefined;
      console.error("Knowledge database initialization failed", error instanceof Error ? error.name : "error");
      throw Object.assign(new Error("知识库存储暂时不可用。"), { statusCode: 503 });
    });
    return knowledge;
  }


  async function runNpcChat(
    npcId: string,
    playerId: string,
    message: string,
    temperature?: number,
    options: { systemSuffix?: string; transformAssistantContent?: (content: string) => string } = {}
  ): Promise<ChatResponse> {
    await compressCurrentContextIfNeeded(
      config.chatMemoryRootDir,
      npcId,
      playerId,
      provider
    );
    const providerRequest = await buildNpcPrompt({
      npcId,
      playerId,
      userMessage: message,
      wikiEntriesDir: config.wikiEntriesDir,
      npcRootDir: config.npcRootDir,
      chatMemoryRootDir: config.chatMemoryRootDir
    });
    const chatResult = await provider.chat({
      messages: options.systemSuffix
        ? providerRequest.messages.map((item, index) =>
            index === 0 && item.role === "system"
              ? { ...item, content: `${item.content}\n\n${options.systemSuffix}` }
              : item
          )
        : providerRequest.messages,
      temperature
    });
    const assistantContent = options.transformAssistantContent?.(chatResult.content) ?? chatResult.content;
    await appendChatTurn(
      config.chatMemoryRootDir,
      npcId,
      playerId,
      message,
      assistantContent,
      now()
    );
    return { content: assistantContent };
  }

  let opening: Promise<Accounts> | undefined;
  let accounts: Accounts | undefined;
  let fuTables: import("./writing/fu-table.js").FuTables | undefined;
  let writingBooks: import("./writing/books.js").WritingBooks | undefined;
  let videos: import("./video/studio.js").VideoStudio | undefined;
  let christmas: import("./christmas/trees.js").ChristmasTrees | undefined;
  let quiz: import("./clocktower/quiz.js").ClocktowerQuiz | undefined;
  let diary: ModuleDiary | undefined;
  let reading: ReadingCommunity | undefined;
  const accountStore = () =>
    (opening ??= Accounts.open(config)
      .then((db) => (accounts = db))
      .catch((error) => {
        opening = undefined;
        throw error;
      }));
  const sessionKey = (req: IncomingMessage) =>
    /(?:^|; *)__Host-issane=([a-f0-9]{64})(?:;|$)/.exec(
      req.headers.cookie || "",
    )?.[1];
  const authenticate = (
    req: IncomingMessage,
    cfg: RuntimeConfig,
  ): AuthSession | undefined => {
    const key = sessionKey(req);
    if (key) {
      const user = accounts?.current(key);
      if (user)
        return {
          playerId: String(user.playerId),
          displayName: String(user.displayName),
          isKeeper: user.role === "admin",
        };
    }
    if (key || req.headers.authorization === "Bearer site-session")
      return undefined;
    const legacy = legacySession(req, cfg);
    if (legacy && !legacy.isKeeper && accounts) return undefined;
    return legacy;
  };
  const activePlayers = () =>
    accounts
      ? accounts
          .list()
          .filter((row) => row.role !== "admin")
          .map((row) => ({ id: String(row.id), name: String(row.nickname) }))
      : playerDirectory(config);
  let storyGame: import("./story/game.js").StoryGame | undefined;
  const attempts = new Map<string, { n: number; until: number }>();
  let audit: AuditLog | undefined;
  const getAudit = () => audit ??= new AuditLog(config.analyticsRootDir);
  const server = createServer(async (request, response) => {
    const received = now();
    let record: number | undefined;
    let streamStatus:number|undefined;
    let streamingStory=false;
    function withCalls<T>(task: () => Promise<T>) {
      return record === undefined ? task() : auditScope.run({log:getAudit(),id:record},task);
    }
    const corsHeaders = buildCorsHeaders(request, config.allowedOrigin);

    try {
      const url = new URL(
        request.url ?? "/",
        `http://${request.headers.host ?? "localhost"}`,
      );
      const rawPath = (request.url ?? "/").split(/[?#]/)[0];

      const deletingStory = url.pathname === "/api/story/records" && request.method === "DELETE";
      const kind = url.pathname === "/api/story" || deletingStory ? "story" :
        url.pathname === "/api/chat" ? "chat" : url.pathname === "/api/internal/qq-chatbot/talk" ? "qq" :
        url.pathname === "/api/account/login" ? "login" : undefined;
      if (kind && request.method !== "OPTIONS") {
        const label = {story:"文游",chat:"NPC 对话",qq:"QQ 对话",login:"账号登录"}[kind];
        const log = getAudit();
        const id = record = log.start(kind,label,deletingStory ? "删除对话记录" : kind==="story" && request.method==="GET" ? "读取剧本架" : label,received.toISOString(),auditIp(request));
        response.once("close",()=>{
          try { log.end(id,response.writableFinished ? streamStatus ?? response.statusCode : 499); }
          catch { console.error("无法更新审计记录的完成状态",id); }
        });
      }
      if (
        sessionKey(request) ||
        url.pathname.startsWith("/api/account") ||
        ((request.headers.authorization ||
          url.pathname.startsWith("/api/internal/")) &&
          existsSync(join(config.workbenchRootDir, "accounts/accounts.sqlite")))
      )
        await accountStore();
      if (record !== undefined && kind !== "qq" && kind !== "login") {
        const actor = kind === "story" ? accounts?.current(sessionKey(request) || "") : authenticate(request, config);
        if (actor) getAudit().identify(record,String(actor.playerId));
      }
      if (url.pathname === "/api/admin/audit" && request.method === "GET") {
        const admin = (await accountStore()).current(sessionKey(request) || "");
        if (!admin) reject(401,"请先登录");
        if (admin.role !== "admin") reject(403,"需要管理员");
        const log = getAudit();
        if (url.searchParams.get("view") === "visits") {
          const days = Number(url.searchParams.get("days"));
          response.setHeader("Cache-Control", "private, no-store");
          writeJson(response, 200, await readVisits(config.analyticsRootDir, now(), [1, 7, 30].includes(days) ? days : 7), corsHeaders);
          return;
        }
        const result = url.searchParams.get("view")==="daily" ? log.daily(url.searchParams,now()) : log.page(url.searchParams);
        writeJson(response,200,result,corsHeaders);
        return;
      }
      if (
        (sessionKey(request) &&
          !["GET", "HEAD", "OPTIONS"].includes(request.method || "")) ||
        (url.pathname.startsWith("/api/account") && request.method !== "GET")
      ) {
        const origin = request.headers.origin;
        if (
          origin &&
          !config.allowedOrigin
            .split(",")
            .map((s) => s.trim())
            .includes(origin)
        )
          reject(403, "来源未授权");
        if (request.headers["sec-fetch-site"] === "cross-site")
          reject(403, "来源未授权");
      }
      if ((url.pathname === "/api/video-studio" || url.pathname.startsWith("/api/video-studio/")) && request.method !== "OPTIONS") {
        const db = await accountStore();
        const identity = () => {
          const user = db.current(sessionKey(request) || "");
          if (!user) reject(401, "请先登录");
          return {id:String(user.playerId), name:String(user.displayName), admin:user.role === "admin"};
        };
        const actor = identity();
        if (url.pathname === "/api/video-studio/map-music") {
          if (!actor.admin || request.headers["x-video-account"] !== actor.id) reject(403,"请使用管理员账号");
          const {MapMusic} = await import("./video/map-music.js");
          const draft = new MapMusic(db.db,config.workbenchRootDir,actor.id);
          if (request.method === "GET") {
            writeJson(response,200,draft.read(),corsHeaders);
            return;
          }
          if (request.method !== "POST") reject(405,"请求方式不支持");
          if (request.headers["content-type"]?.split(";")[0] !== "application/json") reject(415,"需要 JSON");
          const raw = await readBoundedBody(request,28*1024*1024);
          const current = identity();
          if (!current.admin || current.id !== actor.id) reject(403,"账号已变更");
          let data: unknown;
          try { data = JSON.parse(Buffer.from(raw).toString("utf8")); }
          catch { reject(400,"JSON 格式错误"); }
          writeJson(response,200,draft.save(data),corsHeaders);
          return;
        }
        const board = /^\/api\/video-studio\/storyboards(?:\/([a-zA-Z0-9_-]{1,80}))?$/.exec(url.pathname);
        if (board) {
          if (!actor.admin) reject(403,"仅管理员可访问分镜稿");
          const expected = request.headers["x-video-account"];
          if (expected !== undefined && expected !== actor.id) reject(403,"账号已变更");
          const {Storyboards} = await import("./video/storyboards.js");
          const boards = new Storyboards(db.db);
          if (request.method === "GET") {
            writeJson(response,200,board[1] ? boards.read(board[1]) : boards.list(),corsHeaders);
            return;
          }
          if (request.method !== "POST" || board[1]) reject(405,"请求方式不支持");
          if (request.headers["content-type"]?.split(";")[0] !== "application/json") reject(415,"需要 JSON");
          const raw = await readBoundedBody(request,2*1024*1024);
          const current = identity();
          if (!current.admin || actor.id !== current.id || expected !== current.id) reject(403,"账号已变更");
          let data: unknown;
          try { data = JSON.parse(Buffer.from(raw).toString("utf8")); }
          catch { reject(400,"JSON 格式错误"); }
          writeJson(response,200,boards.save(data),corsHeaders);
          return;
        }
        const {VideoStudio,audioFile} = await import("./video/studio.js");
        if (url.pathname !== "/api/video-studio") {
          const match = /^\/api\/video-studio\/audio\/([^/]+)$/.exec(url.pathname);
          if (!match || request.method !== "GET") reject(404,"资源不存在");
          writeBinary(response,200,await audioFile(config.workbenchRootDir,match[1]),{...corsHeaders,"content-type":"audio/mpeg"});
          return;
        }
        videos ??= new VideoStudio(db.db,config.workbenchRootDir);
        if (request.method === "GET") {
          writeJson(response,200,{actor,docs:videos.read()},corsHeaders);
        } else if (request.method === "POST") {
          if (!actor.admin) reject(403,"仅 KP 可发布");
          if (request.headers["content-type"]?.split(";")[0] !== "application/json") reject(415,"需要 JSON");
          const data = JSON.parse(Buffer.from(await readBoundedBody(request,28*1024*1024)).toString("utf8"));
          const current = identity();
          if (actor.id !== current.id || current.id !== request.headers["x-video-account"]) reject(403,"账号已变更");
          writeJson(response,200,{actor:current,docs:videos.save(current,data)},corsHeaders);
        } else reject(405,"请求方式不支持");
        return;
      }
      if (url.pathname.startsWith("/api/christmas/") && request.method !== "OPTIONS") {
        const store = await accountStore();
        const identity = () => {
          const user = store.current(sessionKey(request) || "");
          if (!user) reject(401, "请先登录");
          return {id:String(user.playerId),admin:user.role === "admin"};
        };
        const actor = identity();
        const expected = request.headers["x-christmas-account"];
        if (expected !== undefined && actor.id !== expected) reject(403,"账号已变更");
        christmas ??= new (await import("./christmas/trees.js")).ChristmasTrees(store.db);
        const avatar = /^\/api\/christmas\/avatars\/([^/]+)$/.exec(url.pathname);
        if (avatar && request.method === "GET") {
          const file = christmas.avatar(actor,decodeURIComponent(avatar[1]));
          writeBinary(response,200,file.bytes,{...corsHeaders,"content-type":file.type,"x-content-type-options":"nosniff"});
          return;
        }
        const match = /^\/api\/christmas\/trees(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(url.pathname);
        if (!match) reject(404,"接口不存在");
        const [,id,action] = match;
        if (request.method === "GET") {
          writeJson(response,200,christmas.read(actor,id,action),corsHeaders);
          return;
        }
        const method = !id || action === "gifts" || action === "draw" ? "POST" :
          ["members","theme","drawing","gift-limit","remove-gifts"].includes(action) ? "PUT" : null;
        if (request.method !== method) reject(405,"请求方式不支持");
        if (request.headers["content-type"]?.split(";")[0] !== "application/json") reject(415,"需要 JSON");
        const body = JSON.parse(Buffer.from(await readBoundedBody(request,64*1024)).toString("utf8"));
        const current = identity();
        if (current.id !== expected) reject(403,"账号已变更");
        writeJson(response,200,christmas.write(current,id,action,body),corsHeaders);
        return;
      }
      if (url.pathname === "/api/clocktower" && request.method !== "OPTIONS") {
        const db = await accountStore();
        const identity = () => {
          const user = db.current(sessionKey(request) || "");
          if (!user) reject(401,"请先登录");
          return {id:String(user.playerId), name:String(user.displayName), admin:user.role === "admin"};
        };
        const actor = identity();
        const expected = request.headers["x-quiz-account"];
        if (expected && actor.id !== expected) reject(403,"账号已变更");
        quiz ??= new (await import("./clocktower/quiz.js")).ClocktowerQuiz(db.db);
        let result;
        if (request.method === "GET") result = quiz.read(actor,url.searchParams);
        else if (request.method === "POST") {
          if (request.headers["content-type"]?.split(";")[0] !== "application/json") reject(415,"需要 JSON");
          const data = JSON.parse(Buffer.from(await readBoundedBody(request,1024 * 1024)).toString("utf8"));
          if (identity().id !== request.headers["x-quiz-account"]) reject(403,"账号已变更");
          result = quiz.write(actor,data);
        } else reject(405,"请求方式不支持");
        writeJson(response,200,result,corsHeaders);
        return;
      }
      if (["/api/story","/api/story/records"].includes(url.pathname) && request.method !== "OPTIONS") {
        const db = await accountStore();
        const identity = () => {
          const user = db.current(sessionKey(request) || "");
          if (!user) reject(401, "请先登录");
          return String(user.playerId);
        };
        const owner = identity();
        if (!storyGame) {
          const authors = storyProviders(provider, config.ai.model, process.env, config.ai);
          for (const author of authors) if (author.client && author.id !== "deepseek") {
            author.client = auditedProvider(author.client,author.id,author.model);
          }
          storyGame = new (await import("./story/game.js")).StoryGame(db.db, authors, process.env,(account,story)=>getAudit().existingStorySession(account,story));
        }
        response.setHeader("Cache-Control", "private, no-store");
        if(url.pathname==="/api/story/records") {
          const {storyRecords,deleteStoryRecord}=await import("./story/records.js");
          const actor=db.current(sessionKey(request) || "");
          if(!actor) reject(401,"请先登录");
          if(deletingStory) {
            const removed=deleteStoryRecord(db.db,actor.role==="admin",url.searchParams);
            const story=stories.find(s=>s.id===removed.story);
            getAudit().attachStory(record!,String(removed.owner),String(removed.story),story?.title ?? String(removed.story),"删除对话记录",String(removed.runId));
            writeJson(response,200,{deleted:true},corsHeaders);
            return;
          }
          if(request.method!=="GET") reject(405,"请求方式不支持");
          writeJson(response,200,storyRecords(db.db,String(actor.playerId),actor.role==="admin",url.searchParams),corsHeaders);
          return;
        }
        let games;
        if (request.method === "GET") {
          const script = stories.find(item=>item.id===url.searchParams.get("story"));
          const run=url.searchParams.get("run") || undefined;
          if(run && !script) reject(400,"请选择这局游戏所属的剧本");
          games = storyGame.catalog(owner,script?.id,run);
          const opened=script && games.find(game=>game.id===script.id);
          if(opened && !opened.ending)storyGame.prepareAuthor(opened.provider);
          if(opened?.runId) getAudit().attachStory(record!,owner,opened.id,opened.title,"打开剧本",opened.runId);
        }
        else if (request.method === "POST") {
          const checkSession = () => {
            if (identity() !== request.headers["x-story-account"]) reject(403, "登录账号已改变，请刷新");
          };
          checkSession();
          const bytes = await readBoundedBody(request, 4096);
          let body;
          try { body = JSON.parse(Buffer.from(bytes).toString("utf8")); }
          catch { reject(400, "行动格式错误"); }
          if (!body || typeof body !== "object" || Array.isArray(body)) reject(400, "行动格式错误");
          const script = stories.find(item=>item.id===body.story);
          const stream=request.headers.accept==="application/x-ndjson" && body.restart!==true;
          const disconnect=new AbortController();
          if(stream)response.once("close",()=>disconnect.abort());
          const checkLive=()=>{
            if(disconnect.signal.aborted)reject(499,"连接已断开");
            checkSession();
          };
          const send=(event:unknown)=>{
            checkLive();
            if(!response.headersSent) {
              streamingStory=true;
              response.writeHead(200,{...corsHeaders,"Content-Type":"application/x-ndjson; charset=utf-8","Cache-Control":"private, no-store","X-Accel-Buffering":"no"});
            }
            response.write(JSON.stringify(event)+"\n");
          };
          // Keep an open narrative stream alive across upstream pauses and reverse proxies.
          const heartbeat=stream ? setInterval(()=>{
            if(!response.headersSent || response.destroyed)return;
            try {send({type:"ping"});}catch {disconnect.abort();response.end();}
          },15000) : undefined;
          try {
            games = await withCalls(() => storyGame!.play(owner,body,checkLive,runId=>{
            if(script) getAudit().attachStory(record!,owner,script.id,script.title,
              body.restart===true ? "新开一局" : body.regenerate!=null ? "重新生成第 "+body.regenerate+" 回合" : body.finish===true ? "主动结局" : "提交行动",runId);
          },stream ? send : undefined,stream ? disconnect.signal : undefined));
          } finally {clearInterval(heartbeat);}
          const next=games.find(game=>game.id===body.story);
          if(next && !next.ending)storyGame.prepareAuthor(next.provider);
          if(stream) {
            send({type:"done",owner,game:next,providers:storyGame.options()});
            response.end();return;
          }
        } else reject(405, "不支持的操作");
        writeJson(response, 200, {owner,games,providers:storyGame.options()}, corsHeaders);
        return;
      }
      if (url.pathname.startsWith("/api/writing/books") && request.method !== "OPTIONS") {
        const store = await accountStore();
        const identity = () => {
          const user = store.current(sessionKey(request) || "");
          if (!user) reject(401, "请先登录");
          if (user.role !== "admin" || request.headers["x-writing-account"] !== user.playerId)
            reject(403, "仅当前管理员可访问");
          return String(user.playerId);
        };
        const owner = identity();
        const route = /^\/api\/writing\/books(?:\/([\w-]{1,128})(?:\/chapters\/([\w-]{1,128})(?:\/([1-9]\d{0,14}))?)?)?$/.exec(url.pathname);
        if (!route) reject(404, "地址无效");
        const [, id, chapter, revision] = route;
        writingBooks ??= new (await import("./writing/books.js")).WritingBooks(store.db);
        let result: unknown;
        if (request.method === "GET") {
          if (!id) result = writingBooks.list(owner);
          else if (!chapter) result = writingBooks.read(owner,id);
          else if (!revision) result = writingBooks.history(owner,id,chapter);
          else result = writingBooks.version(owner,id,chapter,Number(revision));
        } else if (request.method === "POST" && !id) {
          if (request.headers["content-type"]?.split(";")[0] !== "application/json") reject(415, "需要 JSON");
          const bytes = await readBoundedBody(request, 16 * 1024 * 1024);
          const data = JSON.parse(Buffer.from(bytes).toString("utf8"));
          result = writingBooks.save(identity(), data);
        } else reject(405, "不支持的操作");
        writeJson(response, 200, result, corsHeaders);
        return;
      }
      if (url.pathname.startsWith("/api/writing/tables") && request.method !== "OPTIONS") {
        const store = await accountStore();
        const identity = () => {
          const account = store.current(sessionKey(request) || "");
          if (!account) reject(401, "请先登录");
          if (request.headers["x-fu-account"] !== account.playerId) reject(403, "登录账号已改变，请刷新");
          return String(account.playerId);
        };
        const user = identity();
        fuTables ??= new (await import("./writing/fu-table.js")).FuTables(store.db);
        const route = /^\/api\/writing\/tables(?:\/([a-z0-9._-]{1,64})(\/members|\/assets(?:\/[a-f0-9-]{36})?|\/archives(?:\/[1-9][0-9]*)?)?)?$/.exec(url.pathname);
        if (!route) reject(404, "共写桌不存在");
        const [, owner, resource] = route;
        const method = request.method;
        let result: unknown = { ok: true };
        if (!owner && method === "GET") result = fuTables.list(user);
        else if (!owner && method === "POST") fuTables.create(user);
        else if (owner) {
          const rev = fuTables.check(owner, user);
          if (resource?.startsWith("/assets")) {
            const id = resource.split("/")[2];
            if (method === "GET" && id) {
              const image = fuTables.asset(owner, user, id);
              writeBinary(response, 200, image.data, {
                ...corsHeaders, "content-type": image.mime, "cache-control": "private, no-store",
                "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'",
              });
              return;
            } else if (method === "GET") result = fuTables.assets(owner, user);
            else if (method === "POST" && !id) {
              const bytes = await readBoundedBody(request, fuTables.maxImageBytes);
              result = fuTables.uploadAsset(owner, identity(), url.searchParams.get("name") || "", bytes);
            } else if (method === "DELETE" && id) fuTables.removeAsset(owner, user, id);
            else reject(405, "不支持的操作");
          } else if (resource?.startsWith("/archives")) {
            const episode = resource.split("/")[2];
            if (method === "GET") result = episode ? fuTables.archive(owner, Number(episode)) : fuTables.archives(owner);
            else if (method === "POST" && !episode) {
              const body = await readBoundedBody(request, 2048);
              let input: unknown;
              try { input = JSON.parse(Buffer.from(body).toString("utf8")); }
              catch { reject(400, "存档请求格式错误"); }
              result = fuTables.saveArchive(owner, identity(), input);
            } else reject(405, "不支持的操作");
          } else if (resource === "/members") {
            if (owner !== user) reject(403, "仅创建者可管理成员");
            if (method === "GET") result = fuTables.members(owner);
            else if (method === "PUT") {
              const body = await readBoundedBody(request, 2048);
              if (identity() !== owner) reject(403, "权限已改变");
              let ids: unknown;
              try { ids = JSON.parse(Buffer.from(body).toString("utf8")); }
              catch { reject(400, "成员列表格式错误"); }
              fuTables.setMembers(owner, ids);
            } else reject(405, "不支持的操作");
          } else if (method === "GET") {
            result = url.searchParams.get("rev") === String(rev) ? { rev }
              : { rev, snapshot: fuTables.changes(owner, url.searchParams.get("vector")) };
          } else if (method === "POST") {
            const delta = await readBoundedBody(request, 2 * 1024 * 1024);
            fuTables.append(owner, identity(), delta);
          } else reject(405, "不支持的操作");
        } else reject(405, "不支持的操作");
        writeJson(response, 200, result, corsHeaders);
        return;
      }
      if (
        url.pathname.startsWith("/api/account") &&
        request.method !== "OPTIONS"
      ) {
        const db = await accountStore();
        const action = url.pathname.slice("/api/account".length);
        const method = request.method;
        const key = sessionKey(request) || "";
        const user = db.current(key);
        const json = async () => {
          if (
            request.headers["content-type"]?.split(";")[0] !==
            "application/json"
          )
            reject(415, "需要 JSON");
          const obj = JSON.parse(
            Buffer.from(await readBoundedBody(request, 400000)).toString(),
          );
          if (!obj || typeof obj !== "object" || Array.isArray(obj))
            reject(400, "无效的数据");
          return obj;
        };
        const cookie = (value: string, age: number) =>
          response.setHeader(
            "Set-Cookie",
            "__Host-issane=" +
              value +
              "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" +
              age,
          );
        let result: unknown = { ok: true };
        if ((action === "/login" || action === "/register") && method === "POST") {
          const registering = action === "/register";
          const nowMs = Date.now();
          const ip = action + ":" + (auditIp(request) || "local");
          for (const [addr, limit] of attempts)
            if (limit.until <= nowMs) attempts.delete(addr);
          const limit = attempts.get(ip) || { n: 0, until: nowMs + (registering ? 900000 : 60000) };
          if (++limit.n > (registering ? 10 : 30)) reject(429, "请稍后重试");
          attempts.set(ip, limit);
          const input = await json();
          if (registering) {
            if (user) reject(409, "请先退出当前账号");
            const id = typeof input.id === "string" ? input.id.trim().toLowerCase() : "";
            if (!/^[a-z][a-z0-9_-]{2,31}$/.test(id)) reject(400, "账号须以英文字母开头，共 3 至 32 位，可含数字、下划线和短横线");
            if (["admin","keeper","root","system","issane","lucius","anonymous","guest"].includes(id)
                || config.supportedPlayerIds.some(p => p.toLowerCase() === id)
                || config.tokenHashRecords.some(p => p.playerId.toLowerCase() === id)) reject(409, "账号 ID 已保留");
            if (typeof input.password !== "string" || input.password.trim().length < 8) reject(400, "密码至少 8 位");
            await db.register(id, input.nickname, input.password, input.inviteCode);
          }
          const key = await db.login(input.id, input.password);
          if (record !== undefined) getAudit().identify(record,String(db.current(key)!.playerId));
          cookie(key, 604800);
        } else if (action === "/setup" && method === "POST") {
          const keeper = legacySession(request, config);
          if (!keeper?.isKeeper) reject(403, "需要原 KP 凭据");
          const input = await json();
          await db.create(
            keeper.playerId,
            keeper.displayName,
            input.password,
            "admin",
          );
          cookie(await db.login(keeper.playerId, input.password), 604800);
        } else if (action === "/logout" && method === "POST") {
          db.logout(key);
          cookie("", 0);
        } else {
          if (!user) reject(401, "请登录");
          const id = String(user.playerId);
          if (action === "/me" && method === "GET") result = db.profile(id);
          else if (action === "/me" && method === "PUT")
            await db.edit(id, await json());
          else {
            if (user.role !== "admin") reject(403, "需要管理员");
            if (action === "/keeper" && method === "GET") result = { ok: true };
            else if (action === "/invites" && method === "GET")
              result = db.activeInvites();
            else if (action === "/invites" && method === "POST") {
              const input = await json();
              result = db.issueInvite(input.hours, input.maxUses);
            } else if (/^\/invites\/\d+$/.test(action) && method === "DELETE")
              db.revokeInvite(action.slice("/invites/".length));
            else if (action === "/users" && method === "GET")
              result = db.list();
            else if (action === "/users" && method === "POST") {
              const input = await json();
              if (
                config.tokenHashRecords.some(
                  (r) =>
                    r.isKeeper &&
                    r.playerId.toLowerCase() ===
                      String(input.id).trim().toLowerCase(),
                )
              )
                reject(409, "管理员 ID 已保留");
              result = await db.create(
                input.id,
                input.nickname,
                input.password,
              );
            } else if (action.startsWith("/users/") && method === "DELETE")
              db.remove(decodeURIComponent(action.slice(7)));
            else reject(404, "接口不存在");
          }
        }
        writeJson(response, 200, result, corsHeaders);
        return;
      }
      if (request.method === "OPTIONS") {
        response.writeHead(204, corsHeaders);
        response.end();
        return;
      }

      if (
        request.method === "GET" &&
        (url.pathname === "/wiki/index.json" || url.pathname.startsWith("/wiki/entities/entries/") ||
          url.pathname.startsWith("/blog/images/report-"))
      ) {
        const activeSource = "/etc/nginx/snippets/trpg-content-active.conf";
        const release =
          existsSync(activeSource) &&
          readlinkSync(activeSource).split("/").pop() ===
            "trpg-content-release.conf";
        const root = release
          ? "/var/www/trpg-helper/current"
          : config.contentRootDir;
        const session = authenticate(request, config);
        response.setHeader("Cache-Control", "private, no-store");
        if (url.pathname === "/wiki/index.json") {
          writeJson(response, 200, await readWikiIndex(root, session), corsHeaders);
        } else if (url.pathname.startsWith("/wiki/")) {
          writeJson(
            response,
            200,
            await readReport(
              root,
              url.pathname.slice("/wiki/entities/entries/".length),
              session,
            ),
            corsHeaders,
          );
        } else {
          const { bytes: image, cacheable } = await readReportImage(root, url.pathname, session);
          // 每次复用前重新核对战报权限。受限图始终禁止缓存。
          const cacheHeaders: Record<string, string> = {};
          if (cacheable) {
            const tag = '"' + createHash("sha256").update(image).digest("base64url") + '"';
            cacheHeaders["cache-control"] = "private, no-cache";
            cacheHeaders.etag = tag;
            if (request.headers["if-none-match"]?.split(",").some(value => value.trim().replace(/^W\//, "") === tag)) {
              response.writeHead(304, cacheHeaders);
              response.end();
              return;
            }
          }
          const extension = url.pathname.split(".").pop()?.toLowerCase();
          writeBinary(response, 200, image, {
            ...cacheHeaders,
            "content-type":
              "image/" + (extension === "jpg" ? "jpeg" : extension),
            "x-content-type-options": "nosniff",
          });
        }
        return;
      }

      if (url.pathname === "/api/module-diary") {
        const store = await accountStore();
        const user = store.current(sessionKey(request) || "");
        if (!user) reject(401, "请先登录");
        diary ??= new ModuleDiary(store.db);
        const source = "/etc/nginx/snippets/trpg-content-active.conf";
        const root = existsSync(source) && readlinkSync(source).endsWith("/trpg-content-release.conf")
          ? "/var/www/trpg-helper/current" : config.contentRootDir;
        const modules: {id:string}[] = JSON.parse(await readFile(join(root,"wiki/entities/modules.json"),"utf8"));
        const owner=String(user.playerId);
        if (request.method !== "GET") {
          const id = url.searchParams.get("id") || "";
          const role = url.searchParams.get("role") ?? "player";
          if (role !== "player" && role !== "host") reject(400,"未知跑团身份");
          if (!modules.some(m=>m.id===id)) reject(404,"模组不存在");
          if (request.method === "DELETE") diary.remove(owner,id,role);
          else if (request.method === "PUT") {
            let body;
            try { body = JSON.parse(Buffer.from(await readBoundedBody(request,16384)).toString("utf8")); }
            catch (err) { if (!(err instanceof SyntaxError)) throw err; reject(400,"JSON 格式错误"); }
            if (!body || typeof body!=="object" || Array.isArray(body)) reject(400,"需要 JSON 对象");
            diary.record(owner,id,body,role);
          } else reject(405,"不支持的请求");
        }
        const both = url.searchParams.get("roles") === "all";
        writeJson(response,200,{version:both?2:1,exportedAt:new Date().toISOString(),modules,records:diary.records(both)},corsHeaders);
        return;
      }
      if (url.pathname.startsWith("/api/reading/")) {
        const store = await accountStore();
        const user = store.current(sessionKey(request) || "");
        if (!user) reject(401, "请先登录");
        reading ??= new ReadingCommunity(store.db);
        const method = request.method || "GET";
        const data = method === "POST" || method === "PUT"
          ? JSON.parse(Buffer.from(await readBoundedBody(request, 32768)).toString("utf8")) : {};
        if (!data || typeof data !== "object" || Array.isArray(data)) reject(400, "需要 JSON 对象");
        const result = reading.route(url.pathname.slice("/api/reading".length), method, url.searchParams, String(user.playerId), user.role === "admin", data);
        writeJson(response, 200, result, corsHeaders);
        return;
      }
      const musicPath = /^\/api\/music\/songs(?:\/(\d{1,15}))?$/.exec(url.pathname);
      if (musicPath && request.method === "GET") {
        const library = await musicLibrary();
        const data = musicPath[1] ? library.read(Number(musicPath[1])) :
          library.list(Number(url.searchParams.get("before") || Number.MAX_SAFE_INTEGER));
        writeJson(response, data ? 200 : 404, data ?? { error: "曲目不存在。" }, corsHeaders);
        return;
      }
      if (url.pathname === "/api/music/songs" && request.method === "POST") {
        const session = authenticate(request, config);
        if (!session) { writeJson(response, 401, { error: "请先登录。" }, corsHeaders); return; }
        const bytes = await readBoundedBody(request, 512 * 1024);
        let score: unknown;
        try { score = JSON.parse(Buffer.from(bytes).toString("utf8")); }
        catch { throw Object.assign(new Error("曲谱 JSON 无效。"), { statusCode: 400 }); }
        writeJson(response, 200, (await musicLibrary()).save(session.playerId, score), corsHeaders);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/portfolio") {
        const data = await workbenchQueue.run("workbench", () => workbenchStore.read());
        const summaries = data.works.filter((work) => work.status === "published").map(({ body, ...summary }) => summary);
        // 同一作品集展示原工作台作品与知识库公开快照。知识库暂时不可用时仍可列出原有作品。
        const publications = await getKnowledgeStore().then((store) => store?.listPublications() ?? []).catch(() => []);
        writeJson(response, 200, [...summaries, ...publications], corsHeaders);
        return;
      }

      const publicWorkMatch = rawPath.match(/^\/api\/portfolio\/([a-zA-Z0-9_-]+)$/);
      if (request.method === "GET" && publicWorkMatch) {
        // kb- 开头的链接读取公开快照。游客直接访问这个入口即可阅读。
        if (/^kb-[a-f0-9]{32}$/.test(publicWorkMatch[1])) {
          const publication = await getKnowledgeStore().then((store) => store?.getPublication(publicWorkMatch[1].slice(3))).catch(() => undefined);
          if (publication) {
            writeJson(response, 200, publication, corsHeaders);
            return;
          }
        }
        const data = await workbenchQueue.run("workbench", () => workbenchStore.read());
        const work = data.works.find((item) => item.id === publicWorkMatch[1] && (item.status === "published" || item.status === "unlisted"));
        if (work?.status === "unlisted") response.setHeader("X-Robots-Tag", "noindex, nofollow");
        writeJson(response, work ? 200 : 404, work ?? { error: "not_found" }, corsHeaders);
        return;
      }

      if (url.pathname === "/api/knowledge" || url.pathname.startsWith("/api/knowledge/")) {
        const authorization = request.headers.authorization;
        if (!authorization && !sessionKey(request)) { writeJson(response, 401, { error: "需要知识库凭据。" }, corsHeaders); return; }
        // 维护者沿用站点 KP 身份。rag_ 凭据交给世界观接口核对权限，保持独立的授权范围。
        const isAgentToken = /^Bearer rag_[a-f0-9]{64}$/i.test(authorization ?? "");
        const keeper = !isAgentToken && authenticate(request, config)?.isKeeper === true;
        if (!keeper && !isAgentToken) {
          writeJson(response, 403, { error: "需要维护者权限。" }, corsHeaders);
          return;
        }
        const store = await getKnowledgeStore();
        if (!store) { writeJson(response, 503, { error: "此环境尚未启用知识库存储。" }, corsHeaders); return; }
        const { routeKnowledge } = await import("./knowledge/knowledge-routes.js");
        try {
          await routeKnowledge({
            store, request, pathname: url.pathname, keeper,
            json: async () => {
              // 先限制收到的字节数，再解析 JSON，避免把超大请求读进服务器内存。
              const importLimit = 8 * 1024 * 1024 + 1024;
              const limit = url.pathname === "/api/knowledge/worlds/import" ? importLimit : 1024 * 1024;
              const bytes = await readBoundedBody(request, limit);
              try { return JSON.parse(Buffer.from(bytes).toString("utf8")); }
              catch { throw Object.assign(new Error("请求须包含有效 JSON。"), { statusCode: 400 }); }
            },
            send: (status, data) => writeJson(response, status, data, corsHeaders)
          });
        } catch (error) {
          // 校验失败可以把原因告诉用户。存储故障只返回通用提示，具体错误类别记入服务日志。
          if (error instanceof Error && "statusCode" in error) {
            writeJson(response, Number(error.statusCode), { error: error.message }, corsHeaders);
          } else {
            console.error("Knowledge API failed", error instanceof Error ? error.name : "error");
            writeJson(response, 503, { error: "知识库存储暂时不可用，请稍后重试。" }, corsHeaders);
          }
        }
        return;
      }

      if (url.pathname === "/api/admin/reader-books" || url.pathname.startsWith("/api/admin/reader-books/")) {
        const session = authenticate(request, config);
        if (!session) { writeJson(response, 401, { error: "unauthorized" }, corsHeaders); return; }
        requireKeeperSession(session);
        if (request.method !== "GET") { writeJson(response, 405, { error: "method_not_allowed" }, corsHeaders); return; }
        const root = join(config.workbenchRootDir, "reader-books");
        try {
          if (url.pathname === "/api/admin/reader-books") {
            const dirs = await readdir(root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
              if (err.code === "ENOENT") return [];
              throw err;
            });
            const books = await Promise.all(dirs.filter(dir => dir.isDirectory() && /^[a-f0-9]{64}$/.test(dir.name))
              .map(async dir => JSON.parse(await readFile(join(root, dir.name, "book.json"), "utf8"))));
            writeJson(response, 200, books, corsHeaders);
          } else {
            const id = url.pathname.slice("/api/admin/reader-books/".length);
            if (!/^[a-f0-9]{64}$/.test(id)) { writeJson(response, 404, { error: "not_found" }, corsHeaders); return; }
            const bytes = await readFile(join(root, id, "body.bin"));
            response.writeHead(200, { ...corsHeaders, "content-type": "application/octet-stream", "cache-control": "private, no-store", "x-content-type-options": "nosniff" });
            response.end(bytes);
          }
        } catch (err) {
          const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
          writeJson(response, missing ? 404 : 500, { error: missing ? "not_found" : "library_unavailable" }, corsHeaders);
        }
        return;
      }

      if (url.pathname === "/api/admin/workbench") {
        const session = authenticate(request, config);
        if (!session) { writeJson(response, 401, { error: "unauthorized" }, corsHeaders); return; }
        requireKeeperSession(session);
        if (request.method === "GET") {
          writeJson(response, 200, await workbenchQueue.run("workbench", () => workbenchStore.read()), corsHeaders);
          return;
        }
        if (request.method === "PUT") {
          const bytes = await readBoundedBody(request, 2 * 1024 * 1024);
          const input = JSON.parse(Buffer.from(bytes).toString("utf8"));
          writeJson(response, 200, await workbenchQueue.run("workbench", () => workbenchStore.write(input)), corsHeaders);
          return;
        }
      }

      if (request.method === "GET" && url.pathname === "/health") {
        writeJson(response, 200, { ok: true }, corsHeaders);
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/session") {
        const session = authenticate(request, config);
        if (!session) {
          writeJson(response, 401, { error: "unauthorized" }, corsHeaders);
          return;
        }
        writeJson(response, 200, session, corsHeaders);
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/internal/qq-chatbot/talk") {
        requireQqChatbotInternalToken(request, config);
        const body = validateQqChatbotTalkBody(await readJsonBody(request));
        const playerId = resolveQqPlayerId(config.qqChatbot, body.qqUserId);
        if (accounts?.isDeleted(playerId)) reject(403, "账号已删除");
        const session = playerSessionFromId(config, playerId);
        if (record !== undefined) getAudit().identify(record,playerId);
        const profile = await resolveNpcProfileByName(config.npcRootDir, body.npc);
        if (!canAccessNpc(session, profile.supportedPlayerIds)) {
          writeJson(response, 403, { error: "forbidden" }, corsHeaders);
          return;
        }
        let portraitFile: string | undefined;
        const result = await withCalls(()=>queue.run(queueKey(profile.id, playerId), () =>
          runNpcChat(profile.id, playerId, body.message, undefined, {
            systemSuffix: qqChatbotPortraitSystemSuffix(profile.portraitFiles),
            transformAssistantContent: (content) => {
              const parsed = extractQqChatbotPortrait(content, profile.portraitFiles);
              portraitFile = parsed.portraitFile;
              return parsed.content;
            }
          })
        ));
        writeJson(
          response,
          200,
          {
            npcId: profile.id,
            npcDisplayName: profile.displayName,
            playerId,
            content: result.content,
            ...(portraitFile ? { portraitFile } : {})
          },
          corsHeaders
        );
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/internal/qq-chatbot/memory") {
        requireQqChatbotInternalToken(request, config);
        const body = validateQqChatbotMemoryBody(await readJsonBody(request));
        if (!config.qqChatbot.adminQqIds.includes(body.adminQqUserId)) {
          writeJson(response, 403, { error: "forbidden" }, corsHeaders);
          return;
        }
        const profile = await resolveNpcProfileByName(config.npcRootDir, body.npc);
        const playerId = body.player ? resolvePlayerIdByName(config.tokenHashRecords, body.player) : undefined;
        await queue.run(`npc-memory:${profile.id}`, () =>
          appendNpcMemory({
            npcRootDir: config.npcRootDir,
            npcId: profile.id,
            playerId,
            text: body.text,
            now: now()
          })
        );
        writeJson(
          response,
          200,
          {
            ok: true,
            npcId: profile.id,
            ...(playerId ? { playerId } : {})
          },
          corsHeaders
        );
        return;
      }

      if (url.pathname.startsWith("/api/admin/content")) {
        const session = authenticate(request, config);
        if (!session) {
          writeJson(response, 401, { error: "unauthorized" }, corsHeaders);
          return;
        }
        requireKeeperSession(session);

        if (request.method === "GET" && url.pathname === "/api/admin/content/overview") {
          const overview = await contentQueue.run("content", () => contentStore.getOverview());
          if (accounts) overview.players = activePlayers().map(({ id, name }) => ({ id, displayName: name }));
          writeJson(response, 200, overview, corsHeaders);
          return;
        }

        const moduleMatch = rawPath.match(/^\/api\/admin\/content\/modules\/([^/]+)$/);
        if (request.method === "PUT" && moduleMatch) {
          const source = "/etc/nginx/snippets/trpg-content-active.conf";
          if (existsSync(source) && readlinkSync(source).endsWith("trpg-content-release.conf")) {
            reject(409, "Wiki 当前使用发布版，请先切换到运行时内容");
          }
          const id = decodeRouteSegment(moduleMatch[1]);
          const body = JSON.parse(Buffer.from(await readBoundedBody(request, 131072)).toString("utf8"));
          writeJson(response, 200, await contentQueue.run("content", () => contentStore.saveModule(id, body)), corsHeaders);
          return;
        }

        const blogMatch = rawPath.match(/^\/api\/admin\/content\/blog\/([^/]+)$/);
        if (blogMatch) {
          const id = decodeRouteSegment(blogMatch[1]);
          if (request.method === "GET") {
            writeJson(response, 200, await contentQueue.run("content", () => contentStore.readBlog(id)), corsHeaders);
            return;
          }
          if (request.method === "PUT") {
            const body = (await readJsonBody(request)) as BlogPostDocument;
            if (body.id !== id) throw new Error("博客 id 与路由不一致");
            writeJson(response, 200, await contentQueue.run("content", () => contentStore.saveBlog(body)), corsHeaders);
            return;
          }
          if (request.method === "DELETE") {
            writeJson(response, 200, await contentQueue.run("content", () => contentStore.deleteBlog(id)), corsHeaders);
            return;
          }
        }

        const wikiMatch = rawPath.match(/^\/api\/admin\/content\/wiki\/([^/]+)$/);
        if (wikiMatch) {
          const id = decodeRouteSegment(wikiMatch[1]);
          if (request.method === "GET") {
            writeJson(response, 200, await contentQueue.run("content", () => contentStore.readWiki(id)), corsHeaders);
            return;
          }
          if (request.method === "PUT") {
            const body = await readJsonBody(request);
            if (!body || typeof body !== "object" || (body as { id?: unknown }).id !== id) {
              throw new Error("Wiki id 与路由不一致");
            }
            writeJson(response, 200, await contentQueue.run("content", () => contentStore.saveWiki(body)), corsHeaders);
            return;
          }
          if (request.method === "DELETE") {
            writeJson(response, 200, await contentQueue.run("content", () => contentStore.deleteWiki(id)), corsHeaders);
            return;
          }
        }

        if (request.method === "POST" && url.pathname === "/api/admin/content/images") {
          const fileName = url.searchParams.get("fileName");
          if (!fileName) throw new Error("fileName is required");
          const mimeType = firstHeaderValue(request.headers["content-type"]);
          if (!mimeType) throw new Error("content-type is required");
          const bytes = await readBoundedBody(request, config.contentMaxUploadBytes);
          const result = await contentQueue.run("content", () =>
            contentStore.saveImage({
              report: url.searchParams.get("scope") === "report",
              fileName,
              mimeType: mimeType.split(";")[0].trim().toLowerCase(),
              bytes
            })
          );
          writeJson(
            response,
            201,
            { url: result.url, size: result.size, mimeType: result.mimeType },
            corsHeaders
          );
          return;
        }

        if (request.method === "GET" && url.pathname === "/api/admin/content/export") {
          writeBinary(response, 200, await contentQueue.run("content", () => contentStore.exportZip()), {
            ...corsHeaders,
            "content-type": "application/zip",
            "content-disposition": `attachment; filename="trpg-content-${now().toISOString().slice(0, 10)}.zip"`
          });
          return;
        }

        if (request.method === "POST" && url.pathname === "/api/admin/content/import") {
          const archive = await readBoundedBody(request, config.contentMaxImportBytes);
          writeJson(response, 200, await contentQueue.run("content", () => contentStore.importZip(archive)), corsHeaders);
          return;
        }
      }

      if (request.method === "POST" && url.pathname === "/api/analytics/events") {
        const receivedAt = received;
        const session = authenticate(request, config);
        const event = validateAnalyticsEventBody(JSON.parse(Buffer.from(await readBoundedBody(request, 8192)).toString()), receivedAt);
        const log = getAudit();
        const stored = await appendAnalyticsEvent(config.analyticsRootDir, event, {
          session,
          now: receivedAt,
          ip: auditIp(request) ?? undefined,
          userAgent: firstHeaderValue(request.headers["user-agent"]),
          maxEvents: config.analyticsMaxEvents
        });
        log.analytics(stored);
        writeJson(response, 202, { ok: true }, corsHeaders);
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/analytics/summary") {
        const session = authenticate(request, config);
        if (!session) {
          writeJson(response, 401, { error: "unauthorized" }, corsHeaders);
          return;
        }
        requireKeeperSession(session);
        writeJson(response, 200, await readAnalyticsSummary(config.analyticsRootDir), corsHeaders);
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/npcs") {
        const session = authenticate(request, config);
        if (!session) {
          writeJson(response, 401, { error: "unauthorized" }, corsHeaders);
          return;
        }
        const profiles = await listNpcProfiles(config.npcRootDir);
        const visibleProfiles = profiles.filter((profile) =>
          canAccessNpc(session, profile.supportedPlayerIds)
        );
        writeJson(
          response,
          200,
          {
            npcs: visibleProfiles.map((profile) => ({
              id: profile.id,
              displayName: profile.displayName,
              avatarUrl: profile.avatarUrl,
              summary: profile.summary,
              role: profile.role,
              tone: profile.tone
            }))
          },
          corsHeaders
        );
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/module-clues") {
        const session = authenticate(request, config);
        if (!session) {
          writeJson(response, 401, { error: "unauthorized" }, corsHeaders);
          return;
        }
        const modules = await listModuleClueSummaries(
          config.moduleClueContentRootDir,
          config.moduleClueVisibilityRootDir,
          activePlayers().map(player => player.id),
          session
        );
        writeJson(response, 200, { modules }, corsHeaders);
        return;
      }

      const moduleClueMatch = rawPath.match(/^\/api\/module-clues\/([^/]+)$/);
      if (request.method === "GET" && moduleClueMatch) {
        const session = authenticate(request, config);
        if (!session) {
          writeJson(response, 401, { error: "unauthorized" }, corsHeaders);
          return;
        }
        const payload = await readModuleCluePayload(
          config.moduleClueContentRootDir,
          config.moduleClueVisibilityRootDir,
          decodeRouteSegment(moduleClueMatch[1]),
          session,
          activePlayers().map(player => player.id),
          activePlayers()
        );
        writeJson(response, 200, payload, corsHeaders);
        return;
      }

      const moduleClueVisibilityMatch = rawPath.match(
        /^\/api\/module-clues\/([^/]+)\/visibility\/([^/]+)$/
      );
      if (request.method === "PUT" && moduleClueVisibilityMatch) {
        const session = authenticate(request, config);
        if (!session) {
          writeJson(response, 401, { error: "unauthorized" }, corsHeaders);
          return;
        }
        requireKeeperSession(session);
        const { playerIds } = validateVisibilityUpdateBody(
          await readJsonBody(request),
          activePlayers().map(player => player.id)
        );
        await updateModuleClueVisibility(
          config.moduleClueContentRootDir,
          config.moduleClueVisibilityRootDir,
          decodeRouteSegment(moduleClueVisibilityMatch[1]),
          decodeRouteSegment(moduleClueVisibilityMatch[2]),
          playerIds
        );
        writeJson(response, 200, { ok: true }, corsHeaders);
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/chat/history") {
        const session = authenticate(request, config);
        if (!session) {
          writeJson(response, 401, { error: "unauthorized" }, corsHeaders);
          return;
        }
        if (!sessionKey(request)) requirePlayerSession(session);
        const npcId = url.searchParams.get("npcId");
        if (!npcId) throw new Error("npcId is required");
        await requireNpcAccess(config, session, npcId);
        const parsedLimit = Number(url.searchParams.get("limit") ?? "100");
        const messages = await readChatHistory(
          config.chatMemoryRootDir,
          npcId,
          session.playerId,
          Number.isFinite(parsedLimit) ? parsedLimit : 100
        );
        writeJson(response, 200, { messages }, corsHeaders);
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/chat") {
        const session = authenticate(request, config);
        if (!session) {
          writeJson(response, 401, { error: "unauthorized" }, corsHeaders);
          return;
        }
        if (!sessionKey(request)) requirePlayerSession(session);
        const chatRequest = validateChatRequest(await readJsonBody(request));
        await requireNpcAccess(config, session, chatRequest.npcId!);
        const result = await withCalls(()=>queue.run(queueKey(chatRequest.npcId!, session.playerId), () =>
          runNpcChat(chatRequest.npcId!, session.playerId, chatRequest.message, chatRequest.temperature)
        ));
        writeJson(response, 200, result, corsHeaders);
        return;
      }

      if (request.method === "DELETE" && url.pathname === "/api/chat/history") {
        const session = authenticate(request, config);
        if (!session) {
          writeJson(response, 401, { error: "unauthorized" }, corsHeaders);
          return;
        }
        if (!sessionKey(request)) requirePlayerSession(session);
        const { npcId } = validateNpcIdBody(await readJsonBody(request));
        await requireNpcAccess(config, session, npcId);
        const result = await queue.run(queueKey(npcId, session.playerId), () =>
          deleteChatHistory(config.chatMemoryRootDir, npcId, session.playerId, now())
        );
        writeJson(response, 200, { ok: true, ...result }, corsHeaders);
        return;
      }

      writeJson(response, 404, { error: "not_found" }, corsHeaders);
    } catch (error) {
      const statusCode =
        error instanceof Error && "statusCode" in error
          ? Number((error as Error & { statusCode: number }).statusCode)
          : 400;
      if(response.destroyed)return;
      if(streamingStory) {
        streamStatus=statusCode;
        const message=error instanceof Error && "statusCode" in error ? error.message : "本轮生成中断，请刷新核对进度。";
        response.end(JSON.stringify({type:"error",status:statusCode,error:message})+"\n");return;
      }
      writeJson(
        response,
        statusCode,
        {
          error:
            statusCode === 403
              ? "forbidden"
              : error instanceof Error
                ? error.message
                : "unknown error"
        },
        corsHeaders
      );
    }
  });
  // HTTP 服务关闭时释放知识库的目录连接，测试也可以关闭后重新打开原数据目录。
  server.once("close", () => {
    audit?.db.close();
    void opening?.then(store => store.db.close()).catch(() => {});
    void music?.then(store => store.close()).catch(() => {});
    void knowledge?.then((store) => { store.close(); }).catch(() => {});
  });
  return server;
}

if (process.env.NODE_ENV !== "test") {
  const config = loadRuntimeConfig();
  createApp(config).listen(config.port, "127.0.0.1", () => {
    console.log(`trpg-ai-gateway listening on 127.0.0.1:${config.port}`);
  });
}
