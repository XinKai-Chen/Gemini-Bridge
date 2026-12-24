// Gemini Bridge 侧栏主控逻辑（Firefox sidebar_action 与 Chrome/Edge sidePanel 通用）

import {
  IS_DESKTOP,
  IS_LIVE,
  approveLink,
  cancelNote,
  copyDesktopText,
  decideApproval,
  enqueueNote,
  getDashboard,
  getDesktopInfo,
  getPreviewScenario,
  getPreviewScenarios,
  listActivity,
  listApprovals,
  openSkillFolder,
  openTailscale,
  startRelayLogin,
  saveConnectionPrefs,
  applyConnectionPrefs,
  pickFolderAndAdd,
  removeWorkspace,
  restartDesktopService,
  rotateSecretUrl,
  saveProjectPolicy,
  setAlwaysOnTop,
  setDriveRoots,
  setLanguage,
  setPreviewScenario,
  startDesktopService,
  stopCall,
  stopDesktopService,
} from "./client.js";
import {
  applyDomI18n,
  getLang,
  getLangPref,
  loadCachedLangPref,
  onLangChange,
  setLangPref,
  syncLangFromDashboard,
  t,
} from "./i18n.js";
import {
  formatRemaining,
  renderActivityPanel,
  renderApprovalsPanel,
  renderDesktopStopButton,
  renderOverviewPanel,
  renderPermissionsPanel,
} from "./renderers.js";

const $ = (id) => document.getElementById(id);

const TABS = ["approvals", "permissions", "overview", "activity"];
const THEME_CYCLE = ["auto", "light", "dark"];
const LANG_CYCLE = ["auto", "en", "zh-CN"];

function renderLangButton() {
  const btn = $("lang-toggle");
  const label = $("lang-label");
  if (!btn || !label) return;
  const pref = getLangPref();
  const shortText = t(`lang.short.${pref}`);
  const currentName = pref === "auto" ? `${t("lang.auto")} (${t(`lang.short.${getLang()}`)})` : pref === "en" ? "English" : "简体中文";
  label.textContent = shortText;
  btn.title = t("lang.toggleTitle", { current: currentName });
}

const state = {
  activeTab: "approvals",
  theme: "auto",
  loading: false,
  transportError: null,
  transportCode: null,
  dashboard: null,

  approvals: [],
  approvalsUnsupported: false,
  approvalsError: null,
  approvalFilter: "pending",
  decidingIds: new Set(),
  allowChoiceById: new Map(),
  allowMenuItemId: null,

  activities: [],
  activityNextCursor: null,
  activityUnsupported: false,
  activityError: null,
  loadingMoreActivity: false,
  expandedActivityIds: new Set(),

  selectedConnectionId: "",
  selectedProjectId: "",
  removingProjectConfirmId: null,
  removingProjectId: null,
  moreSettingsOpen: false,
  driveRootsConfirm: false,
  driveRootsSaving: false,
  riskConfirm: null,
  policyDraft: null,
  policyBaseline: null,
  policyRevision: 0,
  policyDirty: false,
  policySaveState: "idle",
  policySaveMessage: "",
  policySaveCode: null,

  noteDraft: "",
  noteMode: "note",
  noteCid: "*",
  noteSubmitting: false,
  cancellingNoteIds: new Set(),

  desktopInfo: null,
  alwaysOnTop: false,
  desktopBarCollapsed: false,
  desktopFormInitialized: false,
  desktopFormDirty: false,
  desktopForm: {
    mode: "tunnel",
    authMode: "oauth",
    origin: "",
    tunnelToken: "",
    tunnelProvider: "cloudflare",
    port: "",
  },
  desktopServiceBusy: false,
};

let pollTimer = null;
let liveSyncTimer = null;
let countdownTimer = null;
let toastTimer = null;
let refreshSeq = 0;
let queuedRefresh = null;
let queuedRefreshPromise = null;
let queuedRefreshResolve = null;

function showToast(message, tone = "info") {
  const toast = $("toast");
  toast.textContent = message;
  toast.dataset.tone = tone;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 3200);
}

function applyTheme(theme) {
  state.theme = theme;
  if (theme === "auto") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", theme);
  }
  const label = t(`theme.${theme}`);
  const btn = $("theme-toggle");
  if (btn) {
    btn.title = t("topbar.themeTitle", { theme: label });
    btn.setAttribute("aria-label", t("topbar.themeTitle", { theme: label }));
  }
  const icon = $("theme-icon");
  if (icon) {
    icon.replaceChildren();
    const ns = "http://www.w3.org/2000/svg";
    const add = (tag, attrs) => {
      const node = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      icon.append(node);
    };
    if (theme === "dark") {
      add("path", { d: "M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" });
    } else if (theme === "light") {
      add("circle", { cx: "12", cy: "12", r: "4" });
      add("path", {
        d: "M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41",
      });
    } else {
      add("circle", { cx: "12", cy: "12", r: "8" });
      add("path", { d: "M12 4a8 8 0 0 1 0 16Z", fill: "currentColor", stroke: "none" });
    }
  }
  try {
    localStorage.setItem("gemini_bridge_theme", theme);
  } catch {}
}

function sanitizeCommandPrefixes(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function supportsCommandPolicy(dash, raw = null) {
  return Boolean(
    dash?.capabilities?.command ||
      (raw && typeof raw === "object" && Object.prototype.hasOwnProperty.call(raw, "command"))
  );
}

function defaultPolicy(connectionId, project, installedPlugins = [], withCommand = false) {
  const tasks = {};
  for (const name of project?.tasks ?? []) {
    tasks[name] = "deny";
  }
  const plugins = {};
  for (const pl of installedPlugins) {
    if (pl?.permissionKey) plugins[pl.permissionKey] = "deny";
  }
  const base = {
    connectionId,
    read: "deny",
    write: "deny",
    delete: "deny",
    push: "deny",
    power: "deny",
    tasks,
    plugins,
  };
  if (withCommand) {
    base.command = "deny";
    base.commandAllowPrefixes = [];
  }
  return base;
}

function normalizePolicy(raw, connectionId, project, installedPlugins = [], withCommand = false) {
  const includeCommand = withCommand || Boolean(raw && Object.prototype.hasOwnProperty.call(raw, "command"));
  const base = defaultPolicy(connectionId, project, installedPlugins, includeCommand);
  if (!raw) return base;
  const pick = (v) => (v === "allow" || v === "ask" || v === "deny" ? v : "deny");
  const allowedTasks = new Set(project?.tasks ?? []);
  const tasks = { ...base.tasks };
  if (raw.tasks && typeof raw.tasks === "object") {
    for (const [k, v] of Object.entries(raw.tasks)) {
      if (allowedTasks.has(k)) tasks[k] = pick(v);
    }
  }
  const allowedPlugins = new Set(installedPlugins.map((pl) => pl?.permissionKey).filter(Boolean));
  const plugins = { ...base.plugins };
  if (raw.plugins && typeof raw.plugins === "object") {
    for (const [k, v] of Object.entries(raw.plugins)) {
      if (allowedPlugins.has(k)) plugins[k] = pick(v);
    }
  }
  const normalized = {
    connectionId: raw.connectionId || connectionId,
    read: pick(raw.read),
    write: pick(raw.write),
    delete: pick(raw.delete),
    push: pick(raw.push),
    power: pick(raw.power),
    tasks,
    plugins,
  };
  if (includeCommand) {
    normalized.command = pick(raw.command);
    normalized.commandAllowPrefixes = sanitizeCommandPrefixes(raw.commandAllowPrefixes);
  }
  return normalized;
}

function syncPolicySelection(forceResetDraft = false) {
  const dash = state.dashboard;
  if (!dash) return;
  const installedPlugins = Array.isArray(dash.plugins) ? dash.plugins : [];

  if (dash.connections.length === 0) {
    state.selectedConnectionId = dash.enforcement === "active" ? "" : "preview";
  } else if (!dash.connections.some((c) => c.id === state.selectedConnectionId)) {
    state.selectedConnectionId = dash.connections[0].id;
  }

  if (dash.projects.length === 0) {
    state.selectedProjectId = "";
    state.policyDraft = null;
    state.policyBaseline = null;
    state.policyRevision = 0;
    state.policyDirty = false;
    return;
  }

  if (!dash.projects.some((p) => p.id === state.selectedProjectId)) {
    const defProj = dash.projects.find((p) => p.isDefault) ?? dash.projects[0];
    state.selectedProjectId = defProj.id;
  }

  const project = dash.projects.find((p) => p.id === state.selectedProjectId);
  const matched = dash.policies.find(
    (entry) =>
      entry.projectId === state.selectedProjectId &&
      entry.policy?.connectionId === state.selectedConnectionId
  );

  const withCommand = supportsCommandPolicy(dash, matched?.policy);
  const serverPolicy = normalizePolicy(matched?.policy, state.selectedConnectionId, project, installedPlugins, withCommand);
  const serverRevision = matched?.revision ?? 0;

  if (forceResetDraft || !state.policyDirty || !state.policyDraft) {
    state.policyBaseline = JSON.stringify(serverPolicy);
    state.policyDraft = JSON.parse(state.policyBaseline);
    state.policyRevision = serverRevision;
    state.policyDirty = false;
    if (state.policySaveState === "error") {
      state.policySaveState = "idle";
      state.policySaveMessage = "";
      state.policySaveCode = null;
    }
  }
}

function updateDirtyFlag() {
  state.policyDirty = JSON.stringify(state.policyDraft) !== state.policyBaseline;
}

function updateHeaderAndBanners() {
  const pill = $("service-pill");
  const label = $("service-label");
  const banner = $("global-banner");
  const callout = $("pending-callout");
  const badge = $("badge-approvals");

  if (state.transportError) {
    pill.dataset.state = "error";
    label.textContent = t("panel.disconnected");
    banner.hidden = true;
    callout.hidden = true;
    badge.hidden = true;
    return;
  }

  if (!state.dashboard) {
    pill.dataset.state = "loading";
    label.textContent = t("topbar.checking");
    banner.hidden = true;
    callout.hidden = true;
    badge.hidden = true;
    return;
  }

  const ready = state.dashboard.service?.state === "ready";
  pill.dataset.state = ready ? "ready" : "offline";
  label.textContent = ready ? t("panel.online") : t("panel.offline");

  if (!ready) {
    banner.hidden = true;
  } else if (state.dashboard.enforcement === "not_installed") {
    banner.dataset.tone = "warn";
    banner.textContent = t("panel.readonlyBanner");
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }

  const livePending = state.approvalsUnsupported
    ? state.dashboard.pendingCount
    : state.approvals.filter((x) => x.status === "pending").length;
  const liveRunning = state.approvals.filter((x) => x.status === "running").length;

  if (livePending > 0) {
    badge.textContent = String(livePending);
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }

  if (livePending > 0 && state.activeTab !== "approvals") {
    $("pending-callout-text").textContent = t("panel.calloutPendingCount", { count: livePending });
    callout.hidden = false;
  } else if (liveRunning > 0 && state.activeTab !== "approvals") {
    $("pending-callout-text").textContent = t("panel.calloutRunningCount", { count: liveRunning });
    callout.hidden = false;
  } else {
    callout.hidden = true;
  }
}

function setActiveTab(tabName, moveFocus = false) {
  if (!TABS.includes(tabName)) return;
  const prevTab = state.activeTab;
  state.activeTab = tabName;
  if (prevTab !== tabName && state.driveRootsConfirm) {
    state.driveRootsConfirm = false;
    renderOverviewPanel($("panel-overview"), state, handlers);
  }
  if (prevTab !== tabName && (prevTab === "permissions" || tabName === "permissions")) {
    state.moreSettingsOpen = false;
    state.riskConfirm = null;
  }
  for (const name of TABS) {
    const btn = $(`tab-${name}`);
    const panel = $(`panel-${name}`);
    const active = name === tabName;
    btn.setAttribute("aria-selected", String(active));
    btn.tabIndex = active ? 0 : -1;
    panel.hidden = !active;
    if (active && moveFocus) btn.focus();
  }
  if (tabName === "permissions") {
    renderPermissionsPanel($("panel-permissions"), state, handlers);
  }
  updateHeaderAndBanners();
}

function ensureRunningPoll() {
  const hasRunning = state.approvals.some((item) => item.status === "running");
  if (hasRunning && !pollTimer) {
    pollTimer = setInterval(async () => {
      if (document.hidden || state.loading) return;
      try {
        await refreshAll(false, true);
        if (!state.approvals.some((item) => item.status === "running")) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      } catch {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }, 1200);
  } else if (!hasRunning && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startCountdownTicker() {
  if (countdownTimer) return;
  countdownTimer = setInterval(() => {
    const nodes = document.querySelectorAll("[data-countdown-for]");
    for (const node of nodes) {
      const expiresAt = node.getAttribute("data-expires-at");
      if (expiresAt) node.textContent = formatRemaining(expiresAt);
    }
  }, 1000);
}

const handlers = {
  onFilterApprovals(filter) {
    state.approvalFilter = filter;
    renderApprovalsPanel($("panel-approvals"), state, handlers);
  },

  onToggleAllowMenu(id) {
    state.allowMenuItemId = state.allowMenuItemId === id ? null : id;
    renderApprovalsPanel($("panel-approvals"), state, handlers);
  },

  onPickAllowOption(id, decision) {
    state.allowChoiceById.set(id, decision);
    state.allowMenuItemId = null;
    renderApprovalsPanel($("panel-approvals"), state, handlers);
  },

  async onDecideApproval(id, decision) {
    if (state.decidingIds.has(id)) return;
    state.allowMenuItemId = null;
    state.decidingIds.add(id);
    renderApprovalsPanel($("panel-approvals"), state, handlers);
    try {
      const updated = await decideApproval(id, decision);
      const idx = state.approvals.findIndex((item) => item.id === id);
      if (idx >= 0 && updated) state.approvals[idx] = updated;

      const [dash, appRes, actRes] = await Promise.all([
        getDashboard(),
        listApprovals().catch((err) => ({ items: state.approvals, error: err })),
        listActivity(null).catch((err) => ({ items: state.activities, nextCursor: state.activityNextCursor, error: err })),
      ]);
      state.dashboard = dash;
      if (Array.isArray(appRes.items)) state.approvals = appRes.items;
      state.activities = actRes.items ?? [];
      state.activityNextCursor = actRes.nextCursor ?? null;
      syncPolicySelection(decision === "allow_all" || decision === "allow_similar");
      renderAll();
      ensureRunningPoll();
    } catch (error) {
      if (error?.code === "already_decided" || error?.code === "revision_conflict") {
        showToast(error?.message || t("panel.approvalConflict"), "error");
        await refreshAll(false);
      } else {
        showToast(error?.message || t("panel.approvalDecideFailed"), "error");
      }
    } finally {
      state.decidingIds.delete(id);
      renderApprovalsPanel($("panel-approvals"), state, handlers);
    }
  },

  onSelectConnection(connectionId) {
    state.selectedConnectionId = connectionId;
    state.riskConfirm = null;
    state.policySaveState = "idle";
    state.policySaveMessage = "";
    state.policySaveCode = null;
    syncPolicySelection(true);
    renderPermissionsPanel($("panel-permissions"), state, handlers);
    renderOverviewPanel($("panel-overview"), state, handlers);
  },

  onSelectProject(projectId) {
    state.selectedProjectId = projectId;
    state.riskConfirm = null;
    state.policySaveState = "idle";
    state.policySaveMessage = "";
    state.policySaveCode = null;
    syncPolicySelection(true);
    renderPermissionsPanel($("panel-permissions"), state, handlers);
  },

  onOpenProjectPermissions(projectId) {
    state.selectedProjectId = projectId;
    state.moreSettingsOpen = false;
    state.riskConfirm = null;
    state.policySaveState = "idle";
    state.policySaveMessage = "";
    state.policySaveCode = null;
    syncPolicySelection(true);
    setActiveTab("permissions");
    renderPermissionsPanel($("panel-permissions"), state, handlers);
  },

  onChangePolicyField(field, value, refocus) {
    if (!state.policyDraft) return;
    state.policyDraft[field] = value;
    state.policySaveState = "idle";
    state.policySaveCode = null;
    updateDirtyFlag();
    renderPermissionsPanel($("panel-permissions"), state, handlers);
    if (refocus) focusCheckedRadio(field);
  },

  onChangeTaskPolicy(taskName, value, refocus) {
    if (!state.policyDraft) return;
    state.policyDraft.tasks = { ...(state.policyDraft.tasks ?? {}), [taskName]: value };
    state.policySaveState = "idle";
    state.policySaveCode = null;
    updateDirtyFlag();
    renderPermissionsPanel($("panel-permissions"), state, handlers);
    if (refocus) focusCheckedRadio(taskName);
  },

  onChangePluginPolicy(permissionKey, value, refocus) {
    if (!state.policyDraft) return;
    state.policyDraft.plugins = { ...(state.policyDraft.plugins ?? {}), [permissionKey]: value };
    state.policySaveState = "idle";
    state.policySaveCode = null;
    updateDirtyFlag();
    renderPermissionsPanel($("panel-permissions"), state, handlers);
    if (refocus) {
      const pl = (state.dashboard?.plugins ?? []).find((x) => x.permissionKey === permissionKey);
      focusCheckedRadio(pl?.name || permissionKey);
    }
  },

  onRemoveCommandPrefix(prefix) {
    if (!state.policyDraft) return;
    state.policyDraft.commandAllowPrefixes = sanitizeCommandPrefixes(
      (state.policyDraft.commandAllowPrefixes ?? []).filter((p) => p !== prefix)
    );
    state.policySaveState = "idle";
    state.policySaveCode = null;
    updateDirtyFlag();
    renderPermissionsPanel($("panel-permissions"), state, handlers);
  },

  async onSetDriveRoots(next) {
    if (state.driveRootsSaving || state.dashboard?.driveRootsLocked) return false;
    state.driveRootsSaving = true;
    renderOverviewPanel($("panel-overview"), state, handlers);
    try {
      const result = await setDriveRoots(next);
      state.driveRootsConfirm = false;
      await refreshAll(false);
      if (result?.driveRootsAllowed !== next || state.dashboard?.driveRootsAllowed !== next) {
        throw new Error(t(result?.driveRootsLocked || state.dashboard?.driveRootsLocked
          ? "overlay.driveRootsLocked" : "overlay.driveRootsToggleFailed"));
      }
      showToast(t(next ? "overlay.driveRootsEnabledToast" : "overlay.driveRootsDisabledToast"));
      return true;
    } catch (error) {
      showToast(error?.message || t("overlay.driveRootsToggleFailed"), "error");
      return false;
    } finally {
      state.driveRootsSaving = false;
      renderOverviewPanel($("panel-overview"), state, handlers);
    }
  },

  onToggleMoreSettings() {
    state.moreSettingsOpen = !state.moreSettingsOpen;
    renderPermissionsPanel($("panel-permissions"), state, handlers);
  },

  onRequestAutoAll() {
    state.riskConfirm = { checked: false };
    renderPermissionsPanel($("panel-permissions"), state, handlers);
  },

  onCancelRiskConfirm() {
    state.riskConfirm = null;
    renderPermissionsPanel($("panel-permissions"), state, handlers);
  },

  onToggleRiskChecked(checked) {
    if (!state.riskConfirm) return;
    state.riskConfirm.checked = Boolean(checked);
  },

  async onConfirmAutoAll() {
    if (!state.riskConfirm?.checked) return;
    state.riskConfirm = null;
    const dash = state.dashboard;
    if (!dash || !state.selectedProjectId) return;
    const project = dash.projects.find((p) => p.id === state.selectedProjectId);
    const tasks = {};
    for (const t of project?.tasks ?? []) tasks[t] = "allow";
    const plugins = {};
    for (const pl of dash.plugins ?? []) {
      if (pl?.permissionKey) plugins[pl.permissionKey] = "allow";
    }
    const withCommand = supportsCommandPolicy(dash, state.policyDraft);
    state.policyDraft = {
      connectionId: state.selectedConnectionId,
      read: "allow",
      write: "allow",
      delete: "allow",
      push: "allow",
      power: "allow",
      ...(withCommand ? { command: "allow", commandAllowPrefixes: [] } : {}),
      tasks,
      plugins,
    };
    updateDirtyFlag();
    if (dash.enforcement !== "active") {
      showToast(t("panel.previewAutoAll"));
      renderPermissionsPanel($("panel-permissions"), state, handlers);
      return;
    }
    await handlers.onSavePolicy();
  },

  async onApplyApproveMode() {
    const dash = state.dashboard;
    if (!dash || !state.selectedProjectId) return;
    const project = dash.projects.find((p) => p.id === state.selectedProjectId);
    const tasks = {};
    for (const t of project?.tasks ?? []) tasks[t] = "ask";
    const plugins = {};
    for (const pl of dash.plugins ?? []) {
      if (pl?.permissionKey) plugins[pl.permissionKey] = "ask";
    }
    const withCommand = supportsCommandPolicy(dash, state.policyDraft);
    state.policyDraft = {
      connectionId: state.selectedConnectionId,
      read: "allow",
      write: "ask",
      delete: "ask",
      push: "ask",
      power: "ask",
      ...(withCommand ? { command: "ask", commandAllowPrefixes: [] } : {}),
      tasks,
      plugins,
    };
    updateDirtyFlag();
    if (dash.enforcement !== "active") {
      renderPermissionsPanel($("panel-permissions"), state, handlers);
      return;
    }
    await handlers.onSavePolicy();
  },

  onResetPolicyDraft() {
    if (!state.policyBaseline) return;
    state.policyDraft = JSON.parse(state.policyBaseline);
    state.policyDirty = false;
    state.policySaveState = "idle";
    state.policySaveMessage = "";
    state.policySaveCode = null;
    renderPermissionsPanel($("panel-permissions"), state, handlers);
  },

  async onSavePolicy() {
    if (!state.policyDraft || !state.selectedProjectId) return;
    state.policySaveState = "saving";
    state.policySaveMessage = "";
    state.policySaveCode = null;
    renderPermissionsPanel($("panel-permissions"), state, handlers);

    try {
      const saved = await saveProjectPolicy(
        state.selectedProjectId,
        state.policyDraft,
        state.policyRevision
      );
      state.policyRevision = saved?.revision ?? state.policyRevision + 1;
      const savedPolicy = saved?.policy ?? state.policyDraft;
      state.policyBaseline = JSON.stringify(savedPolicy);
      state.policyDraft = JSON.parse(state.policyBaseline);
      state.policyDirty = false;
      state.policySaveState = "saved";

      const [dash, appRes, actRes] = await Promise.all([
        getDashboard(),
        listApprovals().catch((err) => ({ items: state.approvals, error: err })),
        listActivity(null).catch((err) => ({ items: state.activities, nextCursor: state.activityNextCursor, error: err })),
      ]);
      state.dashboard = dash;
      state.approvals = appRes.items ?? [];
      state.approvalsError = appRes.error ? (appRes.error.message || t("panel.fetchApprovalsFailed")) : null;
      state.activities = actRes.items ?? [];
      state.activityNextCursor = actRes.nextCursor ?? null;
      state.activityError = actRes.error ? (actRes.error.message || t("panel.fetchActivityFailed")) : null;
      syncPolicySelection(true);
      state.policySaveState = "saved";
      renderAll();
    } catch (error) {
      state.policySaveState = "error";
      state.policySaveCode = error?.code ?? null;
      if (error?.code === "revision_conflict") {
        state.policySaveMessage = t("panel.savePolicyConflict");
      } else {
        state.policySaveMessage = t("panel.savePolicyFailed", { reason: error?.message || t("panel.unknownError") });
      }
      renderPermissionsPanel($("panel-permissions"), state, handlers);
      showToast(state.policySaveMessage, "error");
    }
  },

  onToggleActivityLog(id, isOpen) {
    if (isOpen) state.expandedActivityIds.add(id);
    else state.expandedActivityIds.delete(id);
  },

  async onLoadMoreActivity() {
    if (!state.activityNextCursor || state.loadingMoreActivity) return;
    state.loadingMoreActivity = true;
    renderActivityPanel($("panel-activity"), state, handlers);
    try {
      const res = await listActivity(state.activityNextCursor);
      const seen = new Set(state.activities.map((a) => a.id));
      for (const item of res.items) {
        if (!seen.has(item.id)) state.activities.push(item);
      }
      state.activityNextCursor = res.nextCursor;
    } catch (error) {
      showToast(error?.message || t("panel.loadMoreActivityFailed"), "error");
    } finally {
      state.loadingMoreActivity = false;
      renderActivityPanel($("panel-activity"), state, handlers);
    }
  },

  onRefreshAll() {
    refreshAll(true);
  },

  onNoteDraftChange(text) {
    state.noteDraft = text;
  },

  onNoteModeChange(mode) {
    state.noteMode = mode === "steer" ? "steer" : "note";
    renderApprovalsPanel($("panel-approvals"), state, handlers);
  },

  onNoteCidChange(cid) {
    state.noteCid = cid || "*";
  },

  async onEnqueueNote() {
    const text = (state.noteDraft ?? "").trim();
    if (!text || state.noteSubmitting) return;
    state.noteSubmitting = true;
    renderApprovalsPanel($("panel-approvals"), state, handlers);
    try {
      await enqueueNote(text, state.noteMode, state.noteCid || "*", { scope: "global" });
      state.noteDraft = "";
      showToast(state.noteMode === "steer" ? t("panel.noteSteerSent") : t("panel.noteQueued"));
      await refreshAll(false, true);
    } catch (error) {
      showToast(error?.message || t("panel.noteSendFailed"), "error");
    } finally {
      state.noteSubmitting = false;
      renderAll();
    }
  },

  async onCancelNote(noteId) {
    if (!noteId || state.cancellingNoteIds.has(noteId)) return;
    state.cancellingNoteIds.add(noteId);
    renderApprovalsPanel($("panel-approvals"), state, handlers);
    try {
      const res = await cancelNote(noteId);
      if (res?.note) {
        showToast(t("panel.noteCancelled"));
      } else {
        showToast(t("panel.noteAlreadyDelivered"));
      }
      await refreshAll(false, true);
    } catch (error) {
      showToast(error?.message || t("panel.noteCancelFailed"), "error");
    } finally {
      state.cancellingNoteIds.delete(noteId);
      renderAll();
    }
  },

  onRequestRemoveProject(projectId) {
    state.removingProjectConfirmId = projectId || null;
    renderOverviewPanel($("panel-overview"), state, handlers);
  },

  onCancelRemoveProject() {
    state.removingProjectConfirmId = null;
    renderOverviewPanel($("panel-overview"), state, handlers);
  },

  async onConfirmRemoveProject(projectId) {
    const targetId = String(projectId ?? "").trim();
    if (!targetId || state.removingProjectId) return;
    state.removingProjectId = targetId;
    renderOverviewPanel($("panel-overview"), state, handlers);
    try {
      const res = await removeWorkspace(targetId);
      state.removingProjectConfirmId = null;
      state.removingProjectId = null;
      if (state.selectedProjectId === targetId) {
        state.selectedProjectId = typeof res?.defaultProjectId === "string" ? res.defaultProjectId : "";
      }
      await refreshAll(true);
      showToast(t("panel.workspaceRemoved", { id: targetId }));
    } catch (error) {
      state.removingProjectId = null;
      renderOverviewPanel($("panel-overview"), state, handlers);
      showToast(error?.message || t("panel.workspaceRemoveFailed"), "error");
    }
  },
};

function focusCheckedRadio(key) {
  const labelMap = {
    read: t("perm.readName"),
    write: t("perm.writeName"),
    command: t("perm.cmdName"),
    delete: t("perm.deleteName"),
    push: t("perm.pushName"),
    power: t("perm.powerName"),
  };
  const aria = t("tri.aria", { label: labelMap[key] ?? key });
  const group = document.querySelector(`[role="radiogroup"][aria-label="${CSS.escape(aria)}"]`);
  const checked = group?.querySelector('[role="radio"][aria-checked="true"]');
  checked?.focus();
}

function syncDesktopFormFromInfo(info, force = false) {
  if (!info?.prefs) return;
  if (state.desktopFormInitialized && state.desktopFormDirty && !force) return;
  state.desktopForm = {
    mode: info.prefs.mode === "serve" ? "serve" : "tunnel",
    authMode: info.prefs.authMode === "secret-url" ? "secret-url" : "oauth",
    origin: info.prefs.origin || "",
    tunnelToken: info.prefs.tunnelToken || "",
    tunnelProvider: ["tailscale", "relay"].includes(info.prefs.tunnelProvider) ? info.prefs.tunnelProvider : "cloudflare",
    relayUrl: info.prefs.relayUrl || "",
    relayToken: info.prefs.relayToken || "",
    port: info.prefs.port ? String(info.prefs.port) : "",
  };
  state.desktopFormInitialized = true;
  state.desktopFormDirty = false;
  const originEl = $("desktop-origin-input");
  const tokenEl = $("desktop-token-input");
  const relayUrlEl = $("desktop-relay-url");
  const relayTokenEl = $("desktop-relay-token");
  const portEl = $("desktop-port-input");
  if (originEl && document.activeElement !== originEl) originEl.value = state.desktopForm.origin;
  if (tokenEl && document.activeElement !== tokenEl) tokenEl.value = state.desktopForm.tunnelToken;
  if (relayUrlEl && document.activeElement !== relayUrlEl) relayUrlEl.value = state.desktopForm.relayUrl;
  if (relayTokenEl && document.activeElement !== relayTokenEl) relayTokenEl.value = state.desktopForm.relayToken;
  if (portEl && document.activeElement !== portEl) portEl.value = state.desktopForm.port;
}

function readDesktopFormConfig() {
  const origin = ($("desktop-origin-input")?.value ?? state.desktopForm.origin ?? "").trim();
  const tunnelToken = ($("desktop-token-input")?.value ?? state.desktopForm.tunnelToken ?? "").trim();
  const relayUrl = ($("desktop-relay-url")?.value ?? state.desktopForm.relayUrl ?? "").trim();
  const relayToken = ($("desktop-relay-token")?.value ?? state.desktopForm.relayToken ?? "").trim();
  const portText = ($("desktop-port-input")?.value ?? state.desktopForm.port ?? "").trim();
  const portNum = portText ? Number.parseInt(portText, 10) : null;
  return {
    mode: state.desktopForm.mode,
    tunnelProvider: state.desktopForm.tunnelProvider,
    authMode: state.desktopForm.authMode,
    origin,
    tunnelToken,
    relayUrl,
    relayToken,
    port: Number.isFinite(portNum) ? portNum : null,
  };
}

function hasBrowserConnectionSettings() {
  return Boolean(
    !IS_DESKTOP &&
    state.dashboard?.capabilities?.connectionSettings &&
    !state.dashboard?.capabilities?.desktopDrawer
  );
}

function syncDesktopFormFromConnectionPrefs(prefs, force = false) {
  if (!prefs) return;
  if (state.desktopFormInitialized && state.desktopFormDirty && !force) return;
  state.desktopForm = {
    mode: prefs.mode === "serve" ? "serve" : "tunnel",
    authMode: prefs.authMode === "secret-url" ? "secret-url" : "oauth",
    origin: prefs.origin || "",
    tunnelToken: "",
    tunnelProvider: ["tailscale", "relay"].includes(prefs.tunnelProvider) ? prefs.tunnelProvider : "cloudflare",
    relayUrl: prefs.relayUrl || "https://relay.gemini-bridge.bar",
    relayToken: "",
    port: prefs.port ? String(prefs.port) : "",
  };
  state.desktopFormInitialized = true;
  state.desktopFormDirty = false;
  const originEl = $("desktop-origin-input");
  const tokenEl = $("desktop-token-input");
  const relayUrlEl = $("desktop-relay-url");
  const relayTokenEl = $("desktop-relay-token");
  const portEl = $("desktop-port-input");
  if (originEl && document.activeElement !== originEl) originEl.value = state.desktopForm.origin;
  if (tokenEl && document.activeElement !== tokenEl) {
    tokenEl.value = "";
    tokenEl.placeholder = prefs.hasTunnelToken ? t("overlay.connTokenSaved") : t("desktop.tokenPlaceholder");
  }
  if (relayUrlEl && document.activeElement !== relayUrlEl) relayUrlEl.value = state.desktopForm.relayUrl;
  if (relayTokenEl && document.activeElement !== relayTokenEl) {
    relayTokenEl.value = "";
    relayTokenEl.placeholder = prefs.hasRelayToken ? t("overlay.connRelayTokenSaved") : t("overlay.connRelayTokenEmpty");
  }
  if (portEl && document.activeElement !== portEl) portEl.value = state.desktopForm.port;
}

function renderDesktopBar() {
  const bar = $("desktop-bar");
  const pinBtn = $("pin-toggle");
  const tunnelWarnEl = $("desktop-tunnel-warning");
  if (!bar) return;
  const browserConnMode = hasBrowserConnectionSettings();
  if (!IS_DESKTOP && !browserConnMode) {
    bar.hidden = true;
    if (pinBtn) pinBtn.hidden = true;
    if (tunnelWarnEl) {
      tunnelWarnEl.hidden = true;
      tunnelWarnEl.textContent = "";
    }
    return;
  }
  bar.hidden = false;
  if (browserConnMode) {
    syncDesktopFormFromConnectionPrefs(state.dashboard?.connectionPrefs, false);
  }
  if (pinBtn) {
    pinBtn.hidden = !IS_DESKTOP;
    if (IS_DESKTOP) {
      pinBtn.setAttribute("aria-pressed", String(Boolean(state.alwaysOnTop)));
      pinBtn.title = state.alwaysOnTop ? t("desktop.pinOnTitle") : t("desktop.pinOffTitle");
    }
  }
  const followLabel = $("desktop-follow")?.closest?.("label");
  if (followLabel) followLabel.hidden = !IS_DESKTOP;
  const closeWinBtn = $("desktop-close");
  if (closeWinBtn) closeWinBtn.hidden = !IS_DESKTOP;
  const addFolderBtn = $("desktop-add-folder");
  if (addFolderBtn) addFolderBtn.hidden = !IS_DESKTOP;
  const info = IS_DESKTOP
    ? state.desktopInfo
    : {
        canControlService: true,
        lifecycle: state.dashboard?.service?.state === "ready" ? "running" : "stopped",
        mode: state.dashboard?.connectionPrefs?.mode || state.desktopForm.mode,
        authMode: state.dashboard?.connectionPrefs?.authMode || state.desktopForm.authMode,
        mcpEndpoint: state.dashboard?.service?.origin
          ? state.dashboard.service.origin.replace(/\/$/, "") + "/mcp"
          : "",
      };
  const diagnostics = $("desktop-diagnostics");
  if (diagnostics) {
    diagnostics.hidden = !Array.isArray(info?.diagnostics);
    const lines = info?.diagnostics || [];
    const trace = $("desktop-trace");
    const content = lines.join("\n") || t(info?.lifecycle === "running" ? "desktop.traceEmpty" : "desktop.serviceNotRunning");
    if (trace.textContent !== content) trace.textContent = content;
    $("desktop-copy-trace").disabled = !lines.length;
  }
  const controlsEl = $("desktop-service-controls");
  const lifecycleEl = $("desktop-lifecycle-badge");
  const startBtn = $("desktop-service-start");
  const stopSvcBtn = $("desktop-service-stop");
  const compatCheck = $("desktop-compat-auth");
  const rotateBtn = $("desktop-rotate-secret");
  const compatNote = $("desktop-compat-note");
  const modeTunnelBtn = $("desktop-mode-tunnel");
  const modeServeBtn = $("desktop-mode-serve");
  const endpointEl = $("desktop-endpoint");
  const copyBtn = $("desktop-copy-endpoint");
  const pairForm = $("desktop-pair-form");
  const hintEl = $("desktop-pair-hint");
  const stopBtn = $("desktop-stop-call");
  const skillBtn = $("desktop-open-skill");
  const bodyEl = $("desktop-bar-body");
  const toggleBtn = $("desktop-bar-toggle");
  const toggleLabelEl = $("desktop-bar-toggle-label");
  const summaryEl = $("desktop-collapse-summary");
  const pendingBadgeEl = $("desktop-collapse-pending");
  const quickCopyBtn = $("desktop-quick-copy");

  const lifecycle = info?.lifecycle || (state.dashboard?.service?.state === "ready" ? "running" : "stopped");
  const activeAuth = info?.authMode || state.desktopForm.authMode || "oauth";
  const isRunningOrStarting = lifecycle === "running" || lifecycle === "starting";
  const isCompatSelected = info?.canControlService
    ? state.desktopForm.authMode === "secret-url"
    : activeAuth === "secret-url";

  const collapsed = Boolean(state.desktopBarCollapsed);
  bar.dataset.collapsed = String(collapsed);
  if (bodyEl) {
    bodyEl.hidden = collapsed;
  }
  if (toggleBtn) {
    toggleBtn.setAttribute("aria-expanded", String(!collapsed));
    toggleBtn.title = collapsed ? t("desktop.collapseTitleExpand") : t("desktop.collapseTitle");
  }
  if (toggleLabelEl) {
    toggleLabelEl.textContent = collapsed ? t("desktop.expand") : t("desktop.collapse");
  }

  if (controlsEl) {
    controlsEl.hidden = !info?.canControlService;
  }
  if (modeTunnelBtn && modeServeBtn) {
    modeTunnelBtn.setAttribute("aria-checked", String(state.desktopForm.mode === "tunnel"));
    modeServeBtn.setAttribute("aria-checked", String(state.desktopForm.mode === "serve"));
  }
  const provider = $("desktop-provider");
  if (provider) {
    const tunnel = state.desktopForm.mode === "tunnel";
    const funnel = tunnel && state.desktopForm.tunnelProvider === "tailscale";
    const relay = tunnel && state.desktopForm.tunnelProvider === "relay";
    provider.value = state.desktopForm.tunnelProvider;
    provider.disabled = state.desktopServiceBusy;
    $("desktop-provider-row").hidden = !tunnel;
    const relayRow = $("desktop-relay-row");
    if (relayRow) relayRow.hidden = !relay;
    $("desktop-tailscale-note").hidden = !funnel;
    $("desktop-origin-input").hidden = funnel || relay;
    $("desktop-token-input").hidden = !tunnel || funnel || relay;
    const action = $("desktop-tailscale-open");
    action.hidden = !funnel || !info?.tailscaleAction;
    action.textContent = t(info?.tailscaleAction === "install" ? "desktop.funnelInstall" : "desktop.funnelAuthorize");
  }
  if (compatCheck) {
    compatCheck.checked = state.desktopForm.authMode === "secret-url";
  }
  if (rotateBtn) {
    rotateBtn.hidden = !IS_DESKTOP || (!isCompatSelected && activeAuth !== "secret-url");
    rotateBtn.disabled = state.desktopServiceBusy;
  }
  if (compatNote) {
    compatNote.hidden = !isCompatSelected;
    if (isCompatSelected) {
      compatNote.textContent =
        isRunningOrStarting && activeAuth !== "secret-url"
          ? t("desktop.compatPendingRestart")
          : t("desktop.compatNote");
    }
  }
  const modeTag = info?.mode ? " · " + info.mode : "";
  const lifecycleKey = `desktop.lifecycle.${lifecycle}`;
  const lifecycleLabel = t(lifecycleKey) !== lifecycleKey ? t(lifecycleKey) : lifecycle;
  const lifecycleText = (lifecycle === "running" && typeof info?.connected === "boolean"
    ? t(info.connected ? "desktop.connected" : "desktop.waiting") : lifecycleLabel) + (isRunningOrStarting ? modeTag : "");
  if (lifecycleEl) {
    lifecycleEl.dataset.state = lifecycle;
    lifecycleEl.textContent = lifecycleText;
  }
  if (summaryEl) {
    summaryEl.dataset.state = lifecycle;
    summaryEl.textContent = lifecycleText;
  }
  if (startBtn && stopSvcBtn) {
    startBtn.disabled = state.desktopServiceBusy || lifecycle === "starting" || lifecycle === "stopping";
    stopSvcBtn.disabled = state.desktopServiceBusy || lifecycle === "stopping";
    if (!IS_DESKTOP) {
      startBtn.textContent = state.desktopFormDirty ? t("overlay.connApplyBtn") : t("overlay.connSaveBtn");
      stopSvcBtn.hidden = true;
    } else if (lifecycle === "running") {
      startBtn.textContent = state.desktopFormDirty ? t("desktop.applyAndRestart") : t("desktop.restart");
      stopSvcBtn.hidden = false;
    } else if (lifecycle === "starting") {
      startBtn.textContent = t("desktop.starting");
      stopSvcBtn.hidden = false;
    } else {
      startBtn.textContent = t("desktop.startMode", { mode: state.desktopForm.mode });
      stopSvcBtn.hidden = true;
    }
  }

  const localOnly = info?.mode === "tunnel" && lifecycle === "running" && !info.mcpEndpoint;
  const endpoint = localOnly ? "" : info?.mcpEndpoint || (state.dashboard?.service?.origin ? state.dashboard.service.origin + (info?.mcpPath || "/mcp") : "");
  if (endpointEl && copyBtn) {
    if (localOnly) {
      endpointEl.textContent = t("desktop.localOnly");
      endpointEl.title = "";
      copyBtn.disabled = true;
    } else if (endpoint && lifecycle === "running") {
      endpointEl.textContent = endpoint;
      endpointEl.title = endpoint;
      copyBtn.disabled = false;
    } else if (info?.startupError && lifecycle === "error") {
      endpointEl.textContent = t("desktop.startFailedPrefix", { error: info.startupError });
      endpointEl.title = info.startupError;
      copyBtn.disabled = true;
    } else if (lifecycle === "starting") {
      endpointEl.textContent = state.desktopForm.mode === "tunnel" ? t("desktop.startingTunnel") : t("desktop.startingLocal");
      endpointEl.title = "";
      copyBtn.disabled = true;
    } else if (endpoint) {
      endpointEl.textContent = endpoint;
      endpointEl.title = endpoint;
      copyBtn.disabled = false;
    } else {
      endpointEl.textContent = t("desktop.stoppedSelectMode");
      endpointEl.title = "";
      copyBtn.disabled = true;
    }
  }
  const hasValidEndpoint = Boolean(
    endpoint && endpoint.startsWith("http") && lifecycle !== "starting" && lifecycle !== "error"
  );
  if (quickCopyBtn) {
    quickCopyBtn.hidden = !collapsed || !hasValidEndpoint;
  }
  if (pairForm) {
    pairForm.hidden = !IS_DESKTOP || isCompatSelected;
  }
  const pendingLinks = !isCompatSelected && activeAuth === "oauth" ? Number(info?.pendingLinks ?? 0) : 0;
  if (pendingBadgeEl) {
    pendingBadgeEl.hidden = pendingLinks <= 0;
    pendingBadgeEl.textContent = t("desktop.pendingPairBadge", { count: pendingLinks });
  }
  if (hintEl) {
    if (pendingLinks > 0) {
      hintEl.hidden = false;
      hintEl.textContent = t("desktop.pendingPairHint", { count: pendingLinks });
    } else {
      hintEl.hidden = true;
      hintEl.textContent = "";
    }
  }
  if (tunnelWarnEl) {
    const tunnelWarning = String(info?.tunnelWarning ?? "").trim();
    if (tunnelWarning) {
      tunnelWarnEl.textContent = tunnelWarning;
      tunnelWarnEl.hidden = false;
    } else {
      tunnelWarnEl.textContent = "";
      tunnelWarnEl.hidden = true;
    }
  }
  if (skillBtn) {
    skillBtn.hidden = !info?.skillDir;
  }
  if (stopBtn) renderDesktopStopButton(stopBtn, state.dashboard?.activeCalls ?? []);
  if (bar.closest(".service-card")) renderConnectionOverview(info, lifecycle, lifecycleLabel);
}

const WHATS_NEW_VERSION = "0.3.0";
const WHATS_NEW_KEY = "gb.whatsNewSeen";

function renderWhatsNewBanner(info) {
  const box = $("desktop-whats-new");
  if (!box) return;
  if (!IS_DESKTOP || !info) {
    box.hidden = true;
    return;
  }
  let seen = "";
  try {
    seen = localStorage.getItem(WHATS_NEW_KEY) || "";
  } catch {}
  if (seen === WHATS_NEW_VERSION) {
    box.hidden = true;
    return;
  }
  const showRelay = info?.prefs?.tunnelProvider !== "relay";
  const showIsland = info?.islandEnabled === false;
  if (!showRelay && !showIsland) {
    box.hidden = true;
    return;
  }
  const lines = [];
  if (showRelay) lines.push(t("desktop.whatsNewRelay"));
  if (showIsland) lines.push(t("desktop.whatsNewIsland"));
  const body = $("desktop-whats-new-body");
  if (body) {
    body.replaceChildren();
    lines.forEach((line, idx) => {
      if (idx > 0) body.append(document.createElement("br"));
      body.append(document.createTextNode(line));
    });
  }
  const relayBtn = $("desktop-whats-new-relay");
  if (relayBtn) relayBtn.hidden = !showRelay;
  box.hidden = false;
}

function renderConnectionOverview(info, lifecycle, label) {
  renderWhatsNewBanner(info);
  const settings = $("connection-settings");
  const editing = settings.getAttribute("aria-expanded") === "true";
  const overview = $("connection-overview");
  const summary = $("desktop-collapse-summary");
  const next = $("connection-next");
  const pair = $("connection-pair");
  const running = lifecycle === "running";
  const ready = running && Boolean(info.mcpEndpoint);
  const canPair = ready && info.authMode === "oauth";
  const pending = canPair && info.pendingLinks > 0;
  const provider =
    info?.prefs?.tunnelProvider === "tailscale"
      ? "Tailscale Funnel"
      : info?.prefs?.tunnelProvider === "relay"
        ? t("desktop.relayProvider")
        : "Cloudflare";
  const warning = info?.tunnelWarning || info?.startupError || "";
  const connected = ready && info.connected;
  const action = info?.tailscaleAction;
  settings.textContent = t(editing ? "desktop.back" : "desktop.settings");
  overview.hidden = editing;
  $("desktop-bar-body").hidden = !editing;
  $("desktop-endpoint").parentElement.hidden = !ready;
  $("desktop-tunnel-warning").hidden = !editing || !warning || Boolean(action);
  $("desktop-tailscale-note").hidden = state.desktopForm.mode !== "tunnel" ||
    state.desktopForm.tunnelProvider !== "tailscale" || (!state.desktopFormDirty && !action && running);
  summary.textContent = editing ? t("desktop.settingsTitle") : info?.mode === "serve" ? "Gemini Bridge" : provider;
  summary.dataset.state = lifecycle === "error" ? "error" : connected ? "connected" : running ? "waiting" : lifecycle;

  let title = label;
  let detail = warning;
  let target = "";
  let button = "";
  if (pending) {
    title = t("desktop.pairRequest", { count: info.pendingLinks });
    detail = t("desktop.codeHelp");
  } else if (running && info.suggestTailscale && !ready) {
    title = t("desktop.cfUnavailable");
    detail = warning;
    target = "switch-provider";
    button = t("desktop.tryFunnel");
  } else if (ready) {
    title = t(connected ? "desktop.connected" : "desktop.geminiWaiting");
    detail = warning || (connected ? new URL(info.mcpEndpoint).host : t("desktop.urlHelp"));
    target = "desktop-copy-endpoint";
    button = t("desktop.quickCopyTitle");
  } else if (running && action) {
    title = t(action === "install" ? "desktop.installFirst" : "desktop.authorizeFirst");
    detail = action === "install" ? t("desktop.loginHelp") : warning;
    target = "desktop-tailscale-open";
    button = $(target).textContent;
  } else if (running) {
    title = t("desktop.waitTunnel");
  } else if (info?.canControlService && ["stopped", "error"].includes(lifecycle)) {
    target = "desktop-service-start";
    button = t("desktop.start");
  }
  const heading = $("connection-heading");
  const description = $("connection-description");
  if (heading.textContent !== title) heading.textContent = title;
  if (description.textContent !== detail) description.textContent = detail;
  next.hidden = !target;
  next.disabled = state.desktopServiceBusy;
  next.dataset.target = target;
  next.textContent = ready && next.dataset.copied ? t("desktop.copiedUrl") : button;
  pair.hidden = !canPair || pending;
  if (!canPair) pair.setAttribute("aria-expanded", "false");
  $("desktop-pair-form").hidden = !pending && (!canPair || pair.getAttribute("aria-expanded") !== "true");
}

function renderAll() {
  const activeEl = document.activeElement;
  const keepNoteFocus = activeEl?.dataset?.noteInput === "1";
  const selStart = keepNoteFocus ? activeEl.selectionStart : null;
  const selEnd = keepNoteFocus ? activeEl.selectionEnd : null;

  updateHeaderAndBanners();
  renderDesktopBar();
  renderApprovalsPanel($("panel-approvals"), state, handlers);
  renderPermissionsPanel($("panel-permissions"), state, handlers);
  renderOverviewPanel($("panel-overview"), state, handlers);
  renderActivityPanel($("panel-activity"), state, handlers);

  if (keepNoteFocus) {
    const nextInput = document.querySelector('[data-note-input="1"]');
    if (nextInput && !nextInput.disabled) {
      nextInput.focus();
      if (selStart !== null && selEnd !== null) {
        try {
          nextInput.setSelectionRange(selStart, selEnd);
        } catch {}
      }
    }
  }
}

async function refreshAll(resetDraft = false, silent = false) {
  if (state.loading) {
    queuedRefresh = {
      resetDraft: Boolean(queuedRefresh?.resetDraft || resetDraft),
      silent: queuedRefresh ? Boolean(queuedRefresh.silent && silent) : Boolean(silent),
    };
    if (!queuedRefreshPromise) {
      queuedRefreshPromise = new Promise((resolve) => {
        queuedRefreshResolve = resolve;
      });
    }
    return queuedRefreshPromise;
  }
  const seq = ++refreshSeq;
  state.loading = true;
  if (!silent) {
    $("refresh-btn").disabled = true;
    $("service-pill").dataset.state = "loading";
    $("service-label").textContent = t("topbar.refreshing");
  }

  try {
    const [dash, deskInfo] = await Promise.all([
      getDashboard(),
      IS_DESKTOP ? getDesktopInfo().catch(() => null) : Promise.resolve(null),
    ]);
    if (seq !== refreshSeq) return;
    if (deskInfo) {
      state.desktopInfo = deskInfo;
      if (typeof deskInfo.alwaysOnTop === "boolean") state.alwaysOnTop = deskInfo.alwaysOnTop;
      syncDesktopFormFromInfo(deskInfo, false);
    }
    if (dash?.uiLanguage) {
      syncLangFromDashboard(dash.uiLanguage);
    }
    state.dashboard = dash;
    if (dash.driveRootsAllowed || dash.driveRootsLocked) state.driveRootsConfirm = false;
    state.transportError = null;
    state.transportCode = null;

    const [appRes, actRes] = await Promise.all([
      listApprovals().catch((err) => ({ items: null, error: err })),
      listActivity(null).catch((err) => ({ items: null, nextCursor: null, error: err })),
    ]);
    if (seq !== refreshSeq) return;

    if (Array.isArray(appRes.items)) {
      state.approvals = appRes.items;
    }
    state.approvalsUnsupported = Boolean(appRes.unsupported);
    state.approvalsError =
      appRes.error && dash.enforcement === "active"
        ? appRes.error.message || t("panel.fetchApprovalsFailed")
        : null;
    if (Array.isArray(actRes.items)) {
      const freshActivities = actRes.items;
      if (silent && state.activities.length > freshActivities.length && state.activeTab === "activity") {
        const seen = new Set(freshActivities.map((a) => a.id));
        state.activities = [...freshActivities, ...state.activities.filter((a) => !seen.has(a.id))];
      } else {
        state.activities = freshActivities;
        state.activityNextCursor = actRes.nextCursor ?? null;
      }
    }
    state.activityUnsupported = Boolean(actRes.unsupported);
    state.activityError =
      actRes.error && dash.enforcement === "active"
        ? actRes.error.message || t("panel.fetchActivityFailed")
        : null;

    syncPolicySelection(resetDraft);
    ensureRunningPoll();
  } catch (error) {
    if (seq !== refreshSeq) return;
    state.transportError = error?.message || t("panel.transportError");
    state.transportCode = error?.code || "transport";
    state.dashboard = null;
    state.approvals = [];
    state.activities = [];
    state.activityNextCursor = null;
  } finally {
    if (seq === refreshSeq) {
      state.loading = false;
      if (!silent) $("refresh-btn").disabled = false;
      renderAll();
      if (queuedRefresh) {
        const next = queuedRefresh;
        const resolve = queuedRefreshResolve;
        queuedRefresh = null;
        queuedRefreshPromise = null;
        queuedRefreshResolve = null;
        await refreshAll(next.resetDraft, next.silent);
        resolve?.();
      }
    }
  }
}

function startLiveSync() {
  if (!IS_LIVE || liveSyncTimer) return;
  liveSyncTimer = setInterval(() => {
    if (
      (!IS_DESKTOP && document.hidden) ||
      state.loading ||
      state.decidingIds.size > 0 ||
      state.policySaveState === "saving"
    ) {
      return;
    }
    refreshAll(false, true);
  }, IS_DESKTOP ? 1800 : 3000);
}

async function setupPreviewBar() {
  const bar = $("preview-bar");
  if (IS_LIVE) {
    bar.hidden = true;
    return;
  }
  const scenarios = await getPreviewScenarios();
  const select = $("scenario-select");
  const current = getPreviewScenario();
  for (const sc of scenarios) {
    const opt = document.createElement("option");
    opt.value = sc.id;
    opt.textContent = sc.label;
    if (sc.id === current) opt.selected = true;
    select.append(opt);
  }
  select.addEventListener("change", async () => {
    await setPreviewScenario(select.value);
    state.policySaveState = "idle";
    state.policySaveMessage = "";
    state.policySaveCode = null;
    state.expandedActivityIds.clear();
    if (select.value === "denied" || select.value === "expired") {
      state.approvalFilter = "all";
      setActiveTab("approvals");
    } else if (select.value === "pending" || select.value === "with_godot_plugin") {
      state.approvalFilter = "pending";
      setActiveTab("approvals");
    } else if (select.value === "not_installed" || select.value === "conflict") {
      setActiveTab("permissions");
    } else if (select.value === "empty" || select.value === "offline" || select.value === "host_missing") {
      setActiveTab("overview");
    }
    await refreshAll(true);
  });
  bar.hidden = false;
}

function setupServiceControls(refreshService = refreshAll) {
  try {
    state.desktopBarCollapsed = localStorage.getItem("gemini_bridge_desktop_bar_collapsed") === "1";
  } catch {}

  const toggleDesktopBar = () => {
    state.desktopBarCollapsed = !state.desktopBarCollapsed;
    try {
      localStorage.setItem("gemini_bridge_desktop_bar_collapsed", state.desktopBarCollapsed ? "1" : "0");
    } catch {}
    renderDesktopBar();
  };
  $("desktop-bar-toggle")?.addEventListener("click", toggleDesktopBar);
  $("desktop-bar-toggle-label")?.addEventListener("click", toggleDesktopBar);

  let pinBusy = false;
  $("pin-toggle")?.addEventListener("click", async () => {
    if (pinBusy) return;
    pinBusy = true;
    const next = !state.alwaysOnTop;
    try {
      const res = await setAlwaysOnTop(next);
      if (res?.ok !== false) {
        state.alwaysOnTop = Boolean(res?.alwaysOnTop ?? next);
        renderDesktopBar();
        showToast(state.alwaysOnTop ? t("desktop.pinEnabled") : t("desktop.pinDisabled"));
      } else {
        state.alwaysOnTop = Boolean(res?.alwaysOnTop ?? state.alwaysOnTop);
        renderDesktopBar();
        showToast(res?.error || t("desktop.pinFailed"), "error");
      }
    } catch (err) {
      showToast(err?.message || t("desktop.pinFailed"), "error");
    } finally {
      pinBusy = false;
    }
  });

  const selectMode = (mode) => {
    state.desktopForm.mode = mode;
    state.desktopFormDirty = true;
    renderDesktopBar();
  };
  $("desktop-mode-tunnel")?.addEventListener("click", () => selectMode("tunnel"));
  $("desktop-mode-serve")?.addEventListener("click", () => selectMode("serve"));
  $("desktop-whats-new-dismiss")?.addEventListener("click", () => {
    try {
      localStorage.setItem(WHATS_NEW_KEY, WHATS_NEW_VERSION);
    } catch {}
    const box = $("desktop-whats-new");
    if (box) box.hidden = true;
  });
  $("desktop-whats-new-relay")?.addEventListener("click", () => {
    try {
      localStorage.setItem(WHATS_NEW_KEY, WHATS_NEW_VERSION);
    } catch {}
    const box = $("desktop-whats-new");
    if (box) box.hidden = true;
    state.desktopForm.mode = "tunnel";
    state.desktopForm.tunnelProvider = "relay";
    state.desktopFormDirty = true;
    if (typeof window.__bridgeOpen === "function") {
      window.__bridgeOpen("service:channel");
    } else {
      const settingsBtn = $("connection-settings");
      if (settingsBtn && settingsBtn.getAttribute("aria-expanded") !== "true") {
        settingsBtn.setAttribute("aria-expanded", "true");
      }
      renderDesktopBar();
    }
    $("desktop-relay-login")?.focus();
  });
  $("desktop-provider")?.addEventListener("change", event => {
    state.desktopForm.tunnelProvider = event.target.value;
    state.desktopFormDirty = true;
    renderDesktopBar();
  });
  $("desktop-relay-url")?.addEventListener("input", () => {
    state.desktopFormDirty = true;
  });
  $("desktop-relay-token")?.addEventListener("input", () => {
    state.desktopFormDirty = true;
  });
  $("desktop-relay-login")?.addEventListener("click", async () => {
    const url = ($("desktop-relay-url")?.value || "").trim();
    if (!url) {
      showToast(t("desktop.relayUrlRequired"), "error");
      $("desktop-relay-url")?.focus();
      return;
    }
    try {
      const res = await startRelayLogin(url);
      if (res && res.ok === false) throw new Error(res.error || "Failed");
      showToast(t("desktop.relayLoginOpened"), "ok");
    } catch (err) {
      showToast(err?.message || String(err), "error");
    }
  });
  $("desktop-tailscale-open")?.addEventListener("click", async () => {
    if (!await openTailscale().catch(() => false)) showToast(t("desktop.funnelOpenFailed"), "error");
  });

  $("desktop-compat-auth")?.addEventListener("change", (event) => {
    state.desktopForm.authMode = event.target.checked ? "secret-url" : "oauth";
    state.desktopFormDirty = true;
    renderDesktopBar();
  });

  for (const inputId of ["desktop-origin-input", "desktop-token-input", "desktop-port-input"]) {
    $(inputId)?.addEventListener("input", () => {
      state.desktopFormDirty = true;
      renderDesktopBar();
    });
  }

  $("desktop-service-start")?.addEventListener("click", async () => {
    if (state.desktopServiceBusy) return;
    const portText = ($("desktop-port-input")?.value ?? "").trim();
    if (portText) {
      const parsedPort = Number.parseInt(portText, 10);
      if (!Number.isFinite(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
        showToast(t("desktop.portRangeError"), "error");
        return;
      }
    }
    state.desktopServiceBusy = true;
    renderDesktopBar();
    try {
      const cfg = readDesktopFormConfig();
      if (!IS_DESKTOP) {
        const payload = {
          mode: cfg.mode,
          tunnelProvider: cfg.tunnelProvider,
          authMode: cfg.authMode,
          origin: cfg.origin,
          port: cfg.port,
          relayUrl: cfg.relayUrl || "https://relay.gemini-bridge.bar",
        };
        if (cfg.tunnelToken) payload.tunnelToken = cfg.tunnelToken;
        if (cfg.relayToken) payload.relayToken = cfg.relayToken;
        await saveConnectionPrefs(payload);
        const applied = await applyConnectionPrefs();
        state.desktopFormDirty = false;
        showToast(applied?.managedExternally ? t("overlay.connAppliedExternal") : t("overlay.connApplied"));
        await refreshDashboard(true);
        return;
      }
      const isRunning = state.desktopInfo?.lifecycle === "running" || state.desktopInfo?.lifecycle === "starting";
      const res = isRunning ? await restartDesktopService(cfg) : await startDesktopService(cfg);
      if (res?.ok) {
        state.desktopFormDirty = false;
        showToast(isRunning ? t("desktop.restartingService") : t("desktop.startingServiceMode", { mode: cfg.mode }));
        await refreshService(true);
      } else {
        showToast(res?.error || t("desktop.startServiceFailed"), "error");
      }
    } catch (err) {
      showToast(err?.message || t("desktop.startServiceFailed"), "error");
    } finally {
      state.desktopServiceBusy = false;
      renderDesktopBar();
    }
  });

  $("desktop-service-stop")?.addEventListener("click", async () => {
    if (state.desktopServiceBusy) return;
    state.desktopServiceBusy = true;
    renderDesktopBar();
    try {
      const res = await stopDesktopService();
      if (res?.ok) {
        showToast(t("desktop.serviceStopped"));
        await refreshService(true);
      } else {
        showToast(res?.error || t("desktop.stopServiceFailed"), "error");
      }
    } catch (err) {
      showToast(err?.message || t("desktop.stopServiceFailed"), "error");
    } finally {
      state.desktopServiceBusy = false;
      renderDesktopBar();
    }
  });

  $("desktop-rotate-secret")?.addEventListener("click", async () => {
    if (state.desktopServiceBusy) return;
    if (
      typeof globalThis.confirm === "function" &&
      !globalThis.confirm(t("desktop.rotateConfirm"))
    ) {
      return;
    }
    state.desktopServiceBusy = true;
    renderDesktopBar();
    try {
      const res = await rotateSecretUrl();
      if (res?.ok) {
        showToast(res.message || t("desktop.rotateDone"));
        await refreshService(true);
      } else {
        showToast(res?.error || t("desktop.rotateFailed"), "error");
      }
    } catch (err) {
      showToast(err?.message || t("desktop.rotateFailed"), "error");
    } finally {
      state.desktopServiceBusy = false;
      renderDesktopBar();
    }
  });

  let copiedTimer;
  const confirmCopy = message => {
    const next = $("connection-next");
    if (!$("connection-overview")?.hidden && next?.dataset.target === "desktop-copy-endpoint") {
      next.dataset.copied = "true";
      next.textContent = t("desktop.copiedUrl");
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        delete next.dataset.copied;
        renderDesktopBar();
      }, 2000);
    } else {
      showToast(message);
    }
  };
  const copyEndpointUrl = async () => {
    const endpoint = $("desktop-endpoint")?.textContent?.trim();
    if (!endpoint || !endpoint.startsWith("http")) return;
    const res = await copyDesktopText(endpoint);
    if (res?.ok) {
      confirmCopy(t("desktop.copiedUrlGuide"));
    } else {
      try {
        await navigator.clipboard.writeText(endpoint);
        confirmCopy(t("desktop.copiedUrl"));
      } catch {
        showToast(t("desktop.copyFailed"), "error");
      }
    }
  };
  $("desktop-copy-endpoint")?.addEventListener("click", copyEndpointUrl);
  $("desktop-copy-trace")?.addEventListener("click", async () => {
    const lines = state.desktopInfo?.diagnostics;
    if (!lines?.length) return;
    try {
      const result = await copyDesktopText(lines.join("\n"));
      if (!result?.ok) throw new Error();
      showToast(t("desktop.traceCopied"));
    } catch {
      showToast(t("desktop.copyFailed"), "error");
    }
  });
  $("desktop-quick-copy")?.addEventListener("click", (event) => {
    event.stopPropagation();
    copyEndpointUrl();
  });

  $("desktop-pair-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("desktop-pair-input");
    const raw = input?.value?.trim() ?? "";
    if (!raw) {
      showToast(t("desktop.pairEmpty"), "error");
      return;
    }
    const btn = $("desktop-pair-submit");
    if (btn) btn.disabled = true;
    try {
      const res = await approveLink(raw);
      if (res?.ok) {
        if (input) input.value = "";
        $("connection-pair")?.setAttribute("aria-expanded", "false");
        showToast(res.message || t("desktop.pairApproved"));
        await refreshService(true);
      } else {
        showToast(res?.error || t("desktop.pairInvalid"), "error");
      }
    } catch (err) {
      showToast(err?.message || t("desktop.pairFailed"), "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $("desktop-add-folder")?.addEventListener("click", async () => {
    const btn = $("desktop-add-folder");
    if (btn) btn.disabled = true;
    try {
      let res = await pickFolderAndAdd();
      if (res?.code === "drive_root_disabled" && res.path) {
        if (state.dashboard?.driveRootsLocked) {
          showToast(t("overlay.driveRootsLocked"), "error");
          return;
        }
        if (!globalThis.confirm(t("overlay.driveRootsConfirmText"))) return;
        if (!await handlers.onSetDriveRoots(true)) return;
        res = await pickFolderAndAdd(res.path);
      }
      if (res?.cancelled) return;
      if (res?.ok) {
        showToast(t("desktop.folderAdded", { target: res.projectId || res.path }));
        await refreshService(true);
        setActiveTab("permissions");
      } else {
        showToast(res?.error || t("desktop.folderAddFailed"), "error");
      }
    } catch (err) {
      showToast(err?.message || t("desktop.folderAddFailed"), "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $("desktop-open-skill")?.addEventListener("click", async () => {
    const res = await openSkillFolder();
    if (!res?.ok) {
      showToast(res?.error || t("desktop.openSkillFailed"), "error");
    }
  });

  $("desktop-stop-call")?.addEventListener("click", async () => {
    const callId = $("desktop-stop-call")?.dataset?.callId;
    if (!callId) return;
    try {
      await stopCall(callId);
      showToast(t("desktop.stopCallSent"));
      await refreshService(false);
    } catch (err) {
      showToast(err?.message || t("desktop.stopCallFailed"), "error");
    }
  });

  globalThis.__geminiBridgeDesktopFocusApprovals = () => {
    state.approvalFilter = "pending";
    setActiveTab("approvals");
    refreshService(false, true);
  };

  globalThis.__geminiBridgeDesktopSyncPin = (pinned) => {
    state.alwaysOnTop = Boolean(pinned);
    renderDesktopBar();
  };
}

// The taskbar reads only local service information. No project or approval polling.
function serviceSection() {
  const bar = $("desktop-bar");
  const settings = $("connection-settings");
  const pair = $("connection-pair");
  settings.hidden = false;
  $("desktop-bar-toggle").disabled = true;
  $("connection-overview").append($("desktop-pair-form"));
  settings.addEventListener("click", () => {
    settings.setAttribute("aria-expanded", String(settings.getAttribute("aria-expanded") !== "true"));
    renderDesktopBar();
  });
  pair.addEventListener("click", () => {
    pair.setAttribute("aria-expanded", String(pair.getAttribute("aria-expanded") !== "true"));
    renderDesktopBar();
    if (!$("desktop-pair-form").hidden) $("desktop-pair-input").focus();
  });
  $("connection-next").addEventListener("click", async event => {
    const target = event.currentTarget.dataset.target;
    if (target !== "switch-provider") {
      $(target)?.click();
      return;
    }
    if (state.desktopServiceBusy || !state.desktopInfo?.suggestTailscale) return;
    state.desktopServiceBusy = true;
    renderDesktopBar();
    try {
      const result = await restartDesktopService({ tunnelProvider: "tailscale" });
      if (!result?.ok) throw new Error(result?.error || t("desktop.startServiceFailed"));
      state.desktopFormDirty = false;
      await window.__bridgeRefresh?.();
    } catch (err) {
      showToast(err.message, "error");
    } finally {
      state.desktopServiceBusy = false;
      renderDesktopBar();
    }
  });
  bar.append($("desktop-tunnel-warning"), $("toast"));
  applyDomI18n();
  setupServiceControls(() => window.__bridgeRefresh?.());
  const section = document.createElement("section");
  section.className = "service-card";
  section.append(bar);
  document.body.append(section);
  return {
    section,
    expand(channelMode = false) {
      state.desktopBarCollapsed = false;
      settings.setAttribute("aria-expanded", channelMode ? "true" : "false");
      pair.setAttribute("aria-expanded", "false");
      renderDesktopBar();
    },
    setChannelView(channelMode) {
      state.desktopBarCollapsed = false;
      settings.setAttribute("aria-expanded", channelMode ? "true" : "false");
      renderDesktopBar();
    },
    update(info) {
      state.desktopInfo = info;
      syncDesktopFormFromInfo(info);
      renderDesktopBar();
    },
  };
}

function setupControls() {
  let savedTheme = "auto";
  try {
    const stored = localStorage.getItem("gemini_bridge_theme");
    if (THEME_CYCLE.includes(stored)) savedTheme = stored;
  } catch {}
  applyTheme(savedTheme);

  $("theme-toggle").addEventListener("click", () => {
    const idx = THEME_CYCLE.indexOf(state.theme);
    const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    applyTheme(next);
  });

  $("lang-toggle")?.addEventListener("click", async () => {
    const idx = LANG_CYCLE.indexOf(getLangPref());
    const next = LANG_CYCLE[(idx + 1) % LANG_CYCLE.length];
    setLangPref(next);
    applyDomI18n();
    renderLangButton();
    renderAll();
    const currentName = next === "auto" ? t("lang.auto") : next === "en" ? "English" : "简体中文";
    try {
      const res = await setLanguage(next);
      if (res?.uiLanguage) syncLangFromDashboard(res.uiLanguage);
      applyDomI18n();
      renderLangButton();
      renderAll();
      showToast(t("lang.saved", { current: currentName }));
    } catch (err) {
      showToast(err?.message || t("lang.saveFailed"), "error");
    }
  });

  onLangChange(() => {
    applyDomI18n();
    renderLangButton();
    renderAll();
  });
  applyDomI18n();
  renderLangButton();
  loadCachedLangPref().then(() => {
    applyDomI18n();
    renderLangButton();
  });

  $("refresh-btn").addEventListener("click", () => refreshAll(false));
  $("pending-callout").addEventListener("click", () => setActiveTab("approvals", true));

  if (IS_DESKTOP) setupServiceControls();

  for (const name of TABS) {
    const btn = $(`tab-${name}`);
    btn.addEventListener("click", () => setActiveTab(name));
    btn.addEventListener("keydown", (event) => {
      const idx = TABS.indexOf(name);
      if (event.key === "ArrowRight") {
        event.preventDefault();
        setActiveTab(TABS[(idx + 1) % TABS.length], true);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        setActiveTab(TABS[(idx - 1 + TABS.length) % TABS.length], true);
      } else if (event.key === "Home") {
        event.preventDefault();
        setActiveTab(TABS[0], true);
      } else if (event.key === "End") {
        event.preventDefault();
        setActiveTab(TABS[TABS.length - 1], true);
      }
    });
  }

  document.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const tag = event.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (event.key === "Escape" && state.driveRootsConfirm) {
      state.driveRootsConfirm = false;
      renderOverviewPanel($("panel-overview"), state, handlers);
    }
    if (event.key === "r" || event.key === "R") {
      event.preventDefault();
      refreshAll(false);
    }
  });
}

function startPanel() {
  setupControls();
  setupPreviewBar().then(() => {
    startCountdownTicker();
    startLiveSync();
    refreshAll(true);
  });
}

if (IS_DESKTOP && new URLSearchParams(location.search).get("toolbar") === "1") {
  document.documentElement.dataset.drawer = "toolbar";
  import("./desktop_drawer.js").then(({ mountToolbar }) => mountToolbar());
} else if (IS_DESKTOP && new URLSearchParams(location.search).get("drawer") === "1") {
  import("./desktop_drawer.js").then(({ mountDrawer }) => mountDrawer(serviceSection()));
} else {
  startPanel();
}
