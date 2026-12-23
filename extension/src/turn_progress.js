// 浏览器侧按轮次追踪中途消息、工具调用时间线与本地持久化（零后端侵入）

export const TURN_PROGRESS_STORAGE_KEY = "gemini_bridge_turn_progress_v1";
export const TURN_PROGRESS_MAX_CHATS = 30;
export const TURN_PROGRESS_MAX_TURNS_PER_CHAT = 20;
export const TURN_PROGRESS_MAX_TIMELINE_ITEMS = 40;
export const TURN_PROGRESS_MAX_TEXT_LEN = 420;
export const TURN_PROGRESS_MAX_DETAIL_LEN = 320;
export const TURN_PROGRESS_WINDOW_PAD_MS = 2000;
export const TURN_PROGRESS_STALE_LIVE_MS = 15 * 60 * 1000;
export const TURN_PROGRESS_FINISH_DEBOUNCE_MS = 800;

export const IGNORED_TOOL_ACTIONS = new Set([
  "report_progress",
  "approval_status",
  "cancel_approval",
  "policy.save",
  "policy_save",
  "cancel_power_request",
  "power_status",
]);

export const READ_ONLY_TOOL_ACTIONS = new Set([
  "read_file",
  "read_lines",
  "read_project_files",
  "list_directory",
  "search_files",
  "file_access_scope",
  "git_read",
  "read_image",
  "read_video",
]);

const EDIT_TOOL_ACTIONS = new Set([
  "apply_patch",
  "patch_project_files",
  "write_file",
  "write_project_files",
  "delete_file",
  "move_file",
  "create_directory",
]);

const RUN_TOOL_ACTIONS = new Set([
  "run_command",
  "run_task",
  "run_godot",
  "run_godot_sequence",
  "git_exec",
]);

export function truncateText(value, maxLen = TURN_PROGRESS_MAX_TEXT_LEN) {
  const s = String(value ?? "").trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)) + "…";
}

export function normalizeQueryText(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

export function fnv1a32Hex(input) {
  const str = String(input ?? "");
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function isUserQueryNode(node) {
  if (!node || typeof node.getAttribute !== "function") return false;
  const tag = String(node.tagName || "").toUpperCase();
  if (tag === "USER-QUERY") return true;
  if (node.getAttribute("data-test-id") === "user-query") return true;
  if (node.getAttribute("data-message-author-role") === "user") return true;
  return false;
}

function findPrecedingUserQueryText(respEl, turnIndex, userTurns) {
  // 1. 优先尝试在当前响应节点同级前序兄弟中找紧邻的 user-query
  if (respEl?.parentElement?.children) {
    const siblings = Array.from(respEl.parentElement.children);
    const idx = siblings.indexOf(respEl);
    for (let i = idx - 1; i >= 0; i--) {
      const sib = siblings[i];
      if (!sib) continue;
      const sibTag = String(sib.tagName || "").toUpperCase();
      if (sibTag === "MODEL-RESPONSE" || sib.getAttribute?.("data-test-id") === "model-response") {
        break;
      }
      if (isUserQueryNode(sib)) {
        const norm = normalizeQueryText(sib.textContent || "");
        if (norm) return norm;
      }
      const nested = sib.querySelector?.("user-query") || sib.querySelector?.('[data-test-id="user-query"]');
      if (nested) {
        const norm = normalizeQueryText(nested.textContent || "");
        if (norm) return norm;
      }
    }
  }
  // 2. 兜底按页面顺序对齐 userTurns[turnIndex]
  if (Array.isArray(userTurns) && userTurns[turnIndex]) {
    const norm = normalizeQueryText(userTurns[turnIndex].textContent || "");
    if (norm) return norm;
  }
  return "";
}

export function computeTurnIdentity(respEl, turnIndex, userTurns = []) {
  const isBusy = Boolean(
    respEl &&
      (respEl.getAttribute?.("aria-busy") === "true" ||
        respEl.getAttribute?.("data-turn-status") === "streaming")
  );
  const qText = findPrecedingUserQueryText(respEl, turnIndex, userTurns);
  if (qText) {
    const queryHash = fnv1a32Hex(qText);
    return { turnIndex, queryHash, turnKey: `${turnIndex}:${queryHash}`, isBusy };
  }
  return { turnIndex, queryHash: "", turnKey: `idx:${turnIndex}`, isBusy };
}

export function isIgnoredToolAction(action) {
  const key = String(action ?? "").trim().toLowerCase();
  return !key || IGNORED_TOOL_ACTIONS.has(key);
}

export function isReadOnlyToolAction(action) {
  const key = String(action ?? "").trim().toLowerCase();
  return READ_ONLY_TOOL_ACTIONS.has(key);
}

export function extractShortToolTarget(summary, action) {
  const raw = String(summary ?? "").trim();
  if (!raw) return "";
  // 若包含路径，尽量提取文件名
  const pathMatch = raw.match(/(?:[A-Za-z]:)?(?:\/|\\)[^\s，。；：,;:()（）"'`]+/);
  if (pathMatch && !RUN_TOOL_ACTIONS.has(String(action ?? "").toLowerCase())) {
    const full = pathMatch[0].replace(/[\\\/]+$/, "");
    const parts = full.split(/[\\\/]/).filter(Boolean);
    const base = parts[parts.length - 1];
    if (base && base.length <= 64) return base;
  }
  // 若有行内反引号目标，提取第一段
  const codeMatch = raw.match(/`([^`\n]{1,64})`/);
  if (codeMatch) return codeMatch[1];
  const firstLine = raw.split(/\r?\n/)[0].trim();
  return firstLine.length > 52 ? firstLine.slice(0, 51) + "…" : firstLine;
}

export function formatToolRowTitle(item, tr, formatActionFn) {
  const action = String(item?.action ?? "").trim();
  const actionLower = action.toLowerCase();
  const status = String(item?.status ?? "succeeded").toLowerCase();
  const running = status === "running";
  const target = extractShortToolTarget(item?.summary, action);
  const actionLabel = typeof formatActionFn === "function"
    ? formatActionFn(action, item?.actionLabel)
    : (item?.actionLabel || action);

  if (EDIT_TOOL_ACTIONS.has(actionLower)) {
    const verb = tr(running ? "overlay.progressToolVerb.editing" : "overlay.progressToolVerb.edit");
    return target ? `${verb} ${target}` : `${verb} ${actionLabel}`;
  }
  if (READ_ONLY_TOOL_ACTIONS.has(actionLower)) {
    const verb = tr(running ? "overlay.progressToolVerb.reading" : "overlay.progressToolVerb.read");
    return target ? `${verb} ${target}` : `${verb} ${actionLabel}`;
  }
  if (RUN_TOOL_ACTIONS.has(actionLower)) {
    const verb = tr(running ? "overlay.progressToolVerb.running" : "overlay.progressToolVerb.run");
    return target ? `${verb} ${target}` : `${verb} ${actionLabel}`;
  }
  if (running) {
    return target
      ? `${tr("overlay.progressToolRunning", { action: actionLabel })} · ${target}`
      : tr("overlay.progressToolRunning", { action: actionLabel });
  }
  return target ? `${actionLabel} · ${target}` : actionLabel;
}

export function formatToolDuration(durationMs, tr) {
  const ms = Number(durationMs);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return tr("overlay.progressToolDurationMs", { ms: Math.round(ms) });
  const secs = Math.max(1, Math.floor(ms / 1000));
  return tr("overlay.progressToolDurationSec", { s: secs });
}

export function formatElapsedDuration(elapsedMs, tr) {
  const ms = Number(elapsedMs);
  if (!Number.isFinite(ms) || ms < 1000) return "";
  const secs = Math.max(1, Math.round(ms / 1000));
  return secs >= 60
    ? tr("overlay.progressElapsedMin", { m: Math.max(1, Math.round(secs / 60)) })
    : tr("overlay.progressElapsedSec", { s: secs });
}

// 将连续已完成只读工具归并为紧凑展示项，避免刷屏；运行中或失败项保持独立单行
export function buildDisplayTimeline(timeline) {
  const list = Array.isArray(timeline) ? timeline : [];
  const out = [];
  let readBuf = [];

  const flushReadBuf = () => {
    if (readBuf.length === 0) return;
    if (readBuf.length === 1) {
      out.push(readBuf[0]);
    } else {
      out.push({
        type: "tool_group",
        id: `grp:${readBuf[0].id}`,
        ts: readBuf[0].ts,
        items: readBuf,
      });
    }
    readBuf = [];
  };

  for (const item of list) {
    if (
      item &&
      item.type === "tool" &&
      item.status === "succeeded" &&
      isReadOnlyToolAction(item.action)
    ) {
      readBuf.push(item);
      continue;
    }
    flushReadBuf();
    if (item) out.push(item);
  }
  flushReadBuf();
  return out;
}

function sanitizePlan(plan) {
  if (!Array.isArray(plan)) return [];
  return plan
    .filter((x) => x && typeof x.item === "string" && x.item.trim())
    .slice(0, 12)
    .map((x) => ({
      item: truncateText(x.item, 160),
      status: String(x.status || "pending"),
    }));
}

function sanitizeTimelineItem(item) {
  if (!item || typeof item !== "object") return null;
  const ts = Number(item.ts);
  const safeTs = Number.isFinite(ts) ? ts : Date.now();
  if (item.type === "message") {
    const summary = truncateText(item.summary, TURN_PROGRESS_MAX_TEXT_LEN);
    if (!summary) return null;
    return {
      id: String(item.id || ""),
      type: "message",
      ts: safeTs,
      summary,
      stage: String(item.stage || "explore"),
      step: item.step ? truncateText(item.step, 40) : "",
    };
  }
  if (item.type === "tool") {
    const action = String(item.action || "").trim();
    if (!action || isIgnoredToolAction(action)) return null;
    const rec = {
      id: String(item.id || ""),
      type: "tool",
      ts: safeTs,
      action,
      actionLabel: item.actionLabel ? truncateText(item.actionLabel, 80) : "",
      status: String(item.status || "succeeded"),
      summary: truncateText(item.summary || "", TURN_PROGRESS_MAX_DETAIL_LEN),
      projectId: item.projectId ? truncateText(item.projectId, 80) : "",
    };
    if (Number.isFinite(Number(item.startedAtMs))) rec.startedAtMs = Number(item.startedAtMs);
    if (Number.isFinite(Number(item.endedAtMs))) rec.endedAtMs = Number(item.endedAtMs);
    if (Number.isFinite(Number(item.durationMs)) && Number(item.durationMs) >= 0) {
      rec.durationMs = Math.round(Number(item.durationMs));
    }
    if (item.log) rec.log = truncateText(item.log, TURN_PROGRESS_MAX_DETAIL_LEN);
    return rec;
  }
  if (item.type === "note") {
    const text = truncateText(item.text, TURN_PROGRESS_MAX_TEXT_LEN);
    if (!text) return null;
    return {
      id: String(item.id || ""),
      type: "note",
      ts: safeTs,
      text,
      status: String(item.status || "queued"),
      mode: item.mode === "steer" ? "steer" : "note",
    };
  }
  return null;
}

export function sanitizeTurnRecord(turn) {
  if (!turn || typeof turn !== "object" || !turn.turnKey) return null;
  const status = turn.status === "live" ? "live" : "finished";
  const startedAt = Number.isFinite(Number(turn.startedAt)) ? Number(turn.startedAt) : Date.now();
  const endedAt = Number.isFinite(Number(turn.endedAt)) ? Number(turn.endedAt) : null;
  const timeline = (Array.isArray(turn.timeline) ? turn.timeline : [])
    .map(sanitizeTimelineItem)
    .filter(Boolean)
    .map((item) => {
      if (status !== "live" && item.type === "tool" && item.status === "running") {
        const next = { ...item, status: "succeeded" };
        if (
          next.durationMs === undefined &&
          Number.isFinite(next.startedAtMs) &&
          endedAt !== null &&
          endedAt >= next.startedAtMs
        ) {
          next.durationMs = Math.round(endedAt - next.startedAtMs);
        }
        return next;
      }
      return item;
    });
  timeline.sort((a, b) => a.ts - b.ts);
  const trimmedTimeline =
    timeline.length > TURN_PROGRESS_MAX_TIMELINE_ITEMS
      ? timeline.slice(timeline.length - TURN_PROGRESS_MAX_TIMELINE_ITEMS)
      : timeline;

  const elapsedMs = Number.isFinite(Number(turn.elapsedMs))
    ? Math.max(0, Math.round(Number(turn.elapsedMs)))
    : endedAt !== null
      ? Math.max(0, endedAt - startedAt)
      : 0;

  return {
    turnKey: String(turn.turnKey),
    turnIndex: Number.isFinite(Number(turn.turnIndex)) ? Number(turn.turnIndex) : 0,
    queryHash: String(turn.queryHash || ""),
    status,
    startedAt,
    endedAt,
    elapsedMs,
    latestProgressId: String(turn.latestProgressId || ""),
    stage: String(turn.stage || "explore"),
    step: turn.step ? truncateText(turn.step, 40) : "",
    needAttention: Boolean(turn.needAttention),
    plan: sanitizePlan(turn.plan),
    timeline: trimmedTimeline,
    claimedProgressIds: Array.from(new Set(Array.isArray(turn.claimedProgressIds) ? turn.claimedProgressIds.map(String) : [])).slice(-TURN_PROGRESS_MAX_TIMELINE_ITEMS),
    claimedToolIds: Array.from(new Set(Array.isArray(turn.claimedToolIds) ? turn.claimedToolIds.map(String) : [])).slice(-TURN_PROGRESS_MAX_TIMELINE_ITEMS),
    claimedNoteIds: Array.from(new Set(Array.isArray(turn.claimedNoteIds) ? turn.claimedNoteIds.map(String) : [])).slice(-TURN_PROGRESS_MAX_TIMELINE_ITEMS),
  };
}

export function pruneTurnStore(rawStore, limits = {}) {
  const maxChats = Number.isFinite(limits.maxChats) ? limits.maxChats : TURN_PROGRESS_MAX_CHATS;
  const maxTurnsPerChat = Number.isFinite(limits.maxTurnsPerChat)
    ? limits.maxTurnsPerChat
    : TURN_PROGRESS_MAX_TURNS_PER_CHAT;

  const rawChats = rawStore && typeof rawStore === "object" && rawStore.chats && typeof rawStore.chats === "object"
    ? rawStore.chats
    : {};

  const entries = [];
  for (const [chatPath, chatData] of Object.entries(rawChats)) {
    if (!chatPath || !chatData || typeof chatData !== "object") continue;
    const rawTurns = Array.isArray(chatData.turns) ? chatData.turns : [];
    const cleanedTurns = rawTurns.map(sanitizeTurnRecord).filter(Boolean);
    if (cleanedTurns.length === 0) continue;
    // 保留最近 maxTurnsPerChat 轮
    cleanedTurns.sort((a, b) => (a.endedAt || a.startedAt) - (b.endedAt || b.startedAt));
    const keptTurns =
      cleanedTurns.length > maxTurnsPerChat
        ? cleanedTurns.slice(cleanedTurns.length - maxTurnsPerChat)
        : cleanedTurns;
    keptTurns.sort((a, b) => a.turnIndex - b.turnIndex || a.startedAt - b.startedAt);
    const updatedAt = Number.isFinite(Number(chatData.updatedAt))
      ? Number(chatData.updatedAt)
      : Math.max(...keptTurns.map((t) => t.endedAt || t.startedAt));
    entries.push([chatPath, { updatedAt, turns: keptTurns }]);
  }

  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const keptChats = entries.slice(0, Math.max(0, maxChats));
  const chats = {};
  for (const [k, v] of keptChats) chats[k] = v;
  return { version: 1, chats };
}

// 默认内存兜底（供无 storage / 无 localStorage 环境降级使用）
const fallbackMemoryStore = new Map();

export function createTurnProgressStorage(customStorage = null) {
  if (customStorage && typeof customStorage.get === "function" && typeof customStorage.set === "function") {
    return customStorage;
  }
  return {
    async get(key) {
      try {
        if (globalThis.browser?.storage?.local?.get) {
          const res = await globalThis.browser.storage.local.get(key);
          return res && Object.prototype.hasOwnProperty.call(res, key) ? res[key] : null;
        }
        if (globalThis.chrome?.storage?.local?.get) {
          return await new Promise((resolve) => {
            try {
              globalThis.chrome.storage.local.get([key], (res) => {
                if (globalThis.chrome?.runtime?.lastError) return resolve(null);
                resolve(res && Object.prototype.hasOwnProperty.call(res, key) ? res[key] : null);
              });
            } catch {
              resolve(null);
            }
          });
        }
        if (globalThis.localStorage?.getItem) {
          const raw = globalThis.localStorage.getItem(key);
          return raw ? JSON.parse(raw) : null;
        }
      } catch {}
      return fallbackMemoryStore.get(key) ?? null;
    },
    async set(key, value) {
      try {
        if (globalThis.browser?.storage?.local?.set) {
          await globalThis.browser.storage.local.set({ [key]: value });
          return;
        }
        if (globalThis.chrome?.storage?.local?.set) {
          await new Promise((resolve) => {
            try {
              globalThis.chrome.storage.local.set({ [key]: value }, () => resolve());
            } catch {
              resolve();
            }
          });
          return;
        }
        if (globalThis.localStorage?.setItem) {
          globalThis.localStorage.setItem(key, JSON.stringify(value));
          return;
        }
      } catch {}
      fallbackMemoryStore.set(key, value);
    },
  };
}

export function clearFallbackTurnProgressStore() {
  fallbackMemoryStore.clear();
}

export function matchArchivedTurnsToResponses(turns, responseIdentities) {
  const matched = new Map(); // turnKey -> { turn, respIndex }
  const usedRespIndices = new Set();
  const unmatchedTurns = [];

  // 1) 精确匹配 turnKey
  for (const turn of turns) {
    const idx = responseIdentities.findIndex(
      (id, i) => !usedRespIndices.has(i) && id.turnKey === turn.turnKey
    );
    if (idx >= 0) {
      usedRespIndices.add(idx);
      matched.set(responseIdentities[idx].turnKey, { turn, respIndex: idx });
    } else {
      unmatchedTurns.push(turn);
    }
  }

  // 2) 优先按 queryHash 回挂
  const stillUnmatched = [];
  for (const turn of unmatchedTurns) {
    if (turn.queryHash) {
      const idx = responseIdentities.findIndex(
        (id, i) => !usedRespIndices.has(i) && id.queryHash && id.queryHash === turn.queryHash
      );
      if (idx >= 0) {
        usedRespIndices.add(idx);
        matched.set(responseIdentities[idx].turnKey, { turn, respIndex: idx });
        continue;
      }
    }
    stillUnmatched.push(turn);
  }

  // 3) 次选按 turnIndex 回挂（禁止提问指纹冲突时硬贴，也禁止把已结束旧轮贴到正在生成的新槽位）
  for (const turn of stillUnmatched) {
    const idx = responseIdentities.findIndex((id, i) => {
      if (usedRespIndices.has(i)) return false;
      if (id.turnIndex !== turn.turnIndex) return false;
      if (turn.queryHash && id.queryHash && turn.queryHash !== id.queryHash) return false;
      if (turn.status === "finished" && id.isBusy) return false;
      return true;
    });
    if (idx >= 0) {
      usedRespIndices.add(idx);
      matched.set(responseIdentities[idx].turnKey, { turn, respIndex: idx });
    }
  }

  return matched;
}

export class TurnProgressTracker {
  constructor(options = {}) {
    this.storage = createTurnProgressStorage(options.storage || null);
    this.finishDebounceMs = Number.isFinite(options.finishDebounceMs)
      ? options.finishDebounceMs
      : TURN_PROGRESS_FINISH_DEBOUNCE_MS;
    this.isHomePath = typeof options.isHomePath === "function" ? options.isHomePath : () => false;
    this.onTurnFinalized = typeof options.onTurnFinalized === "function" ? options.onTurnFinalized : null;

    this.chatPath = "";
    this.pendingTurnStart = null;
    this.prevResponseCount = 0;
    this.prevGenerating = false;
    this.turns = []; // 当前会话所有轮次（按顺序）
    this.activeTurn = null;
    this.claimedProgressIds = new Set();
    this.claimedToolIds = new Set();
    this.claimedNoteIds = new Set();
    this.finishTimer = null;
    this.finishCandidateKey = null;
    this.hydratedChatPath = null;
    this.hydratingPromise = null;
    this.storeCache = null;
    this.destroyed = false;
  }

  markPendingSend(now = Date.now()) {
    this.pendingTurnStart = now;
  }

  cancelFinishDebounce() {
    if (this.finishTimer) {
      clearTimeout(this.finishTimer);
      this.finishTimer = null;
    }
    this.finishCandidateKey = null;
  }

  resetForChat(nextPath) {
    this.cancelFinishDebounce();
    this.chatPath = nextPath;
    this.pendingTurnStart = null;
    this.prevResponseCount = 0;
    this.prevGenerating = false;
    this.turns = [];
    this.activeTurn = null;
    this.claimedProgressIds = new Set();
    this.claimedToolIds = new Set();
    this.claimedNoteIds = new Set();
  }

  async ensureHydrated(chatPath, onReady = null) {
    if (this.destroyed || !chatPath) return;
    if (this.hydratedChatPath === chatPath) return;
    if (this.hydratingPromise && this._hydratingTarget === chatPath) {
      return this.hydratingPromise;
    }
    this._hydratingTarget = chatPath;
    this.hydratingPromise = (async () => {
      try {
        const raw = await this.storage.get(TURN_PROGRESS_STORAGE_KEY);
        if (this.destroyed || this.chatPath !== chatPath) return;
        const pruned = pruneTurnStore(raw);
        this.storeCache = pruned;
        const saved = pruned.chats[chatPath];
        if (saved && Array.isArray(saved.turns) && saved.turns.length > 0) {
          const existingKeys = new Set(this.turns.map((t) => t.turnKey));
          for (const st of saved.turns) {
            if (!existingKeys.has(st.turnKey)) {
              const copy = sanitizeTurnRecord({ ...st, status: "finished" });
              if (copy) {
                this.turns.push(copy);
                for (const id of copy.claimedProgressIds) this.claimedProgressIds.add(id);
                for (const id of copy.claimedToolIds) this.claimedToolIds.add(id);
                for (const id of copy.claimedNoteIds || []) this.claimedNoteIds.add(id);
              }
            }
          }
          this.turns.sort((a, b) => a.turnIndex - b.turnIndex || a.startedAt - b.startedAt);
        }
        this.hydratedChatPath = chatPath;
        if (typeof onReady === "function" && !this.destroyed) onReady();
      } catch {
        this.hydratedChatPath = chatPath;
      } finally {
        if (this._hydratingTarget === chatPath) {
          this.hydratingPromise = null;
          this._hydratingTarget = null;
        }
      }
    })();
    return this.hydratingPromise;
  }

  async persistChatTurns(chatPath = this.chatPath) {
    if (this.destroyed || !chatPath || this.isHomePath(chatPath)) return;
    const finished = this.turns
      .filter((t) => t.status === "finished" && (t.timeline.length > 0 || t.plan.length > 0))
      .map(sanitizeTurnRecord)
      .filter(Boolean);
    if (finished.length === 0) return;
    try {
      const existing = this.storeCache || (await this.storage.get(TURN_PROGRESS_STORAGE_KEY)) || { version: 1, chats: {} };
      const nextRaw = {
        version: 1,
        chats: {
          ...(existing.chats || {}),
          [chatPath]: {
            updatedAt: Date.now(),
            turns: finished,
          },
        },
      };
      const pruned = pruneTurnStore(nextRaw);
      this.storeCache = pruned;
      await this.storage.set(TURN_PROGRESS_STORAGE_KEY, pruned);
    } catch {}
  }

  _matchesSession(itemSessionPath, curPath) {
    if (this.isHomePath(curPath)) return true;
    const itemPath = typeof itemSessionPath === "string" ? itemSessionPath.trim() : "";
    if (!itemPath) return false;
    return itemPath === curPath;
  }

  _claimIntoTurn(turn, { curPath, progressUpdates, activeCalls, activities, ownerNotes, now }) {
    const winStart = turn.startedAt - TURN_PROGRESS_WINDOW_PAD_MS;
    const winEnd = turn.endedAt !== null ? turn.endedAt + TURN_PROGRESS_WINDOW_PAD_MS : Infinity;

    const existingMsgIds = new Set(turn.timeline.filter((x) => x.type === "message").map((x) => x.id));
    const toolById = new Map(turn.timeline.filter((x) => x.type === "tool").map((x) => [x.id, x]));
    const noteById = new Map(turn.timeline.filter((x) => x.type === "note").map((x) => [x.id, x]));
    if (!Array.isArray(turn.claimedNoteIds)) turn.claimedNoteIds = [];

    let latestProgTs = -1;
    let latestPlanTs = -1;
    let changed = false;

    // 1) 认领 progressUpdates
    const eligibleProg = (Array.isArray(progressUpdates) ? progressUpdates : [])
      .filter((p) => {
        if (!p || !p.summary) return false;
        if (!this._matchesSession(p.sessionPath, curPath)) return false;
        const id = String(p.id || "");
        if (!id) return false;
        if (this.claimedProgressIds.has(id) && !turn.claimedProgressIds.includes(id)) return false;
        const ts = p.createdAt ? Date.parse(p.createdAt) : NaN;
        if (!Number.isFinite(ts)) return false;
        return ts >= winStart && ts <= winEnd;
      })
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

    for (const p of eligibleProg) {
      const id = String(p.id);
      const ts = Date.parse(p.createdAt);
      if (!this.claimedProgressIds.has(id)) {
        this.claimedProgressIds.add(id);
      }
      if (!turn.claimedProgressIds.includes(id)) {
        turn.claimedProgressIds.push(id);
      }
      if (!existingMsgIds.has(id)) {
        turn.timeline.push({
          id,
          type: "message",
          ts,
          summary: truncateText(p.summary, TURN_PROGRESS_MAX_TEXT_LEN),
          stage: String(p.stage || "explore"),
          step: p.step ? truncateText(p.step, 40) : "",
        });
        existingMsgIds.add(id);
        changed = true;
      }
      if (ts >= latestProgTs) {
        latestProgTs = ts;
        turn.latestProgressId = id;
        turn.stage = String(p.stage || turn.stage || "explore");
        turn.step = p.step ? truncateText(p.step, 40) : turn.step;
        turn.needAttention = Boolean(p.needAttention);
      }
      if (Array.isArray(p.plan) && p.plan.length > 0 && ts >= latestPlanTs) {
        latestPlanTs = ts;
        turn.plan = sanitizePlan(p.plan);
      }
    }

    // 2) 认领 activeCalls（运行中）
    const activeIdSet = new Set();
    for (const c of Array.isArray(activeCalls) ? activeCalls : []) {
      if (!c || !c.id || isIgnoredToolAction(c.action)) continue;
      if (!this._matchesSession(c.sessionPath, curPath)) continue;
      const id = String(c.id);
      if (this.claimedToolIds.has(id) && !turn.claimedToolIds.includes(id)) continue;
      const ts = c.startedAt ? Date.parse(c.startedAt) : now;
      const safeTs = Number.isFinite(ts) ? ts : now;
      if (safeTs < winStart || safeTs > winEnd) continue;

      activeIdSet.add(id);
      this.claimedToolIds.add(id);
      if (!turn.claimedToolIds.includes(id)) turn.claimedToolIds.push(id);

      const prev = toolById.get(id);
      if (!prev) {
        const entry = {
          id,
          type: "tool",
          ts: safeTs,
          startedAtMs: safeTs,
          action: String(c.action),
          actionLabel: c.actionLabel ? truncateText(c.actionLabel, 80) : "",
          status: "running",
          summary: truncateText(c.summary || "", TURN_PROGRESS_MAX_DETAIL_LEN),
          projectId: c.projectId ? truncateText(c.projectId, 80) : "",
        };
        turn.timeline.push(entry);
        toolById.set(id, entry);
        changed = true;
      } else {
        if (prev.status !== "running") {
          prev.status = "running";
          changed = true;
        }
        if (c.summary && !prev.summary) {
          prev.summary = truncateText(c.summary, TURN_PROGRESS_MAX_DETAIL_LEN);
          changed = true;
        }
      }
    }

    // 3) 认领 activities（已结束工具）
    const eligibleActs = (Array.isArray(activities) ? activities : [])
      .filter((a) => {
        if (!a || !a.id || isIgnoredToolAction(a.action)) return false;
        if (!this._matchesSession(a.sessionPath, curPath)) return false;
        const id = String(a.id);
        if (this.claimedToolIds.has(id) && !turn.claimedToolIds.includes(id)) return false;
        const ts = a.createdAt ? Date.parse(a.createdAt) : NaN;
        if (!Number.isFinite(ts)) return false;
        return ts >= winStart && ts <= winEnd;
      })
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

    for (const a of eligibleActs) {
      const id = String(a.id);
      const endTs = Date.parse(a.createdAt);
      this.claimedToolIds.add(id);
      if (!turn.claimedToolIds.includes(id)) turn.claimedToolIds.push(id);

      const prev = toolById.get(id);
      if (!prev) {
        const entry = {
          id,
          type: "tool",
          ts: endTs,
          endedAtMs: endTs,
          action: String(a.action),
          actionLabel: a.actionLabel ? truncateText(a.actionLabel, 80) : "",
          status: String(a.status || "succeeded"),
          summary: truncateText(a.summary || "", TURN_PROGRESS_MAX_DETAIL_LEN),
          projectId: a.projectId ? truncateText(a.projectId, 80) : "",
          ...(a.log ? { log: truncateText(a.log, TURN_PROGRESS_MAX_DETAIL_LEN) } : {}),
        };
        turn.timeline.push(entry);
        toolById.set(id, entry);
        changed = true;
      } else {
        const nextStatus = String(a.status || "succeeded");
        if (prev.status !== nextStatus) {
          prev.status = nextStatus;
          changed = true;
        }
        prev.endedAtMs = endTs;
        if (Number.isFinite(prev.startedAtMs) && endTs >= prev.startedAtMs) {
          prev.durationMs = endTs - prev.startedAtMs;
        }
        if (a.actionLabel && !prev.actionLabel) prev.actionLabel = truncateText(a.actionLabel, 80);
        if (a.summary) prev.summary = truncateText(a.summary, TURN_PROGRESS_MAX_DETAIL_LEN);
        if (a.projectId && !prev.projectId) prev.projectId = truncateText(a.projectId, 80);
        if (a.log) prev.log = truncateText(a.log, TURN_PROGRESS_MAX_DETAIL_LEN);
      }
    }

    // 4) 认领 ownerNotes（中途插话）
    const eligibleNotes = (Array.isArray(ownerNotes) ? ownerNotes : [])
      .filter((n) => {
        if (!n || !n.id || !n.text) return false;
        if (n.scope === "session" && !this._matchesSession(n.sessionPath, curPath)) return false;
        const id = String(n.id);
        if (this.claimedNoteIds.has(id) && !turn.claimedNoteIds.includes(id)) return false;
        const ts = n.createdAt ? Date.parse(n.createdAt) : NaN;
        if (!Number.isFinite(ts)) return false;
        if (n.status === "cancelled" && !noteById.has(id)) return false;
        return ts >= winStart && ts <= winEnd;
      })
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

    for (const n of eligibleNotes) {
      const id = String(n.id);
      const ts = Date.parse(n.createdAt);
      this.claimedNoteIds.add(id);
      if (!turn.claimedNoteIds.includes(id)) turn.claimedNoteIds.push(id);

      const prev = noteById.get(id);
      const nextStatus = String(n.status || "queued");
      if (!prev) {
        const entry = {
          id,
          type: "note",
          ts,
          text: truncateText(n.text, TURN_PROGRESS_MAX_TEXT_LEN),
          status: nextStatus,
          mode: n.mode === "steer" ? "steer" : "note",
        };
        turn.timeline.push(entry);
        noteById.set(id, entry);
        changed = true;
      } else if (prev.status !== nextStatus) {
        prev.status = nextStatus;
        changed = true;
      }
    }

    // 若轮次已结束，或运行中工具已连续不在 activeCalls 里，将残留 running 收敛为 succeeded
    const hasAuthoritativeActive = Array.isArray(activeCalls);
    for (const item of turn.timeline) {
      if (item.type !== "tool" || item.status !== "running") continue;
      if (activeIdSet.has(item.id)) {
        delete item._missingActivePolls;
        continue;
      }
      if (turn.status === "finished") {
        item.status = "succeeded";
        if (Number.isFinite(item.startedAtMs) && turn.endedAt && turn.endedAt >= item.startedAtMs) {
          item.durationMs = turn.endedAt - item.startedAtMs;
        }
        delete item._missingActivePolls;
        changed = true;
      } else if (hasAuthoritativeActive) {
        item._missingActivePolls = (item._missingActivePolls || 0) + 1;
        if (item._missingActivePolls >= 2) {
          item.status = "succeeded";
          if (Number.isFinite(item.startedAtMs) && now >= item.startedAtMs) {
            item.durationMs = now - item.startedAtMs;
          }
          delete item._missingActivePolls;
          changed = true;
        }
      }
    }

    // 稳定按时间戳排序，同时间戳保留原插入顺序
    turn.timeline.sort((a, b) => a.ts - b.ts);
    if (turn.timeline.length > TURN_PROGRESS_MAX_TIMELINE_ITEMS) {
      turn.timeline = turn.timeline.slice(turn.timeline.length - TURN_PROGRESS_MAX_TIMELINE_ITEMS);
    }
    return changed;
  }

  _finalizeTurn(turn, context, now = Date.now()) {
    if (!turn || turn.status === "finished") return;
    this.cancelFinishDebounce();
    turn.status = "finished";
    turn.endedAt = now;
    turn.elapsedMs = Math.max(0, turn.endedAt - turn.startedAt);
    if (context) {
      this._claimIntoTurn(turn, { ...context, now });
    }
    if (this.activeTurn === turn) {
      this.activeTurn = null;
    }
    void this.persistChatTurns(this.chatPath);
    if (typeof this.onTurnFinalized === "function") {
      this.onTurnFinalized(turn);
    }
  }

  sync({
    curPath,
    responses,
    userTurns,
    generating,
    domMcpCalling,
    progressUpdates,
    activeCalls,
    activities,
    ownerNotes,
    now = Date.now(),
    onHydrated = null,
    checkStillIdle = null,
  }) {
    if (this.destroyed) return [];
    const safePath = String(curPath || "/");
    if (this.chatPath !== safePath) {
      this.resetForChat(safePath);
    }
    if (this.hydratedChatPath !== safePath) {
      void this.ensureHydrated(safePath, onHydrated);
    }

    const respList = Array.from(responses || []);
    const identities = respList.map((elNode, idx) => computeTurnIdentity(elNode, idx, userTurns));
    const latestResp = respList.length > 0 ? respList[respList.length - 1] : null;
    const latestId = identities.length > 0 ? identities[identities.length - 1] : null;

    const latestRespBusy = Boolean(
      latestResp &&
        (latestResp.getAttribute?.("aria-busy") === "true" ||
          latestResp.getAttribute?.("data-turn-status") === "streaming")
    );
    const hasActiveCall = (Array.isArray(activeCalls) ? activeCalls : []).some(
      (c) => c && !isIgnoredToolAction(c.action) && this._matchesSession(c.sessionPath, safePath)
    );
    const busyNow = Boolean(latestRespBusy || generating || hasActiveCall || domMcpCalling);

    // 检查是否存在未认领的近期 progressUpdates
    const unclaimedRecentProgress = (Array.isArray(progressUpdates) ? progressUpdates : []).filter((p) => {
      if (!p || !p.summary || !p.id) return false;
      if (!this._matchesSession(p.sessionPath, safePath)) return false;
      if (this.claimedProgressIds.has(String(p.id))) return false;
      const ts = p.createdAt ? Date.parse(p.createdAt) : NaN;
      return Number.isFinite(ts) && now - ts <= TURN_PROGRESS_STALE_LIVE_MS;
    });

    const respGrew = respList.length > this.prevResponseCount && this.prevResponseCount > 0;
    const genStarted = !this.prevGenerating && Boolean(generating);

    // 若检测到新的一轮开始（新增 model-response 或新发送），先把旧活跃轮冻结
    if (this.activeTurn && latestId) {
      const activeStillLatest =
        this.activeTurn.turnKey === latestId.turnKey ||
        this.activeTurn.turnIndex === latestId.turnIndex;
      if (!activeStillLatest && (respGrew || respList.length > this.activeTurn.turnIndex + 1)) {
        this._finalizeTurn(
          this.activeTurn,
          { curPath: safePath, progressUpdates, activeCalls, activities, ownerNotes },
          now
        );
      }
    }

    // 决定是否需要启动新的活跃轮次
    const shouldStartNewTurn =
      Boolean(latestId) &&
      !this.activeTurn &&
      (busyNow ||
        respGrew ||
        genStarted ||
        unclaimedRecentProgress.length > 0 ||
        (this.pendingTurnStart !== null && now - this.pendingTurnStart <= 30000));

    if (shouldStartNewTurn && latestId) {
      // 若该最新响应已经对应一个已冻结轮次且并没有新活动，不重复覆盖
      const alreadyFrozen = this.turns.find(
        (t) => t.turnKey === latestId.turnKey && t.status === "finished"
      );
      if (!alreadyFrozen || busyNow || unclaimedRecentProgress.length > 0) {
        const fromSend = this.pendingTurnStart !== null;
        let startTs = fromSend ? this.pendingTurnStart : now;
        if (!fromSend) {
          const candidateTs = [];
          for (const p of unclaimedRecentProgress) {
            const ts = Date.parse(p.createdAt);
            if (Number.isFinite(ts)) candidateTs.push(ts);
          }
          for (const c of Array.isArray(activeCalls) ? activeCalls : []) {
            if (!c || !this._matchesSession(c.sessionPath, safePath)) continue;
            const ts = Date.parse(c.startedAt || "");
            if (Number.isFinite(ts)) candidateTs.push(ts);
          }
          if (candidateTs.length > 0) {
            startTs = Math.min(startTs, ...candidateTs);
          }
        }
        this.pendingTurnStart = null;

        if (alreadyFrozen) {
          // 同一响应继续流式更新时恢复为 live
          alreadyFrozen.status = "live";
          alreadyFrozen.endedAt = null;
          this.activeTurn = alreadyFrozen;
        } else {
          const newTurn = {
            turnKey: latestId.turnKey,
            turnIndex: latestId.turnIndex,
            queryHash: latestId.queryHash,
            status: "live",
            startedAt: startTs,
            startedFromSend: fromSend,
            endedAt: null,
            elapsedMs: 0,
            latestProgressId: "",
            stage: "explore",
            step: "",
            needAttention: false,
            plan: [],
            timeline: [],
            claimedProgressIds: [],
            claimedToolIds: [],
            claimedNoteIds: [],
          };
          this.turns.push(newTurn);
          this.activeTurn = newTurn;
        }
      }
    }

    // 如果当前存在活跃轮次，更新其锚点标识（防止首帧 user-query 尚未渲染完）并认领数据
    if (this.activeTurn) {
      if (latestId && latestId.turnIndex === this.activeTurn.turnIndex && latestId.queryHash && !this.activeTurn.queryHash) {
        this.activeTurn.queryHash = latestId.queryHash;
        this.activeTurn.turnKey = latestId.turnKey;
      }
      // 首次挂载时若在首轮拉取 dashboard 前已附着到正在生成的回复，收到首批未认领进度后回补 startedAt
      if (!this.activeTurn.startedFromSend && this.activeTurn.timeline.length === 0) {
        const candidateTs = [];
        for (const p of unclaimedRecentProgress) {
          const ts = Date.parse(p.createdAt);
          if (Number.isFinite(ts)) candidateTs.push(ts);
        }
        for (const c of Array.isArray(activeCalls) ? activeCalls : []) {
          if (!c || !this._matchesSession(c.sessionPath, safePath)) continue;
          const ts = Date.parse(c.startedAt || "");
          if (Number.isFinite(ts)) candidateTs.push(ts);
        }
        if (candidateTs.length > 0) {
          this.activeTurn.startedAt = Math.min(this.activeTurn.startedAt, ...candidateTs);
        }
      }
      this._claimIntoTurn(this.activeTurn, {
        curPath: safePath,
        progressUpdates,
        activeCalls,
        activities,
        ownerNotes,
        now,
      });

      if (busyNow) {
        this.cancelFinishDebounce();
        this.activeTurn.elapsedMs = Math.max(0, now - this.activeTurn.startedAt);
      } else {
        // 触发 700~900ms 防抖结束确认
        if (this.finishDebounceMs <= 0) {
          this._finalizeTurn(
            this.activeTurn,
            { curPath: safePath, progressUpdates, activeCalls, activities, ownerNotes },
            now
          );
        } else if (this.finishCandidateKey !== this.activeTurn.turnKey) {
          this.cancelFinishDebounce();
          const candidate = this.activeTurn;
          this.finishCandidateKey = candidate.turnKey;
          this.finishTimer = setTimeout(() => {
            if (this.destroyed || this.activeTurn !== candidate) return;
            if (typeof checkStillIdle === "function" && !checkStillIdle()) {
              this.cancelFinishDebounce();
              return;
            }
            this._finalizeTurn(candidate, null, Date.now());
          }, this.finishDebounceMs);
        }
      }
    }

    this.prevResponseCount = respList.length;
    this.prevGenerating = Boolean(generating);

    // 将本聊天所有有内容的轮次匹配到页面上的 model-response 节点
    const renderableTurns = this.turns.filter(
      (t) => t.timeline.length > 0 || t.plan.length > 0
    );
    const matchedMap = matchArchivedTurnsToResponses(renderableTurns, identities);
    const results = [];
    for (const [domTurnKey, { turn, respIndex }] of matchedMap.entries()) {
      results.push({
        domTurnKey,
        turn,
        respEl: respList[respIndex],
      });
    }
    return results;
  }

  destroy() {
    this.destroyed = true;
    this.cancelFinishDebounce();
  }
}
