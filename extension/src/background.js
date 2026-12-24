// 跨浏览器 MV3 后台代理（Firefox background.scripts 与 Chrome/Edge service_worker 通用）
// 安全边界：严格校验消息来自本扩展在 https://gemini.google.com 顶层帧内的内容脚本，仅白名单转发 v1 控制面操作。

import {
  ackMedia,
  addSshWorkspace,
  addWorkspace,
  cancelNote,
  chatTicket,
  pickWorkspaceDirectory,
  prepareMedia,
  removeWorkspace,
  resolveFileCard,
  revealFileCard,
  revealPath,
  decideApproval,
  enqueueNote,
  getDashboard,
  listActivity,
  listApprovals,
  saveProjectPolicy,
  sendDesktopNotification,
  setDriveRoots,
  setSessionName,
  setConnectionName,
  setDesktopSecretUrl,
  saveConnectionPrefs,
  applyConnectionPrefs,
  startNativeRelayLogin,
  launchDesktop,
  openDesktopTab,
  setLanguage,
  setSessionMode,
  setSessionProject,
  stopCall,
} from "./api.js";

const ext = globalThis.browser ?? globalThis.chrome;
const CHANNEL = "gemini-bridge-v1";
const ALLOWED_ORIGIN = "https://gemini.google.com";
const REPO_SLUG = "Sword-New-New/Gemini-Bridge";
const REPO_URL = `https://github.com/${REPO_SLUG}`;
const RELEASES_URL = `${REPO_URL}/releases/latest`;
const LATEST_RELEASE_API = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;
const UPDATE_CACHE_KEY = "gemini_bridge_update_cache_v1";
const UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MEDIA_CHUNK_SIZE = 3 * 1024 * 1024;
const MEDIA_CACHE_TTL_MS = 120 * 1000;
const fetchedMediaCache = new Map();

function pruneMediaCache() {
  const now = Date.now();
  for (const [id, entry] of fetchedMediaCache) {
    if (!entry || entry.expiresAt <= now) fetchedMediaCache.delete(id);
  }
  while (fetchedMediaCache.size > 3) {
    fetchedMediaCache.delete(fetchedMediaCache.keys().next().value);
  }
}

function bytesToBase64(bytes) {
  let binary = "";
  const sliceSize = 0x8000;
  for (let i = 0; i < bytes.length; i += sliceSize) {
    const sub = bytes.subarray(i, Math.min(i + sliceSize, bytes.length));
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

async function startMediaFetch(id, chatPath = null) {
  pruneMediaCache();
  const prep = await prepareMedia(id, chatPath);
  const url = String(prep?.url || "");
  const token = String(prep?.token || "");
  if (!/^http:\/\/127\.0\.0\.1:\d+\/internal\/media\/med_[0-9a-f]{24}$/.test(url) || !token) {
    throw Object.assign(new Error("本机媒体传输地址无效。"), { code: "invalid_request" });
  }
  const resp = await fetch(url, {
    method: "GET",
    headers: { "X-Gemini-Bridge-Media-Token": token },
    cache: "no-store",
  });
  if (!resp.ok) {
    throw Object.assign(new Error(`拉取本机媒体失败（HTTP ${resp.status}）。`), {
      code: resp.status === 404 ? "not_found" : "transport",
    });
  }
  const buf = await resp.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const chunkCount = Math.max(1, Math.ceil(bytes.length / MEDIA_CHUNK_SIZE));
  fetchedMediaCache.set(prep.id, {
    bytes,
    chunkSize: MEDIA_CHUNK_SIZE,
    chunkCount,
    expiresAt: Date.now() + MEDIA_CACHE_TTL_MS,
  });
  pruneMediaCache();
  return {
    id: prep.id,
    kind: prep.kind,
    filename: prep.filename,
    mimeType: prep.mimeType,
    sizeBytes: bytes.length,
    chunkSize: MEDIA_CHUNK_SIZE,
    chunkCount,
  };
}

function readMediaChunk(id, index) {
  pruneMediaCache();
  const entry = fetchedMediaCache.get(id);
  if (!entry) {
    throw Object.assign(new Error("本机媒体缓存已过期，请重试附入。"), { code: "not_found" });
  }
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= entry.chunkCount) {
    throw Object.assign(new Error("媒体分片序号无效。"), { code: "invalid_request" });
  }
  const start = idx * entry.chunkSize;
  const end = Math.min(start + entry.chunkSize, entry.bytes.length);
  const chunkBase64 = bytesToBase64(entry.bytes.subarray(start, end));
  if (idx === entry.chunkCount - 1) {
    fetchedMediaCache.delete(id);
  }
  return { id, index: idx, chunkBase64 };
}

function parseSemver(raw) {
  const cleaned = String(raw ?? "").trim().replace(/^v/i, "");
  const m = cleaned.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: Number(m[1] || 0),
    minor: Number(m[2] || 0),
    patch: Number(m[3] || 0),
    pre: m[4] || "",
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (const key of ["major", "minor", "patch"]) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre === pb.pre ? 0 : pa.pre > pb.pre ? 1 : -1;
}

function extractReleaseSummary(body, fallbackName = "") {
  const lines = String(body ?? "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine
      .replace(/^#+\s*/, "")
      .replace(/^[-*]\s+/, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[`*_]/g, "")
      .trim();
    if (line.length >= 4) return line.slice(0, 120);
  }
  return String(fallbackName ?? "").trim().slice(0, 120);
}

function readLocalCache(key) {
  const area = ext?.storage?.local;
  if (!area) return Promise.resolve(null);
  if (globalThis.browser?.storage?.local?.get) {
    return area.get(key).then((res) => res?.[key] ?? null).catch(() => null);
  }
  return new Promise((resolve) => {
    try {
      area.get([key], (res) => {
        if (globalThis.chrome?.runtime?.lastError) return resolve(null);
        resolve(res?.[key] ?? null);
      });
    } catch {
      resolve(null);
    }
  });
}

function writeLocalCache(key, value) {
  const area = ext?.storage?.local;
  if (!area) return Promise.resolve();
  const payload = { [key]: value };
  if (globalThis.browser?.storage?.local?.set) {
    return area.set(payload).catch(() => {});
  }
  return new Promise((resolve) => {
    try {
      area.set(payload, () => resolve());
    } catch {
      resolve();
    }
  });
}

async function checkRepoUpdate({ force = false } = {}) {
  const currentVersion = String(ext?.runtime?.getManifest?.()?.version ?? "0.0.0").trim();
  const now = Date.now();
  const cached = await readLocalCache(UPDATE_CACHE_KEY);
  if (
    !force &&
    cached &&
    typeof cached === "object" &&
    cached.currentVersion === currentVersion &&
    Number.isFinite(cached.checkedAt) &&
    now - cached.checkedAt < UPDATE_CACHE_TTL_MS
  ) {
    return { ...cached, cached: true };
  }

  try {
    const resp = await fetch(LATEST_RELEASE_API, {
      headers: { Accept: "application/vnd.github+json" },
      cache: "no-store",
    });
    if (!resp.ok) {
      throw new Error(resp.status === 403 ? "GitHub API 访问受限，请稍后再试" : `HTTP ${resp.status}`);
    }
    const data = await resp.json();
    if (data?.draft || data?.prerelease) {
      const payload = {
        ok: true,
        currentVersion,
        latestVersion: currentVersion,
        hasUpdate: false,
        repoUrl: REPO_URL,
        releaseUrl: RELEASES_URL,
        releaseName: "",
        summary: "",
        publishedAt: "",
        checkedAt: now,
        cached: false,
      };
      await writeLocalCache(UPDATE_CACHE_KEY, payload);
      return payload;
    }
    const latestTag = String(data?.tag_name ?? "").trim();
    const latestVersion = latestTag.replace(/^v/i, "") || currentVersion;
    const hasUpdate = Boolean(latestTag && compareSemver(latestVersion, currentVersion) > 0);
    const releaseUrl =
      typeof data?.html_url === "string" && data.html_url.startsWith("https://github.com/")
        ? data.html_url
        : RELEASES_URL;
    const payload = {
      ok: true,
      currentVersion,
      latestVersion,
      latestTag: latestTag || `v${latestVersion}`,
      hasUpdate,
      repoUrl: REPO_URL,
      releaseUrl,
      releaseName: String(data?.name ?? "").trim(),
      summary: extractReleaseSummary(data?.body, data?.name),
      publishedAt: String(data?.published_at ?? "").trim(),
      checkedAt: now,
      cached: false,
    };
    await writeLocalCache(UPDATE_CACHE_KEY, payload);
    return payload;
  } catch (err) {
    return {
      ok: false,
      currentVersion,
      latestVersion: cached?.latestVersion ?? "",
      latestTag: cached?.latestTag ?? "",
      hasUpdate: Boolean(
        cached?.latestVersion && compareSemver(cached.latestVersion, currentVersion) > 0
      ),
      repoUrl: REPO_URL,
      releaseUrl: cached?.releaseUrl || RELEASES_URL,
      releaseName: cached?.releaseName ?? "",
      summary: cached?.summary ?? "",
      publishedAt: cached?.publishedAt ?? "",
      checkedAt: cached?.checkedAt ?? 0,
      error: err?.message || "无法连接 GitHub 检查更新",
      cached: false,
    };
  }
}

// The MV3 worker can stop while a notification is still in the system tray.
// Store only its target, never the chat title or message.
const notificationFallback = new Map();

async function rememberNotification(id, tab) {
  if (typeof tab?.id !== "number") return;
  const target = { tabId: tab.id, windowId: tab.windowId };
  try {
    await ext.storage.session.set({ [id]: target });
  } catch {
    notificationFallback.set(id, target);
    if (notificationFallback.size > 24) notificationFallback.delete(notificationFallback.keys().next().value);
  }
}

async function forgetNotification(id) {
  notificationFallback.delete(id);
  try {
    await ext.storage.session.remove(id);
  } catch {}
}

async function createCompletionNotification(title, message, sender) {
  const cleanTitle = String(title ?? "Gemini Bridge").trim().slice(0, 120) || "Gemini Bridge";
  const cleanMessage = String(message ?? "").trim().slice(0, 300);
  // macOS 上浏览器内置 chrome.notifications 常被系统静默，优先走 Native Host 原生通知
  try {
    const platform = await ext.runtime.getPlatformInfo();
    if (platform.os === "mac") {
      const nativeRes = await sendDesktopNotification(cleanTitle, cleanMessage);
      if (nativeRes?.sent) return { notified: true, backend: nativeRes.backend || "native" };
    }
  } catch {}
  const api = ext?.notifications;
  if (!api?.create) return { notified: false, reason: "unsupported" };
  if (typeof api.getPermissionLevel === "function") {
    try {
      const level = globalThis.browser
        ? await api.getPermissionLevel()
        : await new Promise((resolve) => api.getPermissionLevel(resolve));
      if (level === "denied") return { notified: false, denied: true };
    } catch {}
  }
  const notifId = `gb-done-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await rememberNotification(notifId, sender?.tab);
  const options = {
    type: "basic",
    iconUrl: ext.runtime.getURL("icons/icon-128.png"),
    title: cleanTitle,
    message: cleanMessage,
  };
  try {
    if (globalThis.browser) {
      await api.create(notifId, options);
    } else {
      await new Promise((resolve, reject) => {
        api.create(notifId, options, () => {
          const err = ext.runtime.lastError;
          if (err) reject(new Error(err.message || "create_failed"));
          else resolve();
        });
      });
    }
    return { notified: true, id: notifId };
  } catch (err) {
    await forgetNotification(notifId);
    return { notified: false, reason: err?.message || "create_failed" };
  }
}

ext?.notifications?.onClicked?.addListener(async (id) => {
  if (!id.startsWith("gb-done-")) return;
  try {
    const target = notificationFallback.get(id) ?? (await ext.storage.session.get(id))[id];
    if (typeof target?.tabId !== "number") return;
    const tab = await ext.tabs.update(target.tabId, { active: true });
    const windowId = tab?.windowId ?? target.windowId;
    if (typeof windowId === "number") await ext.windows.update(windowId, { focused: true });
  } catch {
    // The originating tab may have closed.
  } finally {
    await forgetNotification(id);
    try { await ext.notifications.clear(id); } catch {}
  }
});
ext?.notifications?.onClosed?.addListener((id) => {
  if (id.startsWith("gb-done-")) return forgetNotification(id);
});

// Chrome / Edge：点击工具栏扩展图标时直接打开侧栏面板
try {
  ext?.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true })?.catch?.(() => {});
} catch {}

function isAllowedSender(sender) {
  if (!sender || sender.id !== ext?.runtime?.id) return false;
  if (sender.frameId !== 0) return false;
  if (typeof sender.url !== "string") return false;
  try {
    return new URL(sender.url).origin === ALLOWED_ORIGIN;
  } catch {
    return false;
  }
}

async function handleOperation(message, sender) {
  const op = message?.op;
  switch (op) {
    case "dashboard.get":
      return getDashboard(message.chatPath);
    case "path.reveal":
      return revealPath(message.path, message.projectId);
    case "fileCards.resolve":
      return resolveFileCard(message.fileRef, message.chatPath);
    case "fileCards.reveal":
      return revealFileCard(message.fileRef, message.chatPath);
    case "projects.pick":
      return pickWorkspaceDirectory(message.initialPath ?? "");
    case "projects.add":
      return addWorkspace(message.path, message.name, message.makeDefault);
    case "projects.addSsh":
      return addSshWorkspace(message);
    case "projects.remove":
      return removeWorkspace(message.projectId);
    case "policy.save":
      return saveProjectPolicy(message.projectId, message.policy, message.revision);
    case "approvals.list":
      return listApprovals();
    case "approvals.decide":
      return decideApproval(message.id, message.decision);
    case "activity.list":
      return listActivity(message.cursor ?? null);
    case "calls.stop":
      return stopCall(message.id);
    case "notes.enqueue":
      return enqueueNote(message.text, message.mode ?? "note", message.cid ?? "*", {
        sessionPath: message.sessionPath,
        scope: message.scope,
        from: message.from,
      });
    case "notes.cancel":
      return cancelNote(message.id);
    case "session.ticket":
      return chatTicket(message.cid, message.path, message.draftToken, message.lookupOnly);
    case "session.mode":
      return setSessionMode(message.cid, message.path, message.mode);
    case "session.project":
      return setSessionProject(message.cid, message.path, message.project);
    case "session.name":
      return setSessionName(message.number, message.name);
    case "connections.name":
      return setConnectionName(message.cid, message.name);
    case "prefs.setDesktopSecretUrl":
      return setDesktopSecretUrl(message.enabled);
    case "connection.save": {
      const allowedKeys = [
        "mode", "tunnelProvider", "origin", "port", "authMode", "relayUrl",
        "tunnelToken", "relayToken", "clearTunnelToken", "clearRelayToken",
      ];
      const payload = {};
      for (const k of allowedKeys) {
        if (Object.prototype.hasOwnProperty.call(message, k)) payload[k] = message[k];
      }
      return saveConnectionPrefs(payload);
    }
    case "connection.relayLogin":
      return startNativeRelayLogin(message.relayUrl ?? "");
    case "connection.apply":
      return applyConnectionPrefs();
    case "desktop.launch":
      return launchDesktop();
    case "desktop.openTab":
      return openDesktopTab(message.tab);
    case "prefs.setLanguage":
      return setLanguage(message.lang);
    case "access.setDriveRoots":
      return setDriveRoots(message.allowed);
    case "media.fetchStart":
      return startMediaFetch(message.id, message.chatPath ?? null);
    case "media.fetchChunk":
      return readMediaChunk(message.id, message.index);
    case "media.ack":
      fetchedMediaCache.delete(message.id);
      return ackMedia(message.id, message.status, message.chatPath ?? null);
    case "update.check":
      return checkRepoUpdate({ force: Boolean(message.force) });
    case "notify.completion":
      return createCompletionNotification(message.title, message.message, sender);
    case "sidebar.open":
      if (ext?.sidebarAction?.open) {
        await ext.sidebarAction.open();
        return { opened: true };
      }
      if (ext?.sidePanel?.open && sender?.tab?.windowId !== undefined) {
        await ext.sidePanel.open({ windowId: sender.tab.windowId });
        return { opened: true };
      }
      return { opened: false };
    default:
      throw Object.assign(new Error(`未知操作：${String(op)}`), { code: "unsupported" });
  }
}

ext?.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
  if (!message || message.channel !== CHANNEL) return false;
  if (!isAllowedSender(sender)) {
    sendResponse({
      ok: false,
      error: { code: "forbidden_origin", message: "仅允许在 Gemini 网页上下文调用 Gemini Bridge。" },
    });
    return false;
  }

  handleOperation(message, sender)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) =>
      sendResponse({
        ok: false,
        error: {
          code: err?.code ?? "unknown",
          message: err?.message ?? String(err),
        },
      })
    );
  return true;
});
