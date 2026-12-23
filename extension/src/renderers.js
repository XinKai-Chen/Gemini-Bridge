// 纯 DOM 安全渲染函数（全部使用 textContent / createElement，杜绝 diff 与日志注入风险）
// 通用核心版本：零硬编码插件条目，按后端 dashboard.plugins 动态渲染可选插件权限分组。

import { getLang, t } from "./i18n.js";

export function describePolicySummary(rawPolicy, project, installedPlugins = []) {
  let policy = rawPolicy;
  if (typeof policy === "string" && policy) {
    try {
      policy = JSON.parse(policy);
    } catch {
      policy = null;
    }
  }
  if (!policy || typeof policy !== "object") {
    return { mode: "custom", label: t("policy.custom"), barLabel: t("policy.custom"), detail: "", elevated: false, autoAllows: [] };
  }

  const taskNames = project?.tasks ?? [];
  const pluginsList = Array.isArray(installedPlugins) ? installedPlugins : [];
  const pluginKeys = pluginsList.map((pl) => pl?.permissionKey).filter(Boolean);
  const pluginLabels = new Map(
    pluginsList.filter((pl) => pl?.permissionKey).map((pl) => [pl.permissionKey, pl.name || pl.label || pl.permissionKey])
  );

  const taskVal = (t) => policy.tasks?.[t] ?? "deny";
  const pluginVal = (k) => policy.plugins?.[k] ?? "deny";
  const hasCommand = Object.prototype.hasOwnProperty.call(policy, "command");
  const cmdVal = hasCommand ? policy.command : null;
  const cmdPrefixes =
    hasCommand && Array.isArray(policy.commandAllowPrefixes)
      ? policy.commandAllowPrefixes.filter((p) => typeof p === "string" && p.trim())
      : [];

  const allTasksAllow = taskNames.every((t) => taskVal(t) === "allow");
  const allPluginsAllow = pluginKeys.every((k) => pluginVal(k) === "allow");

  if (
    policy.read === "allow" &&
    policy.write === "allow" &&
    policy.delete === "allow" &&
    policy.push === "allow" &&
    policy.power === "allow" &&
    (!hasCommand || cmdVal === "allow") &&
    allTasksAllow &&
    allPluginsAllow
  ) {
    return {
      mode: "auto",
      label: t("policy.fullAuto"),
      barLabel: t("policy.fullAuto"),
      detail: t("policy.fullAutoDetail"),
      elevated: true,
      autoAllows: [t("policy.fullAutoItem")],
    };
  }

  // 严格审批预设：读取允许、写入询问，且所有高危项、命令行、任务与已装插件均未设为自动放行
  const noExtraAllows =
    policy.delete !== "allow" &&
    policy.push !== "allow" &&
    policy.power !== "allow" &&
    (!hasCommand || (cmdVal !== "allow" && cmdPrefixes.length === 0)) &&
    taskNames.every((tName) => taskVal(tName) !== "allow") &&
    pluginKeys.every((k) => pluginVal(k) !== "allow");

  if (policy.read === "allow" && policy.write === "ask" && noExtraAllows) {
    return {
      mode: "approve",
      label: t("policy.approve"),
      barLabel: t("policy.approve"),
      detail: t("policy.approveDetail"),
      elevated: false,
      autoAllows: [],
    };
  }

  const autoAllows = [];
  let hasHighRiskAllow = false;
  if (policy.write === "allow") autoAllows.push(t("policy.item.write"));
  if (hasCommand && cmdVal === "allow") {
    autoAllows.push(t("policy.item.command"));
    hasHighRiskAllow = true;
  } else if (hasCommand && cmdVal === "ask" && cmdPrefixes.length > 0) {
    autoAllows.push(
      cmdPrefixes.length === 1
        ? t("policy.item.cmdOne", { prefix: cmdPrefixes[0] })
        : t("policy.item.cmdMany", { prefix: cmdPrefixes[0], count: cmdPrefixes.length })
    );
  }
  if (policy.delete === "allow") {
    autoAllows.push(t("policy.item.delete"));
    hasHighRiskAllow = true;
  }
  if (policy.push === "allow") {
    autoAllows.push(t("policy.item.push"));
    hasHighRiskAllow = true;
  }
  if (policy.power === "allow") {
    autoAllows.push(t("policy.item.power"));
    hasHighRiskAllow = true;
  }
  for (const tName of taskNames) {
    if (taskVal(tName) === "allow") autoAllows.push(t("policy.item.task", { name: tName }));
  }
  for (const k of pluginKeys) {
    if (pluginVal(k) === "allow") autoAllows.push(pluginLabels.get(k) || k);
  }

  const sep = t("policy.sep");
  let shortHint = "";
  let detail = "";
  let fullLabel = "";
  if (autoAllows.length > 0) {
    const head = autoAllows.slice(0, 2).join(sep);
    const suffix = autoAllows.length > 2 ? t("policy.customAutoMore", { count: autoAllows.length }) : "";
    fullLabel = t("policy.customAutoLabel", { items: `${head}${suffix}` });
    detail = t("policy.customAutoDetail", { items: autoAllows.join(sep) });
  } else if (policy.read === "ask") {
    shortHint = t("policy.readAsk");
    detail = t("policy.readAskDetail");
  } else if (policy.read === "deny" && policy.write === "deny") {
    shortHint = t("policy.allDenied");
    detail = t("policy.allDeniedDetail");
  } else if (policy.read === "deny") {
    shortHint = t("policy.readDenied");
    detail = t("policy.readDeniedDetail");
  } else if (policy.write === "deny") {
    shortHint = t("policy.readOnly");
    detail = t("policy.readOnlyDetail");
  }

  if (!fullLabel) {
    fullLabel = shortHint ? t("policy.customWithHint", { hint: shortHint }) : t("policy.custom");
  }
  return {
    mode: "custom",
    label: fullLabel,
    barLabel: fullLabel,
    detail,
    elevated: hasHighRiskAllow,
    autoAllows,
  };
}

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = String(v);
    else if (k.startsWith("data-")) node.setAttribute(k, String(v));
    else if (k === "disabled" || k === "hidden" || k === "open") node[k] = Boolean(v);
    else node.setAttribute(k, String(v));
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

// 通用核心动作中文映射（可选插件的动作可通过后端 actionLabel 字段直接提供可读标题）
const CORE_ACTION_LABELS = {
  read: "读取文件",
  write: "修改文件",
  delete: "删除文件",
  push: "Git 推送",
  power: "电源控制",
  command: "运行命令行",
  "policy.save": "保存权限配置",

  file_access_scope: "查看项目工作区概览",
  list_directory: "浏览目录",
  read_file: "读取文件",
  read_image: "查看项目图片",
  read_video: "查看项目视频",
  read_lines: "按行读取代码",
  read_project_files: "批量读取项目文件",
  search_files: "搜索文件与代码",
  write_file: "写入文件",
  write_project_files: "批量写入项目文件",
  apply_patch: "局部修改文件（补丁）",
  patch_project_files: "批量修改项目文件（补丁）",
  create_directory: "新建目录",
  move_file: "移动 / 重命名文件",
  delete_file: "删除文件（移入回收站）",
  create_upload_url: "创建上传链接",
  create_download_url: "创建下载链接",
  create_download_urls: "批量创建下载链接",
  git_read: "查询 Git 状态 / 历史",
  git_exec: "执行 Git 变更 / 推送",
  run_task: "运行项目预设任务",
  task_status: "查看任务日志与状态",
  cancel_task: "取消运行中的任务",
  run_command: "运行命令行",
  command_status: "查看命令日志与状态",
  stop_command: "停止运行中的命令",
  shutdown_pc: "关机（影响整台电脑）",
  suspend_pc: "待机 / 睡眠（影响整台电脑）",
  power_status: "查询电源倒计时状态",
  cancel_power_request: "取消电源操作请求",
  list_windows: "列出 Windows 窗口",
  window_screenshot: "截取 Windows 窗口",
  approval_status: "查询审批进度",
  cancel_approval: "取消待审批请求",
};

// 常见官方可选插件工具的中文显示兜底（仅用于展示已有事件/审批，绝不主动暴露未安装插件开关）
const KNOWN_PLUGIN_ACTION_LABELS = {
  web_screenshot: "本机网页截图检查",
  web_open: "打开本机网页预览会话",
  web_interact: "本机网页交互与截图",
  web_close: "关闭本机网页预览会话",
  run_godot: "启动 Godot 游戏窗口",
  get_godot_logs: "查看 Godot 运行日志",
  stop_godot: "关闭 Godot 游戏窗口",
  capture_screenshot: "截取游戏画面",
  godot_input: "发送游戏按键操作",
  run_godot_sequence: "执行游戏按键并截图",
  godot_runtime: "读取 Godot 运行时诊断",
  capture_clip: "录制游戏短动图与连拍",
};

const HIGH_RISK_CORE = new Set([
  "delete",
  "delete_file",
  "push",
  "git_exec",
  "power",
  "shutdown_pc",
  "suspend_pc",
]);

export function formatAction(action, actionLabel = "") {
  if (actionLabel) return String(actionLabel);
  if (!action) return t("action.unknown");
  const key = `action.${action}`;
  const localized = t(key);
  if (localized !== key) return localized;
  if (CORE_ACTION_LABELS[action]) return CORE_ACTION_LABELS[action];
  if (KNOWN_PLUGIN_ACTION_LABELS[action]) return KNOWN_PLUGIN_ACTION_LABELS[action];
  if (action.startsWith("task:")) return t("action.taskPrefix", { name: action.slice(5) });
  if (action.startsWith("plugin:")) return t("action.pluginPrefix", { name: action.slice(7) });
  return action;
}

export function isHighRiskItem(item) {
  if (!item) return false;
  if (item.risk === "high") return true;
  return HIGH_RISK_CORE.has(item.action);
}

const APPROVAL_STATUS_TONES = {
  pending: "ask",
  approved: "allow",
  running: "running",
  succeeded: "allow",
  failed: "deny",
  denied: "deny",
  cancelled: "neutral",
  expired: "neutral",
  stale: "neutral",
};

function getApprovalStatusMeta(status) {
  const tone = APPROVAL_STATUS_TONES[status];
  if (!tone) return { label: status, tone: "neutral" };
  return { label: t(`approvalState.${status}`), tone };
}

const ACTIVITY_STATUS_TONES = {
  pending: "ask",
  approved: "allow",
  running: "running",
  succeeded: "allow",
  failed: "deny",
  denied: "deny",
  cancelled: "neutral",
  interrupted: "neutral",
  expired: "neutral",
  stale: "neutral",
};

function getActivityStatusMeta(status) {
  const tone = ACTIVITY_STATUS_TONES[status];
  if (!tone) return { label: status || t("activityState.unknown"), tone: "neutral" };
  return { label: t(`activityState.${status}`), tone };
}

function getTriOptions() {
  return [
    { value: "allow", label: t("mode.allow") },
    { value: "ask", label: t("mode.ask") },
    { value: "deny", label: t("mode.deny") },
  ];
}

function getTriShort(val) {
  const k = `tri.short.${val}`;
  const out = t(k);
  return out !== k ? out : t("tri.short.deny");
}

const getRiskPromptLocal = () => t("risk.localPrompt");
const getRiskCheckText = () => t("risk.checkText");

export function isWindowsPlatform(nav = globalThis.navigator) {
  const plat = String(nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || "");
  return /\bwin(?:dows|32|64)?\b/i.test(plat);
}

const DEFAULT_CHROMIUM_EXTENSION_ID = "emacdnjklablpggjeffmmnmjpfdjieal";

export function formatInstallCommand({ isWindows = isWindowsPlatform(), extId = "" } = {}) {
  const cleanId = String(extId ?? "").trim();
  const effectiveId = cleanId && cleanId !== DEFAULT_CHROMIUM_EXTENSION_ID ? cleanId : "";
  if (isWindows) {
    return effectiveId
      ? `powershell -ExecutionPolicy Bypass -File scripts\\install.ps1 -ChromeId ${effectiveId}`
      : "powershell -ExecutionPolicy Bypass -File scripts\\install.ps1";
  }
  return effectiveId ? `bash scripts/install.sh --chrome-id ${effectiveId}` : "bash scripts/install.sh";
}

export function sampleProjectPath(isWindows = isWindowsPlatform()) {
  return isWindows ? "D:\\path\\to\\project" : "/path/to/project";
}

export function formatTime(iso) {
  if (!iso) return t("time.unknown");
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return String(iso);
  return new Intl.DateTimeFormat(getLang(), {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(ts));
}

export function renderDesktopStopButton(button, activeCalls) {
  const stoppable = activeCalls.filter((call) => call?.stoppable && call.id);
  button.hidden = !stoppable.length;
  if (button.hidden) {
    delete button.dataset.callId;
    return;
  }
  button.dataset.callId = stoppable[0].id;
  button.textContent = t("desktop.stopCallCount", { count: stoppable.length });
}

export function formatRemaining(expiresAt) {
  const ts = Date.parse(expiresAt);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.ceil((ts - Date.now()) / 1000);
  if (diffSec <= 0) return t("time.expiredWaiting");
  if (diffSec < 60) return t("time.remainingSec", { sec: diffSec });
  const m = Math.floor(diffSec / 60);
  const s = diffSec % 60;
  return t("time.remainingMinSec", { min: m, sec: String(s).padStart(2, "0") });
}

function summarizeDiff(diffText) {
  const lines = diffText.split("\n");
  let add = 0;
  let del = 0;
  for (const l of lines) {
    if (l.startsWith("+") && !l.startsWith("+++")) add += 1;
    else if (l.startsWith("-") && !l.startsWith("---")) del += 1;
  }
  return { total: lines.length, add, del };
}

function renderDiff(diffText) {
  const pre = el("pre", { class: "diff-body", tabindex: "0", "aria-label": t("diff.aria") });
  const lines = diffText.split("\n");
  for (const line of lines) {
    let kind = "ctx";
    if (line.startsWith("@@")) kind = "hunk";
    else if (line.startsWith("+") && !line.startsWith("+++")) kind = "add";
    else if (line.startsWith("-") && !line.startsWith("---")) kind = "del";
    pre.append(el("span", { class: "diff-line", "data-kind": kind, text: line }));
  }
  const stat = summarizeDiff(diffText);
  return el("details", { class: "diff-wrap" }, [
    el("summary", {
      class: "diff-header",
      text: t("diff.summary", { add: stat.add, del: stat.del, total: stat.total }),
    }),
    pre,
  ]);
}

function renderEmpty(title, hint) {
  return el("div", { class: "empty-box" }, [
    el("p", { text: title }),
    hint ? el("p", { text: hint }) : null,
  ]);
}

export const GEMINI_CONNECTED_APPS_URL = "https://gemini.google.com/apps";

export function renderSetupGuide(state, handlers) {
  const dash = state.dashboard;
  const svcReady = !state.transportError && dash?.service?.state === "ready";
  const needsPair = svcReady && dash?.enforcement === "active" && (dash?.connections?.length ?? 0) === 0;
  const isOfflineOnly = !state.transportError && !svcReady;
  const extId =
    globalThis.chrome?.runtime?.id && !globalThis.browser?.runtime?.id
      ? globalThis.chrome.runtime.id
      : "";
  const win = isWindowsPlatform();
  const hostCmd = formatInstallCommand({ isWindows: win, extId });
  const sampleProj = sampleProjectPath(win);

  let title;
  let desc;
  let steps;
  if (needsPair) {
    const origin = dash?.service?.origin || "";
    const hasPublicOrigin = /^https:\/\//i.test(origin);
    title = t("setup.pairTitle");
    desc = hasPublicOrigin
      ? t("setup.pairDescOnline")
      : t("setup.pairDescLocal");
    steps = hasPublicOrigin
      ? [
          {
            num: "1",
            title: t("setup.stepCopyMcp"),
            cmd: `${origin.replace(/\/$/, "")}/mcp`,
            actionLink: {
              href: GEMINI_CONNECTED_APPS_URL,
              label: t("setup.openConnectedApps"),
            },
          },
          {
            num: "2",
            title: t("setup.stepApproveCode"),
            cmd: t("setup.cmdApprove"),
          },
        ]
      : [
          {
            num: "1",
            title: t("setup.stepTunnelA"),
            cmd: "gemini-bridge tunnel",
          },
          {
            num: "2",
            title: t("setup.stepReverseB"),
            cmd: t("setup.cmdServeOrigin"),
          },
          {
            num: "3",
            title: t("setup.stepApproveCode"),
            cmd: t("setup.cmdApprove"),
          },
        ];
  } else if (isOfflineOnly) {
    title = t("setup.offlineTitle");
    desc = t("setup.offlineDesc");
    steps = [
      { num: "1", title: t("setup.offlineStep1"), cmd: "gemini-bridge tunnel" },
      { num: "2", title: t("setup.offlineStep2"), cmd: "gemini-bridge serve" },
    ];
  } else {
    title = t("setup.installTitle");
    desc = t("setup.installDesc");
    steps = [
      { num: "1", title: t("setup.installStep1"), cmd: hostCmd },
      { num: "2", title: t("setup.installStep2"), cmd: `gemini-bridge add ${sampleProj}` },
      { num: "3", title: t("setup.installStep3"), cmd: "gemini-bridge tunnel" },
    ];
  }

  const card = el("section", { class: "setup-card", "aria-label": t("setup.aria") }, [
    el("h3", { class: "setup-title", text: title }),
    el("p", { class: "setup-desc", text: desc }),
  ]);

  const list = el("div", { class: "setup-steps" });
  for (const s of steps) {
    const copyBtn = el("button", { type: "button", class: "copy-btn", text: t("setup.copy") });
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(s.cmd);
        copyBtn.textContent = t("setup.copied");
        setTimeout(() => {
          copyBtn.textContent = t("setup.copy");
        }, 1600);
      } catch {
        copyBtn.textContent = t("setup.copyManual");
      }
    });
    const actionChildren = [copyBtn];
    if (s.actionLink?.href) {
      actionChildren.push(
        el("a", {
          class: "setup-link-btn",
          href: s.actionLink.href,
          target: "_blank",
          rel: "noopener noreferrer",
          text: s.actionLink.label,
        })
      );
    }
    list.append(
      el("div", { class: "setup-step" }, [
        el("div", { class: "setup-step-head" }, [
          el("span", { class: "setup-num", text: s.num }),
          el("span", { class: "setup-step-title", text: s.title }),
        ]),
        el("div", { class: "setup-cmd-row" }, [
          el("code", { class: "setup-cmd", text: s.cmd }),
          el("div", { class: "setup-cmd-actions" }, actionChildren),
        ]),
      ])
    );
  }
  card.append(list);

  const retryBtn = el("button", { type: "button", class: "btn btn-primary", text: t("setup.retry") });
  retryBtn.addEventListener("click", () => handlers.onRefreshAll());
  card.append(el("div", { class: "setup-foot" }, [retryBtn]));
  return card;
}

// ============================================================
// 1. 待审批面板
// ============================================================
export function renderApprovalsPanel(container, state, handlers) {
  container.replaceChildren();

  if (
    state.transportError ||
    state.dashboard?.service?.state !== "ready" ||
    (state.dashboard?.enforcement === "active" && (state.dashboard?.connections?.length ?? 0) === 0)
  ) {
    container.append(renderSetupGuide(state, handlers));
    return;
  }

  if (state.approvalsUnsupported) {
    container.append(
      renderEmpty(
        t("approvals.unsupportedTitle"),
        t("approvals.unsupportedHint")
      )
    );
    return;
  }

  if (state.approvalsError) {
    container.append(renderEmpty(t("approvals.loadFailed"), state.approvalsError));
    return;
  }

  if (state.dashboard?.enforcement === "not_installed") {
    container.append(
      el("div", {
        class: "policy-notice",
        "data-tone": "preview",
        text: t("approvals.notEnforcedBanner"),
      })
    );
  }

  const allItems = state.approvals;
  const pendingItems = allItems.filter((item) => item.status === "pending" || item.status === "running");
  const filter = state.approvalFilter;
  const visibleItems = filter === "pending" ? pendingItems : allItems;

  const filterRow = el("div", { class: "filter-row", role: "group", "aria-label": t("approvals.filterAria") }, [
    el("button", {
      type: "button",
      class: "filter-pill",
      "aria-pressed": String(filter === "pending"),
      text: t("approvals.filterPending", { count: pendingItems.length }),
    }),
    el("button", {
      type: "button",
      class: "filter-pill",
      "aria-pressed": String(filter === "all"),
      text: t("approvals.filterAll", { count: allItems.length }),
    }),
  ]);
  filterRow.children[0].addEventListener("click", () => handlers.onFilterApprovals("pending"));
  filterRow.children[1].addEventListener("click", () => handlers.onFilterApprovals("all"));
  container.append(filterRow);

  if (visibleItems.length === 0) {
    const title = filter === "pending" ? t("approvals.emptyPendingTitle") : t("approvals.emptyAllTitle");
    const hint =
      filter === "pending" && allItems.length > 0
        ? t("approvals.emptyPendingHint")
        : t("approvals.emptyAllHint");
    container.append(renderEmpty(title, hint));
  } else {
    for (const item of visibleItems) {
    const meta = getApprovalStatusMeta(item.status);
    const busy = state.decidingIds.has(item.id);
    const activeOrbit = item.status === "pending" || item.status === "running";
    const highRisk = isHighRiskItem(item);
    const titleText = formatAction(item.action, item.actionLabel);

    const card = el("article", {
      class: activeOrbit ? "approval-card approval-card-orbit" : "approval-card",
      "data-status": item.status,
      "data-risk": highRisk ? "high" : "normal",
      "aria-label": t("approvals.cardAria", { title: titleText, status: meta.label }),
    });

    let bodyTarget = card;
    if (activeOrbit) {
      const durMs = item.status === "running" ? 3400 : 5600;
      const delayStr = `-${((performance.now() % durMs) / 1000).toFixed(3)}s`;
      const haloOrbit = el("div", { class: "approval-orbit-disc" });
      haloOrbit.style.animationDelay = delayStr;
      const ringOrbit = el("div", { class: "approval-orbit-disc" });
      ringOrbit.style.animationDelay = delayStr;
      bodyTarget = el("div", { class: "approval-card-body" });
      card.append(
        el("div", { class: "approval-orbit-halo", "aria-hidden": "true" }, [haloOrbit]),
        el("div", { class: "approval-orbit-ring", "aria-hidden": "true" }, [ringOrbit]),
        bodyTarget
      );
    }

    bodyTarget.append(
      el("div", { class: "approval-head" }, [
        el("h3", { class: "approval-title", text: titleText }),
        el("span", { class: "tag", "data-tone": meta.tone, text: meta.label }),
      ])
    );

    bodyTarget.append(
      el("div", { class: "approval-meta" }, [
        el("span", { text: t("approvals.projectMeta", { name: item.projectId || t("approvals.projectUnset") }) }),
        el("span", { text: t("approvals.sourceMeta", { name: item.source || item.connectionId || t("approvals.sourceUnknown") }) }),
      ])
    );

    if (item.impact) {
      bodyTarget.append(el("p", { class: "approval-impact", text: item.impact }));
    }

    if (typeof item.command === "string" && item.command.trim()) {
      const cmdBox = el("div", { class: "cmd-code-box" }, [
        el("div", { class: "cmd-code-line" }, [
          el("span", { class: "cmd-code-prompt", text: "$", "aria-hidden": "true" }),
          el("span", { text: item.command }),
        ]),
        item.cwd ? el("div", { class: "cmd-code-cwd", text: t("approvals.cwdMeta", { cwd: item.cwd }) }) : null,
      ]);
      bodyTarget.append(cmdBox);
    } else if (Array.isArray(item.targets) && item.targets.length > 0) {
      const ul = el("ul", { class: "target-list", "aria-label": t("approvals.targetsAria") });
      for (const t of item.targets) {
        ul.append(el("li", { text: t }));
      }
      bodyTarget.append(ul);
    }

    if (item.diff) {
      bodyTarget.append(renderDiff(item.diff));
    }

    const timeNode = el("span", { class: "approval-time" });
    if (item.status === "pending") {
      timeNode.setAttribute("data-countdown-for", item.id);
      timeNode.setAttribute("data-expires-at", item.expiresAt);
      timeNode.textContent = formatRemaining(item.expiresAt);
    } else if (item.status === "running") {
      timeNode.textContent = "";
    } else {
      timeNode.textContent = t("approvals.createdAt", { time: formatTime(item.createdAt) });
    }

    const foot = el("div", { class: "approval-foot" }, [timeNode]);

    if (item.status === "pending") {
      const allowOnceBtn = el("button", {
        type: "button",
        class: "btn btn-primary",
        disabled: busy,
        text: busy ? t("approvals.submitting") : t("approval.allowOnce"),
      });
      allowOnceBtn.addEventListener("click", () => handlers.onDecideApproval(item.id, "allow_once"));

      const rawAllowOpts = Array.isArray(item.allowOptions)
        ? item.allowOptions.filter((o) => o && typeof o.decision === "string" && typeof o.label === "string")
        : [];
      let allowMultiNode;
      if (rawAllowOpts.length >= 2) {
        const chosen = state.allowChoiceById?.get(item.id);
        const selectedOpt = rawAllowOpts.find((o) => o.decision === chosen) || rawAllowOpts[0];
        const menuOpen = state.allowMenuItemId === item.id;
        const mainBtn = el("button", {
          type: "button",
          class: "split-btn-main",
          disabled: busy,
          title: selectedOpt.hint || selectedOpt.label,
          text: selectedOpt.label,
        });
        mainBtn.addEventListener("click", () => handlers.onDecideApproval(item.id, selectedOpt.decision));
        const caretBtn = el("button", {
          type: "button",
          class: "split-btn-caret",
          disabled: busy,
          title: t("approvals.splitScopeTitle"),
          "aria-label": t("approvals.splitScopeAria"),
          "aria-haspopup": "menu",
          "aria-expanded": String(menuOpen),
          text: menuOpen ? "▴" : "▾",
        });
        caretBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          handlers.onToggleAllowMenu?.(item.id);
        });
        const splitWrap = el("div", { class: "split-btn-wrap" }, [
          el("div", { class: "split-btn" }, [mainBtn, caretBtn]),
        ]);
        if (menuOpen) {
          const menu = el("div", { class: "split-menu", role: "menu", "aria-label": t("approvals.splitMenuAria") });
          for (const opt of rawAllowOpts) {
            const picked = opt.decision === selectedOpt.decision;
            const optBtn = el(
              "button",
              {
                type: "button",
                class: "split-opt",
                role: "menuitemradio",
                "aria-checked": String(picked),
              },
              [
                el("span", { class: "split-opt-body" }, [
                  el("span", { class: "split-opt-title", text: opt.label }),
                  opt.hint ? el("span", { class: "split-opt-hint", text: opt.hint }) : null,
                ]),
                picked ? el("span", { class: "split-opt-check", text: "✓" }) : null,
              ]
            );
            optBtn.addEventListener("click", (ev) => {
              ev.stopPropagation();
              handlers.onPickAllowOption?.(item.id, opt.decision);
            });
            menu.append(optBtn);
          }
          splitWrap.append(menu);
        }
        allowMultiNode = splitWrap;
      } else if (rawAllowOpts.length === 1) {
        const onlyOpt = rawAllowOpts[0];
        allowMultiNode = el("button", {
          type: "button",
          class: "btn btn-tonal",
          disabled: busy,
          title: onlyOpt.hint || onlyOpt.label,
          text: onlyOpt.label,
        });
        allowMultiNode.addEventListener("click", () => handlers.onDecideApproval(item.id, onlyOpt.decision));
      }

      const denyBtn = el("button", {
        type: "button",
        class: "btn btn-danger",
        disabled: busy,
        text: t("approval.deny"),
      });
      denyBtn.addEventListener("click", () => handlers.onDecideApproval(item.id, "deny"));

      foot.append(el("div", { class: "btn-group" }, [allowOnceBtn, allowMultiNode, denyBtn]));
    } else if (item.status === "running") {
      foot.append(
        el("div", { class: "running-inline", role: "status", "aria-live": "polite" }, [
          el("span", { class: "spinner", "aria-hidden": "true" }),
          el("span", { text: t("approvals.running") }),
        ])
      );
    }

    bodyTarget.append(foot);
    container.append(card);
    }
  }

  if (handlers?.onEnqueueNote) {
    container.append(renderOwnerNotesSection(state, handlers));
  }
}

function getNoteStatusMeta(status) {
  const tones = {
    queued: "ask",
    unassigned: "ask",
    delivered: "allow",
    cancelled: "neutral",
    expired: "neutral",
  };
  const tone = tones[status];
  if (!tone) return { label: status, tone: "neutral" };
  return { label: t(`noteState.${status}`), tone };
}

export function renderOwnerNotesSection(state, handlers) {
  const notes = Array.isArray(state.dashboard?.ownerNotes) ? state.dashboard.ownerNotes : [];
  const queuedCount = notes.filter((n) => n.status === "queued").length;
  const mode = state.noteMode === "steer" ? "steer" : "note";
  const connections = Array.isArray(state.dashboard?.connections) ? state.dashboard.connections : [];
  const selectedCid = state.noteCid || "*";
  const draft = state.noteDraft ?? "";
  const submitting = Boolean(state.noteSubmitting);

  const section = el("section", { class: "notes-card", "aria-label": t("notes.aria") });

  const head = el("div", { class: "notes-head" }, [
    el("div", { class: "notes-title-wrap" }, [
      el("h3", { class: "notes-title", text: t("notes.title") }),
      queuedCount > 0
        ? el("span", { class: "tag", "data-tone": "ask", text: t("notes.queuedBadge", { count: queuedCount }) })
        : null,
    ]),
    el("div", { class: "notes-mode-group", role: "group", "aria-label": t("notes.modeAria") }, [
      el("button", {
        type: "button",
        class: "notes-mode-btn",
        "data-mode": "note",
        "aria-pressed": String(mode === "note"),
        disabled: submitting,
        text: t("notes.modeNote"),
      }),
      el("button", {
        type: "button",
        class: "notes-mode-btn",
        "data-mode": "steer",
        "aria-pressed": String(mode === "steer"),
        disabled: submitting,
        text: t("notes.modeSteer"),
      }),
    ]),
  ]);
  const [noteBtn, steerBtn] = head.querySelectorAll(".notes-mode-btn");
  noteBtn.addEventListener("click", () => handlers.onNoteModeChange?.("note"));
  steerBtn.addEventListener("click", () => handlers.onNoteModeChange?.("steer"));
  section.append(head);

  section.append(
    el("p", {
      class: mode === "steer" ? "notes-hint warn" : "notes-hint",
      text: mode === "steer" ? t("notes.hintSteer") : t("notes.hintNote"),
    })
  );

  if (connections.length > 1) {
    const cidSel = el("select", {
      class: "select-input notes-cid-select",
      "aria-label": t("notes.targetAria"),
      disabled: submitting,
    });
    cidSel.append(el("option", { value: "*", text: t("notes.allConnections") }));
    for (const c of connections) {
      cidSel.append(el("option", { value: c.id, text: c.label || c.id }));
    }
    cidSel.value = connections.some((c) => c.id === selectedCid) ? selectedCid : "*";
    cidSel.addEventListener("change", () => handlers.onNoteCidChange?.(cidSel.value));
    section.append(cidSel);
  }

  const sendBtn = el("button", {
    type: "button",
    class: mode === "steer" ? "btn btn-danger notes-send-btn" : "btn btn-primary notes-send-btn",
    "data-action": "note-send",
    disabled: submitting || !draft.trim(),
    text: submitting ? t("notes.sending") : mode === "steer" ? t("notes.sendSteer") : t("notes.sendNote"),
  });

  const textarea = el("textarea", {
    class: "notes-textarea",
    rows: "2",
    "data-note-input": "1",
    disabled: submitting,
    placeholder: mode === "steer" ? t("notes.placeholderSteer") : t("notes.placeholderNote"),
    "aria-label": t("notes.inputAria"),
  });
  textarea.value = draft;
  textarea.addEventListener("input", () => {
    handlers.onNoteDraftChange?.(textarea.value);
    sendBtn.disabled = submitting || !textarea.value.trim();
  });
  textarea.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      if (!submitting && textarea.value.trim()) handlers.onEnqueueNote?.();
    }
  });
  sendBtn.addEventListener("click", () => handlers.onEnqueueNote?.());

  section.append(el("div", { class: "notes-composer" }, [textarea, sendBtn]));

  if (notes.length > 0) {
    const list = el("ul", { class: "notes-list", "aria-label": t("notes.listAria") });
    const connMap = new Map(connections.map((c) => [c.id, c.label || c.id]));
    for (const note of notes.slice(0, 10)) {
      const stMeta = getNoteStatusMeta(note.status);
      const isSteer = note.mode === "steer";
      const cancelling = Boolean(state.cancellingNoteIds?.has(note.id));

      const rowHead = el("div", { class: "note-item-head" }, [
        el("div", { class: "note-item-tags" }, [
          el("span", {
            class: "tag",
            "data-tone": isSteer ? "deny" : "neutral",
            text: isSteer ? t("notes.badgeSteer") : t("notes.badgeNote"),
          }),
          el("span", { class: "tag", "data-tone": stMeta.tone, text: stMeta.label }),
        ]),
        el("span", { class: "note-item-time", text: formatTime(note.createdAt) }),
      ]);

      const li = el(
        "li",
        {
          class: "note-item",
          "data-note-id": note.id,
          "data-status": note.status,
          "data-mode": note.mode,
        },
        [rowHead, el("p", { class: "note-item-text", text: note.text })]
      );

      const metaParts = [];
      if (note.deliveredTool) metaParts.push(t("notes.deliveredMeta", { action: formatAction(note.deliveredTool) }));
      if (note.cid && note.cid !== "*") metaParts.push(t("notes.connMeta", { name: connMap.get(note.cid) || note.cid }));

      const canCancelNote =
        note.status === "queued" ||
        note.status === "unassigned" ||
        (note.scope === "global" && note.status === "delivered");
      if (metaParts.length > 0 || canCancelNote) {
        const foot = el("div", { class: "note-item-foot" }, [
          el("span", { class: "note-item-meta", text: metaParts.join(" · ") }),
        ]);
        if (canCancelNote && handlers?.onCancelNote) {
          const cancelBtn = el("button", {
            type: "button",
            class: "btn btn-ghost notes-cancel-btn",
            "data-action": "note-cancel",
            "data-note-id": note.id,
            disabled: cancelling,
            text: cancelling ? t("notes.cancelling") : t("notes.cancel"),
          });
          cancelBtn.addEventListener("click", () => handlers.onCancelNote(note.id));
          foot.append(cancelBtn);
        }
        li.append(foot);
      }

      list.append(li);
    }
    section.append(list);
  }

  return section;
}

// ============================================================
// 2. 权限面板（动态渲染已安装插件权限，无插件时保持通用极简）
// ============================================================
function renderTriSwitch(label, value, disabled, onChange) {
  const group = el("div", {
    class: "tri-switch",
    role: "radiogroup",
    "aria-label": t("tri.aria", { label }),
  });

  const triOptions = getTriOptions();
  const buttons = triOptions.map((opt) => {
    const checked = value === opt.value;
    const btn = el("button", {
      type: "button",
      class: "tri-opt",
      role: "radio",
      "aria-checked": String(checked),
      "data-val": opt.value,
      tabindex: checked ? "0" : "-1",
      disabled,
      text: opt.label,
    });
    btn.addEventListener("click", () => {
      if (!disabled && value !== opt.value) onChange(opt.value);
    });
    btn.addEventListener("keydown", (event) => {
      if (disabled) return;
      const idx = triOptions.findIndex((o) => o.value === opt.value);
      let nextIdx = -1;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        nextIdx = (idx + 1) % triOptions.length;
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        nextIdx = (idx - 1 + triOptions.length) % triOptions.length;
      }
      if (nextIdx >= 0) {
        event.preventDefault();
        onChange(triOptions[nextIdx].value, true);
      }
    });
    return btn;
  });

  group.append(...buttons);
  return group;
}

function renderPolicyRow({ name, desc, warn, value, disabled, onChange }) {
  return el("div", { class: "policy-row" }, [
    el("div", { class: "policy-row-meta" }, [
      el("span", { class: "policy-row-name", text: name }),
      desc ? el("span", { class: warn ? "policy-row-desc warn" : "policy-row-desc", text: desc }) : null,
    ]),
    renderTriSwitch(name, value, disabled, onChange),
  ]);
}

export function renderPermissionsPanel(container, state, handlers) {
  container.replaceChildren();

  if (
    state.transportError ||
    state.dashboard?.service?.state !== "ready" ||
    (state.dashboard?.enforcement === "active" && (state.dashboard?.connections?.length ?? 0) === 0)
  ) {
    container.append(renderSetupGuide(state, handlers));
    return;
  }

  const dash = state.dashboard;
  const notInstalled = dash.enforcement !== "active";
  if (notInstalled) {
    container.append(
      el("div", {
        class: "policy-notice",
        "data-tone": "preview",
        text: t("perm.notEnforcedBanner"),
      })
    );
  }

  if (dash.projects.length === 0) {
    container.append(
      renderEmpty(
        dash.registry === "ready" ? t("perm.noProjectTitle") : t("perm.registryUnavailable"),
        t("perm.noProjectHint", { path: sampleProjectPath() })
      )
    );
    return;
  }

  const noRealConnection = !notInstalled && dash.connections.length === 0;
  if (noRealConnection) {
    container.append(renderSetupGuide(state, handlers));
    return;
  }

  const project = dash.projects.find((p) => p.id === state.selectedProjectId) ?? dash.projects[0];
  const draft = state.policyDraft;
  if (!draft) return;

  const plugins = Array.isArray(dash.plugins) ? dash.plugins : [];
  const isSaving = state.policySaveState === "saving";
  const controlsDisabled = isSaving;
  if (project.driveRootDisabled) {
    container.append(el("div", { class: "policy-notice", "data-tone": "preview", text: t("overlay.driveRootDisabledBadge") }));
  }

  if (dash.projects.length > 1) {
    const projSelect = el("select", { id: "perm-proj-select" });
    for (const p of dash.projects) {
      const opt = el("option", { value: p.id, text: p.isDefault ? t("perm.defaultSuffix", { id: p.id }) : p.id });
      if (p.id === state.selectedProjectId) opt.selected = true;
      projSelect.append(opt);
    }
    projSelect.addEventListener("change", () => handlers.onSelectProject(projSelect.value));
    container.append(
      el("div", { class: "field-grid" }, [
        el("div", { class: "field" }, [
          el("label", { for: "perm-proj-select", text: t("perm.projectLabel") }),
          projSelect,
        ]),
      ])
    );
  }

  if (state.riskConfirm) {
    const req = state.riskConfirm;
    const box = el("section", { class: "risk-confirm", role: "alertdialog", "aria-label": t("perm.riskDialogAria") }, [
      el("h3", { class: "risk-title", text: t("perm.riskDialogTitle") }),
      el("p", { class: "risk-msg", text: getRiskPromptLocal() }),
    ]);

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = Boolean(req.checked);

    const confirmBtn = el("button", {
      type: "button",
      class: "btn btn-danger-solid",
      disabled: !req.checked,
      text: t("perm.confirm"),
    });

    const checkLabel = el(
      "label",
      { class: "risk-check", "data-checked": String(Boolean(req.checked)) },
      [checkbox, el("span", { text: getRiskCheckText() })]
    );

    checkbox.addEventListener("change", () => {
      handlers.onToggleRiskChecked(checkbox.checked);
      checkLabel.setAttribute("data-checked", String(checkbox.checked));
      confirmBtn.disabled = !checkbox.checked;
    });

    const cancelBtn = el("button", { type: "button", class: "btn btn-ghost", text: t("approval.cancel") });
    cancelBtn.addEventListener("click", () => handlers.onCancelRiskConfirm());
    confirmBtn.addEventListener("click", () => handlers.onConfirmAutoAll());

    box.append(checkLabel, el("div", { class: "risk-foot" }, [cancelBtn, confirmBtn]));
    container.append(box);
    return;
  }

  const effectivePolicy = state.policyBaseline || draft;
  const summary = describePolicySummary(effectivePolicy, project, plugins);
  const simpleMode = summary.mode;

  const approveCard = el(
    "button",
    {
      type: "button",
      class: "mode-card",
      role: "radio",
      "aria-checked": String(simpleMode === "approve"),
      disabled: controlsDisabled,
    },
    [
      el("span", { class: "mode-card-title" }, [
        t("perm.modeApproveTitle"),
        simpleMode === "approve" ? el("span", { class: "tag", "data-tone": "ask", text: t("perm.modeEnabledTag") }) : null,
      ]),
      el("span", { class: "mode-card-desc", text: t("perm.modeApproveDesc") }),
    ]
  );
  approveCard.addEventListener("click", () => handlers.onApplyApproveMode());

  const autoCard = el(
    "button",
    {
      type: "button",
      class: "mode-card",
      role: "radio",
      "aria-checked": String(simpleMode === "auto"),
      "data-danger": "true",
      disabled: controlsDisabled,
    },
    [
      el("span", { class: "mode-card-title" }, [
        t("perm.modeAutoTitle"),
        simpleMode === "auto" ? el("span", { class: "tag", "data-tone": "deny", text: t("perm.modeEnabledTag") }) : null,
      ]),
      el("span", {
        class: "mode-card-desc",
        text: t("perm.modeAutoDesc"),
      }),
    ]
  );
  autoCard.addEventListener("click", () => {
    if (simpleMode === "auto") return;
    handlers.onRequestAutoAll();
  });

  container.append(
    el("div", { class: "mode-grid", role: "radiogroup", "aria-label": t("perm.modeGroupAria") }, [
      approveCard,
      autoCard,
    ])
  );

  if (simpleMode === "custom") {
    const customNote = summary.detail
      ? t("perm.activeSummaryWithDetail", { label: summary.label, detail: summary.detail })
      : t("perm.activeSummary", { label: summary.label });
    container.append(
      el("div", {
        class: "policy-notice",
        "data-tone": summary.elevated ? "warn" : "info",
        text: state.policyDirty ? t("perm.unsavedSuffix", { text: customNote }) : customNote,
      })
    );
  }

  if (state.policySaveState === "error") {
    const errBox = el("div", { class: "policy-notice", "data-tone": "error" }, [
      el("div", { text: state.policySaveMessage || t("perm.saveFailedRetry") }),
    ]);
    if (state.policySaveCode === "revision_conflict") {
      const reloadBtn = el("button", { type: "button", class: "btn", text: t("perm.reloadLatest"), style: "margin-top:6px;" });
      reloadBtn.addEventListener("click", () => handlers.onRefreshAll());
      errBox.append(reloadBtn);
    }
    container.append(errBox);
  }

  const moreBtn = el("button", {
    type: "button",
    class: "more-toggle",
    "aria-expanded": String(Boolean(state.moreSettingsOpen)),
    text: state.moreSettingsOpen ? t("perm.moreCollapse") : t("perm.moreExpand"),
  });
  moreBtn.addEventListener("click", () => handlers.onToggleMoreSettings());
  container.append(moreBtn);

  if (!state.moreSettingsOpen) return;

  if (dash.connections.length > 1) {
    const connSelect = el("select", { id: "perm-conn-select" });
    for (const c of dash.connections) {
      const opt = el("option", { value: c.id, text: c.label || c.id });
      if (c.id === state.selectedConnectionId) opt.selected = true;
      connSelect.append(opt);
    }
    connSelect.addEventListener("change", () => handlers.onSelectConnection(connSelect.value));
    container.append(
      el("div", { class: "field-grid" }, [
        el("div", { class: "field" }, [
          el("label", { for: "perm-conn-select", text: t("perm.connLabel") }),
          connSelect,
        ]),
      ])
    );
  }

  const hasCommandCap = Boolean(dash.capabilities?.command || Object.prototype.hasOwnProperty.call(draft, "command"));
  const baseRows = [
    el("div", { class: "policy-group-head", text: t("perm.baseGroupHead", { id: project.id, rev: state.policyRevision }) }),
    renderPolicyRow({
      name: t("perm.readName"),
      desc: t("perm.readDesc"),
      value: draft.read,
      disabled: controlsDisabled,
      onChange: (v, focus) => handlers.onChangePolicyField("read", v, focus),
    }),
    renderPolicyRow({
      name: t("perm.writeName"),
      desc: t("perm.writeDesc"),
      value: draft.write,
      disabled: controlsDisabled,
      onChange: (v, focus) => handlers.onChangePolicyField("write", v, focus),
    }),
  ];
  if (hasCommandCap) {
    baseRows.push(
      renderPolicyRow({
        name: t("perm.cmdName"),
        desc: t("perm.cmdDesc"),
        warn: draft.command === "allow",
        value: draft.command ?? "deny",
        disabled: controlsDisabled,
        onChange: (v, focus) => handlers.onChangePolicyField("command", v, focus),
      })
    );
    const prefixes = Array.isArray(draft.commandAllowPrefixes)
      ? draft.commandAllowPrefixes.filter((p) => typeof p === "string" && p.trim())
      : [];
    if (prefixes.length > 0 && draft.command === "ask") {
      baseRows.push(
        el("div", { class: "prefix-bar", "aria-label": t("perm.prefixAria") }, [
          el("span", { class: "prefix-label", text: t("perm.prefixLabel") }),
          ...prefixes.map((prefix) => {
            const delBtn = el("button", {
              type: "button",
              class: "prefix-del",
              disabled: controlsDisabled,
              title: t("perm.prefixRevokeTitle", { prefix }),
              "aria-label": t("perm.prefixRevokeTitle", { prefix }),
              text: "×",
            });
            delBtn.addEventListener("click", () => handlers.onRemoveCommandPrefix?.(prefix));
            return el("span", { class: "prefix-chip" }, [el("span", { text: prefix }), delBtn]);
          }),
        ])
      );
    }
  }
  const baseGroup = el("section", { class: "policy-group", "aria-label": t("perm.baseGroupAria") }, baseRows);
  container.append(baseGroup);

  const taskGroup = el("section", { class: "policy-group", "aria-label": t("perm.taskGroupAria") }, [
    el("div", { class: "policy-group-head", text: t("perm.taskGroupHead") }),
  ]);
  if (project.tasks.length === 0) {
    taskGroup.append(
      el("div", { class: "policy-row" }, [
        el("span", { class: "policy-row-desc", text: t("perm.taskEmpty") }),
      ])
    );
  } else {
    for (const taskName of project.tasks) {
      taskGroup.append(
        renderPolicyRow({
          name: taskName,
          desc: t("perm.taskDesc", { name: taskName }),
          value: draft.tasks?.[taskName] ?? "deny",
          disabled: controlsDisabled,
          onChange: (v, focus) => handlers.onChangeTaskPolicy(taskName, v, focus),
        })
      );
    }
  }
  container.append(taskGroup);

  // 动态渲染已安装插件的权限分组（未安装任何插件时完全不显示）
  if (plugins.length > 0) {
    const pluginGroup = el("section", { class: "policy-group", "aria-label": t("perm.pluginGroupAria") }, [
      el("div", { class: "policy-group-head", text: t("perm.pluginGroupHead", { count: plugins.length }) }),
    ]);
    for (const pl of plugins) {
      pluginGroup.append(
        renderPolicyRow({
          name: pl.name || pl.id,
          desc: pl.description || t("perm.pluginDescFallback", { key: pl.permissionKey }),
          warn: pl.risk === "high",
          value: draft.plugins?.[pl.permissionKey] ?? "deny",
          disabled: controlsDisabled,
          onChange: (v, focus) => handlers.onChangePluginPolicy(pl.permissionKey, v, focus),
        })
      );
    }
    container.append(pluginGroup);
  }

  const dangerGroup = el(
    "section",
    { class: "policy-group policy-group-danger", "aria-label": t("perm.dangerGroupAria") },
    [
      el("div", { class: "policy-group-head", text: t("perm.dangerGroupHead") }),
      renderPolicyRow({
        name: t("perm.deleteName"),
        desc: t("perm.deleteDesc"),
        value: draft.delete,
        disabled: controlsDisabled,
        onChange: (v, focus) => handlers.onChangePolicyField("delete", v, focus),
      }),
      renderPolicyRow({
        name: t("perm.pushName"),
        desc: t("perm.pushDesc"),
        value: draft.push,
        disabled: controlsDisabled,
        onChange: (v, focus) => handlers.onChangePolicyField("push", v, focus),
      }),
      renderPolicyRow({
        name: t("perm.powerName"),
        desc: t("perm.powerDesc"),
        warn: true,
        value: draft.power,
        disabled: controlsDisabled,
        onChange: (v, focus) => handlers.onChangePolicyField("power", v, focus),
      }),
    ]
  );
  container.append(dangerGroup);

  const saveBar = el("div", { class: "save-bar" });
  const statusEl = el("div", { class: "save-bar-status" });

  if (notInstalled) {
    statusEl.textContent = t("perm.statusPreviewOnly");
  } else if (state.policySaveState === "saving") {
    statusEl.textContent = t("perm.statusSaving");
  } else if (state.policySaveState === "error") {
    statusEl.setAttribute("data-tone", "error");
    statusEl.textContent = state.policySaveMessage || t("perm.saveFailedRetry");
  } else if (state.policyDirty) {
    statusEl.textContent = t("perm.statusDirty");
  } else if (state.policySaveState === "saved") {
    statusEl.setAttribute("data-tone", "allow");
    statusEl.textContent = t("perm.statusSaved", { rev: state.policyRevision });
  } else {
    statusEl.textContent =
      state.policyRevision === 0
        ? t("perm.statusDefaultDeny")
        : t("perm.statusActiveRev", { rev: state.policyRevision });
  }

  const actions = el("div", { class: "save-bar-actions" });
  const saveBtn = el("button", {
    type: "button",
    class: "btn btn-primary",
    disabled: notInstalled || isSaving || !state.policyDirty,
    text: notInstalled ? t("perm.btnPreviewOnly") : isSaving ? t("perm.btnSaving") : t("perm.btnSave"),
  });
  saveBtn.addEventListener("click", () => handlers.onSavePolicy());
  actions.append(saveBtn);

  if (state.policyDirty && !isSaving) {
    const resetBtn = el("button", { type: "button", class: "btn", text: t("perm.btnReset") });
    resetBtn.addEventListener("click", () => handlers.onResetPolicyDraft());
    actions.append(resetBtn);
  }

  if (state.policySaveCode === "revision_conflict") {
    const reloadBtn = el("button", { type: "button", class: "btn", text: t("perm.reloadLatest") });
    reloadBtn.addEventListener("click", () => handlers.onRefreshAll());
    actions.append(reloadBtn);
  }

  saveBar.append(statusEl, actions);
  container.append(saveBar);
}

// ============================================================
// 3. 总览面板
// ============================================================
// One global setting, shared by the Gemini overlay and both overview panels.
export function renderDriveRootsControl(state, apply, redraw, overlay = false) {
  const { driveRootsAllowed: allowed, driveRootsLocked: locked } = state.dashboard;
  const disabled = Boolean(state.driveRootsSaving || locked);
  const toggle = el("button", {
    type: "button",
    role: "switch",
    class: overlay ? "gb-toggle-pill" : "btn",
    "aria-checked": String(allowed),
    "aria-label": t("overlay.driveRootsLabel"),
    text: overlay ? "" : t(allowed ? "overlay.driveRootsOn" : "overlay.driveRootsOff"),
    disabled,
  });
  toggle.addEventListener("click", () => {
    if (disabled) return;
    if (allowed) return apply(false);
    state.driveRootsConfirm = !state.driveRootsConfirm;
    redraw();
  });
  const box = el("section", { class: overlay ? "gb-box" : "project-item", "data-section": "drive-roots" }, [
    el("div", { class: overlay ? "gb-switch-row" : "project-head", "data-on": String(allowed) }, [
      el("span", { class: overlay ? "gb-switch-title" : "project-name", text: t("overlay.driveRootsLabel") }),
      toggle,
    ]),
    el("p", {
      class: overlay ? "gb-switch-detail" : "section-sub",
      text: t(locked ? "overlay.driveRootsLocked" : "overlay.driveRootsBoxHint"),
    }),
  ]);
  if (state.driveRootsConfirm && !allowed && !locked) {
    const cancel = el("button", {
      type: "button", class: overlay ? "gb-btn-ghost" : "btn", disabled,
      "data-action": "cancel-drive-roots", text: t("overlay.cancel"),
    });
    const confirm = el("button", {
      type: "button", class: overlay ? "gb-btn-primary" : "btn btn-primary", disabled,
      "data-action": "confirm-drive-roots", text: t("overlay.driveRootsConfirmAllow"),
    });
    cancel.addEventListener("click", () => {
      state.driveRootsConfirm = false;
      redraw();
    });
    confirm.addEventListener("click", () => apply(true));
    box.append(el("div", { class: overlay ? "gb-risk-confirm" : "risk-confirm" }, [
      el("p", { class: overlay ? "gb-risk-msg" : "risk-msg", role: "alert", text: t("overlay.driveRootsConfirmText") }),
      el("div", { class: overlay ? "gb-risk-foot" : "risk-foot" }, [cancel, confirm]),
    ]));
  }
  return box;
}

export function renderOverviewPanel(container, state, handlers) {
  container.replaceChildren();

  if (state.transportError) {
    container.append(renderSetupGuide(state, handlers));
    return;
  }

  const dash = state.dashboard;
  if (!dash) {
    container.append(renderEmpty(t("overview.loading")));
    return;
  }

  const svcReady = dash.service?.state === "ready";
  const enforced = dash.enforcement === "active";

  const statGrid = el("section", { class: "stat-grid", "aria-label": t("overview.statsAria") }, [
    el("div", { class: "stat-tile" }, [
      el("span", { class: "stat-label", text: t("overview.statService") }),
      el("span", { class: "stat-value" }, [
        el("span", { class: "stat-dot", "data-tone": svcReady ? "allow" : "deny", "aria-hidden": "true" }),
        svcReady ? t("panel.online") : t("panel.offline"),
      ]),
    ]),
    el("div", { class: "stat-tile" }, [
      el("span", { class: "stat-label", text: t("overview.statEnforcement") }),
      el("span", { class: "stat-value" }, [
        el("span", { class: "stat-dot", "data-tone": enforced ? "allow" : "ask", "aria-hidden": "true" }),
        enforced ? t("overview.enforcedOn") : t("overview.enforcedOff"),
      ]),
    ]),
    el("div", { class: "stat-tile" }, [
      el("span", { class: "stat-label", text: t("overview.statConnections") }),
      el("span", { class: "stat-value", text: t("overview.countConnections", { count: dash.connections.length }) }),
    ]),
    el("div", { class: "stat-tile" }, [
      el("span", { class: "stat-label", text: t("overview.statPending") }),
      el("span", { class: "stat-value", text: t("overview.countPending", { count: dash.pendingCount }) }),
    ]),
  ]);
  container.append(statGrid);
  if (typeof dash.driveRootsAllowed === "boolean" && handlers.onSetDriveRoots) {
    container.append(renderDriveRootsControl(state, handlers.onSetDriveRoots, () => renderOverviewPanel(container, state, handlers)));
  }

  if (!svcReady) {
    container.append(renderSetupGuide(state, handlers));
    return;
  }

  if (Array.isArray(dash.plugins) && dash.plugins.length > 0) {
    container.append(
      el("div", { class: "section-head" }, [
        el("h2", { class: "section-title", text: t("overview.pluginsTitle", { count: dash.plugins.length }) }),
      ])
    );
    const chips = el("div", { class: "task-chips", style: "margin-bottom:8px;" });
    for (const pl of dash.plugins) {
      chips.append(el("span", { class: "task-chip", text: pl.name || pl.id }));
    }
    container.append(chips);
  }

  container.append(
    el("p", {
      class: "section-sub",
      text: dash.mode === "preview" ? t("overview.previewHint") : t("overview.liveHint"),
    })
  );

  container.append(
    el("div", { class: "section-head" }, [
      el("h2", { class: "section-title", text: t("overview.projectsTitle", { count: dash.projects.length }) }),
    ])
  );

  if (dash.projects.length === 0) {
    container.append(
      renderEmpty(
        dash.registry === "ready" ? t("overview.noProjectsTitle") : t("perm.registryUnavailable"),
        t("overview.noProjectsHint", { path: sampleProjectPath() })
      )
    );
    return;
  }

  const activeConnId = state.selectedConnectionId || dash.connections[0]?.id || "";

  const canRemove =
    Boolean(dash?.capabilities?.workspaceRemove || state.desktopInfo) &&
    typeof handlers?.onConfirmRemoveProject === "function";

  for (const project of dash.projects) {
    const polEntry = dash.policies.find(
      (p) => p.projectId === project.id && p.policy?.connectionId === activeConnId
    );
    const pol = polEntry?.policy;
    const summaryText = !enforced
      ? t("overview.polNotEnforced")
      : pol
        ? t("overview.polSummary", {
            read: getTriShort(pol.read),
            write: getTriShort(pol.write),
            del: getTriShort(pol.delete),
          })
        : t("overview.polDefaultDeny");

    const card = el("article", { class: "project-item" }, [
      el("div", { class: "project-head" }, [
        el("span", { class: "project-name", text: project.id }),
        project.driveRootDisabled ? el("span", { class: "tag", "data-tone": "ask", text: t("overlay.driveRootDisabledBadge") }) : null,
        project.isDefault ? el("span", { class: "tag", "data-tone": "neutral", text: t("overview.defaultTag") }) : null,
      ]),
      el("p", { class: "project-path mono", text: project.path }),
    ]);

    if (project.tasks.length > 0) {
      const chips = el("div", { class: "task-chips", "aria-label": t("overview.tasksAria") });
      for (const taskName of project.tasks) {
        chips.append(el("span", { class: "task-chip", text: taskName }));
      }
      card.append(chips);
    } else {
      card.append(el("p", { class: "section-sub", text: t("overview.noTasks") }));
    }

    const actions = el("div", { class: "project-actions" });
    const confirmingRemove = canRemove && state.removingProjectConfirmId === project.id;
    const removingThis = state.removingProjectId === project.id;

    if (confirmingRemove) {
      const confirmBtn = el("button", {
        type: "button",
        class: "btn btn-danger-solid",
        "data-action": "confirm-remove-workspace",
        "data-project-id": project.id,
        disabled: removingThis,
        title: t("overview.removeConfirmTitle"),
        text: removingThis ? t("overview.removing") : t("overview.confirmRemove"),
      });
      confirmBtn.addEventListener("click", () => handlers.onConfirmRemoveProject(project.id));
      const cancelBtn = el("button", {
        type: "button",
        class: "btn",
        "data-action": "cancel-remove-workspace",
        disabled: removingThis,
        text: t("approval.cancel"),
      });
      cancelBtn.addEventListener("click", () => handlers.onCancelRemoveProject());
      actions.append(confirmBtn, cancelBtn);
    } else {
      if (canRemove) {
        const removeBtn = el("button", {
          type: "button",
          class: "btn btn-danger",
          "data-action": "remove-workspace",
          "data-project-id": project.id,
          disabled: Boolean(state.removingProjectId),
          title: t("overview.removeTitle", { id: project.id }),
          text: t("overview.remove"),
        });
        removeBtn.addEventListener("click", () => handlers.onRequestRemoveProject(project.id));
        actions.append(removeBtn);
      }
      const configBtn = el("button", {
        type: "button",
        class: "btn btn-tonal",
        text: t("overview.configurePerm"),
      });
      configBtn.addEventListener("click", () => handlers.onOpenProjectPermissions(project.id));
      actions.append(configBtn);
    }

    card.append(
      el("div", { class: "project-foot" }, [
        el("span", { text: confirmingRemove ? t("overview.removeConfirmHint") : summaryText }),
        actions,
      ])
    );
    container.append(card);
  }
}

// ============================================================
// 4. 活动记录面板
// ============================================================
export function renderActivityPanel(container, state, handlers) {
  container.replaceChildren();

  if (state.transportError) {
    container.append(renderSetupGuide(state, handlers));
    return;
  }

  if (state.activityUnsupported) {
    container.append(
      renderEmpty(
        t("activity.unsupportedTitle"),
        t("activity.unsupportedHint")
      )
    );
    return;
  }

  if (state.activityError) {
    container.append(renderEmpty(t("activity.loadFailed"), state.activityError));
    return;
  }

  if (state.activities.length === 0) {
    container.append(
      renderEmpty(t("activity.emptyTitle"), t("activity.emptyHint"))
    );
    return;
  }

  for (const item of state.activities) {
    const meta = getActivityStatusMeta(item.status);
    const card = el("article", { class: "activity-item" }, [
      el("div", { class: "activity-head" }, [
        el("span", { class: "activity-action", text: formatAction(item.action, item.actionLabel) }),
        el("span", { class: "tag", "data-tone": meta.tone, text: meta.label }),
      ]),
      el("div", { class: "activity-meta" }, [
        el("span", { text: item.projectId || t("activity.projectUnset") }),
        el("span", { text: item.source || item.connectionId || t("activity.sourceUnknown") }),
        el("span", { text: formatTime(item.createdAt) }),
      ]),
      el("p", { class: "activity-summary", text: item.summary || t("activity.noSummary") }),
    ]);

    if (item.log !== null && item.log !== undefined && item.log !== "") {
      const details = el("details", {
        class: "log-details",
        open: state.expandedActivityIds.has(item.id),
      });
      details.append(
        el("summary", { text: t("activity.expandLog") }),
        el("pre", { class: "log-pre", text: item.log })
      );
      details.addEventListener("toggle", () => {
        handlers.onToggleActivityLog(item.id, details.open);
      });
      card.append(details);
    }

    container.append(card);
  }

  if (state.activityNextCursor) {
    const loadBtn = el("button", {
      type: "button",
      class: "btn",
      disabled: state.loadingMoreActivity,
      text: state.loadingMoreActivity ? t("activity.loadingMore") : t("activity.loadMore"),
    });
    loadBtn.addEventListener("click", () => handlers.onLoadMoreActivity());
    container.append(el("div", { style: "text-align:center;margin-top:10px;" }, [loadBtn]));
  }
}
