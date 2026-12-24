// 跨浏览器 Native Messaging v1 + 独立桌面伴侣同进程桥接客户端
// 兼容 Firefox browser.*、Chrome / Edge / Brave chrome.* 以及 pywebview 桌面伴侣

export const HOST = "com.geminibridge.host";

export function isDesktopApp() {
  try {
    const proto = globalThis.location?.protocol ?? "";
    if (proto === "moz-extension:" || proto === "chrome-extension:") return false;
    if (globalThis.__GEMINI_BRIDGE_DESKTOP__ === true) return true;
    if (typeof globalThis.pywebview?.api?.dispatch === "function") return true;
    const search = globalThis.location?.search ?? "";
    return new URLSearchParams(search).get("desktop") === "1";
  } catch {
    return false;
  }
}

function waitForDesktopApi(timeoutMs = 5000) {
  if (typeof globalThis.pywebview?.api?.dispatch === "function") {
    return Promise.resolve(globalThis.pywebview.api);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (ok, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      globalThis.removeEventListener?.("pywebviewready", onReady);
      if (ok) resolve(val);
      else reject(val);
    };
    const onReady = () => {
      if (typeof globalThis.pywebview?.api?.dispatch === "function") {
        finish(true, globalThis.pywebview.api);
      }
    };
    const timer = setTimeout(() => {
      if (typeof globalThis.pywebview?.api?.dispatch === "function") {
        finish(true, globalThis.pywebview.api);
      } else {
        finish(
          false,
          Object.assign(new Error("桌面伴侣桥接尚未就绪，请稍后刷新重试。"), {
            code: "desktop_not_ready",
          })
        );
      }
    }, timeoutMs);
    globalThis.addEventListener?.("pywebviewready", onReady, { once: true });
  });
}

function classifyNativeError(rawMessage) {
  const text = String(rawMessage ?? "");
  const lower = text.toLowerCase();
  if (
    lower.includes("specified native messaging host not found") ||
    lower.includes("no such native application") ||
    lower.includes("native host has exited") ||
    lower.includes("access to the specified native messaging host is forbidden")
  ) {
    return {
      code: "host_not_installed",
      message: "未检测到本机 Gemini Bridge 通信助手（请先运行安装脚本并注册当前浏览器）。",
    };
  }
  return {
    code: "native_disconnected",
    message: text || "无法连接到本机 Gemini Bridge 助手。",
  };
}

async function sendNativeRaw(host, payload) {
  if (isDesktopApp()) {
    const api = await waitForDesktopApi();
    return api.dispatch(payload);
  }
  if (globalThis.browser?.runtime?.sendNativeMessage) {
    return globalThis.browser.runtime.sendNativeMessage(host, payload).catch((err) => {
      const info = classifyNativeError(err?.message ?? err);
      throw Object.assign(new Error(info.message), { code: info.code });
    });
  }
  if (globalThis.chrome?.runtime?.sendNativeMessage) {
    return new Promise((resolve, reject) => {
      try {
        globalThis.chrome.runtime.sendNativeMessage(host, payload, (reply) => {
          const lastErr = globalThis.chrome.runtime.lastError;
          if (lastErr) {
            const info = classifyNativeError(lastErr.message);
            reject(Object.assign(new Error(info.message), { code: info.code }));
            return;
          }
          resolve(reply);
        });
      } catch (err) {
        const info = classifyNativeError(err?.message ?? err);
        reject(Object.assign(new Error(info.message), { code: info.code }));
      }
    });
  }
  return Promise.reject(
    Object.assign(new Error("当前浏览器环境未提供本机通信接口（nativeMessaging）。"), {
      code: "unavailable",
    })
  );
}

async function request(op, fields = {}) {
  const reply = await sendNativeRaw(HOST, { v: 1, op, ...fields });
  if (reply?.v !== 1 || reply.ok !== true) {
    throw Object.assign(new Error(reply?.error?.message ?? "本机消息协议不匹配"), {
      code: reply?.error?.code ?? "protocol",
    });
  }
  return reply.data;
}

let supportsDashboardChatPath = true;
export async function getDashboard(options = null) {
  const chatPath =
    typeof options === "string"
      ? options
      : typeof options?.chatPath === "string"
        ? options.chatPath
        : "";
  if (chatPath && supportsDashboardChatPath) {
    try {
      return await request("dashboard.get", { chatPath });
    } catch (error) {
      if (error?.code !== "invalid_request") throw error;
      supportsDashboardChatPath = false;
    }
  }
  return request("dashboard.get");
}

export const saveProjectPolicy = (projectId, policy, revision) =>
  request("policy.save", { projectId, policy, revision });

export async function listApprovals() {
  const items = [];
  let cursor = null;
  do {
    const page = await request("approvals.list", cursor ? { cursor } : {});
    items.push(...(page?.items ?? []));
    cursor = page?.nextCursor ?? null;
  } while (cursor);
  return { items };
}

export const decideApproval = (id, decision) => request("approvals.decide", { id, decision });

export const listActivity = (cursor = null) => request("activity.list", { cursor });

export const revealPath = (path, projectId = null) => request("path.reveal", { path, projectId });

export const resolveFileCard = (fileRef, chatPath) =>
  request("fileCards.resolve", { fileRef, chatPath });

export const revealFileCard = (fileRef, chatPath) =>
  request("fileCards.reveal", { fileRef, chatPath });

export const pickWorkspaceDirectory = (initialPath = "") =>
  request("projects.pick", initialPath ? { initialPath } : {});

export const addWorkspace = (path, name = "", makeDefault = false) =>
  request("projects.add", { path, name, makeDefault });
export const addSshWorkspace = ({ host, remoteRoot, user, port, name, makeDefault }) =>
  request("projects.addSsh", { host, remoteRoot, user, port, name, makeDefault });

export const setDriveRoots = (allowed) =>
  request("access.setDriveRoots", { allowed: Boolean(allowed) });

export async function removeWorkspace(projectId) {
  const pid = String(projectId ?? "").trim();
  if (isDesktopApp()) {
    const api = await waitForDesktopApi();
    if (typeof api.remove_project === "function") {
      const reply = await api.remove_project(pid);
      if (!reply?.ok) {
        throw Object.assign(new Error(reply?.error || "移除工作区失败。"), {
          code: reply?.code || "remove_failed",
        });
      }
      return reply;
    }
  }
  return request("projects.remove", { projectId: pid });
}

export const stopCall = (id) => request("calls.stop", { id });

export const enqueueNote = (text, mode = "note", cid = "*", options = {}) =>
  request("notes.enqueue", {
    text,
    mode,
    cid,
    ...(options?.sessionPath ? { sessionPath: options.sessionPath } : {}),
    ...(options?.scope ? { scope: options.scope } : {}),
    ...(options?.from ? { from: options.from } : {}),
  });

export const cancelNote = (id) => request("notes.cancel", { id });

export const chatTicket = (cid, path, draftToken, lookupOnly = false) =>
  request("session.ticket", { cid, path, lookupOnly, ...(draftToken ? { draftToken } : {}) });

export const setSessionMode = (cid, path, mode) =>
  request("session.mode", { cid, path, mode });

export const setSessionProject = (cid, path, project) =>
  request("session.project", { cid, path, project });

export const setSessionName = (number, name) => request("session.name", { number, name });
export const setConnectionName = (cid, name) => request("connections.name", { cid, name });
export const getServiceCard = async () => (await waitForDesktopApi()).service_card();
export const setDesktopSecretUrl = (enabled) => request("prefs.setDesktopSecretUrl", { enabled });
export const launchDesktop = () => request("desktop.launch");
export const openDesktopTab = (tab) => request("desktop.openTab", { tab });
export const saveConnectionPrefs = (prefs) => request("connection.save", prefs);
export const applyConnectionPrefs = () => request("connection.apply");
export const startNativeRelayLogin = (relayUrl = "") =>
  request("connection.relayLogin", relayUrl ? { relayUrl: String(relayUrl) } : {});
export const setLanguage = (lang) =>
  request("prefs.setLanguage", { lang: String(lang ?? "auto") });

export const sendDesktopNotification = (title, message) =>
  request("notify.send", { title: String(title ?? ""), message: String(message ?? "") });

export const prepareMedia = (id, chatPath = null) =>
  request("media.prepare", { id: String(id ?? ""), ...(chatPath ? { chatPath } : {}) });

export const ackMedia = (id, status, chatPath = null) =>
  request("media.ack", {
    id: String(id ?? ""),
    status: String(status ?? ""),
    ...(chatPath ? { chatPath } : {}),
  });

// 以下为独立桌面伴侣专属桥接调用（浏览器扩展环境不使用）
export async function getDesktopInfo() {
  const api = await waitForDesktopApi();
  return api.get_desktop_info();
}

export async function approveLink(rawCode) {
  const api = await waitForDesktopApi();
  return api.approve_link(String(rawCode ?? ""));
}

export async function pickFolderAndAdd() {
  const api = await waitForDesktopApi();
  return api.pick_folder_and_add();
}

export async function addDesktopFolder(path) {
  const api = await waitForDesktopApi();
  return api.add_folder_path(path);
}

export async function copyDesktopText(text) {
  const api = await waitForDesktopApi();
  return api.copy_text(String(text ?? ""));
}

export async function setAlwaysOnTop(enabled) {
  const api = await waitForDesktopApi();
  return api.set_always_on_top(Boolean(enabled));
}

export async function openTailscale() {
  const api = await waitForDesktopApi();
  return api.open_tailscale();
}

export async function startRelayLogin(relayUrl) {
  if (!isDesktopApp()) {
    return startNativeRelayLogin(relayUrl);
  }
  const api = await waitForDesktopApi();
  return api.start_relay_login(String(relayUrl || ""));
}

export async function openSkillFolder() {
  const api = await waitForDesktopApi();
  return api.open_skill_folder();
}

export async function startDesktopService(config) {
  const api = await waitForDesktopApi();
  return api.start_service(config ?? null);
}

export async function stopDesktopService() {
  const api = await waitForDesktopApi();
  return api.stop_service();
}

export async function restartDesktopService(config) {
  const api = await waitForDesktopApi();
  return api.restart_service(config ?? null);
}

export async function rotateSecretUrl() {
  const api = await waitForDesktopApi();
  return api.rotate_secret_url();
}
