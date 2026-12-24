// 跨浏览器 MV3 内容脚本入口：在 https://gemini.google.com/* 下按模块加载隔离的 Shadow DOM 控制台

(async () => {
  if (globalThis.__GEMINI_BRIDGE_OVERLAY_BOOTED__) return;
  globalThis.__GEMINI_BRIDGE_OVERLAY_BOOTED__ = true;

  const ext = globalThis.browser ?? globalThis.chrome;
  if (!ext?.runtime?.getURL) return;

  const CHANNEL = "gemini-bridge-v1";

  function sendRuntimeMessage(payload) {
    if (globalThis.browser?.runtime?.sendMessage) {
      return globalThis.browser.runtime.sendMessage(payload);
    }
    return new Promise((resolve, reject) => {
      try {
        globalThis.chrome.runtime.sendMessage(payload, (reply) => {
          const lastErr = globalThis.chrome.runtime.lastError;
          if (lastErr) {
            reject(Object.assign(new Error(lastErr.message || "扩展后台通信失败"), { code: "transport" }));
            return;
          }
          resolve(reply);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  async function sendOp(op, fields = {}) {
    const reply = await sendRuntimeMessage({ channel: CHANNEL, op, ...fields });
    if (!reply?.ok) {
      throw Object.assign(new Error(reply?.error?.message ?? "本机通信失败"), {
        code: reply?.error?.code ?? "transport",
      });
    }
    return reply.data;
  }

  // v0.1.4 一次性切至 v2 存储键，确保升级后所有用户（含旧版已开启用户）默认关闭自动跳过并重新知晓风险；
  // 用户再次手动开启后将持久保存至 v2 键，后续重启浏览器/服务均不会再次重置。
  const SKIP_KEY = "gemini_bridge_skip_web_consent_v2";
  const NOTIFY_KEY = "gemini_bridge_completion_notifications_v1";
  const REPLACE_NATIVE_STEPS_KEY = "gemini_bridge_replace_native_steps_v1";
  const AUTO_ATTACH_MEDIA_KEY = "gemini_bridge_auto_attach_media_v1";
  const CONNECTION_ID_KEY = "gemini_bridge_preferred_connection_id";
  const CONNECTOR_NAME_KEY = "gemini_bridge_connector_name";
  const DISMISSED_UPDATE_KEY = "gemini_bridge_dismissed_update_v1";

  function base64ToUint8Array(b64) {
    const bin = atob(b64);
    const len = bin.length;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function storageGetRaw(key, fallback) {
    const area = ext?.storage?.local;
    if (!area) return Promise.resolve(fallback);
    if (globalThis.browser?.storage?.local?.get) {
      return area.get(key).then((res) => (res && Object.prototype.hasOwnProperty.call(res, key) ? res[key] : fallback)).catch(() => fallback);
    }
    return new Promise((resolve) => {
      try {
        area.get([key], (res) => {
          if (globalThis.chrome?.runtime?.lastError) return resolve(fallback);
          resolve(res && Object.prototype.hasOwnProperty.call(res, key) ? res[key] : fallback);
        });
      } catch {
        resolve(fallback);
      }
    });
  }

  function storageSetRaw(key, value) {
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

  function storageOnChangeRaw(key, listener) {
    const onChanged = ext?.storage?.onChanged;
    if (!onChanged?.addListener) return () => {};
    const handler = (changes, areaName) => {
      if (areaName !== "local" || !Object.prototype.hasOwnProperty.call(changes, key)) return;
      listener(changes[key]?.newValue);
    };
    onChanged.addListener(handler);
    return () => {
      try {
        onChanged.removeListener(handler);
      } catch {}
    };
  }

  const [preferredConnectionId, completionNotificationsEnabled, replaceNativeStepsRaw, autoAttachMediaRaw] = await Promise.all([
    storageGetRaw(CONNECTION_ID_KEY, ""),
    storageGetRaw(NOTIFY_KEY, false),
    storageGetRaw(REPLACE_NATIVE_STEPS_KEY, true),
    storageGetRaw(AUTO_ATTACH_MEDIA_KEY, true),
  ]);
  const transport = {
    mode: "extension",
    extensionId: ext.runtime.id || "",
    extensionVersion: ext.runtime.getManifest?.()?.version || "",
    browserKind: globalThis.location?.protocol === "https:" && !globalThis.browser ? "chromium" : "firefox",
    iconUrl: ext.runtime.getURL("icons/icon.svg"),
    defaultConnectorName: "Gemini Bridge",
    revealPath: async (path, projectId = null) => {
      if (!navigator.userActivation?.isActive) {
        throw Object.assign(new Error("请点击路径旁的打开位置按钮。"), { code: "invalid_request" });
      }
      return sendOp("path.reveal", { path, projectId });
    },
    resolveFileCard: (fileRef, chatPath) => sendOp("fileCards.resolve", { fileRef, chatPath }),
    revealFileCard: async (fileRef, chatPath) => {
      if (!navigator.userActivation?.isActive) {
        throw Object.assign(new Error("请点击文件卡片上的打开位置按钮。"), { code: "invalid_request" });
      }
      return sendOp("fileCards.reveal", { fileRef, chatPath });
    },
    pickWorkspaceDirectory: async (initialPath = "") => {
      if (!navigator.userActivation?.isActive) {
        throw Object.assign(new Error("请点击浏览按钮选择本机文件夹。"), { code: "invalid_request" });
      }
      return sendOp("projects.pick", initialPath ? { initialPath } : {});
    },
    addWorkspace: (path, name = "", makeDefault = false) => sendOp("projects.add", { path, name, makeDefault }),
    addSshWorkspace: (fields) => {
      if (!navigator.userActivation?.isActive) {
        throw Object.assign(new Error("SSH workspace registration requires a user action."), { code: "invalid_request" });
      }
      return sendOp("projects.addSsh", fields);
    },
    removeWorkspace: (projectId) => sendOp("projects.remove", { projectId }),
    getDashboard: (options = null) => {
      const chatPath = typeof options === "string" ? options : options?.chatPath;
      return sendOp("dashboard.get", chatPath ? { chatPath } : {});
    },
    saveProjectPolicy: (projectId, policy, revision) =>
      sendOp("policy.save", { projectId, policy, revision }),
    listApprovals: () => sendOp("approvals.list"),
    decideApproval: (id, decision) => sendOp("approvals.decide", { id, decision }),
    listActivity: (cursor = null) => sendOp("activity.list", { cursor }),
    stopCall: (id) => sendOp("calls.stop", { id }),
    enqueueNote: (text, mode = "note", cid = "*", options = {}) =>
      sendOp("notes.enqueue", {
        text,
        mode,
        cid,
        ...(options?.sessionPath ? { sessionPath: options.sessionPath } : {}),
        ...(options?.scope ? { scope: options.scope } : {}),
        ...(options?.from ? { from: options.from } : {}),
      }),
    cancelNote: (id) => sendOp("notes.cancel", { id }),
    chatTicket: (cid, path, draftToken, lookupOnly = false) =>
      sendOp("session.ticket", { cid, path, lookupOnly, ...(draftToken ? {draftToken} : {}) }),
    setSessionMode: (cid, path, mode) => sendOp("session.mode", { cid, path, mode }),
    setSessionProject: (cid, path, project) => sendOp("session.project", { cid, path, project }),
    checkUpdate: (force = false) => sendOp("update.check", { force: Boolean(force) }),
    notifyCompletion: ({ title, message }) => sendOp("notify.completion", { title, message }),
    completionNotificationsEnabled: completionNotificationsEnabled === true,
    setCompletionNotifications: (enabled) => ext.storage.local.set({ [NOTIFY_KEY]: enabled }),
    onCompletionNotificationsChange: (listener) => storageOnChangeRaw(NOTIFY_KEY, listener),
    getDismissedUpdateVersion: () => storageGetRaw(DISMISSED_UPDATE_KEY, "").then((v) => String(v ?? "").trim()),
    setDismissedUpdateVersion: (value) => storageSetRaw(DISMISSED_UPDATE_KEY, String(value ?? "").trim()),
    openSidebar: () => sendOp("sidebar.open").catch(() => ({ opened: false })),
    setSessionName: (number, name) => sendOp("session.name", { number, name }),
    setConnectionName: (cid, name) => sendOp("connections.name", { cid, name }),
    setDesktopSecretUrl: (enabled) => sendOp("prefs.setDesktopSecretUrl", { enabled }),
    saveConnectionPrefs: (prefs) => sendOp("connection.save", prefs),
    startRelayLogin: (relayUrl = "") => sendOp("connection.relayLogin", relayUrl ? { relayUrl } : {}),
    applyConnectionPrefs: () => sendOp("connection.apply"),
    launchDesktop: () => sendOp("desktop.launch"),
    openDesktopTab: (tab) => sendOp("desktop.openTab", { tab }),
    setLanguage: (lang) => sendOp("prefs.setLanguage", { lang }),
    setDriveRoots: (allowed) => sendOp("access.setDriveRoots", { allowed: Boolean(allowed) }),
    fetchMediaFile: async (id, chatPath = null) => {
      const meta = await sendOp("media.fetchStart", { id, ...(chatPath ? { chatPath } : {}) });
      const parts = [];
      for (let i = 0; i < meta.chunkCount; i++) {
        const chunk = await sendOp("media.fetchChunk", { id: meta.id, index: i });
        parts.push(base64ToUint8Array(chunk.chunkBase64 || ""));
      }
      const FileCtor = globalThis.File;
      if (typeof FileCtor === "function") {
        return new FileCtor(parts, meta.filename || "media.bin", {
          type: meta.mimeType || "application/octet-stream",
        });
      }
      const blob = new Blob(parts, { type: meta.mimeType || "application/octet-stream" });
      blob.name = meta.filename || "media.bin";
      return blob;
    },
    ackMedia: (id, status, chatPath = null) =>
      sendOp("media.ack", { id, status, ...(chatPath ? { chatPath } : {}) }),
    autoAttachMedia: autoAttachMediaRaw !== false,
    getAutoAttachMedia: () => storageGetRaw(AUTO_ATTACH_MEDIA_KEY, true).then((value) => value !== false),
    setAutoAttachMedia: (value) => storageSetRaw(AUTO_ATTACH_MEDIA_KEY, Boolean(value)),
    onAutoAttachMediaChange: (listener) => storageOnChangeRaw(AUTO_ATTACH_MEDIA_KEY, (v) => listener(v !== false)),
    getSkipWebConsent: () => storageGetRaw(SKIP_KEY, false).then(Boolean),
    setSkipWebConsent: (value) => storageSetRaw(SKIP_KEY, Boolean(value)),
    onSkipWebConsentChange: (listener) => storageOnChangeRaw(SKIP_KEY, (v) => listener(Boolean(v))),
    replaceNativeSteps: replaceNativeStepsRaw !== false,
    getReplaceNativeSteps: () => storageGetRaw(REPLACE_NATIVE_STEPS_KEY, true).then((v) => v !== false),
    setReplaceNativeSteps: (value) => storageSetRaw(REPLACE_NATIVE_STEPS_KEY, Boolean(value)),
    onReplaceNativeStepsChange: (listener) => storageOnChangeRaw(REPLACE_NATIVE_STEPS_KEY, (v) => listener(v !== false)),
    preferredConnectionId,
    setPreferredConnectionId: (id) => storageSetRaw(CONNECTION_ID_KEY, id),
    getConnectorName: () => storageGetRaw(CONNECTOR_NAME_KEY, "").then((v) => String(v ?? "").trim()),
    setConnectorName: (value) => storageSetRaw(CONNECTOR_NAME_KEY, String(value ?? "").trim()),
    onConnectorNameChange: (listener) => storageOnChangeRaw(CONNECTOR_NAME_KEY, (v) => listener(String(v ?? "").trim())),
  };

  try {
    const mod = await (globalThis.browser?.runtime?.getURL
      ? import(browser.runtime.getURL("bridge_overlay.js"))
      : import(chrome.runtime.getURL("bridge_overlay.js")));
    mod.mountGeminiBridgeOverlay({ transport });
  } catch (err) {
    console.error("[Gemini Bridge] 挂载页内控制台失败：", err);
  }
})();
