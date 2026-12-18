// src/index.ts
import { Connector } from "@gety-ai/connector-sdk";

// src/zcode/config.ts
function clampInt(value, fallback, min, max) {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}
function normalizeConfig(raw) {
  const config = raw ?? {};
  const dbDir = String(config.db_dir ?? "").trim();
  if (!dbDir) {
    throw new Error("\u672A\u914D\u7F6E ZCode \u4F1A\u8BDD\u5E93\u76EE\u5F55\uFF1A\u8BF7\u5728\u8FDE\u63A5\u5668\u8BBE\u7F6E\u91CC\u586B\u5199\u5305\u542B db.sqlite \u7684\u76EE\u5F55\uFF08ZCode \u4E3B\u76EE\u5F55\u4E0B cli\\db\uFF09\u540E\u91CD\u8BD5\u3002");
  }
  return {
    dbDir,
    maxSessionsPerPoll: clampInt(config.max_sessions_per_poll, 30, 1, 200),
    sinceDays: clampInt(config.since_days, 0, 0, 36500),
    includeReasoning: config.include_reasoning === true
  };
}

// src/zcode/state.ts
function emptyState() {
  return {
    version: 1,
    repos: {},
    diag: {
      signature: null,
      updatedAt: null,
      lastSuccessAt: null,
      lastError: null,
      lastCounts: null
    }
  };
}
function normalizeState(raw) {
  const base = emptyState();
  if (raw == null || typeof raw !== "object") return base;
  const state = raw;
  if (state.version !== 1 || typeof state.repos !== "object" || state.repos == null) {
    return base;
  }
  const repos = {};
  for (const [id, entry] of Object.entries(state.repos)) {
    const normalized = normalizeEntry(entry);
    if (normalized) repos[id] = normalized;
  }
  return {
    version: 1,
    repos,
    diag: normalizeDiag(state.diag)
  };
}
function normalizeEntry(raw) {
  if (raw == null || typeof raw !== "object") return null;
  const entry = raw;
  if (typeof entry.n !== "string" || !entry.n) return null;
  return {
    n: entry.n,
    at: typeof entry.at === "number" ? entry.at : 0,
    rc: typeof entry.rc === "number" ? entry.rc : null,
    lr: typeof entry.lr === "number" ? entry.lr : 0
  };
}
function normalizeDiag(raw) {
  const empty = emptyState().diag;
  if (raw == null || typeof raw !== "object") return empty;
  const diag = raw;
  const counts = diag.lastCounts;
  return {
    signature: typeof diag.signature === "number" ? diag.signature : null,
    updatedAt: typeof diag.updatedAt === "string" ? diag.updatedAt : null,
    lastSuccessAt: typeof diag.lastSuccessAt === "string" ? diag.lastSuccessAt : null,
    lastError: typeof diag.lastError === "string" ? diag.lastError : null,
    lastCounts: counts != null && typeof counts === "object" ? {
      added: Number(counts.added ?? 0) || 0,
      updated: Number(counts.updated ?? 0) || 0,
      deleted: Number(counts.deleted ?? 0) || 0,
      unchanged: Number(counts.unchanged ?? 0) || 0
    } : null
  };
}
function estimateStateBytes(state) {
  return new TextEncoder().encode(JSON.stringify(state)).byteLength;
}
function contentHash(content) {
  let hash = 5381;
  for (let i = 0; i < content.length; i++) {
    hash = (hash << 5) + hash + content.charCodeAt(i) | 0;
  }
  return hash;
}

// src/zcode/sync.ts
import { del, upsert } from "@gety-ai/connector-sdk";

// src/zcode/db.ts
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
var DbError = class extends Error {
};
function openDb(dbDir) {
  const path = join(dbDir, "db.sqlite");
  try {
    const db = new DatabaseSync(path, {
      readOnly: true
    });
    db.exec("PRAGMA query_only = 1");
    return db;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/Could not open|unable to open|SQLITE_CANTOPEN|no such/i.test(message)) {
      throw new DbError(`\u65E0\u6CD5\u6253\u5F00\u4F1A\u8BDD\u5E93 ${path}\uFF1A\u8BF7\u786E\u8BA4\u76EE\u5F55\u91CC\u6709 db.sqlite\uFF08ZCode \u4E3B\u76EE\u5F55\u4E0B cli\\db\uFF09\uFF0C\u4E14\u8DEF\u5F84\u62FC\u5199\u6B63\u786E\u3002`);
    }
    if (/locked|busy/i.test(message)) {
      throw new Error("\u4F1A\u8BDD\u5E93\u6682\u65F6\u88AB\u5360\u7528\uFF08ZCode \u6B63\u5728\u5199\u5165\uFF09\uFF0C\u672C\u8F6E\u540C\u6B65\u4E2D\u6B62\uFF1B\u4E0B\u4E2A\u8C03\u5EA6\u5468\u671F\u4F1A\u81EA\u52A8\u91CD\u8BD5\u3002");
    }
    throw error instanceof Error ? error : new Error(String(error));
  }
}
function listSessions(db) {
  const rows = db.prepare("SELECT id, slug, title, directory, time_created, time_updated FROM session").all();
  return rows.map((row) => ({
    id: String(row.id),
    slug: String(row.slug ?? row.id),
    title: row.title == null ? null : String(row.title),
    directory: row.directory == null ? null : String(row.directory),
    timeCreated: Number(row.time_created ?? 0),
    timeUpdated: Number(row.time_updated ?? 0)
  }));
}
function sessionTexts(db, sessionId, options) {
  const rows = db.prepare(`SELECT m.sequence AS sequence,
			json_extract(m.data, '$.role') AS role,
			p.data AS pdata
		FROM message m
		JOIN part p ON p.message_id = m.id
		WHERE m.session_id = ?
		ORDER BY m.sequence, p.sequence`).all(sessionId);
  const out = [];
  for (const row of rows) {
    if (row.role !== "user" && row.role !== "assistant") continue;
    let part = null;
    try {
      part = JSON.parse(String(row.pdata));
    } catch {
      continue;
    }
    const isReasoning = part?.type === "reasoning";
    if (part == null) continue;
    if (part.type !== "text" && !(isReasoning && options.includeReasoning)) {
      continue;
    }
    const text = typeof part.text === "string" ? part.text.trim() : "";
    if (!text) continue;
    out.push({
      sequence: Number(row.sequence ?? 0),
      role: String(row.role),
      text: isReasoning ? `\u{1F4AD}\uFF08\u63A8\u7406\uFF09${text}` : text
    });
  }
  return out;
}
function messageCount(db, sessionId) {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM message WHERE session_id = ?").get(sessionId)?.n ?? 0);
}

// src/zcode/render.ts
var MAX_DOC_CHARS = 12e4;
var MAX_LINE_CHARS = 4e3;
function stripNoise(text) {
  let cleaned = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
  cleaned = cleaned.replace(/^# Environment[\s\S]*?(?=\n\n[^#\n]|\n\n# (?!Environment)|$)/, "");
  cleaned = cleaned.replace(/\n?<system-reminder>[\s\S]*/, "");
  cleaned = cleaned.replace(/<(?:total_tokens|token_count|usage|cost)[\w-]*>[^<]*<\/[\w-]+>/gi, "");
  const withoutTags = cleaned.replace(/<[^>]{1,80}>/g, "").trim();
  if (!withoutTags) return "";
  return cleaned.trim();
}
function clampLine(text) {
  if (text.length <= MAX_LINE_CHARS) return text;
  return `${text.slice(0, MAX_LINE_CHARS)}

> \uFF08\u672C\u6761\u8FC7\u957F\uFF0C\u5DF2\u622A\u65AD\uFF09`;
}
var DOC_ID_PREFIX = "xiaolv-zcode:session:";
var STATUS_DOC_ID = "xiaolv-zcode:sync-status";
function docId(sessionId) {
  return `${DOC_ID_PREFIX}${sessionId}`;
}
function toRfc3339(ms) {
  if (!Number.isFinite(ms ?? NaN) || (ms ?? 0) <= 0) return null;
  return new Date(ms).toISOString();
}
function renderSessionDoc(sessionId, title, directory, createdMs, updatedMs, messageCount2, lines) {
  const roleLabel = (role) => role === "user" ? "\u7528\u6237" : role === "assistant" ? "\u52A9\u624B" : role;
  const visible = lines.map((line) => ({
    role: line.role,
    text: clampLine(stripNoise(line.text))
  })).filter((line) => line.text.length > 0);
  const userCount = visible.filter((line) => line.role === "user").length;
  const assistantCount = visible.filter((line) => line.role === "assistant").length;
  const parts = [
    `# ${title}`,
    ""
  ];
  parts.push(`- \u9879\u76EE\u76EE\u5F55\uFF1A${directory ?? "\u672A\u77E5"}`, `- \u4F1A\u8BDD id\uFF1A${sessionId}`, `- \u6D88\u606F\u6570\uFF1A${messageCount2}\uFF08\u7528\u6237 ${userCount} \u6761 \xB7 \u52A9\u624B ${assistantCount} \u6761\uFF09`, `- \u521B\u5EFA\uFF1A${(toRfc3339(createdMs) ?? "\u672A\u77E5").slice(0, 10)} \xB7 \u6700\u8FD1\u66F4\u65B0\uFF1A${(toRfc3339(updatedMs) ?? "\u672A\u77E5").slice(0, 10)}`);
  if (visible.length === 0) {
    parts.push("", "\uFF08\u8BE5\u4F1A\u8BDD\u6CA1\u6709\u53EF\u68C0\u7D22\u7684\u5BF9\u8BDD\u6587\u672C\uFF09");
  } else {
    parts.push("", "## \u5BF9\u8BDD\u8BB0\u5F55");
    for (const line of visible) {
      parts.push("", `### ${roleLabel(line.role)}`, "", line.text);
    }
  }
  let content = parts.join("\n");
  if (content.length > MAX_DOC_CHARS) {
    content = `${content.slice(0, MAX_DOC_CHARS)}

> \uFF08\u4F1A\u8BDD\u8FC7\u957F\uFF0C\u5DF2\u622A\u65AD\uFF1B\u5B8C\u6574\u5185\u5BB9\u89C1 ZCode\u3002\uFF09`;
  }
  return {
    id: docId(sessionId),
    title,
    content,
    hash: contentHash(content),
    metadata: {
      session_id: sessionId,
      project: directory
    },
    docUpdatedAt: toRfc3339(updatedMs)
  };
}
function renderStatusDoc(state, fallbackNow) {
  const diag = state.diag;
  const latest = diag.lastSuccessAt ?? diag.updatedAt ?? fallbackNow;
  const lines = [
    "# ZCode \u4F1A\u8BDD\u540C\u6B65\u72B6\u6001",
    "",
    `\u66F4\u65B0\uFF1A${latest}`,
    "",
    `- \u5DF2\u6536\u5F55\u4F1A\u8BDD\uFF1A${Object.keys(state.repos).length}`
  ];
  if (diag.lastCounts) {
    const c = diag.lastCounts;
    lines.push(`- \u6700\u8FD1\u4E00\u8F6E\uFF1A\u65B0\u589E ${c.added} \xB7 \u66F4\u65B0 ${c.updated} \xB7 \u5220\u9664 ${c.deleted} \xB7 \u65E0\u53D8\u5316 ${c.unchanged}`);
  }
  if (diag.lastError) {
    lines.push("", `> \u6700\u8FD1\u9519\u8BEF\uFF1A${diag.lastError}`);
  }
  const content = lines.join("\n");
  return {
    doc: {
      id: STATUS_DOC_ID,
      title: "ZCode \u4F1A\u8BDD\u540C\u6B65\u72B6\u6001",
      content,
      content_format: "markdown",
      doc_type: "zcode:sync-status"
    },
    signature: contentHash(content)
  };
}

// src/zcode/sync.ts
var BATCH_SIZE = 50;
async function* runSync(ctx) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  try {
    yield* runSyncInner(ctx, nowIso);
  } catch (error) {
    ctx.state.diag.lastError = String(error instanceof Error ? error.message : error).slice(0, 240);
    const { doc, signature } = renderStatusDoc(ctx.state, nowIso);
    ctx.state.diag.signature = signature;
    ctx.state.diag.updatedAt = nowIso;
    yield {
      updates: [
        upsert(doc)
      ]
    };
    throw error;
  }
}
async function* runSyncInner(ctx, nowIso) {
  const { config, state, signal } = ctx;
  const updates = [];
  const stats = {
    added: 0,
    updated: 0,
    deleted: 0,
    unchanged: 0
  };
  const db = openDb(config.dbDir);
  try {
    const sessions = listSessions(db);
    const byId = new Map(sessions.map((s) => [
      s.id,
      s
    ]));
    const minUpdated = config.sinceDays > 0 ? Date.now() - config.sinceDays * 24 * 60 * 60 * 1e3 : 0;
    let removed = 0;
    for (const id of Object.keys(state.repos)) {
      const meta = byId.get(id);
      const outOfRange = meta != null && minUpdated > 0 && meta.timeUpdated < minUpdated;
      if (!byId.has(id) || outOfRange) {
        updates.push(del(docId(id)));
        delete state.repos[id];
        removed += 1;
      }
    }
    stats.deleted += removed;
    if (updates.length >= BATCH_SIZE) yield* flush(updates, state);
    const dirty = sessions.filter((session) => {
      if (minUpdated > 0 && session.timeUpdated < minUpdated) return false;
      const entry = state.repos[session.id];
      if (!entry) return true;
      return session.timeUpdated > entry.at;
    });
    dirty.sort((a, b) => b.timeUpdated - a.timeUpdated);
    const untouched = sessions.length - dirty.length;
    stats.unchanged += untouched;
    const budget = dirty.slice(0, config.maxSessionsPerPoll);
    for (const session of budget) {
      if (signal.aborted) break;
      syncSession(db, ctx, session, updates, stats);
      if (updates.length >= BATCH_SIZE) yield* flush(updates, state);
    }
    state.diag.lastCounts = {
      added: stats.added,
      updated: stats.updated,
      deleted: stats.deleted,
      unchanged: stats.unchanged
    };
    state.diag.lastError = null;
    state.diag.lastSuccessAt = nowIso;
    const { doc, signature } = renderStatusDoc(state, nowIso);
    if (state.diag.signature !== signature) {
      state.diag.signature = signature;
      state.diag.updatedAt = nowIso;
      updates.push(upsert(doc));
    }
    yield* flush(updates, state, true);
    console.log(`ZCode: poll done; sessions=${sessions.length}; +${stats.added} ~${stats.updated} -${stats.deleted} =${stats.unchanged}; state ${estimateStateBytes(state)} bytes`);
  } finally {
    db.close();
  }
}
function syncSession(db, ctx, session, updates, stats) {
  const { state } = ctx;
  if (ctx.signal.aborted) return;
  const entry = state.repos[session.id] ?? {
    n: session.title ?? session.slug,
    at: 0,
    rc: null,
    lr: 0
  };
  entry.lr = Date.now();
  const texts = sessionTexts(db, session.id, {
    includeReasoning: ctx.config.includeReasoning
  });
  const count = messageCount(db, session.id);
  const title = session.title ?? session.slug ?? session.id;
  const rendered = renderSessionDoc(session.id, title, session.directory, session.timeCreated, session.timeUpdated, count, texts);
  const isNew = state.repos[session.id] == null;
  if (!isNew && entry.rc != null && rendered.hash === entry.rc) {
    entry.at = session.timeUpdated;
    stats.unchanged += 1;
    return;
  }
  entry.n = title;
  entry.at = session.timeUpdated;
  entry.rc = rendered.hash;
  state.repos[session.id] = entry;
  if (isNew) stats.added += 1;
  else stats.updated += 1;
  updates.push(upsert({
    id: rendered.id,
    title: rendered.title,
    content: rendered.content,
    content_format: "markdown",
    metadata: rendered.metadata,
    doc_updated_at: rendered.docUpdatedAt,
    doc_type: "zcode:session"
  }));
}
async function* flush(updates, state, force = false) {
  if (updates.length > 0 || force) {
    yield {
      updates: [
        ...updates
      ],
      state
    };
    updates.length = 0;
  }
}

// src/index.ts
var ZcodeConnector = class extends Connector {
  async *poll() {
    const config = normalizeConfig(this.config);
    const state = normalizeState(this.lastState);
    yield* runSync({
      config,
      state,
      signal: this.signal
    });
  }
};
export {
  ZcodeConnector as default
};
