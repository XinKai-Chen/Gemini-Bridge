// Gemini Bridge 页内嵌入式控制台（极简减法版 · Shadow DOM 隔离）
// 1. 输入框下方：极简单行条（品牌与状态点 + 项目/模式 + 仅出现时才显示的待确认徽章 + 记录 / 设置）
// 2. 输入框上方审批卡：标题与路径 + 默认收起的「查看改动」+「允许一次 / 后端提供的长期放行选项 / 拒绝」
// 3. 设置卡片：每次打开默认只显示摘要（「审批 / 完全放开」+「自动跳过网页自带确认卡」开关 + 折叠的「更多设置」）；
//    开启「完全放开」或「自动跳过网页自带确认卡」均弹出统一的勾选确认框，打钩后才可点确认。

import { orbitDuration, orbitStops, slideFrame, liquidFrame, capsuleOutline, flightAxis, flightScale } from "./island_motion.js";
import { scanGeminiConsentCards } from "./consent_detector.js";
import {
  TurnProgressTracker,
  buildDisplayTimeline,
  formatElapsedDuration,
  formatToolDuration,
  formatToolRowTitle,
} from "./turn_progress.js";
import {
  LANG_OPTIONS,
  getLang,
  getLangPref,
  loadCachedLangPref,
  onLangChange,
  setLangPref,
  syncLangFromDashboard,
  t as tr,
} from "./i18n.js";
import {
  GEMINI_CONNECTED_APPS_URL,
  describePolicySummary,
  el,
  formatAction,
  formatInstallCommand,
  formatRemaining,
  formatTime,
  isHighRiskItem,
  isWindowsPlatform,
  sampleProjectPath,
  renderDriveRootsControl,
} from "./renderers.js";

const TRI_OPTIONS = [
  { value: "allow", labelKey: "overlay.tri.allow" },
  { value: "ask", labelKey: "overlay.tri.ask" },
  { value: "deny", labelKey: "overlay.tri.deny" },
];

const STATUS_META = {
  pending: { labelKey: "overlay.status.pending", tone: "cobalt" },
  approved: { labelKey: "overlay.status.approved", tone: "ok" },
  running: { labelKey: "overlay.status.running", tone: "cobalt" },
  succeeded: { labelKey: "overlay.status.succeeded", tone: "ok" },
  failed: { labelKey: "overlay.status.failed", tone: "danger" },
  denied: { labelKey: "overlay.status.denied", tone: "danger" },
  cancelled: { labelKey: "overlay.status.cancelled", tone: "neutral" },
  interrupted: { labelKey: "overlay.status.interrupted", tone: "neutral" },
  expired: { labelKey: "overlay.status.expired", tone: "neutral" },
  stale: { labelKey: "overlay.status.stale", tone: "neutral" },
};

const OWNER_NOTE_STATUS_META = {
  queued: { labelKey: "overlay.noteStatus.queued", tone: "cobalt" },
  unassigned: { labelKey: "overlay.noteStatus.unassigned", tone: "warn" },
  delivered: { labelKey: "overlay.noteStatus.delivered", tone: "ok" },
  cancelled: { labelKey: "overlay.noteStatus.cancelled", tone: "neutral" },
  expired: { labelKey: "overlay.noteStatus.expired", tone: "neutral" },
};

const PROGRESS_STAGE_META = {
  explore: { labelKey: "overlay.progressStage.explore", tone: "cobalt" },
  plan: { labelKey: "overlay.progressStage.plan", tone: "cobalt" },
  edit: { labelKey: "overlay.progressStage.edit", tone: "warn" },
  verify: { labelKey: "overlay.progressStage.verify", tone: "ok" },
  blocked: { labelKey: "overlay.progressStage.blocked", tone: "danger" },
};

const SESSION_MODE_OPTIONS = [
  { value: "inherit", labelKey: "overlay.sessionMode.inherit" },
  { value: "readonly", labelKey: "overlay.sessionMode.readonly" },
  { value: "ask", labelKey: "overlay.sessionMode.ask" },
  { value: "disabled", labelKey: "overlay.sessionMode.disabled" },
];

const SESSION_MODE_BADGE_KEYS = {
  readonly: "overlay.sessionBadge.readonly",
  ask: "overlay.sessionBadge.ask",
  disabled: "overlay.sessionBadge.disabled",
};

const POLICY_LINKS = [
  {
    labelKey: "overlay.policyLinkApps",
    href: "https://developers.google.com/connected-apps/connected-apps-policy",
  },
  {
    labelKey: "overlay.policyLinkGuidelines",
    href: "https://support.google.com/gemini/answer/18481641",
  },
];

const ICON_PATHS = {
  shield: [
    ["path", { d: "M12 3l7 3v5c0 4.5-3 8.4-7 10-4-1.6-7-5.5-7-10V6l7-3Z" }],
    ["path", { d: "M9.2 12.2l1.9 1.9 3.8-4.1" }],
  ],
  bolt: [["path", { d: "M13 2L4.5 13.5h6L9.5 22 19.5 10.5h-6L13 2Z" }]],
  cloud: [
    ["path", { d: "M7.5 18.5h9.5a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.2 9.2 3.8 3.8 0 0 0 7.5 18.5Z" }],
  ],
  alert: [
    ["path", { d: "M12 3.5L21 19.5H3L12 3.5Z" }],
    ["path", { d: "M12 10v4.2" }],
    ["circle", { cx: "12", cy: "16.8", r: "0.75", fill: "currentColor", stroke: "none" }],
  ],
  clock: [
    ["circle", { cx: "12", cy: "12", r: "8.5" }],
    ["path", { d: "M12 7.5V12l3 2" }],
  ],
  sliders: [
    ["path", { d: "M4 7h10M18 7h2M4 17h4M12 17h8" }],
    ["circle", { cx: "16", cy: "7", r: "2" }],
    ["circle", { cx: "10", cy: "17", r: "2" }],
  ],
  close: [["path", { d: "M6.5 6.5l11 11M17.5 6.5l-11 11" }]],
  minus: [["path", { d: "M6 12h12" }]],
  chevLeft: [["path", { d: "M14.5 6.5L9 12l5.5 5.5" }]],
  chevRight: [["path", { d: "M9.5 6.5L15 12l-5.5 5.5" }]],
  edit: [
    ["path", { d: "M12 20h8" }],
    ["path", { d: "M16.5 4.5a2.1 2.1 0 0 1 3 3L8.5 18.5l-4 1 1-4 11-11Z" }],
  ],
  trash: [
    ["path", { d: "M4.5 7h15M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2" }],
    ["path", { d: "M7 7l.8 11.5a1.5 1.5 0 0 0 1.5 1.5h5.4a1.5 1.5 0 0 0 1.5-1.5L17 7" }],
  ],
  terminal: [
    ["rect", { x: "3.5", y: "5", width: "17", height: "14", rx: "2.5" }],
    ["path", { d: "M7.5 10l2.8 2.5-2.8 2.5M12.5 15h4" }],
  ],
  power: [
    ["path", { d: "M12 3.5v7.5" }],
    ["path", { d: "M7.2 6.8a7 7 0 1 0 9.6 0" }],
  ],
  spark: [
    [
      "path",
      {
        d: "M12 2.5C12.7 7.8 16.2 11.3 21.5 12C16.2 12.7 12.7 16.2 12 21.5C11.3 16.2 7.8 12.7 2.5 12C7.8 11.3 11.3 7.8 12 2.5Z",
        fill: "currentColor",
        stroke: "none",
      },
    ],
  ],
  plus: [["path", { d: "M12 5v14M5 12h14" }]],
  check: [["path", { d: "M5 12.5l4.5 4.5L19 7.5" }]],
  plug: [
    ["path", { d: "M12 22v-5" }],
    ["path", { d: "M9 8V2" }],
    ["path", { d: "M15 8V2" }],
    ["path", { d: "M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" }],
  ],
  folder: [
    ["path", { d: "M3.5 7.5a2 2 0 0 1 2-2h4.2l1.8 2H18.5a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-9Z" }],
  ],
  file: [
    ["path", { d: "M6.5 3.5h7.5l4.5 4.5v12.5a1.5 1.5 0 0 1-1.5 1.5h-10.5a1.5 1.5 0 0 1-1.5-1.5V5a1.5 1.5 0 0 1 1.5-1.5Z" }],
    ["path", { d: "M14 3.5V8h4.5" }],
  ],
  message: [
    ["path", { d: "M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.9A8 8 0 1 1 21 12Z" }],
  ],
  key: [
    ["circle", { cx: "7.5", cy: "15.5", r: "4.5" }],
    ["path", { d: "M10.8 12.2L20 3M16.5 6.5l2.5 2.5M14 9l2 2" }],
  ],
  refresh: [
    ["path", { d: "M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" }],
    ["path", { d: "M21 3v5h-5" }],
  ],
};

// Seti UI (MIT, jesseweed/seti-ui / VS Code theme-seti) 风格文件类型图标
const SETI_FILE_ICONS = {
  default: { vb: "0 0 24 24", c: "#8fa1b3", d: ["M6 2.8h7.4L19 8.4V19.6A1.6 1.6 0 0 1 17.4 21.2H6.6A1.6 1.6 0 0 1 5 19.6V4.4A1.6 1.6 0 0 1 6.6 2.8Zm.8 1.8v14.8h10.4V9.4h-4.6V4.6H6.8Zm2 6.8h6.4v1.4H8.8v-1.4Zm0 3.2h4.8V16H8.8v-1.4Z"] },
  python: { vb: "0 0 32 32", c: "#4ec9b0", d: ["M15.6 15.5h-2c-1.4 0-2.3.9-2.3 2.3v1.8c0 .2-.1.3-.3.3h-.9c-.9 0-1.6-.4-2-1.2-.3-.6-.5-1.2-.5-1.8-.1-1.1-.1-2.2.3-3.3.3-.9.9-1.6 1.9-1.8h5.8c.1 0 .3 0 .3-.1v-.5s-.2-.1-.3-.1h-3.4c-.3 0-.4-.1-.4-.4V9.4c0-.7.3-1.2.9-1.4.5-.2 1-.4 1.5-.5 1.2-.2 2.4-.2 3.6.1.5.1 1 .3 1.4.6.4.4.7.8.6 1.4v3.6c0 1.4-.8 2.2-2.2 2.2-.7.1-1.4.1-2 .1zm-2.8-6c0 .4.3.8.8.8.4 0 .8-.4.8-.8s-.4-.7-.8-.8c-.5 0-.8.4-.8.8zm3.6 7h2c1.4 0 2.3-.9 2.3-2.3v-1.8c0-.2.1-.3.3-.3h.9c.9 0 1.6.4 2 1.2.3.6.5 1.2.5 1.8.1 1.1.1 2.2-.3 3.3-.3.9-.9 1.6-1.9 1.8h-5.8c-.1 0-.3 0-.3.1v.5s.2.1.3.1h3.4c.3 0 .4.1.4.4v1.3c0 .7-.3 1.2-.9 1.4-.5.2-1 .4-1.5.5-1.2.2-2.4.2-3.6-.1-.5-.1-1-.3-1.4-.6-.4-.4-.7-.8-.6-1.4v-3.6c0-1.4.8-2.2 2.2-2.2.7-.1 1.4-.1 2-.1zm2.8 6c0-.4-.3-.8-.8-.8-.4 0-.8.4-.8.8s.4.7.8.8c.5 0 .8-.4.8-.8z"] },
  javascript: { vb: "0 0 32 32", c: "#e5c07b", d: ["M11.4 10h2.7v7.6c0 3.4-1.6 4.6-4.3 4.6-.6 0-1.5-.1-2-.3l.3-2.2c.4.2.9.3 1.4.3 1.1 0 1.9-.5 1.9-2.4V10zm5.1 9.2c.7.4 1.9.8 3 .8 1.3 0 1.9-.5 1.9-1.3s-.6-1.2-2-1.7c-2-.7-3.3-1.8-3.3-3.6 0-2.1 1.7-3.6 4.6-3.6 1.4 0 2.4.3 3.1.6l-.6 2.2c-.5-.2-1.3-.6-2.5-.6s-1.8.5-1.8 1.2c0 .8.7 1.1 2.2 1.7 2.1.8 3.1 1.9 3.1 3.6 0 2-1.6 3.7-4.9 3.7-1.4 0-2.7-.4-3.4-.7l.6-2.3z"] },
  typescript: { vb: "0 0 32 32", c: "#519aba", d: ["M15.6 11.8h-3.4V22H9.7V11.8H6.3V10h9.2v1.8zm7.7 7.1c0-.5-.2-.8-.5-1.1-.3-.3-.9-.5-1.7-.8-1.4-.4-2.5-.9-3.3-1.5-.7-.6-1.1-1.3-1.1-2.3 0-1 .4-1.8 1.3-2.4.8-.6 1.9-.9 3.2-.9 1.3 0 2.4.4 3.2 1.1.8.7 1.2 1.6 1.2 2.6h-2.3c0-.6-.2-1-.6-1.4-.4-.3-.9-.5-1.6-.5-.6 0-1.1.1-1.5.4-.4.3-.5.7-.5 1.1 0 .4.2.7.6 1 .4.3 1 .5 2 .8 1.3.4 2.3.9 3 1.5.7.6 1 1.4 1 2.4s-.4 1.9-1.2 2.4c-.8.6-1.9.9-3.2.9-1.3 0-2.5-.3-3.4-1s-1.5-1.6-1.4-2.9h2.4c0 .7.2 1.2.7 1.6.4.3 1.1.5 1.8.5s1.2-.1 1.5-.4c.2-.3.4-.7.4-1.1z"] },
  json: { vb: "0 0 32 32", c: "#e5c07b", d: ["M7.5 15.1c1.5 0 1.7-.8 1.7-1.5 0-.6-.1-1.1-.1-1.7S9 10.7 9 10.2c0-2.1 1.3-3 3.4-3h.8v1.9h-.4c-1 0-1.3.6-1.3 1.6 0 .4.1.8.1 1.3 0 .4.1.9.1 1.5 0 1.7-.7 2.3-1.9 2.6 1.2.3 1.9.9 1.9 2.6 0 .6-.1 1.1-.1 1.5 0 .4-.1.9-.1 1.2 0 1 .3 1.6 1.3 1.6h.4v1.9h-.8c-2 0-3.3-.8-3.3-3 0-.6 0-1.1.1-1.7.1-.6.1-1.2.1-1.7 0-.6-.2-1.5-1.7-1.5l-.1-1.9zm17 1.7c-1.5 0-1.7.9-1.7 1.5s.1 1.1.1 1.7c.1.6.1 1.2.1 1.7 0 2.2-1.4 3-3.4 3h-.8V23h.4c1 0 1.3-.6 1.3-1.6 0-.4 0-.8-.1-1.2 0-.5-.1-1-.1-1.5 0-1.7.7-2.3 1.9-2.6-1.2-.3-1.9-.9-1.9-2.6 0-.6.1-1.1.1-1.5.1-.5.1-.9.1-1.3 0-1-.4-1.5-1.3-1.6h-.4V7.2h.8c2.1 0 3.4.9 3.4 3 0 .6-.1 1.1-.1 1.7-.1.6-.1 1.2-.1 1.7 0 .7.2 1.5 1.7 1.5v1.7z"] },
  yml: { vb: "0 0 32 32", c: "#c678dd", d: ["M17.1 19.3c-.5 0-.8.1-1.1.1h-1.8c.4-4.3.7-8.5 1.1-12.8 1.2 0 2.2-.1 3.2 0 .3 0 .7.5.6.8-.3 2.3-.8 4.7-1.2 7-.2 1.6-.5 3.2-.8 4.9zm.4 4c.1 1.1-.8 2.1-2.1 2.2-1.3.1-2.5-.7-2.6-1.8-.1-1.2.8-2.1 2.2-2.2 1.4-.1 2.4.6 2.5 1.8z"] },
  html: { vb: "0 0 32 32", c: "#e37933", d: ["M8 15l6-5.6V12l-4.5 4 4.5 4v2.6L8 17v-2zm16 2.1l-6 5.6V20l4.6-4-4.6-4V9.3l6 5.6v2.2z"] },
  css: { vb: "0 0 32 32", c: "#519aba", d: ["M10.3 23.3l.8-4H8.6v-2.1h3l.5-2.5H9.5v-2.1h3.1l.8-3.9h2.8l-.8 3.9h2.8l.8-3.9h2.8l-.8 3.9h2.5v2.1h-2.9l-.6 2.5h2.6v2.1h-3l-.8 4H16l.8-4H14l-.8 4h-2.9zm6.9-6.1l.5-2.5h-2.8l-.5 2.5h2.8z"] },
  java: { vb: "0 0 32 32", c: "#e06c75", d: ["M22.0025 18.236C21.98 19 22.0212 20.0151 21.7215 20.8764C21.4593 21.7378 21.0099 22.5056 20.3732 23.1797C19.7366 23.8165 19.0062 24.3034 18.1823 24.6404C17.3583 24.94 16.73 25 15.598 25C14.466 25 13.4631 24.8839 12.4519 24.4718C11.4781 24.0224 10.6542 23.3857 9.98 22.5618L12.0025 19.9776C12.4145 20.5018 12.9201 20.9139 13.5193 21.2136C14.1186 21.5131 14.774 21.663 15.4856 21.663C16.4219 21.663 17.1523 21.3632 17.6766 20.764C18.201 20.1274 18.4631 19.191 18.4631 17.9551V7H22.0025V18.236Z"] },
  c: { vb: "0 0 32 32", c: "#519aba", d: ["M22.3 22.9q-1.07.572-2.22.863-1.14.292-2.39.292-3.73 0-5.91-2.16-2.18-2.17-2.18-5.89 0-3.72 2.18-5.89 2.18-2.18 5.91-2.18 1.24 0 2.39.292 1.16.291 2.22.863v3.22q-1.08-.76-2.12-1.11-1.03-.353-2.18-.353-2.07 0-3.24 1.37-1.18 1.37-1.18 3.79 0 2.4 1.18 3.78 1.18 1.37 3.24 1.37 1.14 0 2.18-.354 1.04-.354 2.12-1.11z"] },
  cpp: { vb: "0 0 32 32", c: "#519aba", d: ["M8.3 15.5c0-1.3.2-2.4.6-3.4.4-1 .9-1.8 1.6-2.5.7-.7 1.5-1.2 2.4-1.6s1.9-.5 2.9-.5 1.9.2 2.7.6c.8.4 1.5.9 2 1.4L18.3 12c-.4-.3-.7-.6-1.1-.7s-.8-.3-1.4-.3c-.5 0-.9.1-1.3.3-.4.2-.8.5-1.1.9s-.5.8-.7 1.4c-.2.6-.3 1.2-.3 1.9 0 1.5.3 2.6 1 3.3.7.8 1.5 1.2 2.6 1.2.5 0 1-.1 1.4-.3.4-.2.8-.5 1.1-.9l2.2 2.5c-.7.8-1.4 1.3-2.2 1.7-.8.4-1.7.6-2.7.6s-2-.2-2.9-.5-1.7-.8-2.4-1.5-1.1-1.7-1.5-2.7c-.5-1-.7-2.1-.7-3.4z","M18.2 12.9h-1.4v1.7h-1.6V16h1.6v1.8h1.4V16h1.6v-1.4h-1.6v-1.7zm6 1.6v-2h-1.7v2h-1.9v1.7h1.9v2.1h1.7v-2.1h1.9v-1.7h-1.9z"] },
  image: { vb: "0 0 32 32", c: "#c678dd", d: ["M21.3 17.2c1 0 1.8-.8 1.8-1.8s-.8-1.8-1.8-1.8-1.8.8-1.8 1.8.8 1.8 1.8 1.8zm-11.1-5.5v12.4h15.3V11.7H10.2zm.7.7h13.9v10.8l-3.6-4.1-2.2 2.6-4.4-4.7-3.7 4.6v-9.2zm9.8-4.5H6.5v10.8h1.9V9.6h12.3V7.9z"] },
  zip: { vb: "0 0 1200 1000", c: "#98c379", d: ["M846.4 813.2H353.6c-8.2 0-15-6.8-15-15v-595c0-8.2 6.8-15 15-15h492.7c8.2 0 15 6.8 15 15v595c.1 8.3-6.7 15-14.9 15z","M589.5 186.8h20.9v380.3h-20.9z","M594.7 210h61.6v20.8h-61.6zm0 43.4h61.6v20.8h-61.6zm0 43.4h61.6v20.8h-61.6zm0 43.4h61.6V361h-61.6zm0 44.1h61.6v20.8h-61.6zm0 43.4h61.6v20.8h-61.6zm0 43.4h61.6v20.8h-61.6zm0 43.4h61.6v20.8h-61.6z","M542 230.2h61.6V251H542zm0 43.4h61.6v20.8H542zm0 43.3h61.6v20.8H542zm0 44.2h61.6v20.8H542zm0 43.4h61.6v20.8H542zm0 43.4h61.6v20.8H542zm0 43.4h61.6v20.8H542zm0-304.5h61.6v20.8H542zm0 347.8h61.6v20.8H542zm132.3 160.8c-3.5-26.4-8.8-52.7-13.3-79-.2-1-.5-1.9-.9-2.9-6.7-14.5-24.6-20.7-60-20.5-35.5-.3-53.4 6-60 20.5-.4.9-.8 1.9-.9 2.9-4.5 26.3-9.8 52.6-13.3 79-2.5 18.8 13.7 30.7 41.1 31.8 10.8.4 21.7-.3 32.5 0h1.2c10.8-.2 21.7.5 32.5 0 27.4-1.1 43.6-13 41.1-31.8zM601 666.2h-2c-19.6.1-33.2-9.9-33.6-24.7-.4-15.4 13.8-26.3 34-26v.1h1.2v-.1c20.2-.3 34.4 10.5 34 26-.4 14.8-14 24.8-33.6 24.7z"] },
  xml: { vb: "0 0 32 32", c: "#e37933", d: ["M9.7 9.6c7.2-.1 12.9 6.2 12.7 12.7h-2.6c-.1-2.8-1-5.1-2.9-7.1s-4.4-2.9-7.1-2.9c-.1-.9-.1-1.8-.1-2.7zm8.6 12.8h-2.6c-.1-.5-.2-1.1-.3-1.6-.8-2.4-2.3-3.8-4.8-4.3-.2-.1-.4-.1-.7-.1-.2 0-.2-.1-.2-.2v-2.5c2.1 0 3.9.7 5.5 2 2 1.8 3 4 3.1 6.7zm-5.1-1.8c0 1-.8 1.8-1.8 1.8s-1.7-.8-1.8-1.8c0-1 .8-1.8 1.8-1.8s1.8.8 1.8 1.8z"] },
  db: { vb: "0 0 32 32", c: "#f55385", d: ["M16.4 14c-2.4 0-4.7-.1-7-.6-.6-.1-1.1-.4-1.7-.6-.3-.1-.4-.3-.4-.6V8.7c0-.2.1-.4.3-.4.7-.3 1.3-.6 2-.7C12.1 7 14.5 7 17 7c2 0 4.1.2 6 .7.4.1.9.3 1.3.5.3.1.4.3.4.6v3.5c0 .2-.2.4-.3.5-.4.2-.8.4-1.2.5-1.4.2-2.8.5-4.2.6-.9.1-1.8 0-2.6.1zm8.3.2v3.6c0 .2-.3.5-.5.5-.6.2-1.3.5-1.9.6-2.8.5-5.7.6-8.6.5-1.6-.1-3.3-.2-4.9-.7-.4-.1-.8-.3-1.2-.5-.2-.1-.3-.3-.3-.5v-3.5c2.9 1 5.8 1.1 8.7 1.1 2.9.1 5.8-.1 8.7-1.1zm0 5.6v3.5c0 .2-.3.5-.5.6-.8.3-1.6.6-2.4.7-4 .6-8 .6-12.1-.1-.7-.1-1.4-.4-2-.6-.3-.1-.4-.3-.4-.7v-3.4c2.8 1 5.7 1.1 8.7 1.1 2.9 0 5.8-.1 8.7-1.1z"] },
  git: { vb: "0 0 32 32", c: "#f05032", d: ["M7 16.2v-.3c.1-.5.4-.7.7-1.1l4.8-4.8.2-.2s.1 0 .1.1l1.8 1.8c.1.1.1.2 0 .3-.1.6.1 1.2.6 1.5.2.1.2.2.2.4v4.4c0 .2-.1.3-.2.4-.5.3-.8.9-.6 1.5.2.6.7 1 1.3 1 .6 0 1.1-.4 1.3-.9.2-.6 0-1.2-.5-1.6-.2-.1-.2-.2-.2-.4v-4.5h.1l1.6 1.6c.1.1.1.2.1.2v.6c.1.8.8 1.3 1.6 1.2.8-.1 1.4-.9 1.2-1.7-.1-.7-.9-1.2-1.6-1.1-.1 0-.2 0-.4-.1l-1.7-1.7c-.1-.1-.1-.2-.1-.3.2-.9-.7-1.8-1.6-1.6-.1 0-.3 0-.3-.1-.6-.6-1.2-1.2-1.8-1.7-.1-.1-.1-.2 0-.3.5-.4.9-.9 1.3-1.3.6-.6 1.2-.6 1.8 0l7.6 7.6c.6.6.6 1.2 0 1.8L17 24.2c-.3.3-.6.7-1.1.8h-.2c-.2-.1-.5-.2-.7-.4-.6-.6-1.3-1.2-1.9-1.9l-5.5-5.5c-.1-.3-.5-.6-.6-1z"] },
  docker: { vb: "0 0 32 32", c: "#519aba", d: ["M14.5 8.6h2v2h-2zm0 2.3h2v2h-2zm0 2.4h2v2h-2zm-2.3-2.4h2v2h-2zm0 2.4h2v2h-2zm-2.4-2.4h2v2h-2zm0 2.4h2v2h-2zm-2.3 0h2v2h-2zm9.4 0h2v2h-2z","M27.1 13.6c-.4-.1-.9-.2-1.3-.2-.5.1-.8-.1-1-.6-.2-.5-.5-.9-.9-1.2-.6-.7-1.2-.5-1.5.3-.2.7-.2 1.5-.1 2.2.2.9.1 1.1-.8 1.3-1.1.3-16.3.2-16.3.2-.2 0-.3.5-.3 1s.1 2 .4 2.7c1 2.2 2.7 3.8 5.2 4H15c2.9-.1 5.2-1.5 7.2-3.6.8-.9 1.5-1.9 2-3 .2-.4.5-.6.9-.7.7-.1 1.3-.2 1.8-.6.1-.2.3-.4.4-.5.7-.5.6-1.1-.2-1.3zm-14.9 5.1c.4 0 .8.3.8.8s-.3.8-.8.8c-.4 0-.8-.3-.8-.8s.4-.8.8-.8zm-4.9 2.2c.8-.1 1.6.1 2.3-.1.9-.3 1.6-.2 2.1.8.3.6 1 .9 1.7 1.3-2.2.3-4.6-.5-6.1-2z"] },
  config: { vb: "0 0 32 32", c: "#8fa1b3", d: ["M24.5 17.3c-.4-.1-.8-.3-1.1-.4 0-.7-.1-1.3-.1-2 0-.1.1-.1.1-.2.4-.2.7-.3 1.1-.5.4-.2.5-.6.4-1-.3-.7-.6-1.3-.9-2-.2-.4-.6-.6-1-.4-.4.2-.7.3-1.1.5-.1 0-.2 0-.2-.1-.2-.3-.5-.5-.7-.7-.2-.2-.5-.4-.7-.6.2-.4.3-.8.5-1.2.2-.5 0-.9-.5-1.1-.6-.1-1.3-.4-1.9-.6-.5-.2-.9 0-1.1.5-.1.4-.3.8-.4 1.1-.7 0-1.3.1-2 .1-.1 0-.1-.1-.2-.1-.2-.4-.3-.7-.5-1.1-.2-.4-.6-.5-1-.4-.7.3-1.3.6-2 .9-.4.2-.6.6-.4 1 .2.4.3.7.5 1.1 0 .1 0 .2-.1.2-.2.2-.4.3-.5.5-.3.3-.5.6-.8.9-.4-.1-.8-.3-1.1-.4-.5-.2-.9 0-1.1.5-.2.5-.5 1.2-.7 1.8-.2.6-.1.9.5 1.1.4.1.8.3 1.1.4 0 .7.1 1.3.1 2 0 .1-.1.1-.1.2-.4.2-.7.3-1.1.5-.4.2-.5.6-.4 1 .3.7.6 1.3.9 2 .2.4.6.6 1 .4.4-.2.7-.3 1.1-.5.1 0 .2 0 .2.1.2.3.5.5.7.7.2.2.5.4.7.6-.2.4-.3.8-.5 1.2-.2.5 0 .9.5 1.1.6.2 1.2.5 1.9.7.6.2.9.1 1.1-.5.1-.4.3-.8.4-1.1.7 0 1.3-.1 2-.1.1 0 .1.1.2.1.2.4.3.7.5 1.1.2.4.6.5 1 .4.7-.3 1.3-.6 2-.9.4-.2.6-.6.4-1-.2-.4-.3-.7-.5-1.1 0-.1 0-.2.1-.2.3-.2.5-.5.7-.7.2-.2.4-.5.6-.7.4.1.8.3 1.1.4.5.2.9 0 1.1-.5.2-.6.5-1.2.7-1.9.2-.5.1-.9-.5-1.1zm-7 2.1c-1.9.8-4 0-4.9-1.9-.8-1.9 0-4 1.9-4.9 1.9-.8 4 0 4.9 1.9.8 1.9 0 4-1.9 4.9z"] },
  markdown: { vb: "0 0 24 24", c: "#519aba", d: ["M2.5 17V7h2.3l3.2 4.3L11.2 7h2.3v10h-2.1v-6.4L8 15l-3.4-4.4V17H2.5Zm16.5-10v6.6h2.7L18 17.8l-3.7-4.2H17V7h2Z"] },
  shell: { vb: "0 0 24 24", c: "#67c26f", d: ["M4.2 6.8 11.4 12l-7.2 5.2 1.3 1.7L14.5 12 5.5 5.1 4.2 6.8ZM13 17h7.5v2H13v-2Z"] },
  folder: { vb: "0 0 24 24", c: "#e3b341", d: ["M3.5 6.5A2 2 0 0 1 5.5 4.5h4.1l1.9 2H18.5a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-11Z"] },
};

function resolveSetiFileIconKey(label, kind) {
  if (kind === "directory") return "folder";
  const name = String(label ?? "").trim().toLowerCase();
  if (!name) return "default";
  if (name === "dockerfile" || name.startsWith("dockerfile.")) return "docker";
  if (name.startsWith(".git")) return "git";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "default";
  const ext = name.slice(dot + 1);
  if (ext === "py" || ext === "pyw" || ext === "pyi") return "python";
  if (ext === "js" || ext === "mjs" || ext === "cjs" || ext === "jsx") return "javascript";
  if (ext === "ts" || ext === "mts" || ext === "cts" || ext === "tsx") return "typescript";
  if (ext === "md" || ext === "mdx" || ext === "markdown") return "markdown";
  if (ext === "sh" || ext === "bash" || ext === "zsh" || ext === "bat" || ext === "cmd" || ext === "ps1") return "shell";
  if (ext === "json" || ext === "jsonc" || ext === "jsonl") return "json";
  if (ext === "yml" || ext === "yaml") return "yml";
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "css" || ext === "scss" || ext === "less") return "css";
  if (ext === "java" || ext === "kt") return "java";
  if (ext === "c" || ext === "h") return "c";
  if (ext === "cpp" || ext === "cc" || ext === "cxx" || ext === "hpp") return "cpp";
  if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp" || ext === "gif" || ext === "svg" || ext === "ico") return "image";
  if (ext === "zip" || ext === "tar" || ext === "gz" || ext === "7z" || ext === "rar" || ext === "xpi") return "zip";
  if (ext === "xml" || ext === "plist" || ext === "xaml") return "xml";
  if (ext === "sql" || ext === "db" || ext === "sqlite" || ext === "sqlite3") return "db";
  if (ext === "toml" || ext === "ini" || ext === "cfg" || ext === "conf" || ext === "env") return "config";
  return "default";
}

function setiFileIcon(label, kind, size = 16) {
  const key = resolveSetiFileIconKey(label, kind);
  const spec = SETI_FILE_ICONS[key] ?? SETI_FILE_ICONS.default;
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", spec.vb);
  svg.setAttribute("fill", spec.c);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("data-gb-seti-icon", key);
  for (const d of spec.d) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

function svgIcon(name, size = 14, extraClass = "") {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.85");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (extraClass) svg.setAttribute("class", extraClass);
  for (const [tag, attrs] of ICON_PATHS[name] ?? []) {
    const n = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    svg.append(n);
  }
  return svg;
}

function actionIconName(action) {
  if (!action) return "terminal";
  if (action === "delete" || action === "delete_file") return "trash";
  if (action === "power" || action === "shutdown_pc" || action === "suspend_pc") return "power";
  if (
    action === "write" ||
    action === "write_file" ||
    action === "write_project_files" ||
    action === "apply_patch" ||
    action === "patch_project_files"
  ) return "edit";
  return "terminal";
}

function orbitGradient(high) {
  const stops = orbitStops(high).map(([degree, ...rgba]) => `rgba(${rgba.join(", ")}) ${degree}deg`);
  return `conic-gradient(from 0deg, ${stops.join(", ")})`;
}

const OVERLAY_CSS = `
:host {
  all: initial;
  display: block;
  width: 100%;
  font: 13px/1.5 "Google Sans", "Inter", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
  color: var(--ink);
  -webkit-font-smoothing: antialiased;
}

@keyframes gb-enter {
  from {
    opacity: 0;
    transform: translateY(5px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes gb-spin {
  to { transform: rotate(360deg); }
}

@keyframes gb-orbit {
  from { transform: translate(-50%, -50%) rotate(0deg); }
  to { transform: translate(-50%, -50%) rotate(360deg); }
}

.gb-root {
  --bg: #17191f;
  --bg-grad: linear-gradient(180deg, rgba(28, 30, 38, 0.96) 0%, rgba(20, 22, 27, 0.98) 100%);
  --bg-deep: #101217;
  --bg-elev: #22252e;
  --bg-hover: #2b2f3a;
  --border: rgba(255, 255, 255, 0.075);
  --border-strong: rgba(255, 255, 255, 0.145);
  --inner-highlight: inset 0 1px 0 rgba(255, 255, 255, 0.065);
  --ink: #f1f3f8;
  --ink-sec: #b9c0ce;
  --ink-muted: #7f8798;
  --cobalt: #3b71f3;
  --cobalt-grad: linear-gradient(180deg, #4b80ff 0%, #3164e3 100%);
  --cobalt-hover: linear-gradient(180deg, #5a8bff 0%, #3d70f0 100%);
  --cobalt-soft: rgba(75, 128, 255, 0.14);
  --cobalt-soft-grad: linear-gradient(155deg, rgba(75, 128, 255, 0.19) 0%, rgba(51, 103, 232, 0.08) 100%);
  --cobalt-ink: #a4c6ff;
  --ok: #6fd8a0;
  --ok-soft: rgba(111, 216, 160, 0.14);
  --warn: #f5c96e;
  --warn-soft: rgba(245, 201, 110, 0.14);
  --auto: #e6b76c;
  --auto-ink: #f3d299;
  --auto-soft: rgba(230, 183, 108, 0.12);
  --auto-border: rgba(230, 183, 108, 0.30);
  --auto-glow: rgba(230, 183, 108, 0.24);
  --danger: #f48c84;
  --danger-soft: rgba(244, 140, 132, 0.13);
  --danger-soft-grad: linear-gradient(155deg, rgba(238, 96, 86, 0.19) 0%, rgba(217, 48, 37, 0.08) 100%);
  --danger-solid: linear-gradient(180deg, #e5493f 0%, #c92d23 100%);
  --code-accent: #f4cd78;
  --diff-add-bg: rgba(111, 216, 160, 0.11);
  --diff-add-ink: #82e3af;
  --diff-del-bg: rgba(244, 140, 132, 0.12);
  --diff-del-ink: #f89f97;
  --diff-hunk-bg: rgba(138, 180, 248, 0.1);
  --diff-hunk-ink: #a4c6ff;
  --shadow: 0 18px 44px -12px rgba(0, 0, 0, 0.62), 0 2px 8px rgba(0, 0, 0, 0.28);
  --shadow-bar: 0 6px 20px -8px rgba(0, 0, 0, 0.45);
  --mono: "JetBrains Mono", "Roboto Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;

  color: var(--ink);
  width: 100%;
  box-sizing: border-box;
}

.gb-root[data-theme="light"] {
  --bg: #ffffff;
  --bg-grad: linear-gradient(180deg, #ffffff 0%, #f9fafd 100%);
  --bg-deep: #f3f6fb;
  --bg-elev: #ebf0f8;
  --bg-hover: #e1e8f3;
  --border: rgba(15, 23, 42, 0.085);
  --border-strong: rgba(15, 23, 42, 0.16);
  --inner-highlight: inset 0 1px 0 rgba(255, 255, 255, 0.9);
  --ink: #11141c;
  --ink-sec: #485060;
  --ink-muted: #727b8e;
  --cobalt: #3367e8;
  --cobalt-grad: linear-gradient(180deg, #4276f5 0%, #2a5cd9 100%);
  --cobalt-hover: linear-gradient(180deg, #4f81fa 0%, #3466e5 100%);
  --cobalt-soft: rgba(51, 103, 232, 0.1);
  --cobalt-soft-grad: linear-gradient(155deg, rgba(51, 103, 232, 0.12) 0%, rgba(51, 103, 232, 0.04) 100%);
  --cobalt-ink: #1f4ec7;
  --ok: #1d7a4a;
  --ok-soft: rgba(29, 122, 74, 0.11);
  --warn: #9f5900;
  --warn-soft: rgba(217, 130, 14, 0.13);
  --auto: #9c6a18;
  --auto-ink: #7d530e;
  --auto-soft: rgba(168, 114, 24, 0.10);
  --auto-border: rgba(168, 114, 24, 0.28);
  --auto-glow: rgba(168, 114, 24, 0.18);
  --danger: #c6352e;
  --danger-soft: rgba(198, 53, 46, 0.1);
  --danger-soft-grad: linear-gradient(155deg, rgba(217, 48, 37, 0.12) 0%, rgba(217, 48, 37, 0.04) 100%);
  --danger-solid: linear-gradient(180deg, #df3f35 0%, #c1281e 100%);
  --code-accent: #8f4f00;
  --diff-add-bg: rgba(29, 122, 74, 0.1);
  --diff-add-ink: #17603b;
  --diff-del-bg: rgba(198, 53, 46, 0.1);
  --diff-del-ink: #a5241e;
  --diff-hunk-bg: rgba(51, 103, 232, 0.08);
  --diff-hunk-ink: #2758d4;
  --shadow: 0 14px 36px -10px rgba(15, 23, 42, 0.15), 0 2px 8px rgba(15, 23, 42, 0.06);
  --shadow-bar: 0 4px 14px -6px rgba(15, 23, 42, 0.1);
}

*, *::before, *::after { box-sizing: border-box; }
button, select, input { font: inherit; color: inherit; }
button { cursor: pointer; }
button:disabled { cursor: not-allowed; opacity: 0.42; }
:focus-visible { outline: 2px solid var(--cobalt); outline-offset: 2px; }

.gb-stack {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.gb-stack > * {
  pointer-events: auto;
}

/* ========================================================
 * 1. 精致待审批卡（钴蓝 / 珊瑚红流光旋转光晕 + 丝滑边框）
 * ======================================================== */
.gb-approval {
  --orbit-dur: 5.6s;
  --orbit-grad: ${orbitGradient(false)};
  position: relative;
  isolation: isolate;
  border-radius: 18px;
  padding: 1.5px;
  box-shadow: var(--shadow);
}

.gb-approval[data-animate="true"] {
  animation: gb-enter 160ms cubic-bezier(0.2, 0.85, 0.25, 1);
}

:host([data-review-only]) .gb-approval {
  box-shadow: none;
  animation: none;
  overflow: clip;
}
:host([data-review-only]) .gb-approval-halo { display: none; }

.gb-approval[data-status="running"] {
  --orbit-dur: 3.4s;
}

.gb-approval[data-risk="high"] {
  --orbit-grad: ${orbitGradient(true)};
}

.gb-approval-halo,
.gb-approval-ring {
  position: absolute;
  pointer-events: none;
  overflow: hidden;
}

.gb-approval-halo {
  inset: -2px;
  border-radius: 20px;
  filter: blur(10px);
  opacity: 0.48;
  z-index: -2;
}

.gb-root[data-theme="light"] .gb-approval-halo {
  opacity: 0.34;
}

.gb-approval-ring {
  inset: 0;
  border-radius: 18px;
  z-index: -1;
}

.gb-approval-orbit {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 150%;
  min-width: 960px;
  min-height: 960px;
  aspect-ratio: 1;
  background: var(--orbit-grad);
  transform: translate(-50%, -50%) rotate(0deg);
  animation: gb-orbit var(--orbit-dur) linear infinite;
  will-change: transform;
}

.gb-approval-body {
  position: relative;
  border-radius: 16.5px;
  background: var(--bg);
  padding: 13px 15px;
}

@media (prefers-reduced-motion: reduce) {
  .gb-approval-orbit {
    animation: none;
    background: color-mix(in srgb, var(--cobalt) 42%, transparent);
  }
  .gb-approval[data-risk="high"] .gb-approval-orbit {
    background: color-mix(in srgb, var(--danger) 46%, transparent);
  }
}

.gb-apr-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 9px;
}

.gb-apr-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.gb-icon-badge {
  width: 24px;
  height: 24px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  background: var(--cobalt-soft);
  color: var(--cobalt-ink);
}
.gb-icon-badge[data-tone="auto"] { background: var(--auto-soft); color: var(--auto-ink); }
.gb-icon-badge[data-tone="danger"] { background: var(--danger-soft); color: var(--danger); }
.gb-icon-badge[data-tone="neutral"] { background: var(--bg-elev); color: var(--ink-sec); }

.gb-apr-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 560;
  letter-spacing: -0.01em;
  color: var(--ink);
  min-width: 0;
}

.gb-apr-right {
  display: flex;
  align-items: center;
  gap: 3px;
  flex: none;
}

.gb-pager {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 1px 4px;
  border-radius: 999px;
  background: var(--bg-elev);
  border: 1px solid var(--border);
  margin-right: 2px;
}

.gb-pager-num {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--ink-sec);
  padding: 0 2px;
}

.gb-mini-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--ink-muted);
  transition: background-color 0.14s ease, color 0.14s ease;
}
.gb-mini-btn:hover:not(:disabled) { background: var(--bg-elev); color: var(--ink); }

.gb-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 560;
  background: var(--bg-elev);
  color: var(--ink-sec);
  white-space: nowrap;
}
.gb-chip[data-tone="cobalt"] { background: var(--cobalt-soft); color: var(--cobalt-ink); }
.gb-chip[data-tone="ok"] { background: var(--ok-soft); color: var(--ok); }
.gb-chip[data-tone="warn"] { background: var(--warn-soft); color: var(--warn); }
.gb-chip[data-tone="auto"] { background: var(--auto-soft); color: var(--auto-ink); }
.gb-chip[data-tone="danger"] { background: var(--danger-soft); color: var(--danger); }

.gb-chip-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}

.gb-cmd-box {
  position: relative;
  background: var(--bg-deep);
  border: 1px solid var(--border);
  border-left: 2.5px solid color-mix(in srgb, var(--cobalt) 70%, transparent);
  border-radius: 11px;
  padding: 8px 12px;
  margin-bottom: 10px;
}
.gb-approval[data-risk="high"] .gb-cmd-box {
  border-left-color: color-mix(in srgb, var(--danger) 75%, transparent);
}

.gb-cmd-path {
  font-family: var(--mono);
  font-size: 12px;
  font-weight: 500;
  color: var(--code-accent);
  overflow-wrap: anywhere;
  line-height: 1.45;
}

.gb-cmd-code {
  display: flex;
  align-items: baseline;
  gap: 7px;
  font-family: var(--mono);
  font-size: 12.5px;
  font-weight: 520;
  color: var(--ink);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  line-height: 1.5;
}
.gb-cmd-prompt {
  color: var(--cobalt-ink);
  font-weight: 650;
  user-select: none;
  flex: none;
}
.gb-approval[data-risk="high"] .gb-cmd-prompt {
  color: var(--danger);
}
.gb-cmd-cwd {
  margin-top: 4px;
  font-family: var(--mono);
  font-size: 11px;
  color: var(--ink-muted);
  overflow-wrap: anywhere;
}

.gb-cmd-impact {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--ink-sec);
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.gb-diff-box {
  margin-bottom: 10px;
  border-radius: 11px;
  overflow: hidden;
  background: var(--bg-deep);
  border: 1px solid var(--border);
}

.gb-diff-pre {
  margin: 0;
  padding: 7px 0;
  max-height: 164px;
  overflow: auto;
  font-family: var(--mono);
  font-size: 11px;
  line-height: 1.5;
  tab-size: 2;
  scrollbar-width: thin;
}

.gb-diff-line { display: block; padding: 0 11px; white-space: pre; }
.gb-diff-line[data-kind="add"] { background: var(--diff-add-bg); color: var(--diff-add-ink); }
.gb-diff-line[data-kind="del"] { background: var(--diff-del-bg); color: var(--diff-del-ink); }
.gb-diff-line[data-kind="hunk"] { background: var(--diff-hunk-bg); color: var(--diff-hunk-ink); }

.gb-apr-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.gb-apr-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.gb-apr-actions {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-left: auto;
}

.gb-chev {
  transition: transform 0.16s ease;
  flex: none;
}
.gb-chev[data-open="true"] { transform: rotate(90deg); }

.gb-link-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.02);
  color: var(--ink-sec);
  font-size: 11.5px;
  font-weight: 500;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.gb-link-btn:hover { background: var(--bg-elev); border-color: var(--border-strong); color: var(--ink); }

.gb-btn-primary,
.gb-btn-tonal,
.gb-btn-danger,
.gb-btn-danger-solid,
.gb-btn-ghost {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  border-radius: 999px;
  font-size: 12.5px;
  line-height: 1;
  transition: transform 0.1s ease, filter 0.15s ease, background-color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}
.gb-btn-primary:active:not(:disabled),
.gb-btn-tonal:active:not(:disabled),
.gb-btn-danger:active:not(:disabled),
.gb-btn-danger-solid:active:not(:disabled) {
  transform: scale(0.975);
}

.gb-btn-primary {
  padding: 0 16px;
  border: 0;
  background: var(--cobalt-grad);
  color: #ffffff;
  font-weight: 580;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 4px 12px -4px rgba(51, 103, 232, 0.55);
}
.gb-btn-primary:hover:not(:disabled) {
  background: var(--cobalt-hover);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.28), 0 6px 16px -4px rgba(51, 103, 232, 0.65);
}

.gb-btn-tonal {
  padding: 0 14px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elev);
  color: var(--ink);
  font-weight: 520;
}
.gb-btn-tonal:hover:not(:disabled) { background: var(--bg-hover); border-color: rgba(255, 255, 255, 0.22); }

/* 极简分裂放行按钮：左半直接放行，右半小箭头切换「允许同类」↔「允许所有命令」 */
.gb-split-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}
.gb-split-btn {
  display: inline-flex;
  align-items: stretch;
  height: 30px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elev);
  overflow: hidden;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}
.gb-split-btn:hover {
  border-color: rgba(255, 255, 255, 0.24);
}
.gb-root[data-theme="light"] .gb-split-btn:hover {
  border-color: rgba(18, 22, 31, 0.24);
}
.gb-split-main,
.gb-split-caret {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  background: transparent;
  color: var(--ink);
  font-size: 12.5px;
  line-height: 1;
  transition: background-color 0.14s ease, color 0.14s ease;
}
.gb-split-main {
  padding: 0 10px 0 13px;
  font-weight: 520;
  white-space: nowrap;
}
.gb-split-caret {
  width: 26px;
  padding: 0 2px 0 0;
  border-left: 1px solid var(--border);
  color: var(--ink-sec);
}
.gb-split-main:hover:not(:disabled),
.gb-split-caret:hover:not(:disabled),
.gb-split-caret[aria-expanded="true"] {
  background: var(--bg-hover);
  color: var(--ink);
}
.gb-split-caret svg {
  transition: transform 0.16s ease;
  transform: rotate(90deg);
}
.gb-split-caret[aria-expanded="true"] svg {
  transform: rotate(-90deg);
}
.gb-split-menu {
  position: absolute;
  bottom: calc(100% + 7px);
  right: 0;
  min-width: 204px;
  padding: 5px;
  border-radius: 13px;
  background: var(--bg);
  border: 1px solid var(--border-strong);
  box-shadow: 0 14px 32px rgba(0, 0, 0, 0.44), 0 0 0 1px rgba(255, 255, 255, 0.04);
  display: flex;
  flex-direction: column;
  gap: 2px;
  z-index: 40;
  animation: gb-enter 0.14s ease both;
}
.gb-root[data-theme="light"] .gb-split-menu {
  box-shadow: 0 12px 28px rgba(18, 22, 31, 0.16);
}
.gb-split-opt {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  padding: 7px 9px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--ink);
  text-align: left;
  transition: background-color 0.12s ease;
}
.gb-split-opt:hover {
  background: var(--bg-elev);
}
.gb-split-opt[aria-checked="true"] {
  background: var(--cobalt-soft);
}
.gb-split-opt-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.gb-split-opt-title {
  font-size: 12px;
  font-weight: 560;
  color: var(--ink);
}
.gb-split-opt[aria-checked="true"] .gb-split-opt-title {
  color: var(--cobalt-ink);
}
.gb-split-opt-hint {
  font-size: 10.5px;
  color: var(--ink-muted);
  line-height: 1.35;
}
.gb-split-check {
  font-size: 11px;
  color: var(--cobalt-ink);
  font-weight: 650;
  padding-top: 1px;
  flex: none;
}

/* 设置抽屉内已放行同类命令前缀小标签 */
.gb-prefix-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  padding: 2px 0 6px;
}
.gb-prefix-label {
  font-size: 11px;
  color: var(--ink-muted);
}
.gb-prefix-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px 2px 8px;
  border-radius: 999px;
  background: var(--cobalt-soft);
  color: var(--cobalt-ink);
  font-family: var(--mono);
  font-size: 11px;
  line-height: 1.3;
}
.gb-prefix-del {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: inherit;
  font-size: 12px;
  line-height: 1;
  opacity: 0.72;
}
.gb-prefix-del:hover:not(:disabled) {
  opacity: 1;
  background: rgba(255, 255, 255, 0.14);
}

.gb-btn-danger {
  padding: 0 14px;
  border: 1px solid color-mix(in srgb, var(--danger) 24%, transparent);
  background: var(--danger-soft);
  color: var(--danger);
  font-weight: 560;
}
.gb-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--danger) 22%, transparent);
  border-color: color-mix(in srgb, var(--danger) 42%, transparent);
}

.gb-btn-danger-solid {
  padding: 0 18px;
  border: 0;
  background: var(--danger-solid);
  color: #ffffff;
  font-weight: 580;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.2), 0 4px 14px -4px rgba(217, 48, 37, 0.55);
}
.gb-btn-danger-solid:hover:not(:disabled) { filter: brightness(1.08); }
.gb-btn-danger-solid:disabled { box-shadow: none; }

.gb-btn-ghost {
  padding: 0 12px;
  border: 0;
  background: transparent;
  color: var(--ink-muted);
  font-size: 12px;
  font-weight: 500;
}
.gb-btn-ghost:hover:not(:disabled) { background: var(--bg-elev); color: var(--ink); }

.gb-running-inline {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 30px;
  padding: 0 4px;
  color: var(--ink-sec);
  font-size: 12.5px;
  font-weight: 500;
}

.gb-spinner {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 1.75px solid var(--border-strong);
  border-top-color: var(--ink);
  animation: gb-spin 0.78s linear infinite;
  flex: none;
}

@media (prefers-reduced-motion: reduce) {
  .gb-spinner { animation: none; }
}

/* ========================================================
 * 2. 轻量弹出抽屉（权限设置 / 最近记录）+ 统一勾选确认框
 * ======================================================== */
.gb-drawer {
  background: var(--bg);
  border: 1px solid var(--border-strong);
  border-radius: 18px;
  box-shadow:
    0 0 26px -8px rgba(75, 128, 255, 0.18),
    var(--shadow);
  overflow: visible;
  display: flex;
  flex-direction: column;
  max-height: var(--gb-top-max-h, 468px);
}

.gb-drawer[data-animate="true"] {
  animation: gb-enter 160ms cubic-bezier(0.2, 0.85, 0.25, 1);
}

.gb-drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px 10px 15px;
  border-bottom: 1px solid var(--border);
}

.gb-drawer-title {
  font-size: 13px;
  font-weight: 580;
  letter-spacing: -0.01em;
  color: var(--ink);
  display: flex;
  align-items: center;
  gap: 8px;
}

.gb-drawer-body {
  padding: 14px 15px;
  overflow: auto;
  scrollbar-width: thin;
}

.gb-select-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.gb-proj-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px 0 10px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elev);
  color: var(--ink);
  font-size: 11.5px;
  font-weight: 560;
  transition: background-color 0.14s ease, border-color 0.14s ease;
}
.gb-proj-trigger:hover { background: var(--bg-hover); }
.gb-proj-trigger[data-accent="cobalt"] {
  background: var(--cobalt-soft);
  border-color: color-mix(in srgb, var(--cobalt) 42%, var(--border));
  color: var(--cobalt-ink);
}
.gb-proj-trigger[data-accent="cobalt"]:hover {
  background: color-mix(in srgb, var(--cobalt) 22%, transparent);
}

.gb-proj-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  min-width: 212px;
  max-width: 300px;
  padding: 4px;
  border-radius: 12px;
  background: var(--bg);
  border: 1px solid var(--border-strong);
  box-shadow: var(--inner-highlight), var(--shadow);
  z-index: 40;
  display: flex;
  flex-direction: column;
  gap: 2px;
  animation: gb-enter 120ms cubic-bezier(0.2, 0.85, 0.25, 1);
}

.gb-proj-row {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
}

.gb-proj-row > .gb-proj-item {
  flex: 1;
  min-width: 0;
}

.gb-proj-del-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--ink-muted);
  opacity: 0.68;
  transition: background-color 0.12s ease, color 0.12s ease, opacity 0.12s ease;
}
.gb-proj-row:hover .gb-proj-del-btn,
.gb-proj-del-btn:focus-visible {
  opacity: 1;
}
.gb-proj-del-btn:hover:not(:disabled) {
  background: var(--danger-soft);
  color: var(--danger);
  opacity: 1;
}
.gb-proj-del-btn:disabled {
  opacity: 0.38;
  cursor: wait;
}

.gb-proj-confirm-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  padding: 5px 8px;
  border-radius: 8px;
  background: var(--danger-soft);
  border: 1px solid color-mix(in srgb, var(--danger) 28%, transparent);
}
.gb-proj-confirm-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 560;
  color: var(--danger);
}
.gb-proj-confirm-acts {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.gb-proj-confirm-ok,
.gb-proj-confirm-cancel {
  height: 22px;
  padding: 0 7px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 560;
  line-height: 1;
}
.gb-proj-confirm-ok {
  border: 0;
  background: var(--danger-solid);
  color: #fff;
}
.gb-proj-confirm-ok:hover:not(:disabled) { filter: brightness(1.08); }
.gb-proj-confirm-ok:disabled { opacity: 0.55; cursor: wait; }
.gb-proj-confirm-cancel {
  border: 1px solid var(--border-strong);
  background: var(--bg-elev);
  color: var(--ink-sec);
}
.gb-proj-confirm-cancel:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--ink);
}

.gb-proj-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 6px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--ink-sec);
  font-size: 12px;
  font-weight: 500;
  text-align: left;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.gb-proj-item:hover { background: var(--bg-elev); color: var(--ink); }
.gb-proj-item[aria-selected="true"] {
  background: var(--cobalt-soft);
  color: var(--cobalt-ink);
  font-weight: 580;
}
.gb-proj-item-main {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
}
.gb-proj-item-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gb-proj-default {
  flex: none;
  padding: 1px 5px;
  border-radius: 999px;
  background: var(--bg-elev);
  border: 1px solid var(--border);
  font-size: 10px;
  font-weight: 550;
  color: var(--ink-muted);
}
.gb-proj-sep {
  height: 1px;
  margin: 3px 6px;
  background: var(--border);
}
.gb-proj-add {
  color: var(--cobalt-ink);
  font-weight: 560;
  justify-content: flex-start;
  gap: 6px;
}
.gb-proj-add:hover {
  background: var(--cobalt-soft);
  color: var(--cobalt-ink);
}

.gb-select {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elev);
  color: var(--ink);
  font-size: 11.5px;
  font-weight: 550;
  cursor: pointer;
}
.gb-select option { background: var(--bg); color: var(--ink); }

.gb-mode-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 10px;
}
@media (max-width: 520px) {
  .gb-mode-grid { grid-template-columns: 1fr; }
}

.gb-mode-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  padding: 12px 13px;
  border-radius: 14px;
  border: 1px solid var(--border);
  background: var(--bg-deep);
  text-align: left;
  transition: border-color 0.16s ease, background-color 0.16s ease, transform 0.14s ease, box-shadow 0.16s ease;
}
.gb-mode-card:hover:not(:disabled) {
  background: var(--bg-elev);
  border-color: var(--border-strong);
  transform: translateY(-1px);
}
.gb-mode-card[aria-checked="true"] {
  background: var(--cobalt-soft);
  border-color: color-mix(in srgb, var(--cobalt) 52%, transparent);
  box-shadow: 0 0 18px -6px rgba(59, 113, 243, 0.34);
}
.gb-mode-card[data-auto="true"][aria-checked="true"] {
  background: var(--auto-soft);
  border-color: color-mix(in srgb, var(--auto) 48%, transparent);
  box-shadow: 0 0 18px -6px var(--auto-glow);
}
.gb-mode-card[data-danger="true"][aria-checked="true"] {
  background: var(--danger-soft);
  border-color: color-mix(in srgb, var(--danger) 50%, transparent);
  box-shadow: 0 0 18px -6px rgba(229, 73, 63, 0.32);
}

.gb-mode-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
}

.gb-mode-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  font-weight: 580;
  color: var(--ink);
}
.gb-mode-desc {
  font-size: 11.5px;
  color: var(--ink-muted);
  line-height: 1.48;
}
.gb-mode-card[aria-checked="true"] .gb-mode-desc { color: var(--ink-sec); }

.gb-custom-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  margin-bottom: 10px;
  border-radius: 11px;
  background: var(--bg-deep);
  border: 1px solid var(--border-strong);
  font-size: 12px;
  color: var(--ink-sec);
  line-height: 1.45;
}
.gb-custom-summary[data-elevated="true"] {
  background: var(--auto-soft);
  border-color: var(--auto-border);
  color: var(--auto-ink);
}

/* 摘要区单行开关：自动跳过网页权限确认 */
.gb-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 13px;
  margin-bottom: 10px;
  border-radius: 13px;
  background: var(--bg-deep);
  border: 1px solid var(--border);
  transition: border-color 0.15s ease;
}
.gb-switch-row[data-on="true"] {
  border-color: color-mix(in srgb, var(--cobalt) 36%, var(--border));
}

.gb-switch-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.gb-switch-info { min-width: 0; }
.gb-switch-title { font-size: 12.5px; font-weight: 540; color: var(--ink); }
.gb-switch-detail { margin-top: 4px; font-size: 11.5px; line-height: 1.45; color: var(--ink-muted); overflow-wrap: anywhere; }

.gb-risk-tip {
  padding: 10px 12px;
  border-radius: 11px;
  background: color-mix(in srgb, var(--cobalt) 10%, var(--bg-elev));
  border: 1px solid color-mix(in srgb, var(--cobalt) 22%, var(--border));
  color: var(--ink);
  font-size: 12px;
  line-height: 1.55;
}
.gb-risk-tip strong {
  display: block;
  margin-bottom: 3px;
  font-size: 12px;
  font-weight: 600;
  color: var(--cobalt-ink);
}
.gb-risk-tip p {
  margin: 0;
  color: var(--ink);
}

.gb-risk-warning {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--ink-muted);
}
.gb-risk-warning strong {
  display: block;
  font-size: 12px;
  font-weight: 600;
  color: var(--danger);
}
.gb-risk-warning p {
  margin: 0;
}
.gb-risk-warning a {
  color: var(--cobalt-ink);
  font-weight: 500;
  text-decoration: none;
  white-space: nowrap;
}
.gb-risk-warning a:hover {
  text-decoration: underline;
}

.gb-toggle-pill {
  position: relative;
  width: 40px;
  height: 22px;
  flex: none;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elev);
  padding: 0;
  transition: background-color 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease;
}
.gb-toggle-pill::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--ink-muted);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
  transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1), background-color 0.18s ease;
}
.gb-toggle-pill[aria-checked="true"] {
  background: var(--cobalt-grad);
  border-color: transparent;
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--cobalt) 18%, transparent);
}
.gb-toggle-pill[aria-checked="true"]::after {
  transform: translateX(18px);
  background: #ffffff;
}

/* 统一风险勾选确认盒（精致暗黑自定义复选框 + 均匀柔红光晕，未勾选不可点确认） */
.gb-risk-confirm {
  background: var(--bg-deep);
  border: 1px solid color-mix(in srgb, var(--danger) 44%, var(--border));
  border-radius: 14px;
  padding: 15px 16px;
  box-shadow: 0 0 22px -6px rgba(229, 73, 63, 0.24);
  display: flex;
  flex-direction: column;
  gap: 12px;
  animation: gb-enter 150ms cubic-bezier(0.2, 0.85, 0.25, 1);
}

.gb-risk-head {
  display: flex;
  align-items: center;
  gap: 9px;
}

.gb-risk-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--danger);
}

.gb-risk-msg {
  margin: 0;
  font-size: 13px;
  color: var(--ink);
  line-height: 1.58;
}

.gb-risk-check {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 11px;
  background: var(--bg);
  border: 1px solid var(--border);
  font-size: 12.5px;
  color: var(--ink-sec);
  cursor: pointer;
  user-select: none;
  transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
}
.gb-risk-check:hover {
  border-color: var(--border-strong);
  color: var(--ink);
}
.gb-risk-check[data-checked="true"] {
  border-color: color-mix(in srgb, var(--danger) 48%, transparent);
  background: color-mix(in srgb, var(--danger) 8%, var(--bg));
  color: var(--ink);
}

.gb-risk-check input[type="checkbox"] {
  appearance: none;
  -webkit-appearance: none;
  position: relative;
  width: 17px;
  height: 17px;
  margin: 0;
  flex: none;
  border-radius: 5px;
  border: 1.5px solid var(--border-strong);
  background: var(--bg-deep);
  cursor: pointer;
  transition: background-color 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}
.gb-risk-check:hover input[type="checkbox"] {
  border-color: color-mix(in srgb, var(--danger) 65%, var(--border-strong));
}
.gb-risk-check input[type="checkbox"]:checked {
  border-color: #df3f35;
  background: #df3f35;
  box-shadow: 0 0 0 3px rgba(223, 63, 53, 0.2);
}
.gb-risk-check input[type="checkbox"]:checked::after {
  content: "";
  position: absolute;
  left: 5px;
  top: 2px;
  width: 4.5px;
  height: 8.5px;
  border: solid #ffffff;
  border-width: 0 2px 2px 0;
  transform: rotate(42deg);
}

.gb-risk-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

/* 添加工作区表单 & 空状态卡片 */
.gb-empty-box {
  background: var(--bg-deep);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 18px 16px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
}
.gb-empty-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink);
}
.gb-empty-sub {
  margin: 0 0 4px;
  font-size: 12px;
  color: var(--ink-muted);
  line-height: 1.55;
}

.gb-ws-box {
  background: var(--bg-deep);
  border: 1px solid color-mix(in srgb, var(--cobalt) 36%, var(--border));
  border-radius: 14px;
  padding: 15px 16px;
  display: flex;
  flex-direction: column;
  gap: 11px;
  animation: gb-enter 150ms cubic-bezier(0.2, 0.85, 0.25, 1);
}
.gb-ws-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.gb-ws-head-main {
  display: flex;
  align-items: center;
  gap: 9px;
}
.gb-ws-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--ink);
}
.gb-ws-hint {
  margin: 0;
  font-size: 11.5px;
  color: var(--ink-muted);
  line-height: 1.48;
}
.gb-ws-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.gb-ws-label {
  font-size: 11.5px;
  font-weight: 560;
  color: var(--ink-sec);
}
.gb-ws-path-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.gb-ws-path-row .gb-ws-input {
  flex: 1 1 auto;
  min-width: 0;
}
.gb-ws-browse-btn {
  flex: 0 0 auto;
  height: 34px;
  padding: 0 11px;
  border-radius: 9px;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--ink);
  font: 500 12px/1 var(--sans);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.gb-ws-browse-btn:hover:not(:disabled) {
  background: var(--surface-hover);
  border-color: color-mix(in srgb, var(--cobalt) 48%, var(--border-strong));
  color: var(--cobalt-hi);
}
.gb-ws-browse-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.gb-ws-input {
  width: 100%;
  box-sizing: border-box;
  height: 34px;
  padding: 0 11px;
  border-radius: 9px;
  border: 1px solid var(--border-strong);
  background: var(--bg);
  color: var(--ink);
  font: 12.5px/1.4 var(--mono);
  outline: none;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.gb-ws-input::placeholder {
  color: var(--ink-muted);
  font-family: inherit;
}
.gb-ws-input:focus {
  border-color: var(--cobalt);
  box-shadow: 0 0 0 3px var(--cobalt-soft);
}
.gb-ws-input:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.gb-ws-check {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 8px 11px;
  border-radius: 10px;
  background: var(--bg);
  border: 1px solid var(--border);
  font-size: 12px;
  color: var(--ink-sec);
  cursor: pointer;
  user-select: none;
  transition: border-color 0.14s ease, background-color 0.14s ease, color 0.14s ease;
}
.gb-ws-check:hover {
  border-color: var(--border-strong);
  color: var(--ink);
}
.gb-ws-check[data-checked="true"] {
  border-color: color-mix(in srgb, var(--cobalt) 46%, transparent);
  background: color-mix(in srgb, var(--cobalt) 8%, var(--bg));
  color: var(--ink);
}
.gb-ws-check input[type="checkbox"] {
  appearance: none;
  -webkit-appearance: none;
  position: relative;
  width: 16px;
  height: 16px;
  margin: 0;
  flex: none;
  border-radius: 5px;
  border: 1.5px solid var(--border-strong);
  background: var(--bg-deep);
  cursor: pointer;
  transition: background-color 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}
.gb-ws-check input[type="checkbox"]:checked {
  border-color: var(--cobalt);
  background: var(--cobalt);
  box-shadow: 0 0 0 3px var(--cobalt-soft);
}
.gb-ws-check input[type="checkbox"]:checked::after {
  content: "";
  position: absolute;
  left: 4.5px;
  top: 1.5px;
  width: 4px;
  height: 8px;
  border: solid #ffffff;
  border-width: 0 2px 2px 0;
  transform: rotate(42deg);
}
.gb-ws-error {
  padding: 8px 10px;
  border-radius: 9px;
  background: var(--danger-soft);
  border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent);
  color: var(--danger);
  font-size: 12px;
  line-height: 1.48;
}
.gb-ws-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.gb-more-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px 4px 4px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--ink-muted);
  font-size: 12px;
  font-weight: 500;
  transition: color 0.14s ease, background-color 0.14s ease;
}
.gb-more-toggle:hover { color: var(--ink); background: var(--bg-elev); }

.gb-advanced-wrap {
  margin-top: 10px;
  padding-top: 11px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.gb-perm-cols {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
@media (max-width: 620px) {
  .gb-perm-cols { grid-template-columns: 1fr; }
}

.gb-box {
  background: var(--bg-deep);
  border: 1px solid var(--border);
  border-radius: 13px;
  padding: 11px 13px;
}
.gb-box-danger { border-color: color-mix(in srgb, var(--danger) 30%, var(--border)); }

.gb-box-title {
  margin: 0 0 8px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ink-muted);
}
.gb-box-danger .gb-box-title { color: var(--danger); }

.gb-prow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 0;
}
.gb-prow + .gb-prow { border-top: 1px solid var(--border); }
.gb-prow-info { min-width: 0; }
.gb-prow-name { font-size: 12.5px; font-weight: 520; color: var(--ink); }
.gb-prow-sub { font-size: 11px; color: var(--ink-muted); line-height: 1.35; }
.gb-prow-sub.warn { color: var(--danger); }

.gb-tri {
  display: inline-grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 2px;
  padding: 2px;
  border-radius: 999px;
  background: var(--bg);
  border: 1px solid var(--border);
  flex: none;
}

.gb-tri-btn {
  padding: 3px 8px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--ink-muted);
  font-size: 11px;
  font-weight: 500;
  transition: background-color 0.14s ease, color 0.14s ease;
}
.gb-tri-btn:hover:not(:disabled) { color: var(--ink); }
.gb-tri-btn[aria-checked="true"][data-v="allow"] { background: var(--ok-soft); color: var(--ok); font-weight: 600; }
.gb-tri-btn[aria-checked="true"][data-v="ask"] { background: var(--cobalt-soft); color: var(--cobalt-ink); font-weight: 600; }
.gb-tri-btn[aria-checked="true"][data-v="deny"] { background: var(--danger-soft); color: var(--danger); font-weight: 600; }

.gb-perm-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.gb-list-row {
  background: var(--bg-deep);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 10px 12px;
  margin-bottom: 8px;
}
.gb-list-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 3px;
}
.gb-log-details { margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--border); }
.gb-log-details summary { cursor: pointer; font-size: 11.5px; color: var(--cobalt-ink); }
.gb-log-pre {
  margin: 6px 0 0;
  padding: 7px 9px;
  border-radius: 9px;
  background: var(--bg);
  border: 1px solid var(--border);
  font-family: var(--mono);
  font-size: 11px;
  max-height: 130px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.gb-empty {
  text-align: center;
  padding: 20px 12px;
  color: var(--ink-muted);
  font-size: 12.5px;
}

/* ========================================================
 * 3. 输入框下方精致浮岛单行控制条 + 同款旋转流光光晕（调用 MCP 时亮起）
 * ======================================================== */
.gb-bar-shell {
  --bar-orbit-dur: ${orbitDuration(false)}ms;
  --bar-orbit-grad: ${orbitGradient(false)};
  position: relative;
  isolation: isolate;
  width: 100%;
  border-radius: 999px;
  padding: 1.5px;
}

.gb-bar-shell[data-liquid] .gb-bar {
  background: transparent !important;
  border-color: transparent !important;
  box-shadow: none !important;
  transition: none !important;
  transform: translateX(var(--gb-drift));
}
.gb-bar-shell[data-liquid] {
  filter: drop-shadow(0 3px 5px rgba(0,0,0,.16));
}
.gb-bar-shell[data-liquid]::before {
  content: "";
  position: absolute;
  inset: 0 var(--gb-bleed);
  pointer-events: none;
  background: var(--bg);
  clip-path: var(--gb-outline);
}
.gb-bar-shell[data-liquid]:has(.gb-bar[data-island="true"])::before {
  background: #090a0e;
}
.gb-root[data-theme="light"] .gb-bar-shell[data-liquid]::before {
  background: white;
}
.gb-bar-shell[data-call-mode="pending"] {
  --bar-orbit-dur: ${orbitDuration(true)}ms;
}

.gb-bar-shell[data-risk="high"] {
  --bar-orbit-grad: ${orbitGradient(true)};
}

.gb-bar-halo,
.gb-bar-ring {
  --glow-op: 1;
  position: absolute;
  pointer-events: none;
  overflow: hidden;
  border-radius: 999px;
  opacity: var(--glow-op);
}

.gb-bar-halo {
  --glow-op: 0.54;
  inset: -2px;
  filter: blur(10px);
  z-index: -2;
}

.gb-root[data-theme="light"] .gb-bar-halo {
  --glow-op: 0.36;
}

.gb-bar-ring {
  inset: 0;
  z-index: -1;
}

.gb-bar-shell[data-glow="on"] .gb-bar-halo,
.gb-bar-shell[data-glow="on"] .gb-bar-ring {
  animation: gb-bar-glow-in 340ms ease-out both;
}

.gb-bar-shell[data-glow="fading"] .gb-bar-halo,
.gb-bar-shell[data-glow="fading"] .gb-bar-ring {
  animation: gb-bar-glow-out 1100ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}

/* 上方弹出卡片时，下方灵动岛/控制条光晕暂停旋转，转为柔和对称的静止光环 */
.gb-bar-shell[data-glow-paused="true"] .gb-bar-orbit {
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  aspect-ratio: auto;
  transform: none;
  animation: none;
  background: linear-gradient(
    90deg,
    rgba(62, 118, 255, 0.24) 0%,
    rgba(104, 162, 255, 0.68) 32%,
    rgba(168, 208, 255, 0.84) 50%,
    rgba(104, 162, 255, 0.68) 68%,
    rgba(62, 118, 255, 0.24) 100%
  );
}
.gb-bar-shell[data-glow-paused="true"][data-risk="high"] .gb-bar-orbit {
  background: linear-gradient(
    90deg,
    rgba(235, 92, 82, 0.24) 0%,
    rgba(244, 128, 118, 0.68) 32%,
    rgba(255, 184, 176, 0.84) 50%,
    rgba(244, 128, 118, 0.68) 68%,
    rgba(235, 92, 82, 0.24) 100%
  );
}
.gb-bar-shell[data-glow-paused="true"] .gb-bar-halo {
  --glow-op: 0.34;
}
.gb-bar-shell[data-glow-paused="true"] .gb-bar-live-dot {
  animation: none;
}
.gb-root[data-theme="light"] .gb-bar-shell[data-glow-paused="true"] .gb-bar-halo {
  --glow-op: 0.22;
}

.gb-bar-orbit {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 150%;
  min-width: 960px;
  min-height: 960px;
  aspect-ratio: 1;
  background: var(--bar-orbit-grad);
  transform: translate(-50%, -50%) rotate(0deg);
  animation: gb-orbit var(--bar-orbit-dur) linear infinite;
  will-change: transform;
}

@keyframes gb-bar-glow-in {
  from { opacity: 0; }
  to { opacity: var(--glow-op, 1); }
}

@keyframes gb-bar-glow-out {
  from { opacity: var(--glow-op, 1); }
  to { opacity: 0; }
}

@keyframes gb-bar-border-return {
  from { border-color: transparent; }
  to { border-color: var(--border-strong); }
}

@keyframes gb-bar-island-border-return {
  from { border-color: transparent; }
  to { border-color: var(--island-border, rgba(255, 255, 255, 0.26)); }
}

@keyframes gb-live-pulse {
  0% { box-shadow: 0 0 0 0 rgba(104, 162, 255, 0.65); }
  70% { box-shadow: 0 0 0 5px rgba(104, 162, 255, 0); }
  100% { box-shadow: 0 0 0 0 rgba(104, 162, 255, 0); }
}

@media (prefers-reduced-motion: reduce) {
  .gb-bar-orbit {
    animation: none;
    background: color-mix(in srgb, var(--cobalt) 44%, transparent);
  }
  .gb-bar-shell[data-risk="high"] .gb-bar-orbit {
    background: color-mix(in srgb, var(--danger) 48%, transparent);
  }
}

.gb-bar {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px 5px 13px;
  border-radius: 999px;
  background: var(--bg);
  border: 1px solid var(--border-strong);
  box-shadow: 0 0 18px -8px rgba(75, 128, 255, 0.16), var(--shadow-bar);
  font-size: 11.5px;
  color: var(--ink-sec);
  white-space: nowrap;
  overflow: hidden;
  transition: background-color 260ms ease, border-color 720ms ease, box-shadow 780ms ease, padding 260ms ease;
}

/* 旋转光晕亮起时隐藏静态描边，让 1.5px 流动光环无缝充当机身发光边框；熄灭淡出期间柔和接回原边框 */
.gb-bar-shell[data-glow="on"] .gb-bar {
  border-color: transparent;
  box-shadow: none;
}

.gb-bar-shell[data-glow="on"] .gb-bar[data-island="true"] {
  border-color: transparent;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
}

.gb-bar-shell[data-glow="fading"] .gb-bar {
  animation: gb-bar-border-return 980ms ease both;
}

.gb-bar-shell[data-glow="fading"] .gb-bar[data-island="true"] {
  animation: gb-bar-island-border-return 980ms ease both;
}

.gb-bar-live-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 22px;
  border: 0;
  background: transparent;
  max-width: 100%;
  min-width: 0;
  flex: 0 1 auto;
  animation: gb-enter 160ms cubic-bezier(0.2, 0.85, 0.25, 1);
}

.gb-bar-live-group[data-risk="high"] {
  background: transparent;
  border: 0;
}

.gb-bar-live {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 2px;
  border-radius: 0;
  background: transparent;
  border: 0;
  color: var(--ink-sec);
  font-size: 11.5px;
  font-weight: 480;
  white-space: nowrap;
  max-width: 100%;
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  animation: gb-enter 160ms cubic-bezier(0.2, 0.85, 0.25, 1);
}

.gb-bar-live-group .gb-bar-live {
  height: 100%;
  border: 0;
  border-radius: 0;
  background: transparent;
  padding: 0 2px;
  animation: none;
}

.gb-bar-live-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@keyframes gb-live-fade-out {
  from {
    opacity: 1;
    transform: translateY(0);
  }
  to {
    opacity: 0;
    transform: translateY(1px);
  }
}

.gb-bar-live[data-fading="true"] {
  animation: gb-live-fade-out 1200ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}

.gb-bar-live[data-risk="high"] {
  background: transparent;
  border: 0;
  color: var(--danger);
  font-weight: 540;
}

.gb-bar-live-group[data-risk="high"] .gb-bar-live {
  background: transparent;
}

.gb-bar-live-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
  background: var(--cobalt);
  animation: gb-live-pulse 1.5s ease-out infinite;
}

.gb-bar-live[data-risk="high"] .gb-bar-live-dot {
  background: var(--danger);
}

.gb-stop-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  height: 20px;
  padding: 0 6px;
  border: 1px solid color-mix(in srgb, var(--danger) 32%, transparent);
  border-radius: 999px;
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 11px;
  font-weight: 580;
  white-space: nowrap;
  flex: none;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease, transform 0.1s ease;
}
.gb-stop-pill:hover:not(:disabled) {
  background: color-mix(in srgb, var(--danger) 24%, transparent);
}
.gb-stop-pill:active:not(:disabled) { transform: scale(0.94); }
.gb-stop-pill:disabled { opacity: 0.6; cursor: default; }
.gb-stop-sq {
  width: 6.5px;
  height: 6.5px;
  border-radius: 1.5px;
  background: currentColor;
  flex: none;
}

/* 顶部灵动岛形态（首页停泊）：同节点单结构，紧凑态与展开态通过外框宽 + 内部抽屉区双向对称过渡 */
.gb-bar[data-island="true"] {
  --island-border: rgba(255, 255, 255, 0.26);
  justify-content: flex-start;
  background: #090a0e;
  border-color: var(--island-border);
  padding: 5px 10px 5px 14px;
  gap: 0;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.36);
}

.gb-root[data-theme="light"] .gb-bar[data-island="true"] {
  --island-border: rgba(15, 23, 42, 0.24);
  background: #ffffff;
  border-color: var(--island-border);
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.1);
}

.gb-bar[data-island="true"] .gb-brand-pill {
  gap: 7px;
  margin-right: 0;
  font-size: 12px;
  line-height: 20px;
  flex: none;
}
.gb-bar[data-island="true"] .gb-brand-pill img,
.gb-bar[data-island="true"] .gb-brand-pill svg {
  width: 15px;
  height: 15px;
  flex: none;
}

/* 顶部灵动岛右侧抽屉区：展开时向外滑出显露，收回时留在 DOM 内向内滑回并淡出，绝不瞬间消失 */
.gb-bar[data-island="true"] .gb-island-extra {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  white-space: nowrap;
  padding-left: 7px;
  opacity: 1;
  transform: translateX(0);
  visibility: visible;
  transition:
    opacity 220ms ease 45ms,
    transform 340ms cubic-bezier(0.22, 1, 0.36, 1),
    visibility 0ms linear 0ms;
}

/* 顶部灵动岛默认收拢态：左右严格对称（左 14px + 图标与名称 + 右 14px），悬停/点击/有活动时双向抽屉展开/收回 */
.gb-bar[data-island="true"][data-island-compact="true"] {
  padding: 5px 14px;
  cursor: pointer;
}
.gb-bar[data-island="true"][data-island-compact="true"]:hover {
  background: #101219;
  border-color: rgba(255, 255, 255, 0.42);
}
.gb-root[data-theme="light"] .gb-bar[data-island="true"][data-island-compact="true"]:hover {
  background: #f8fafd;
  border-color: rgba(15, 23, 42, 0.38);
}
.gb-bar[data-island="true"][data-island-compact="true"] .gb-island-extra {
  opacity: 0;
  transform: translateX(-10px);
  visibility: hidden;
  pointer-events: none;
  transition:
    opacity 210ms ease 25ms,
    transform 300ms cubic-bezier(0.32, 0.94, 0.54, 1),
    visibility 0ms linear 250ms;
}
.gb-bar-btn-text-cap {
  display: inline-block;
  max-width: 148px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gb-bar[data-island="true"] .gb-bar-btn-text-cap {
  max-width: 164px;
}

/* 返程飞回顶部灵动岛前半程：平滑淡出右侧扩展抽屉，随后自然切回居中紧凑小药丸 */
.gb-bar[data-shuttle-returning="true"] .gb-island-extra,
.gb-bar[data-shuttle-returning="true"] .gb-bar-right,
.gb-bar[data-shuttle-returning="true"] .gb-island-sep,
.gb-bar[data-shuttle-returning="true"] .gb-dot {
  opacity: 0;
  transform: translateX(-8px);
  transition: opacity 150ms ease, transform 200ms ease;
  pointer-events: none;
}

.gb-bar-left {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
  flex: 1 1 auto;
  min-width: 0;
  overflow: visible;
}

.gb-bar-left[data-records-trigger="true"] {
  height: 25px;
  padding: 0 8px 0 5px;
  margin-left: -5px;
  border-radius: 999px;
  cursor: pointer;
  transition: background-color 0.14s ease;
}

.gb-bar-left[data-records-trigger="true"]:hover {
  background: color-mix(in srgb, var(--bg-elev) 72%, transparent);
}

.gb-bar-left[data-records-trigger="true"][data-active="true"] {
  background: var(--bg-elev);
}

.gb-bar-left[data-records-trigger="true"]:hover .gb-bar-live {
  color: var(--ink);
}

.gb-bar-records-hint {
  font-size: 11px;
  font-weight: 450;
  color: var(--ink-muted);
  opacity: 0;
  transition: opacity 0.16s ease;
  pointer-events: none;
  user-select: none;
  white-space: nowrap;
}

.gb-bar-left[data-records-trigger="true"]:hover .gb-bar-records-hint,
.gb-bar-left[data-records-trigger="true"]:focus-visible .gb-bar-records-hint {
  opacity: 0.72;
}

.gb-bar-left[data-records-trigger="true"][data-active="true"] .gb-bar-records-hint {
  opacity: 0.88;
  color: var(--ink-sec);
}

.gb-bar-right {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: nowrap;
  flex: 0 0 auto;
}

.gb-island-sep {
  display: none;
  width: 1px;
  height: 14px;
  background: var(--border-strong);
  flex: none;
}

.gb-bar[data-island="true"] .gb-island-sep {
  display: inline-block;
}

.gb-brand-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 560;
  letter-spacing: -0.01em;
  color: var(--ink);
  margin-right: 2px;
}

.gb-bar-sep {
  width: 1px;
  height: 12px;
  background: var(--border-strong);
  margin: 0 2px;
  flex: none;
}

.gb-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--ink-muted);
  flex: none;
}
.gb-dot[data-s="ready"] {
  background: var(--ok);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 20%, transparent);
}
.gb-dot[data-s="waiting"] { background: var(--warn); }
.gb-dot[data-s="calling"] {
  background: var(--cobalt);
  animation: gb-live-pulse 1.5s ease-out infinite;
}
.gb-dot[data-s="calling-paused"] {
  background: var(--cobalt);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--cobalt) 22%, transparent);
}
.gb-dot[data-s="calling-high"] {
  background: var(--danger);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--danger) 24%, transparent);
}
.gb-dot[data-s="offline"] { background: var(--warn); }
.gb-dot[data-s="reload"] { background: var(--warn); }
.gb-dot[data-s="error"] { background: var(--danger); }
.gb-dot[data-absorb="true"] {
  animation: gb-dot-absorb 620ms cubic-bezier(0.22, 1, 0.36, 1) both !important;
}

@keyframes gb-dot-absorb {
  0% {
    transform: scale(1);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--cobalt) 32%, transparent);
  }
  42% {
    transform: scale(1.65);
    box-shadow: 0 0 12px 3px color-mix(in srgb, var(--cobalt) 72%, transparent);
  }
  100% {
    transform: scale(1);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 20%, transparent);
  }
}

.gb-bar-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 25px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--ink-muted);
  font-size: 11.5px;
  font-weight: 520;
  white-space: nowrap;
  flex: none;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.gb-bar-icon-btn {
  padding: 0 6px;
  min-width: 25px;
  justify-content: center;
  gap: 3px;
}
.gb-bar-count {
  display: inline-block;
  font-size: 10.5px;
  font-weight: 620;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
.gb-bar-count[data-tick="true"] {
  animation: gb-count-step 250ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes gb-count-step {
  0% { opacity: 0.35; transform: translateY(-4px) scale(1.22); }
  100% { opacity: 1; transform: translateY(0) scale(1); }
}

/* 激活按钮形态变换：插头旋转融合成小点 -> 变色为绿 -> 展开成对号 */
.gb-bar-btn[data-morphing="true"] {
  animation: gb-act-btn-morph 1150ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes gb-act-btn-morph {
  0%, 36% {
    background: var(--cobalt-soft);
    border-color: color-mix(in srgb, var(--cobalt) 30%, transparent);
    color: var(--cobalt-ink);
  }
  64%, 100% {
    background: var(--ok-soft);
    border-color: color-mix(in srgb, var(--ok) 32%, transparent);
    color: var(--ok);
  }
}
.gb-act-morph {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 13px;
  height: 13px;
}
.gb-act-plug,
.gb-act-check,
.gb-act-dot {
  position: absolute;
  inset: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}
.gb-act-plug {
  color: var(--cobalt-ink);
  animation: gb-act-plug-spin 1150ms cubic-bezier(0.4, 0, 0.2, 1) both;
}
@keyframes gb-act-plug-spin {
  0% { opacity: 1; transform: rotate(0deg) scale(1); }
  34% { opacity: 0; transform: rotate(240deg) scale(0.12); }
  100% { opacity: 0; transform: rotate(240deg) scale(0); }
}
.gb-act-dot {
  width: 6px;
  height: 6px;
  margin: auto;
  border-radius: 50%;
  background: var(--cobalt);
  box-shadow: 0 0 8px color-mix(in srgb, var(--cobalt) 60%, transparent);
  animation: gb-act-dot-morph 1150ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes gb-act-dot-morph {
  0%, 18% { opacity: 0; transform: scale(0.2); background: var(--cobalt); }
  36% {
    opacity: 1;
    transform: scale(1.15);
    background: var(--cobalt);
    box-shadow: 0 0 8px color-mix(in srgb, var(--cobalt) 65%, transparent);
  }
  58% {
    opacity: 1;
    transform: scale(1.3);
    background: var(--ok);
    box-shadow: 0 0 12px color-mix(in srgb, var(--ok) 78%, transparent);
  }
  72%, 100% {
    opacity: 0;
    transform: scale(0.25);
    background: var(--ok);
    box-shadow: 0 0 0 transparent;
  }
}
.gb-act-check {
  color: var(--ok);
  animation: gb-act-check-expand 1150ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
.gb-act-check svg path {
  stroke-dasharray: 28;
  stroke-dashoffset: 28;
  animation: gb-act-check-draw 1150ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes gb-act-check-expand {
  0%, 58% { opacity: 0; transform: scale(0.3) rotate(-26deg); }
  82% { opacity: 1; transform: scale(1.12) rotate(4deg); }
  100% { opacity: 1; transform: scale(1) rotate(0deg); }
}
@keyframes gb-act-check-draw {
  0%, 60% { stroke-dashoffset: 28; }
  94%, 100% { stroke-dashoffset: 0; }
}

/* 消息归零粒子飞向最左侧光点层 */
.gb-particle-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: visible;
  z-index: 8;
}
.gb-note-particle {
  position: absolute;
  left: 0;
  top: 0;
  border-radius: 50%;
  background: var(--cobalt);
  box-shadow: 0 0 7px color-mix(in srgb, var(--cobalt) 85%, transparent);
  will-change: transform, opacity;
  animation: gb-particle-fly var(--dur, 580ms) cubic-bezier(0.32, 0.08, 0.24, 1) var(--delay, 0ms) forwards;
}
.gb-note-particle[data-tone="warn"] {
  background: var(--warn);
  box-shadow: 0 0 7px color-mix(in srgb, var(--warn) 85%, transparent);
}
@keyframes gb-particle-fly {
  0% {
    opacity: 0;
    transform: translate3d(var(--sx), var(--sy), 0) scale(0.4);
  }
  18% {
    opacity: 1;
    transform: translate3d(var(--bx), var(--by), 0) scale(1.15);
  }
  62% {
    opacity: 0.95;
    transform: translate3d(var(--mx), var(--my), 0) scale(0.9);
  }
  92% {
    opacity: 0.85;
    transform: translate3d(var(--tx), var(--ty), 0) scale(0.55);
  }
  100% {
    opacity: 0;
    transform: translate3d(var(--tx), var(--ty), 0) scale(0.15);
  }
}

@media (prefers-reduced-motion: reduce) {
  .gb-bar-btn[data-morphing="true"],
  .gb-act-plug,
  .gb-act-dot,
  .gb-act-check,
  .gb-act-check svg path,
  .gb-bar-count[data-tick="true"],
  .gb-dot[data-absorb="true"],
  .gb-note-particle {
    animation: none !important;
  }
}
.gb-bar-btn:hover { background: var(--bg-elev); color: var(--ink); }
.gb-bar-btn[data-active="true"] {
  background: var(--bg-elev);
  border-color: var(--border-strong);
  color: var(--ink);
}
.gb-bar-btn[data-tone="cobalt"] {
  background: var(--cobalt-soft);
  border-color: color-mix(in srgb, var(--cobalt) 26%, transparent);
  color: var(--cobalt-ink);
  font-weight: 580;
}
.gb-bar-btn[data-tone="cobalt"]:hover {
  background: color-mix(in srgb, var(--cobalt) 24%, transparent);
}
.gb-bar-btn[data-tone="warn"] {
  background: var(--warn-soft);
  border-color: color-mix(in srgb, var(--warn) 26%, transparent);
  color: var(--warn);
  font-weight: 560;
}
.gb-bar-btn[data-tone="auto"] {
  background: var(--auto-soft);
  border-color: var(--auto-border);
  color: var(--auto-ink);
  font-weight: 560;
}
.gb-bar-btn[data-tone="auto"]:hover {
  background: color-mix(in srgb, var(--auto) 20%, transparent);
  border-color: color-mix(in srgb, var(--auto) 44%, transparent);
}
.gb-bar-btn[data-tone="danger"] {
  background: var(--danger-soft);
  border-color: color-mix(in srgb, var(--danger) 28%, transparent);
  color: var(--danger);
  font-weight: 560;
}
.gb-bar-btn[data-tone="ok"] {
  background: var(--ok-soft);
  border-color: color-mix(in srgb, var(--ok) 32%, transparent);
  color: var(--ok);
  font-weight: 580;
}

.gb-connector-picker {
  width: 100%;
  max-width: 460px;
  align-self: center;
  padding: 13px 15px;
  border-radius: 16px;
  background: var(--bg-grad);
  border: 1px solid var(--border-strong);
  box-shadow: var(--inner-highlight), var(--shadow);
  display: flex;
  flex-direction: column;
  gap: 10px;
  animation: gb-enter 160ms cubic-bezier(0.2, 0.85, 0.25, 1);
}
.gb-connector-picker-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.gb-connector-picker-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
}
.gb-connector-picker-sub {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--ink-sec);
}
.gb-connector-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}
.gb-connector-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--cobalt) 34%, var(--border-strong));
  background: var(--cobalt-soft);
  color: var(--cobalt-ink);
  font-size: 12px;
  font-weight: 560;
  transition: background-color 0.14s ease, border-color 0.14s ease;
}
.gb-connector-chip:hover {
  background: color-mix(in srgb, var(--cobalt) 24%, transparent);
  border-color: color-mix(in srgb, var(--cobalt) 55%, transparent);
}
.gb-connector-inline-form {
  display: flex;
  align-items: center;
  gap: 8px;
}
.gb-connector-inline-form .gb-ws-input {
  flex: 1 1 auto;
  min-width: 0;
}
.gb-connector-inline-form .gb-btn-primary {
  flex: none;
  white-space: nowrap;
}
.gb-connector-readd {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 11px;
  border-radius: 12px;
  background: var(--bg-deep);
  border: 1px solid var(--border);
}
.gb-connector-readd-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.gb-connector-readd-title {
  font-size: 12px;
  font-weight: 580;
  color: var(--ink);
}
.gb-connector-readd-path {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--ink-sec);
}

.gb-toast {
  display: inline-flex;
  align-items: center;
  align-self: center;
  max-width: 100%;
  gap: 6px;
  padding: 7px 13px;
  border-radius: 999px;
  background: var(--bg-elev);
  border: 1px solid var(--border-strong);
  color: var(--ink);
  font-size: 12px;
  font-weight: 500;
  box-shadow: var(--inner-highlight), var(--shadow);
  animation: gb-enter 150ms cubic-bezier(0.2, 0.85, 0.25, 1);
}
.gb-toast[data-tone="ok"] {
  background: color-mix(in srgb, var(--ok) 18%, var(--bg-elev));
  border-color: color-mix(in srgb, var(--ok) 38%, var(--border-strong));
  color: var(--ok);
}
.gb-toast[data-tone="error"] {
  background: var(--danger-solid);
  border-color: transparent;
  color: #ffffff;
}

/* ========================================================
 * 4. 首次未安装 / 服务离线 3 步新手引导卡片
 * ======================================================== */
.gb-setup {
  display: flex;
  flex-direction: column;
  gap: 11px;
}

.gb-setup-intro {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-sec);
  line-height: 1.55;
}

.gb-setup-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.gb-setup-step {
  background: var(--bg-deep);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 9px 11px;
}

.gb-setup-head {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 6px;
}

.gb-setup-num {
  width: 19px;
  height: 19px;
  margin-top: 1px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--cobalt-soft);
  color: var(--cobalt-ink);
  font-size: 11px;
  font-weight: 600;
  flex: none;
}

.gb-setup-title {
  font-size: 12.5px;
  font-weight: 560;
  color: var(--ink);
  line-height: 1.45;
}

.gb-setup-cmd-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--bg);
  border: 1px solid var(--border);
}

.gb-setup-cmd {
  flex: 1 1 180px;
  min-width: 0;
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--code-accent);
  overflow-wrap: anywhere;
  line-height: 1.4;
}

.gb-setup-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  flex: none;
}

.gb-copy-btn {
  flex: none;
  height: 24px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elev);
  color: var(--ink);
  font-size: 11px;
  font-weight: 540;
}
.gb-copy-btn:hover { background: var(--bg-hover); }

.gb-setup-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  height: 24px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--cobalt) 38%, var(--border-strong));
  background: var(--cobalt-soft);
  color: var(--cobalt-ink);
  font-size: 11px;
  font-weight: 560;
  text-decoration: none;
  white-space: nowrap;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.gb-setup-link:hover {
  background: color-mix(in srgb, var(--cobalt) 24%, transparent);
  border-color: color-mix(in srgb, var(--cobalt) 60%, var(--border-strong));
}

.gb-setup-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.gb-setup-primary-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.gb-setup-pair-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.gb-setup-pair-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 30px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  background: var(--bg-surface);
  color: var(--ink);
  font-size: 12px;
  outline: none;
}
.gb-setup-pair-input:focus {
  border-color: var(--cobalt);
}
.gb-setup-advanced {
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-deep);
  padding: 7px 10px;
}
.gb-setup-advanced > summary {
  cursor: pointer;
  font-size: 11.5px;
  color: var(--ink-muted);
  user-select: none;
}
.gb-setup-advanced[open] > summary {
  margin-bottom: 8px;
}

.gb-setup-reload {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 13px;
  border-radius: 12px;
  background: var(--bg-deep);
  border: 1px solid color-mix(in srgb, var(--warn) 32%, var(--border));
}

.gb-setup-reload-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.gb-setup-reload-badge {
  width: 24px;
  height: 24px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  background: var(--warn-soft);
  color: var(--warn);
}

.gb-setup-reload-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
}

.gb-setup-reload-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.gb-media-card {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 12px 14px;
  border-radius: 14px;
  background: var(--bg-surface);
  border: 1px solid color-mix(in srgb, var(--cobalt) 35%, var(--border));
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.22);
}

.gb-media-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.gb-media-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.gb-media-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
}

.gb-media-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--bg-deep);
  border: 1px solid var(--border);
}

.gb-media-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink);
  word-break: break-all;
}

.gb-media-sub {
  font-size: 11.5px;
  color: var(--ink-muted);
}

.gb-media-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.gb-media-auto {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--ink-muted);
  cursor: pointer;
  user-select: none;
}

.gb-media-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}

/* ========================================================
 * 5. 中途插话（owner_notes）抽屉样式
 * ======================================================== */
.gb-notes-wrap {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.gb-progress-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border-radius: 10px;
  background: var(--bg-deep);
  border: 1px solid var(--border);
}

.gb-progress-box[data-attention="true"] {
  border-color: var(--warn);
}

.gb-progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}

.gb-progress-tags {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.gb-progress-summary {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink);
  line-height: 1.45;
  word-break: break-word;
}

.gb-progress-plan {
  list-style: none;
  margin: 2px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.gb-progress-plan-item {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 11.5px;
  color: var(--ink-sec);
  line-height: 1.4;
}

.gb-progress-plan-item[data-status="done"] {
  color: var(--ink-muted);
  text-decoration: line-through;
}

.gb-progress-plan-item[data-status="in_progress"] {
  color: var(--ink);
  font-weight: 550;
}

.gb-progress-plan-item[data-status="blocked"] {
  color: var(--danger);
}

.gb-progress-history {
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--ink-muted);
}

.gb-progress-history summary {
  cursor: pointer;
  user-select: none;
}

.gb-progress-history-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 5px;
  padding-left: 8px;
  border-left: 2px solid var(--border);
}

.gb-progress-history-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--ink-sec);
}

.gb-notes-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.gb-notes-seg {
  display: inline-flex;
  padding: 2px;
  border-radius: 999px;
  background: var(--bg-deep);
  border: 1px solid var(--border);
  gap: 2px;
}

.gb-notes-seg-btn {
  border: 0;
  background: transparent;
  color: var(--ink-muted);
  border-radius: 999px;
  padding: 3px 10px;
  font-size: 11.5px;
  font-weight: 520;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.gb-notes-seg-btn[aria-pressed="true"][data-mode="note"] {
  background: var(--cobalt-soft);
  color: var(--cobalt-ink);
  font-weight: 600;
}

.gb-notes-seg-btn[aria-pressed="true"][data-mode="steer"] {
  background: var(--danger-soft);
  color: var(--danger);
  font-weight: 600;
}

.gb-notes-hint {
  margin: 0;
  font-size: 11.5px;
  color: var(--ink-muted);
  line-height: 1.45;
}

.gb-notes-hint[data-mode="steer"] {
  color: var(--danger);
}

.gb-notes-select {
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border-radius: 9px;
  border: 1px solid var(--border-strong);
  background: var(--bg-deep);
  color: var(--ink);
  font: inherit;
  font-size: 12px;
}

.gb-notes-composer {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.gb-notes-textarea {
  width: 100%;
  box-sizing: border-box;
  min-height: 54px;
  resize: vertical;
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px solid var(--border-strong);
  background: var(--bg-deep);
  color: var(--ink);
  font: inherit;
  font-size: 12.5px;
  line-height: 1.45;
}

.gb-notes-textarea:focus {
  outline: none;
  border-color: var(--cobalt);
}

.gb-notes-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.gb-notes-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.gb-note-row {
  background: var(--bg-deep);
  border: 1px solid var(--border);
  border-radius: 11px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.gb-note-row[data-status="queued"][data-mode="steer"] {
  border-color: color-mix(in srgb, var(--danger) 40%, var(--border));
}

.gb-note-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.gb-note-tags {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.gb-note-time {
  font-size: 11px;
  color: var(--ink-muted);
}

.gb-note-text {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink);
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.gb-note-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.gb-note-meta {
  font-size: 11px;
  color: var(--ink-muted);
  overflow-wrap: anywhere;
}

/* ========================================================
 * 6. 当前会话权限（session.mode）
 * ======================================================== */
.gb-session-box {
  background: var(--bg-deep);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 10px 11px;
  margin-bottom: 10px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.gb-session-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.gb-session-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink);
}

.gb-session-seg {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 2px;
  padding: 2px;
  border-radius: 999px;
  background: var(--bg);
  border: 1px solid var(--border);
}

.gb-session-seg-btn {
  border: 0;
  background: transparent;
  color: var(--ink-muted);
  border-radius: 999px;
  padding: 4px 4px;
  font-size: 11px;
  font-weight: 520;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.gb-session-seg-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.gb-session-seg-btn[aria-pressed="true"] {
  background: var(--cobalt-soft);
  color: var(--cobalt-ink);
  font-weight: 600;
}

.gb-session-seg-btn[aria-pressed="true"][data-mode="disabled"] {
  background: var(--danger-soft);
  color: var(--danger);
}

.gb-session-hint {
  margin: 0;
  font-size: 11px;
  color: var(--ink-muted);
  line-height: 1.45;
}

/* ========================================================
 * 7. 仓库版本更新提醒（克制角标 + 设置抽屉横幅 + 底部版本行）
 * ======================================================== */
.gb-update-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--cobalt);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--cobalt) 26%, transparent);
  flex: none;
  margin-left: 1px;
}

.gb-update-banner {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 11px;
  margin-bottom: 10px;
  border-radius: 12px;
  background: var(--cobalt-soft);
  border: 1px solid color-mix(in srgb, var(--cobalt) 30%, transparent);
}

.gb-update-banner-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.gb-update-banner-title {
  margin: 0;
  font-size: 12.5px;
  font-weight: 620;
  color: var(--cobalt-ink);
}

.gb-update-banner-ver {
  font-size: 11px;
  color: var(--ink-muted);
  font-family: var(--mono);
}

.gb-update-banner-sub {
  margin: 0;
  font-size: 11.5px;
  color: var(--ink-sec);
  line-height: 1.45;
}

.gb-update-banner-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.gb-update-link-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 26px;
  padding: 0 11px;
  border-radius: 8px;
  background: var(--cobalt-grad);
  color: #fff;
  font-size: 11.5px;
  font-weight: 580;
  text-decoration: none;
  transition: filter 0.14s ease;
}

.gb-update-link-btn:hover {
  filter: brightness(1.06);
}

.gb-version-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px solid var(--border);
  font-size: 11px;
  color: var(--ink-muted);
}

.gb-version-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.gb-version-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.gb-version-link {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--cobalt-ink);
  font-size: 11px;
  font-weight: 540;
  text-decoration: none;
  cursor: pointer;
}

.gb-version-link:hover:not(:disabled) {
  text-decoration: underline;
}

.gb-version-link:disabled {
  opacity: 0.5;
  cursor: default;
}
.gb-connection-form { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
.gb-connection-form input { flex:1; min-width:0; }
.gb-connection-form small:not(:empty) { width:100%; color:var(--danger); }
.gb-source { font-size:12px; font-weight:600; overflow-wrap:anywhere; unicode-bidi:plaintext; }
@media (prefers-reduced-transparency: no-preference) and (forced-colors: none) {
  @supports (backdrop-filter: blur(1px)) {
    .gb-root :is(.gb-drawer,.gb-approval-body,.gb-connector-picker,.gb-toast,.gb-bar-shell:not([data-liquid]) .gb-bar) {
      background:linear-gradient(135deg,#ffffff14,transparent 65%),color-mix(in srgb,var(--bg) 79%,transparent);
      backdrop-filter:blur(24px) saturate(165%);
      box-shadow:inset 0 1px #ffffff35,0 10px 32px #0f19341a,0 2px 5px #0f19340a;
    }
    .gb-root .gb-box { background:color-mix(in srgb,var(--bg) 58%,transparent); }
  }
}
`;

export function connectionNameForm(connection, tr, save, done, prompt = false) {
  const form = document.createElement("form");
  form.className = "gb-connection-form";
  const input = document.createElement("input");
  input.className = "gb-ws-input";
  input.setAttribute("aria-label", typeof connection.id === "number" ? tr("session.label", { number: connection.id }) : tr("connection.label"));
  input.placeholder = connection.label || tr("connection.label");
  input.autocomplete = "off";
  input.required = true;
  const submit = document.createElement("button");
  submit.className = "gb-btn-primary";
  submit.textContent = tr("connection.save");
  const skip = document.createElement("button");
  skip.type = "button";
  skip.textContent = tr("connection.skip");
  const error = document.createElement("small");
  error.setAttribute("role", "alert");
  async function commit(value) {
    if (submit.disabled) return;
    skip.disabled = submit.disabled = true;
    try {
      await save(connection.id, value);
      input.value = "";
      await done();
    } catch (err) {
      error.textContent = err.message;
    } finally {
      skip.disabled = submit.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    commit(input.value);
  });
  skip.addEventListener("click", () => commit(""));
  form.append(input);
  if (prompt) form.append(skip);
  form.append(submit, error);
  return form;
}

export function compareReleaseVersions(a, b) {
  const parse = (raw) => {
    const cleaned = String(raw ?? "").trim().replace(/^v/i, "");
    const m = cleaned.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/);
    if (!m) return null;
    return {
      major: Number(m[1] || 0),
      minor: Number(m[2] || 0),
      patch: Number(m[3] || 0),
      pre: m[4] || "",
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return 0;
  for (const key of ["major", "minor", "patch"]) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre === pb.pre ? 0 : pa.pre > pb.pre ? 1 : -1;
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

function supportsCommandPolicy(dash, rawPolicy = null) {
  return Boolean(
    dash?.capabilities?.command ||
      (rawPolicy && typeof rawPolicy === "object" && Object.prototype.hasOwnProperty.call(rawPolicy, "command"))
  );
}

function defaultPolicy(connectionId, project, installedPlugins = [], withCommand = false) {
  const tasks = {};
  for (const t of project?.tasks ?? []) tasks[t] = "deny";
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
  const allowed = new Set(project?.tasks ?? []);
  const tasks = { ...base.tasks };
  if (raw.tasks && typeof raw.tasks === "object") {
    for (const [k, v] of Object.entries(raw.tasks)) {
      if (allowed.has(k)) tasks[k] = pick(v);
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

// 审批模式：读取放行，其余均需确认
// 完全放开（自动放行）：全部核心、命令行、任务与已装插件权限均 allow（与网页确认自动跳过开关独立管控）
function buildPresetPolicy(mode, connectionId, project, installedPlugins = [], withCommand = false) {
  const val = mode === "auto" ? "allow" : "ask";
  const tasks = {};
  for (const t of project?.tasks ?? []) tasks[t] = val;
  const plugins = {};
  for (const pl of installedPlugins) {
    if (pl?.permissionKey) plugins[pl.permissionKey] = val;
  }
  const policy = {
    connectionId,
    read: "allow",
    write: val,
    delete: val,
    push: val,
    power: val,
    tasks,
    plugins,
  };
  if (withCommand) {
    policy.command = val;
    policy.commandAllowPrefixes = [];
  }
  return policy;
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

function isEditableElement(node) {
  if (!node || !(node instanceof HTMLElement)) return false;
  const tag = node.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (node.isContentEditable) return true;
  return false;
}

function isVisibleRect(rect, minW = 24, minH = 16) {
  return Boolean(
    rect &&
      rect.width >= minW &&
      rect.height >= minH &&
      rect.bottom > 0 &&
      rect.top < window.innerHeight &&
      rect.right > 0 &&
      rect.left < window.innerWidth
  );
}

function buttonCleanText(node) {
  if (!node) return "";
  const raw = (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim();
  if (raw) return raw;
  return (node.getAttribute?.("aria-label") || "").trim();
}

// Agent 的补充回答框可能排在主输入框之前。定位和自动输入都优先使用发送表单里的 Lexical。
function findPromptEditor(scope) {
  let prompt = null;
  let bottom = -Infinity;
  for (const editor of scope.querySelectorAll('[data-lexical-editor="true"]')) {
    if (editor.getAttribute("contenteditable") !== "true" || !editor.closest("form")) continue;
    if (editor.closest("[data-gemini-bridge-host]") || /搜索|search/i.test(editor.getAttribute("aria-label") || "")) continue;
    const rect = editor.getBoundingClientRect();
    if (isVisibleRect(rect) && rect.bottom > bottom) {
      prompt = editor;
      bottom = rect.bottom;
    }
  }
  return prompt;
}

function findComposerPill(rootDoc) {
  const explicit = rootDoc.querySelector("[data-gemini-bridge-composer]");
  if (explicit) return { pill: explicit, explicit: true };

  const prompt = findPromptEditor(rootDoc);
  // 优先直接命中 Gemini 输入胶囊主体；会话页若短暂并存多个视图（如首页退出中+缓存旧会话进入），优先选最靠底部的可见输入框
  const preferLowest = !/^\/(?:u\/\d+\/)?(?:app\/?)?$/.test(location.pathname || "/");
  const maxW = Math.min(window.innerWidth * 0.94, 1000);
  for (const sel of ["input-area-v2", ".text-input-field"]) {
    let best = null;
    let bestBottom = -Infinity;
    for (const found of rootDoc.querySelectorAll(sel)) {
      if (prompt && !found.contains(prompt)) continue;
      const rect = found.getBoundingClientRect();
      if (isVisibleRect(rect, 220, 34) && rect.width <= maxW) {
        if (!preferLowest) return { pill: found, explicit: false };
        if (rect.bottom > bestBottom) {
          bestBottom = rect.bottom;
          best = found;
        }
      }
    }
    if (best) return { pill: best, explicit: false };
  }

  // 兜底：从真实可编辑输入框往上找最紧凑的输入胶囊外框（止于 input-container 之前）
  const boxes = prompt ? [prompt] : rootDoc.querySelectorAll(
    'rich-textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"][data-lexical-editor="true"], textarea'
  );
  let pill = null;
  let bottom = -Infinity;
  for (const box of boxes) {
    const aria = (box.getAttribute("aria-label") || "").toLowerCase();
    if (aria.includes("搜索") || aria.includes("search")) continue;
    const r = box.getBoundingClientRect();
    if ((!prompt && !isVisibleRect(r, 150, 20)) || r.bottom <= bottom) continue;
    let best = box;
    let cur = box.parentElement;
    for (let depth = 0; depth < 6 && cur && cur !== rootDoc.body; depth++) {
      const tag = cur.tagName.toLowerCase();
      if (tag === "input-container" || cur.classList?.contains("input-area-container")) break;
      const cr = cur.getBoundingClientRect();
      if (cr.width > Math.min(window.innerWidth * 0.92, 980) || cr.height > 260) break;
      if (cr.width >= 220 && cr.height >= 34) best = cur;
      if (tag === "form") break;
      cur = cur.parentElement;
    }
    pill = best;
    bottom = r.bottom;
    if (!preferLowest) break;
  }
  return pill ? { pill, explicit: false } : null;
}

function findModesInfo(rootDoc, pillRect) {
  const explicit = rootDoc.querySelector("[data-gemini-bridge-modes]");
  if (explicit) {
    const btns = [...explicit.querySelectorAll("button")].filter((b) => !b.hasAttribute("data-gb-bridge-mode-btn"));
    const refBtn = btns.find((b) => /^(task|任务)$/i.test(buttonCleanText(b))) || btns[btns.length - 1] || null;
    return { container: explicit, insertAfter: refBtn, refBtn };
  }

  const candidates = [...rootDoc.querySelectorAll('button, [role="tab"], [role="button"], [role="radio"]')];
  const chatBtns = [];
  const taskBtns = [];
  for (const b of candidates) {
    if (b.hasAttribute("data-gb-bridge-mode-btn")) continue;
    const rect = b.getBoundingClientRect();
    if (!isVisibleRect(rect, 24, 18)) continue;
    if (pillRect && (rect.top < pillRect.bottom - 16 || rect.top > pillRect.bottom + 180)) continue;
    const text = buttonCleanText(b);
    const aria = (b.getAttribute("aria-label") || "").trim();
    if (/^(chat|对话)$/i.test(text) || /^(chat|对话)$/i.test(aria)) chatBtns.push({ el: b, rect });
    else if (/^(task|任务)$/i.test(text) || /^(task|任务)$/i.test(aria)) taskBtns.push({ el: b, rect });
  }

  for (const c of chatBtns) {
    for (const t of taskBtns) {
      if (Math.abs(c.rect.top - t.rect.top) > 28) continue;
      if (Math.abs(c.rect.left - t.rect.left) > 320) continue;
      // 向上查找包含两者的最小公共祖先（兼容 Angular 给每个按钮包 wrapper 的场景）
      const ancestors = [];
      let p = c.el.parentElement;
      for (let i = 0; i < 4 && p && p !== rootDoc.body; i++) {
        ancestors.push(p);
        p = p.parentElement;
      }
      let cur = t.el;
      while (cur && cur !== rootDoc.body) {
        if (ancestors.includes(cur.parentElement)) {
          return { container: cur.parentElement, insertAfter: cur, refBtn: t.el };
        }
        cur = cur.parentElement;
      }
    }
  }
  return null;
}

function detectPageTheme(doc) {
  const bg = getComputedStyle(doc.body || doc.documentElement).backgroundColor || "";
  const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!m) return null;
  const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
  return lum > 160 ? "light" : "dark";
}

const SHUTTLE_Z = 2147483000;

function computeSafeZIndex(doc) {
  const overlay = doc.querySelector(".cdk-overlay-container");
  if (overlay) {
    const z = parseInt(getComputedStyle(overlay).zIndex, 10);
    if (Number.isFinite(z) && z > 20) {
      return Math.max(10, z - 8);
    }
  }
  return 992;
}

const DOCK_HANDOFF_KEY = "gemini_bridge_dock_handoff_v1";

function saveDockHandoff(rect, isHome) {
  if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.width) || rect.width < 110) return;
  try {
    sessionStorage.setItem(
      DOCK_HANDOFF_KEY,
      JSON.stringify({
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        isHome: Boolean(isHome),
        ts: Date.now(),
      })
    );
  } catch {}
}

function consumeDockHandoff(currentIsHome) {
  try {
    const raw = sessionStorage.getItem(DOCK_HANDOFF_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(DOCK_HANDOFF_KEY);
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== "object") return null;
    if (Date.now() - Number(saved.ts || 0) > 2500) return null;
    if (Boolean(saved.isHome) === Boolean(currentIsHome)) return null;
    if (!Number.isFinite(saved.left) || !Number.isFinite(saved.top) || !Number.isFinite(saved.width)) return null;
    if (saved.width < 110) return null;
    return { left: saved.left, top: saved.top, width: saved.width, isHome: Boolean(saved.isHome) };
  } catch {
    return null;
  }
}

function isHomeUrlPath(pathname = location.pathname || "/") {
  return /^\/(?:u\/\d+\/)?(?:app\/?)?$/.test(pathname);
}

function isAgentUrlPath(pathname) {
  return /^\/(?:u\/\d+\/)?agent$/.test(pathname);
}

function hasVisibleChatTurn(doc) {
  const turns = doc.querySelectorAll('user-query, model-response, [data-test-id="user-query"], [data-test-id="model-response"]');
  if (!turns || turns.length === 0) return false;
  for (const node of turns) {
    if (!node.isConnected) continue;
    const cs = typeof getComputedStyle === "function" ? getComputedStyle(node) : null;
    if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) continue;
    if (typeof node.getBoundingClientRect === "function") {
      const r = node.getBoundingClientRect();
      if (r && (r.width > 0 || r.height > 0)) return true;
      if (!cs) return true;
      continue;
    }
    return true;
  }
  return false;
}

function isHomePage(doc, modes) {
  if (!isHomeUrlPath(location.pathname || "/")) return false;
  if (modes) return true;
  return !hasVisibleChatTurn(doc);
}

function estimateMainCenterX(doc, vw) {
  for (const sel of ["bard-sidenav", "side-navigation-v2", "mat-sidenav"]) {
    const nav = doc.querySelector(sel);
    if (!nav) continue;
    const r = nav.getBoundingClientRect();
    if (r.width >= 48 && r.width < vw * 0.45 && r.left <= 8 && r.right > 40) {
      return (r.right + vw) / 2;
    }
  }
  return vw / 2;
}

function findChatScroller(doc) {
  for (const sel of [
    'infinite-scroller[data-test-id="chat-history-container"]',
    "infinite-scroller.chat-history",
    "chat-window-content infinite-scroller",
  ]) {
    const found = doc.querySelector(sel);
    if (found && found.clientHeight >= 160) return found;
  }
  const root = doc.querySelector("chat-window, main") || doc.body;
  let best = null;
  let bestArea = 0;
  for (const node of root.querySelectorAll("infinite-scroller, [class*='chat-history'], [class*='scroll']")) {
    const r = node.getBoundingClientRect();
    if (r.width < 320 || r.height < 180) continue;
    const oy = getComputedStyle(node).overflowY;
    if (oy !== "auto" && oy !== "scroll") continue;
    const area = r.width * r.height;
    if (area > bestArea) {
      bestArea = area;
      best = node;
    }
  }
  return best;
}

function findHomeHeadingEl(doc, pillRect) {
  if (!pillRect) return null;
  const headings = doc.querySelectorAll('h1, [role="heading"]');
  let best = null;
  let bestTop = Infinity;
  for (const h of headings) {
    const r = h.getBoundingClientRect();
    if (!isVisibleRect(r, 80, 20)) continue;
    // 欢迎标题位于输入胶囊上方 8~240px 内，且水平与输入胶囊重叠
    if (r.bottom > pillRect.top + 8 || r.top < Math.max(40, pillRect.top - 240)) continue;
    if (r.right < pillRect.left || r.left > pillRect.right) continue;
    if (r.top < bestTop) {
      bestTop = r.top;
      best = h;
    }
  }
  return best;
}

export const BUILTIN_GEMINI_APPS = new Set([
  "google keep",
  "google tasks",
  "google drive",
  "google 云端硬盘",
  "google calendar",
  "google 日历",
  "google contacts",
  "contacts",
  "联系人",
  "google photos",
  "google 相册",
  "gemini notebook",
  "notebook",
  "gmail",
  "google docs",
  "google 文档",
  "google sheets",
  "google 表格",
  "google slides",
  "google 幻灯片",
  "google workspace",
  "workspace",
  "google maps",
  "google 地图",
  "google flights",
  "google 机票",
  "google hotels",
  "google 酒店",
  "youtube",
  "youtube music",
  "verify ai",
  "spotify",
  "whatsapp",
  "messages",
  "phone",
  "utilities",
  "openstax",
  "github",
]);

function normalizeConnectorName(value) {
  return String(value ?? "")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/^@+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isSkillFooterText(text) {
  const s = String(text ?? "").trim().toLowerCase();
  return (
    /^查看所有\s*skill/.test(s) ||
    /^view all\s*skills?/.test(s) ||
    /^see all\s*skills?/.test(s) ||
    /^(?:skills?|技能)$/.test(s) ||
    /^(?:skills?|技能)[\s\u00a0]+(?:可重复使用的指令|reusable\s+instructions)/.test(s)
  );
}

function isAppFooterText(text) {
  const s = String(text ?? "").trim().toLowerCase();
  return (
    /^查看所有关联应用/.test(s) ||
    /^查看所有应用/.test(s) ||
    /^view all\s*(connected\s*)?(apps|extensions)/.test(s) ||
    /^manage\s*(connected\s*)?(apps|extensions)/.test(s)
  );
}

// Gemini 输入框「+」附件/工具菜单常驻项（非 @ 连接器，绝不能当成自定义 MCP 候选）
const NON_CONNECTOR_MENU_RE =
  /^(?:上传文件|上传图片|上传照片|从云端硬盘添加|从\s*google\s*云端硬盘添加|添加文件|导入代码|拍照|截图|upload\s+files?|upload\s+(?:image|photo)s?|add\s+from\s+(?:google\s+)?drive|import\s+code|take\s+photo|attach\s+files?)(?:[\s.,，。:：]|$)/i;

function isNonConnectorMenuText(text) {
  return NON_CONNECTOR_MENU_RE.test(String(text ?? "").trim());
}

export function parseMentionMenuItem(elNode) {
  if (!elNode) return null;
  const aria = (elNode.getAttribute?.("aria-label") || "").trim();
  const rawInner = (elNode.innerText ?? elNode.textContent ?? "").trim();
  const rawText = rawInner || aria;
  if (!rawText) return null;

  // 导航型条目（链接 / 设置 / 技能管理）一律标记为页脚导航，绝不能当成可点击的连接器候选；
  // 独立保留 isNavLink 而不混入 isSkillFooter，避免列表底部的 <a> 链接破坏 skillFooterIdx 分区锚点。
  const isNavLink = Boolean(
    elNode.closest?.("a[href]") ||
      elNode.querySelector?.("a[href]") ||
      elNode.getAttribute?.("href") ||
      elNode.getAttribute?.("role") === "link"
  );

  // 标题优先取显式标题元素，否则取首行（若首行含逗号描述，如 aria-label "Google Keep, This tool..." 则切首段）
  let titleText = "";
  const titleNode = elNode.querySelector?.(
    '[class*="title"], [class*="name"], [data-test-id*="title"], [data-test-id*="name"], strong, h3, h4'
  );
  if (titleNode) {
    titleText = normalizeConnectorName(titleNode.textContent || "");
  }
  if (!titleText) {
    const firstLine = (rawInner || aria)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || "";
    const commaIdx = firstLine.search(/[,，]/);
    titleText = normalizeConnectorName(commaIdx > 0 ? firstLine.slice(0, commaIdx) : firstLine);
  }
  if (!titleText) return null;

  const isSkillFooter =
    isSkillFooterText(rawText) || isSkillFooterText(aria) || isSkillFooterText(titleText);
  const isAppFooter =
    isAppFooterText(rawText) || isAppFooterText(aria) || isAppFooterText(titleText);

  return {
    el: elNode,
    name: titleText,
    rawText,
    isSkillFooter,
    isAppFooter,
    isNavLink,
    isFooterNav: isSkillFooter || isAppFooter || isNavLink,
  };
}

function isElementVisibleForMention(elNode) {
  if (!elNode || !elNode.isConnected) return false;
  if (elNode.closest?.("[data-gemini-bridge-host]")) return false;
  if (elNode.getAttribute?.("aria-hidden") === "true" || elNode.hidden) return false;
  const rect = elNode.getBoundingClientRect?.();
  if (rect && (rect.width === 0 || rect.height === 0)) {
    // 兼容无布局测试 DOM（所有元素 rect 全 0 且无 innerWidth 约束时跳过纯 0 判定）
    const style = typeof getComputedStyle === "function" ? getComputedStyle(elNode) : null;
    if (style && (style.display === "none" || style.visibility === "hidden")) return false;
    if (typeof window !== "undefined" && window.innerWidth > 0 && rect.width === 0 && rect.height === 0 && !elNode.hasAttribute?.("data-gb-test-visible")) {
      return false;
    }
  }
  return true;
}

function querySelectorAllDeep(root, selector) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node.querySelectorAll !== "function") return;
    for (const found of node.querySelectorAll(selector)) {
      out.push(found);
    }
    for (const child of node.querySelectorAll("*")) {
      if (child.shadowRoot && !child.hasAttribute?.("data-gemini-bridge-host")) {
        visit(child.shadowRoot);
      }
    }
  };
  visit(root);
  return out;
}

export function extractConnectorMenuCandidates(doc, { excludeNodes = null } = {}) {
  // 优先极速直查 Light DOM（Gemini @ 菜单位于 cdk-overlay-container 中），仅在无结果时再深度兜底 Shadow DOM
  const filterNode = (node) => (!excludeNodes || !excludeNodes.has(node)) && isElementVisibleForMention(node);
  let rawNodes = [...doc.querySelectorAll('[role="menuitem"], [role="option"]')].filter(filterNode);
  if (rawNodes.length === 0) {
    rawNodes = querySelectorAllDeep(doc, '[role="menuitem"], [role="option"]').filter(filterNode);
  }
  const parsed = rawNodes
    .map(parseMentionMenuItem)
    .filter((p) => p && !isNonConnectorMenuText(p.name) && !isNonConnectorMenuText(p.rawText));
  if (parsed.length === 0) {
    return { all: [], apps: [], customApps: [], skills: [] };
  }

  // 根据 Gemini 官方 @ 菜单锚点（查看所有 skill / 查看所有关联应用）切分区段
  const skillFooterIdx = parsed.findIndex((p) => p.isSkillFooter);
  const appFooterIdx = parsed.findIndex((p) => p.isAppFooter);

  const items = [];
  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i];
    if (p.isFooterNav) continue;
    let section = "app";
    if (skillFooterIdx >= 0 && i < skillFooterIdx) {
      section = "skill";
    } else if (appFooterIdx >= 0 && i > appFooterIdx) {
      section = "other";
    }
    items.push({ ...p, section });
  }

  const apps = items.filter((it) => it.section === "app");
  const skills = items.filter((it) => it.section === "skill");
  const customApps = apps.filter((it) => !BUILTIN_GEMINI_APPS.has(it.name.toLowerCase()));
  return { all: items, apps, customApps, skills };
}

export function findComposerEditor(doc, pillEl = null) {
  const selectors = [
    '[contenteditable="true"][role="textbox"]',
    'rich-textarea [contenteditable="true"]',
    '[contenteditable="true"]',
    "textarea",
  ];
  const scopes = pillEl && pillEl.isConnected ? [pillEl, doc] : [doc];
  for (const scope of scopes) {
    const prompt = findPromptEditor(scope);
    if (prompt) return prompt;
    for (const sel of selectors) {
      for (const candidate of scope.querySelectorAll(sel)) {
        if (candidate.closest?.("[data-gemini-bridge-host]")) continue;
        const aria = (candidate.getAttribute?.("aria-label") || "").toLowerCase();
        if (aria.includes("搜索") || aria.includes("search")) continue;
        const rect = candidate.getBoundingClientRect?.();
        if (rect && rect.width === 0 && rect.height === 0 && !candidate.hasAttribute?.("data-gb-test-visible")) {
          continue;
        }
        return candidate;
      }
    }
  }
  return null;
}

// 新版 Gemini 的锁形图标由 mention-chip-icon 样式绘制；工具名本身仍是普通 Lexical 文本节点。
// 不能只匹配名称或 @查询串，否则尚未点选工具就会申请会话凭证。
const MENTION_CHIP_SELECTOR = [
  '[data-at-mention-chip="true"]',
  "[data-mention-tool-name]",
  '[data-lexical-text="true"][style*="mention-chip-icon"]',
  '[data-lexical-decorator="true"]',
  '[contenteditable="false"]',
  '[class*="mention"]',
  '[class*="chip"]',
  "[data-mention]",
  "[data-extension-name]",
].join(", ");

function mentionChipName(node) {
  return normalizeConnectorName(
    node.textContent?.trim() || node.getAttribute("data-extension-name") || node.getAttribute("data-mention") ||
    node.getAttribute("aria-label") || node.getAttribute("data-mention-tool-name") || ""
  ).toLowerCase();
}

export function hasConnectorMentionInEditor(editor, name) {
  const norm = normalizeConnectorName(name).toLowerCase();
  if (!editor || !norm) return false;
  if (getEditorPlainText(editor).toLowerCase().includes(`\ufeff${norm}\ufeff`)) return true;
  for (const chip of editor.querySelectorAll?.(MENTION_CHIP_SELECTOR) || []) {
    if (mentionChipName(chip) === norm) return true;
  }
  return false;
}

function getEditorPlainText(editor) {
  if (!editor) return "";
  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") return String(editor.value ?? "");
  return String(editor.textContent ?? "");
}

function isLexicalEditor(editor) {
  return editor.getAttribute?.("data-lexical-editor") === "true";
}

// Lexical 异步提交编辑，连续两次读到预期内容才算稳定；不能因 DOM 尚未更新而立即补写。
async function waitForStableEditor(editor, ready, timeoutMs = 600) {
  const deadline = Date.now() + timeoutMs;
  let previous = null;
  while (true) {
    if (!editor.isConnected) return false;
    const text = getEditorPlainText(editor);
    const current = ready(text) ? text : null;
    if (current !== null && current === previous) return true;
    // Firefox 后台计时器可能一次就超过超时值。醒来先检查实际结果，刚读到目标时再确认一次。
    if (Date.now() >= deadline && (current === null || previous !== null)) return false;
    previous = current;
    await new Promise((resolve) => setTimeout(resolve, 16));
  }
}

function insertLexicalText(editor, doc, text) {
  // 用一次纯文本粘贴保留换行。数据只附在事件上，不读写系统剪贴板。
  const { DataTransfer, ClipboardEvent } = doc.defaultView || globalThis;
  if (typeof DataTransfer === "function" && typeof ClipboardEvent === "function") {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    const options = { bubbles: true, cancelable: true, composed: true };
    let event = new ClipboardEvent("paste", { ...options, clipboardData: data });
    // Firefox 会忽略传入的 clipboardData，生成空的粘贴事件。先核实事件载荷，再交给 Lexical。
    if (event.clipboardData?.getData("text/plain") !== text) {
      event = new ClipboardEvent("paste", { ...options, dataType: "text/plain", data: text });
    }
    if (event.clipboardData?.getData("text/plain") === text) {
      const before = getEditorPlainText(editor);
      editor.dispatchEvent(event);
      if (event.defaultPrevented || getEditorPlainText(editor) !== before) return;
    }
  }
  // 没有粘贴处理器的编辑框走原生插入，不再补 DOM 节点或 input 事件。
  doc.execCommand?.("insertText", false, text);
}

function insertLexicalBeforeInput(editor, doc, text) {
  const { DataTransfer, InputEvent } = doc.defaultView || globalThis;
  if (typeof DataTransfer !== "function" || typeof InputEvent !== "function") return false;
  const dataTransfer = new DataTransfer();
  dataTransfer.setData("text/plain", text);
  const event = new InputEvent("beforeinput", {
    inputType: "insertText", dataTransfer, bubbles: true, cancelable: true, composed: true,
  });
  if (event.dataTransfer?.getData("text/plain") !== text) return false;
  editor.dispatchEvent(event);
  return true;
}

function makeKeyEvent(type, key, code, shiftKey = false) {
  const Ctor = typeof globalThis.KeyboardEvent === "function" ? globalThis.KeyboardEvent : globalThis.Event;
  if (!Ctor) return null;
  try {
    return new Ctor(type, {
      key,
      code,
      shiftKey,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
  } catch {
    return new Event(type, { bubbles: true, cancelable: true });
  }
}

function makeInputEvent(type, inputType, data) {
  const Ctor = typeof globalThis.InputEvent === "function" ? globalThis.InputEvent : globalThis.Event;
  if (!Ctor) return null;
  try {
    return new Ctor(type, {
      inputType,
      data,
      bubbles: true,
      cancelable: type === "beforeinput",
      composed: true,
    });
  } catch {
    return new Event(type, { bubbles: true });
  }
}

function findFirstEditableBlock(editor) {
  let target = editor;
  const children = editor?.children;
  if (children && children.length > 0) {
    const first = children[0];
    const tag = first?.tagName?.toLowerCase();
    if (tag === "p" || tag === "div") target = first;
  }
  return target;
}

function findLastEditableBlock(editor) {
  let target = editor;
  const children = editor?.children;
  if (children && children.length > 0) {
    const last = children[children.length - 1];
    const tag = last?.tagName?.toLowerCase();
    if (tag === "p" || tag === "div") target = last;
  }
  return target;
}

function findTextNodeAtOffset(root, offset) {
  if (!root) return null;
  let remaining = Math.max(0, offset);
  let lastText = null;
  const walk = (node) => {
    for (const ch of node.childNodes || node.children || []) {
      if (ch.nodeType === 3) {
        const len = String(ch.nodeValue || "").length;
        lastText = ch;
        if (remaining <= len) {
          return { node: ch, offset: remaining };
        }
        remaining -= len;
      } else if (ch.getAttribute?.("contenteditable") !== "false") {
        const hit = walk(ch);
        if (hit) return hit;
      }
    }
    return null;
  };
  const found = walk(root);
  if (found) return found;
  if (lastText) return { node: lastText, offset: String(lastText.nodeValue || "").length };
  return null;
}

function moveCaretToStart(editor, doc, offset = 0) {
  if (!editor) return;
  editor.focus?.();
  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    const len = String(editor.value ?? "").length;
    const pos = Math.max(0, Math.min(offset, len));
    try {
      editor.setSelectionRange?.(pos, pos);
    } catch {}
    return;
  }
  const sel = globalThis.getSelection?.() || doc.defaultView?.getSelection?.();
  if (!sel || typeof doc.createRange !== "function") return;
  const range = doc.createRange();
  const block = findFirstEditableBlock(editor) || editor;
  // Lexical 把 @ 放在文本叶子里，外层还可能有格式节点。段落偏移 0 会把名称写成「名称@」。
  const hit = findTextNodeAtOffset(block, offset);
  range.setStart(hit?.node ?? block, hit?.offset ?? 0);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

function moveCaretToEnd(editor, doc) {
  if (!editor) return;
  editor.focus?.();
  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    const len = String(editor.value ?? "").length;
    try {
      editor.setSelectionRange?.(len, len);
    } catch {}
    return;
  }
  const sel = globalThis.getSelection?.() || doc.defaultView?.getSelection?.();
  if (!sel || typeof doc.createRange !== "function") return;
  const range = doc.createRange();
  const block = findLastEditableBlock(editor) || editor;
  // 空 Quill 段落形如 <p><br></p>：光标应落在 <p> 偏移 0（<br> 之前），避免落在 <br> 之后偏位
  const hasRealText = String(block.textContent || "").length > 0;
  if (!hasRealText && block.firstChild && block.firstChild.nodeType === 1 && block.firstChild.tagName?.toLowerCase() === "br") {
    range.setStart(block, 0);
    range.collapse(true);
  } else {
    range.selectNodeContents(block);
    range.collapse(false);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

const TICKET_ID_PATTERN =
  "(?:GB-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})";
const TICKET_VALUE_RE = new RegExp(`^${TICKET_ID_PATTERN}$`, "i");
const TICKET_MARKER = new RegExp(
  `(?:会话编号[：:]\\s*(${TICKET_ID_PATTERN})|\\[Gemini Bridge · session_token=(${TICKET_ID_PATTERN})\\])`,
  "gi"
);

function formatTicketMarker(token) {
  return `会话编号：${token}`;
}

function ticketAddition(before, token, headerMode) {
  return (before.trim() ? "\n" : "") + formatTicketMarker(token) + (headerMode ? "\n\n" : "");
}

function extractTicketTokens(text) {
  const out = [];
  const raw = String(text ?? "");
  TICKET_MARKER.lastIndex = 0;
  let m;
  while ((m = TICKET_MARKER.exec(raw)) !== null) {
    const val = m[1] || m[2];
    if (val) out.push(val);
  }
  TICKET_MARKER.lastIndex = 0;
  return out;
}

function appendParagraphBreak(editor, doc, { blank = false } = {}) {
  const beforeBlocks = editor.children?.length ?? 0;
  let broke = false;
  if (typeof doc.execCommand === "function") {
    try {
      broke = Boolean(doc.execCommand("insertParagraph", false));
    } catch {}
  }
  const afterBlocks = editor.children?.length ?? 0;
  if (!broke || afterBlocks <= beforeBlocks) {
    const p = doc.createElement("p");
    if (blank) p.append(doc.createElement("br"));
    editor.append(p);
    moveCaretToEnd(editor, doc);
    return true;
  }
  return false;
}

function appendPlainLine(editor, doc, line) {
  if (!line) return false;
  let lineInserted = false;
  if (typeof doc.execCommand === "function") {
    try {
      const beforeLen = getEditorPlainText(editor).length;
      if (doc.execCommand("insertText", false, line)) {
        lineInserted = getEditorPlainText(editor).length > beforeLen;
      }
    } catch {}
  }
  if (!lineInserted) {
    const lastBlock = findLastEditableBlock(editor) || editor;
    if (lastBlock.firstChild && lastBlock.firstChild.nodeType === 1 && lastBlock.firstChild.tagName?.toLowerCase() === "br") {
      lastBlock.firstChild.remove?.();
    }
    lastBlock.append(doc.createTextNode(line));
    return true;
  }
  return false;
}

export function fillChatTicketDraft(editor, token, doc = document, { headerMode = false } = {}) {
  const cleanToken = String(token ?? "").trim();
  if (!TICKET_VALUE_RE.test(cleanToken)) throw new Error(tr("overlay.errInvalidToken"));
  const before = getEditorPlainText(editor);
  const existingTokens = extractTicketTokens(before);
  if (existingTokens.some((value) => value.toLowerCase() !== cleanToken.toLowerCase())) {
    throw new Error(tr("overlay.errOtherToken"));
  }
  if (existingTokens.length) return;
  moveCaretToEnd(editor, doc);
  const lexical = isLexicalEditor(editor);
  if (lexical || editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    const addition = ticketAddition(before, cleanToken, headerMode);
    if (lexical) return insertLexicalText(editor, doc, addition);
    editor.setRangeText(addition, before.length, before.length, "end");
    editor.dispatchEvent(makeInputEvent("input", "insertText", addition));
    return;
  }
  const marker = formatTicketMarker(cleanToken);
  // 方案 3 自然多行抬头：
  // - headerMode（紧随 @工具芯片 后）：芯片换行 -> 「会话编号：...」 -> 空一行 -> 正文起始行
  // - 普通模式（单独点「填入凭证」）：若有草稿则另起一行写入「会话编号：...」
  if (headerMode) {
    const break1Fallback = before.trim().length > 0 ? appendParagraphBreak(editor, doc) : false;
    const lineFallback = appendPlainLine(editor, doc, marker);
    const break2Fallback = appendParagraphBreak(editor, doc, { blank: true });
    const break3Fallback = appendParagraphBreak(editor, doc);
    if (lineFallback) {
      const inp = makeInputEvent("input", "insertText", marker);
      if (inp) editor.dispatchEvent(inp);
    } else if (break1Fallback || break2Fallback || break3Fallback) {
      const inp = makeInputEvent("input", "insertParagraph", null);
      if (inp) editor.dispatchEvent(inp);
    }
    moveCaretToEnd(editor, doc);
    return;
  }
  let anyDomFallback = false;
  if (before.trim().length > 0) {
    anyDomFallback = appendParagraphBreak(editor, doc) || anyDomFallback;
  }
  const beforeInsertLen = getEditorPlainText(editor).length;
  anyDomFallback = appendPlainLine(editor, doc, marker) || anyDomFallback;
  if (getEditorPlainText(editor).length <= beforeInsertLen) {
    throw new Error(tr("overlay.errCannotInsert"));
  }
  if (anyDomFallback) {
    const inp = makeInputEvent("input", "insertText", marker);
    if (inp) editor.dispatchEvent(inp);
  }
  moveCaretToEnd(editor, doc);
}

function extractBlockTextWithBreaks(node) {
  if (!node) return "";
  if (node.nodeType === 3) {
    return String(node.nodeValue ?? "").replace(/\u200b/g, "");
  }
  const tag = node.tagName?.toLowerCase();
  if (tag === "br") return "\n";
  const children = node.childNodes;
  if (!children || children.length === 0) {
    return String(node.textContent ?? "").replace(/\u200b/g, "");
  }
  let out = "";
  for (let i = 0; i < children.length; i++) {
    const ch = children[i];
    // Quill 空段落形如 <p><br></p>，或段落末尾用于占位的单个尾随 <br> 不应多产生额外换行
    if (ch.nodeType === 1 && ch.tagName?.toLowerCase() === "br" && i === children.length - 1) {
      continue;
    }
    out += extractBlockTextWithBreaks(ch);
  }
  return out;
}

function extractEditorDraftText(editor) {
  if (!editor) return "";
  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    return String(editor.value ?? "").replace(/\r\n?/g, "\n");
  }
  const children = editor.children;
  if (children && children.length > 0) {
    const blocks = [];
    let hasBlockEl = false;
    const collectBlocks = (parent) => {
      for (const child of parent.children || []) {
        const tag = child?.tagName?.toLowerCase();
        if (tag === "ul" || tag === "ol") {
          hasBlockEl = true;
          collectBlocks(child);
        } else if (
          tag === "p" ||
          tag === "div" ||
          tag === "li" ||
          tag === "pre" ||
          tag === "blockquote" ||
          /^h[1-6]$/.test(tag || "")
        ) {
          hasBlockEl = true;
          blocks.push(extractBlockTextWithBreaks(child));
        }
      }
    };
    collectBlocks(editor);
    if (hasBlockEl) {
      return blocks.join("\n").replace(/\r\n?/g, "\n");
    }
  }
  return String(editor.innerText ?? editor.textContent ?? "")
    .replace(/\u200b/g, "")
    .replace(/\r\n?/g, "\n");
}

async function clearEditorContent(editor, doc, assertCurrentEditor) {
  if (!editor) return;
  editor.focus?.();
  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    editor.value = "";
    try {
      editor.setSelectionRange?.(0, 0);
    } catch {}
    const inp = makeInputEvent("input", "deleteContentBackward", null);
    if (inp) editor.dispatchEvent(inp);
    return;
  }

  const sel = globalThis.getSelection?.() || doc.defaultView?.getSelection?.();
  if (isLexicalEditor(editor)) {
    // 直接移除 DOM 不会清空 Lexical 的内部草稿，选完工具后会把旧正文再还原一遍。
    const before = getEditorPlainText(editor);
    if (!before) return;
    if (!sel) throw new Error(tr("overlay.errCannotInsert"));
    sel.selectAllChildren(editor);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assertCurrentEditor();
    if (sel.isCollapsed || !editor.contains(sel.anchorNode) || !editor.contains(sel.focusNode) ||
        getEditorPlainText(editor) !== before || sel.getRangeAt(0).toString() !== before) {
      throw new Error(tr("overlay.errCannotInsert"));
    }
    const deletion = makeInputEvent("beforeinput", "deleteContentBackward", null);
    if (editor.dispatchEvent(deletion)) doc.execCommand?.("delete", false);
    const cleared = await waitForStableEditor(editor, (text) => !text);
    assertCurrentEditor();
    if (!cleared) throw new Error(tr("overlay.errCannotInsert"));
    return;
  }
  if (sel && typeof doc.createRange === "function" && typeof doc.execCommand === "function") {
    try {
      const range = doc.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      doc.execCommand("delete", false);
    } catch {}
  }

  if (getEditorPlainText(editor).replace(/[\u200b-\u200d\ufeff]/g, "").length > 0 && typeof doc.execCommand === "function") {
    try {
      doc.execCommand("selectAll", false);
      doc.execCommand("delete", false);
    } catch {}
  }

  if (getEditorPlainText(editor).replace(/[\u200b-\u200d\ufeff]/g, "").length > 0) {
    while (editor.firstChild) {
      editor.firstChild.remove?.();
    }
    const p = doc.createElement("p");
    p.append(doc.createElement("br"));
    editor.append(p);
    const inp = makeInputEvent("input", "deleteContentBackward", null);
    if (inp) editor.dispatchEvent(inp);
  }

  moveCaretToStart(editor, doc, 0);
}

function restoreEditorDraftText(editor, doc, draftText, { afterChip = false } = {}) {
  if (!editor || !draftText) return;
  const normalizedDraft = String(draftText).replace(/\r\n?/g, "\n");
  editor.focus?.();
  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    const cur = String(editor.value ?? "");
    const needsSpace = afterChip && cur.length > 0 && !/\s$/.test(cur) && !/^\s/.test(normalizedDraft);
    const addition = (needsSpace ? " " : "") + normalizedDraft;
    editor.value = afterChip ? cur + addition : normalizedDraft;
    const end = editor.value.length;
    try {
      editor.setSelectionRange?.(end, end);
    } catch {}
    const inp = makeInputEvent("input", "insertText", addition);
    if (inp) editor.dispatchEvent(inp);
    return;
  }

  moveCaretToEnd(editor, doc);
  const lexical = isLexicalEditor(editor);
  const lastBlockText = lexical
    ? extractEditorDraftText(editor)
    : String((findLastEditableBlock(editor) || editor).textContent ?? "");
  const needsSpace = afterChip && lastBlockText.length > 0 && !/\s$/.test(lastBlockText) && !/^\s/.test(normalizedDraft);
  const textToInsert = (needsSpace ? " " : "") + normalizedDraft;
  if (lexical) return insertLexicalText(editor, doc, textToInsert);
  const lines = textToInsert.split("\n");

  // 逐行写入：Firefox + Quill 下若一次性 execCommand("insertText", "a\nb")，Quill 会吞掉文本节点里的 '\n'；
  // 改用逐行 insertText + insertParagraph（失败时 DOM 建 <p> 兜底），保证每一段和空行都转成真实 <p> 段落。
  let anyDomFallback = false;
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) {
      anyDomFallback = appendParagraphBreak(editor, doc, { blank: lines[i].length === 0 }) || anyDomFallback;
    }
    const line = lines[i];
    if (line.length > 0) {
      anyDomFallback = appendPlainLine(editor, doc, line) || anyDomFallback;
    }
  }
  if (anyDomFallback) {
    const inp = makeInputEvent("input", "insertText", textToInsert);
    if (inp) editor.dispatchEvent(inp);
  }

  moveCaretToEnd(editor, doc);
}

export function formatMediaSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function inputAcceptsFile(inputEl, file) {
  const accept = String(inputEl?.getAttribute?.("accept") || "").trim().toLowerCase();
  if (!accept || accept === "*" || accept === "*/*") return true;
  const mime = String(file?.type || "").toLowerCase();
  const name = String(file?.name || "").toLowerCase();
  const tokens = accept.split(",").map((s) => s.trim()).filter(Boolean);
  for (const token of tokens) {
    if (token === "*/*") return true;
    if (token.startsWith(".") && name.endsWith(token)) return true;
    if (token.endsWith("/*") && mime.startsWith(token.slice(0, -1))) return true;
    if (mime && token === mime) return true;
  }
  return false;
}

export function findComposerSendButton(doc, pillEl = null) {
  if (!doc) return null;
  const editor = findComposerEditor(doc, pillEl);
  const scopes = [];
  const form = editor?.closest?.("form");
  if (form) scopes.push(form);
  if (pillEl) scopes.push(pillEl);
  const area = editor?.closest?.("input-area-v2, .input-area-container, .text-input-field");
  if (area && !scopes.includes(area)) scopes.push(area);
  scopes.push(doc);

  const selectors = [
    'button.send-button',
    'button[data-test-id="send-button"]',
    'button[aria-label*="Send" i]',
    'button[aria-label*="Submit" i]',
    'button[aria-label*="发送"]',
    'button[aria-label*="提交"]',
    'button[mattooltip*="Send" i]',
    'button[mattooltip*="发送"]',
  ];
  for (const scope of scopes) {
    if (typeof scope?.querySelectorAll !== "function") continue;
    for (const sel of selectors) {
      for (const btn of scope.querySelectorAll(sel)) {
        if (btn.closest?.("[data-gemini-bridge-host]")) continue;
        if (btn.disabled || btn.getAttribute?.("aria-disabled") === "true") continue;
        const rect = btn.getBoundingClientRect?.();
        if (rect && rect.width === 0 && rect.height === 0) continue;
        return btn;
      }
    }
  }
  return null;
}

function composerMediaState(doc, pillEl) {
  const editor = findComposerEditor(doc, pillEl);
  const scope = editor?.closest?.("input-container") ||
    editor?.closest?.("input-area-v2, .input-area-container, form") || pillEl;
  const remove = [...(scope?.querySelectorAll?.("button[aria-label]") ?? [])]
    .filter((button) => /^(?:移除附件|删除附件|remove attachment|remove file)$/i.test(button.getAttribute("aria-label") || ""));
  const uploading = [...(scope?.querySelectorAll?.(
    'mat-spinner, mat-progress-spinner, bard-loading-spinner, [role="progressbar"], [aria-busy="true"]'
  ) ?? [])].some((element) => {
    const rect = element.getBoundingClientRect?.();
    return !rect || rect.width > 0 || rect.height > 0;
  });
  return { editor, remove, uploading };
}

export function injectFilesIntoGeminiComposer({ doc = document, pillEl = null, files = [] } = {}) {
  const list = Array.isArray(files) ? files.filter(Boolean) : [];
  if (!doc || list.length === 0) return { ok: false, method: "none", count: 0 };
  const win = doc.defaultView || globalThis;
  const DT = win.DataTransfer || globalThis.DataTransfer;
  const buildTransfer = () => {
    if (typeof DT !== "function") return null;
    const dt = new DT();
    for (const file of list) {
      if (dt.items?.add) dt.items.add(file);
    }
    return dt;
  };

  const editor = findComposerEditor(doc, pillEl);
  const form = editor?.closest?.("form") || null;
  const area = editor?.closest?.("input-area-v2, .input-area-container, .text-input-field") || pillEl || null;

  // 1) 优先注入原生 <input type="file">
  const inputScopes = [area, form, doc].filter(Boolean);
  const seenInputs = new Set();
  for (const scope of inputScopes) {
    if (typeof scope.querySelectorAll !== "function") continue;
    for (const input of scope.querySelectorAll('input[type="file"]')) {
      if (seenInputs.has(input) || input.disabled || input.closest?.("[data-gemini-bridge-host]")) continue;
      seenInputs.add(input);
      if (!list.every((f) => inputAcceptsFile(input, f))) continue;
      const dt = buildTransfer();
      if (!dt?.files) continue;
      try {
        input.files = dt.files;
      } catch {
        try {
          Object.defineProperty(input, "files", { value: dt.files, configurable: true });
        } catch {
          continue;
        }
      }
      input.dispatchEvent?.(new Event("input", { bubbles: true, composed: true }));
      input.dispatchEvent?.(new Event("change", { bubbles: true, composed: true }));
      return { ok: true, method: "file_input", count: list.length };
    }
  }

  // 2) 回退：向 Gemini 输入区派发原生拖拽上传事件（同时支持图片与视频）
  const dropTarget = area || form || editor || doc.body;
  const dropTransfer = buildTransfer();
  if (dropTarget && dropTransfer) {
    const DragCtor = typeof win.DragEvent === "function" ? win.DragEvent : null;
    const makeDrag = (type) => {
      if (DragCtor) {
        try {
          const ev = new DragCtor(type, {
            bubbles: true,
            cancelable: true,
            composed: true,
            dataTransfer: dropTransfer,
          });
          if (!ev.dataTransfer || (ev.dataTransfer.files?.length ?? 0) === 0) {
            Object.defineProperty(ev, "dataTransfer", { value: dropTransfer, configurable: true });
          }
          return ev;
        } catch {}
      }
      const ev = new Event(type, { bubbles: true, cancelable: true, composed: true });
      try {
        Object.defineProperty(ev, "dataTransfer", { value: dropTransfer, configurable: true });
      } catch {}
      return ev;
    };
    dropTarget.dispatchEvent?.(makeDrag("dragenter"));
    dropTarget.dispatchEvent?.(makeDrag("dragover"));
    const dropEv = makeDrag("drop");
    dropTarget.dispatchEvent?.(dropEv);
    if (dropEv.defaultPrevented || !list.every((f) => String(f?.type || "").startsWith("image/"))) {
      return { ok: true, method: "drop", count: list.length };
    }
  }

  // 3) 图片专用兜底：向编辑器派发 ClipboardEvent("paste")
  if (editor && list.every((f) => String(f?.type || "").startsWith("image/"))) {
    const pasteTransfer = buildTransfer();
    const ClipCtor = typeof win.ClipboardEvent === "function" ? win.ClipboardEvent : null;
    if (pasteTransfer) {
      let ev = null;
      if (ClipCtor) {
        try {
          ev = new ClipCtor("paste", {
            bubbles: true,
            cancelable: true,
            composed: true,
            clipboardData: pasteTransfer,
          });
        } catch {}
      }
      if (!ev) {
        ev = new Event("paste", { bubbles: true, cancelable: true, composed: true });
      }
      if (!ev.clipboardData || (ev.clipboardData.files?.length ?? 0) === 0) {
        try {
          Object.defineProperty(ev, "clipboardData", { value: pasteTransfer, configurable: true });
        } catch {}
      }
      editor.focus?.();
      editor.dispatchEvent?.(ev);
      return { ok: true, method: "paste", count: list.length };
    }
  }

  return { ok: false, method: "none", count: 0 };
}

function fireAtMentionPoke(editor, doc) {
  if (!isLexicalEditor(editor)) {
    const inp = makeInputEvent("input", "insertText", "@");
    if (inp) editor.dispatchEvent(inp);
  }
  try {
    doc.dispatchEvent?.(new Event("selectionchange"));
  } catch {}
  const ku = makeKeyEvent("keyup", "@", "Digit2", true);
  if (ku) editor.dispatchEvent(ku);
}

function insertAtTrigger(editor, doc) {
  moveCaretToStart(editor, doc, 0);
  const before = getEditorPlainText(editor);
  const needsTrailSpace = before.trim().length > 0 && !/^\s/.test(before);
  const insertedText = needsTrailSpace ? "@ " : "@";

  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    editor.value = insertedText + before;
    editor.setSelectionRange?.(1, 1);
    const inp = makeInputEvent("input", "insertText", "@");
    if (inp) editor.dispatchEvent(inp);
    return { method: "textarea", insertedText };
  }

  if (isLexicalEditor(editor)) {
    doc.execCommand?.("insertText", false, insertedText);
    return { method: "execCommand", insertedText };
  }

  // Gemini 网页端仅识别输入头部的 @ 工具调用：先在头部补分隔空格（若有正文），再把光标移回 0 插入 '@'，确保 '@' 位于第 0 位且光标紧跟其后
  const execInsert = (text) => {
    if (typeof doc.execCommand !== "function") return false;
    try {
      return Boolean(doc.execCommand("insertText", false, text));
    } catch {
      return false;
    }
  };

  let method = "none";
  if (needsTrailSpace) {
    const preSpace = getEditorPlainText(editor);
    if (execInsert(" ") && getEditorPlainText(editor) !== preSpace) {
      moveCaretToStart(editor, doc, 0);
    }
  }

  // 严禁在 execCommand 之前同时派发 beforeinput，否则 Quill 会响应 beforeinput 插入一次、execCommand 再插一次变成 "@@"
  const preAt = getEditorPlainText(editor);
  if (execInsert("@")) {
    method = "execCommand";
  }

  let current = getEditorPlainText(editor);
  if (current === preAt) {
    // 第 2 顺位：若 execCommand 未生效，再通过 beforeinput 让富文本框架自行插入
    moveCaretToStart(editor, doc, 0);
    const bi = makeInputEvent("beforeinput", "insertText", "@");
    if (bi) editor.dispatchEvent(bi);
    current = getEditorPlainText(editor);
    if (current !== preAt) method = "beforeinput";
  }

  if (current === preAt) {
    // 第 3 顺位：兜底在首段头部插入文本节点并派发 input
    const block = findFirstEditableBlock(editor) || editor;
    const domText = needsTrailSpace && !/^\s/.test(preAt) ? "@ " : "@";
    const node = doc.createTextNode(domText);
    if (block.firstChild) {
      block.insertBefore(node, block.firstChild);
    } else {
      block.append(node);
    }
    moveCaretToStart(editor, doc, 1);
    const inp = makeInputEvent("input", "insertText", "@");
    if (inp) editor.dispatchEvent(inp);
    method = "dom";
  }

  // 防双重 "@@" 保险：若意外多插了一个 "@"，立即删掉多余那个
  current = getEditorPlainText(editor);
  if (!before.startsWith("@") && current.startsWith("@@") && typeof doc.execCommand === "function") {
    try {
      moveCaretToStart(editor, doc, 2);
      doc.execCommand("delete", false);
    } catch {}
  }

  moveCaretToStart(editor, doc, 1);
  return { method, insertedText };
}

function revertAtTrigger(editor, doc, insertedText = "@") {
  if (!editor) return;
  const prefix = insertedText || "@";
  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    const cur = String(editor.value ?? "");
    if (cur.startsWith(prefix)) {
      editor.value = cur.slice(prefix.length);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    } else if (cur.startsWith("@")) {
      editor.value = cur.slice(1);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return;
  }

  const beforeRevert = getEditorPlainText(editor);
  const removeLen = beforeRevert.startsWith(prefix) ? prefix.length : beforeRevert.startsWith("@") ? 1 : 0;
  if (removeLen === 0) return;

  if (typeof doc.execCommand === "function") {
    try {
      moveCaretToStart(editor, doc, removeLen);
      for (let i = 0; i < removeLen; i++) {
        doc.execCommand("delete", false);
      }
      if (getEditorPlainText(editor).length <= beforeRevert.length - removeLen) {
        return;
      }
    } catch {}
  }

  // DOM 兜底清理头部刚插入的 '@' 或 '@ '
  const block = findFirstEditableBlock(editor) || editor;
  const firstNode = block?.firstChild;
  if (firstNode && firstNode.nodeType === 3) {
    const val = String(firstNode.nodeValue || "");
    let rest = null;
    if (val.startsWith(prefix)) rest = val.slice(prefix.length);
    else if (val.startsWith("@")) rest = val.slice(1);
    if (rest !== null) {
      if (rest.length > 0) firstNode.nodeValue = rest;
      else firstNode.remove();
      const inp = makeInputEvent("input", "deleteContentBackward", null);
      if (inp) editor.dispatchEvent(inp);
    }
  }
}

function dispatchSafeClick(elNode) {
  if (!elNode) return;
  const opts = { bubbles: true, cancelable: true, composed: true };
  try {
    if (typeof globalThis.PointerEvent === "function") {
      elNode.dispatchEvent(new globalThis.PointerEvent("pointerdown", opts));
    }
  } catch {}
  try {
    if (typeof globalThis.MouseEvent === "function") {
      elNode.dispatchEvent(new globalThis.MouseEvent("mousedown", opts));
      elNode.dispatchEvent(new globalThis.MouseEvent("mouseup", opts));
    }
  } catch {}
  // 兜底：若点击目标是带 href 的跳转链接，阻止触发页面导航
  const ownerDoc = elNode.ownerDocument || (typeof document !== "undefined" ? document : null);
  const guard = (ev) => {
    const a = ev?.target?.closest?.("a[href]") || (elNode.matches?.("a[href]") ? elNode : null);
    if (a) ev.preventDefault?.();
  };
  ownerDoc?.addEventListener?.("click", guard, true);
  try {
    elNode.click();
  } finally {
    ownerDoc?.removeEventListener?.("click", guard, true);
  }
}

function dismissFloatingMenus(doc) {
  const esc = makeKeyEvent("keydown", "Escape", "Escape", false);
  if (esc) {
    const target = doc.activeElement || doc.body;
    target?.dispatchEvent?.(esc);
  }
}

function findMentionChipNode(editor, name) {
  const norm = normalizeConnectorName(name).toLowerCase();
  if (!editor || !norm) return null;
  const candidates = editor.querySelectorAll?.(isLexicalEditor(editor) ? MENTION_CHIP_SELECTOR : MENTION_CHIP_SELECTOR + ", span");
  if (!candidates) return null;
  let best = null;
  for (const node of candidates) {
    const tag = node.tagName?.toLowerCase();
    const isNonEditable = node.getAttribute?.("contenteditable") === "false";
    if ((tag === "p" || tag === "div") && !isNonEditable) continue;
    if (mentionChipName(node) !== norm) continue;
    best = node;
    // 向上取完整的 inline blot 包装（如 Quill 外层 span），避免留下空的不可编辑外壳
    let cur = node;
    while (cur.parentElement && cur.parentElement !== editor) {
      const p = cur.parentElement;
      const pTag = p.tagName?.toLowerCase();
      if ((pTag === "p" || pTag === "div") && p.getAttribute?.("contenteditable") !== "false") break;
      const pText = normalizeConnectorName(p.textContent || "").toLowerCase();
      if (pText !== norm) break;
      cur = p;
    }
    return cur;
  }
  return best;
}

function findFirstTicketTextNode(root) {
  if (!root) return null;
  const children = root.childNodes || root.children || [];
  for (const ch of children) {
    if (ch.nodeType === 3) {
      const val = String(ch.nodeValue ?? "");
      TICKET_MARKER.lastIndex = 0;
      const m = TICKET_MARKER.exec(val);
      TICKET_MARKER.lastIndex = 0;
      if (m) return { node: ch, index: m.index, length: m[0].length };
    } else if (ch.nodeType === 1 || ch.children) {
      const found = findFirstTicketTextNode(ch);
      if (found) return found;
    }
  }
  return null;
}

function stripTicketMarkersFromText(text) {
  return String(text ?? "").replace(new RegExp(`[ \\t]*${TICKET_MARKER.source}[ \\t]*`, "gi"), (m, _g1, _g2, offset, full) => {
    const beforeCh = offset > 0 ? full[offset - 1] : "";
    const afterCh = offset + m.length < full.length ? full[offset + m.length] : "";
    return beforeCh && afterCh && !/\s/.test(beforeCh) && !/\s/.test(afterCh) ? " " : "";
  });
}

function removeTicketMarkersFromEditor(editor, doc) {
  let removedAny = false;
  for (let guard = 0; guard < 6; guard++) {
    const hit = findFirstTicketTextNode(editor);
    if (!hit) break;
    removedAny = true;
    const { node, index, length } = hit;
    const val = String(node.nodeValue ?? "");
    let start = index;
    let end = index + length;
    // 顺手收掉凭证紧邻的一侧多余空格（优先收尾随空格，其次收前导空格）
    if (end < val.length && /[ \t]/.test(val[end])) {
      end += 1;
    } else if (start > 0 && /[ \t]/.test(val[start - 1])) {
      start -= 1;
    }
    let deletedByExec = false;
    const sel = globalThis.getSelection?.() || doc.defaultView?.getSelection?.();
    if (sel && typeof doc.createRange === "function" && typeof doc.execCommand === "function") {
      try {
        const range = doc.createRange();
        range.setStart(node, start);
        range.setEnd(node, end);
        sel.removeAllRanges();
        sel.addRange(range);
        deletedByExec = Boolean(doc.execCommand("delete", false));
      } catch {
        deletedByExec = false;
      }
    }
    if (
      !deletedByExec ||
      (node.isConnected !== false && extractTicketTokens(node.nodeValue).length > 0)
    ) {
      const nextVal = val.slice(0, start) + val.slice(end);
      if (nextVal.length > 0) node.nodeValue = nextVal;
      else node.remove?.();
      const inp = makeInputEvent("input", "deleteContentBackward", null);
      if (inp) editor.dispatchEvent(inp);
    }
  }
  const stillRaw = getEditorPlainText(editor);
  TICKET_MARKER.lastIndex = 0;
  if (TICKET_MARKER.test(stillRaw)) {
    TICKET_MARKER.lastIndex = 0;
    const blocks = editor.children && editor.children.length > 0 ? [...editor.children] : [editor];
    for (const b of blocks) {
      const txt = String(b.textContent ?? "");
      TICKET_MARKER.lastIndex = 0;
      if (!TICKET_MARKER.test(txt)) continue;
      TICKET_MARKER.lastIndex = 0;
      b.textContent = stripTicketMarkersFromText(txt);
      removedAny = true;
    }
    const inp = makeInputEvent("input", "deleteContentBackward", null);
    if (inp) editor.dispatchEvent(inp);
  }
  TICKET_MARKER.lastIndex = 0;
  return removedAny;
}

export function deactivateGeminiConnector({ doc = document, pillEl = null, targetName = "" } = {}) {
  const editor = findComposerEditor(doc, pillEl);
  const wanted = normalizeConnectorName(targetName);
  if (!editor || !wanted) {
    return { status: "deactivated", removedFromEditor: false, name: wanted };
  }
  const hasMention = hasConnectorMentionInEditor(editor, wanted);
  TICKET_MARKER.lastIndex = 0;
  const hasTicket = TICKET_MARKER.test(getEditorPlainText(editor));
  TICKET_MARKER.lastIndex = 0;
  if (!hasMention && !hasTicket) {
    return { status: "deactivated", removedFromEditor: false, name: wanted };
  }

  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const nextVal = stripTicketMarkersFromText(
      String(editor.value ?? "").replace(new RegExp(`\\s*\\ufeff${escaped}\\ufeff\\s*`, "gi"), " ")
    ).replace(/^[ \t]+|[ \t]+$/g, "");
    editor.value = nextVal;
    const inp = makeInputEvent("input", "deleteContentBackward", null);
    if (inp) editor.dispatchEvent(inp);
    return { status: "deactivated", removedFromEditor: true, name: wanted };
  }

  editor.focus?.();
  let removed = false;
  for (let guard = 0; guard < 6; guard++) {
    const chip = findMentionChipNode(editor, wanted);
    if (!chip) break;
    removed = true;
    const sel = globalThis.getSelection?.() || doc.defaultView?.getSelection?.();
    let deletedByExec = false;
    if (sel && typeof doc.createRange === "function" && typeof doc.execCommand === "function") {
      try {
        const range = doc.createRange();
        range.selectNode(chip);
        // 若芯片前后紧邻多余分隔空格（如「文字 <芯片> 」），一并收掉避免留下孤立空格
        const nextSib = chip.nextSibling;
        const prevSib = chip.previousSibling;
        if (nextSib && nextSib.nodeType === 3 && /^\s/.test(String(nextSib.nodeValue || ""))) {
          range.setEnd(nextSib, 1);
        }
        if (prevSib && prevSib.nodeType === 3 && /\s$/.test(String(prevSib.nodeValue || ""))) {
          const prevVal = String(prevSib.nodeValue || "");
          if (prevVal.length > 0 && (!nextSib || !String(nextSib.nodeValue || "").trim())) {
            range.setStart(prevSib, prevVal.length - 1);
          }
        }
        sel.removeAllRanges();
        sel.addRange(range);
        deletedByExec = Boolean(doc.execCommand("delete", false));
      } catch {
        deletedByExec = false;
      }
    }
    if (!deletedByExec || chip.isConnected) {
      const nextSib = chip.nextSibling;
      chip.remove();
      if (nextSib && nextSib.nodeType === 3) {
        const cleaned = String(nextSib.nodeValue || "").replace(/^[\u200b-\u200d\ufeff]*\s?/, "");
        if (cleaned) nextSib.nodeValue = cleaned;
        else nextSib.remove();
      }
      const inp = makeInputEvent("input", "deleteContentBackward", null);
      if (inp) editor.dispatchEvent(inp);
    }
  }

  // 清理残留的纯零宽字符或芯片删除后遗留的孤立空白，方便恢复占位提示
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rawAfter = getEditorPlainText(editor);
  if (rawAfter.toLowerCase().includes(`\ufeff${wanted.toLowerCase()}\ufeff`)) {
    const mentionRe = new RegExp(`\\s*\\ufeff${escaped}\\ufeff\\s*`, "gi");
    const blocks = editor.children && editor.children.length > 0 ? [...editor.children] : [editor];
    for (const block of blocks) {
      let cleanedChild = false;
      for (const ch of [...(block.childNodes || [])]) {
        if (ch.nodeType === 3 && String(ch.nodeValue || "").toLowerCase().includes(`\ufeff${wanted.toLowerCase()}\ufeff`)) {
          const cleaned = String(ch.nodeValue).replace(mentionRe, " ").trim();
          if (cleaned) ch.nodeValue = cleaned;
          else ch.remove();
          cleanedChild = true;
          removed = true;
        }
      }
      if (!cleanedChild && String(block.textContent || "").toLowerCase().includes(`\ufeff${wanted.toLowerCase()}\ufeff`)) {
        block.textContent = String(block.textContent).replace(mentionRe, " ").trim();
        removed = true;
      }
    }
    const inp = makeInputEvent("input", "deleteContentBackward", null);
    if (inp) editor.dispatchEvent(inp);
  }

  // 一并移除草稿中注入的会话编号 / 旧格式凭证标记
  if (removeTicketMarkersFromEditor(editor, doc)) {
    removed = true;
  }

  // 清除因移除头部芯片与「会话编号：...」抬头而留下的顶部空白段落（保留用户正文内部的空行）
  if (removed && editor.children && editor.children.length > 1) {
    let trimmedLeading = false;
    while (editor.children.length > 1) {
      const first = editor.children[0];
      const tag = first?.tagName?.toLowerCase();
      if (tag !== "p" && tag !== "div") break;
      const firstClean = String(first.textContent ?? "").replace(/[\u200b-\u200d\ufeff]/g, "").trim();
      if (firstClean.length > 0) break;
      first.remove?.();
      trimmedLeading = true;
    }
    if (trimmedLeading) {
      const inp = makeInputEvent("input", "deleteContentBackward", null);
      if (inp) editor.dispatchEvent(inp);
    }
  }

  // 若清空后仅剩空白空格且无其他芯片，顺手删空让 Quill 恢复空态 placeholder
  const plainNow = getEditorPlainText(editor).replace(/[\u200b-\u200d\ufeff]/g, "");
  if (plainNow.length > 0 && plainNow.trim().length === 0 && typeof doc.execCommand === "function") {
    try {
      doc.execCommand("selectAll", false);
      doc.execCommand("delete", false);
    } catch {}
  }

  moveCaretToEnd(editor, doc);
  return { status: "deactivated", removedFromEditor: removed, name: wanted };
}

export async function activateGeminiConnector({
  doc = document,
  pillEl = null,
  targetName = "",
  timeoutMs = 1500,
  pollMs = 16,
  beforeRestore = null,
  isCurrent = () => true,
} = {}) {
  const editor = findComposerEditor(doc, pillEl);
  if (!editor) {
    return { status: "no_editor" };
  }
  const wanted = normalizeConnectorName(targetName);
  if (wanted && hasConnectorMentionInEditor(editor, wanted)) {
    moveCaretToEnd(editor, doc);
    return { status: "already_active", name: wanted };
  }
  const lexical = isLexicalEditor(editor);
  const assertCurrentEditor = () => {
    if (!isCurrent() || !editor.isConnected || editor !== findComposerEditor(doc, pillEl)) {
      throw new Error(tr("overlay.errChatOrEditorSwitched"));
    }
  };

  // 只有输入框头部本来就有 '@' 且菜单已打开时，才复用当前已打开的 @ 菜单；否则页面上已有的 menuitem/option 必为无关菜单，绝不复用
  const initialText = getEditorPlainText(editor);
  const hasLeadingAt = /^@(?:\s|$)/.test(initialText);
  let menu = hasLeadingAt
    ? extractConnectorMenuCandidates(doc)
    : { all: [], apps: [], customApps: [], skills: [] };
  let inserted = { method: "reused", insertedText: "" };
  let typedFilterOnReusedAt = "";
  let preExistingNodes = null;
  let stashedDraft = "";
  const rootEl = doc.documentElement;
  let suppressedOverlay = false;

  const rollbackStashedOrAt = async () => {
    if (lexical && inserted.insertedText) {
      const current = getEditorPlainText(editor);
      // 只撤回本次插入的临时查询，不能清掉等待菜单时用户另写的内容。
      if (current === inserted.insertedText || current === "@") {
        await clearEditorContent(editor, doc, assertCurrentEditor);
      }
      if (stashedDraft) restoreEditorDraftText(editor, doc, stashedDraft);
      return;
    }
    if (stashedDraft) {
      await clearEditorContent(editor, doc, assertCurrentEditor);
      restoreEditorDraftText(editor, doc, stashedDraft, { afterChip: false });
      stashedDraft = "";
      return;
    }
    if (inserted.insertedText) {
      revertAtTrigger(editor, doc, inserted.insertedText);
      return;
    }
    if (typedFilterOnReusedAt) {
      const targetPrefix = "@" + typedFilterOnReusedAt;
      const cur = getEditorPlainText(editor);
      if (cur.startsWith(targetPrefix)) {
        if (typeof doc.execCommand === "function") {
          try {
            moveCaretToStart(editor, doc, targetPrefix.length);
            for (let i = 0; i < typedFilterOnReusedAt.length; i++) {
              doc.execCommand("delete", false);
            }
          } catch {}
        }
        const afterExec = getEditorPlainText(editor);
        if (afterExec.startsWith(targetPrefix)) {
          const block = findFirstEditableBlock(editor) || editor;
          const firstNode = block?.firstChild;
          if (firstNode && firstNode.nodeType === 3) {
            const val = String(firstNode.nodeValue || "");
            if (val.startsWith(targetPrefix)) {
              firstNode.nodeValue = "@" + val.slice(targetPrefix.length);
              const inp = makeInputEvent("input", "deleteContentBackward", null);
              if (inp) editor.dispatchEvent(inp);
            }
          }
        }
      }
      typedFilterOnReusedAt = "";
    }
  };

  try {
    if (menu.all.length === 0) {
      // 若页面上有残留的无关菜单（如「上传和工具」子菜单），先发 Escape 关闭避免遮挡 @ 列表
      const openMenus = [...doc.querySelectorAll('[role="menu"]')].filter(isElementVisibleForMention);
      if (openMenus.length > 0) {
        dismissFloatingMenus(doc);
        await new Promise((r) => setTimeout(r, 36));
      }

      // 记录插入 '@' 前页面上已存在的常驻 menuitem/option（如上传文件/云端硬盘项），轮询时严格排除
      preExistingNodes = new Set(
        [...doc.querySelectorAll('[role="menuitem"], [role="option"]')].filter(isElementVisibleForMention)
      );

      // 静默隐身即将弹出的原生 @ 菜单（保持真实几何与可点击性，仅肉眼 opacity:0 零闪烁）
      if (rootEl?.setAttribute) {
        rootEl.setAttribute("data-gb-activating-mention", "1");
        suppressedOverlay = true;
      }

      // 先点击并聚焦输入框，等一帧让焦点完全脱离 Shadow DOM 按钮、Quill/Angular 激活编辑态
      editor.click?.();
      editor.focus?.();
      if (lexical) {
        const focused = await waitForStableEditor(editor, () => !doc.activeElement || doc.activeElement === editor);
        if (!focused) throw new Error(tr("overlay.errCannotInsert"));
      } else {
        await new Promise((r) => setTimeout(r, 50));
      }
      assertCurrentEditor();

      // Gemini 网页端在已有正文的首部原地插 '@' 易受 Quill 选区异步影响而无法唤起菜单；
      // 若输入框已有正文，先暂存多段正文并清空，在空框里稳定挂载头部工具芯片后再回填正文。
      const rawDraft = extractEditorDraftText(editor);
      const trimmedDraft = rawDraft.trim();
      if (trimmedDraft) {
        if (!/^@+$/.test(trimmedDraft)) stashedDraft = rawDraft;
        await clearEditorContent(editor, doc, assertCurrentEditor);
        if (!lexical) await new Promise((r) => setTimeout(r, 25));
      }

      assertCurrentEditor();
      inserted = insertAtTrigger(editor, doc);

      const startedAt = Date.now();
      const deadline = startedAt + timeoutMs;
      let poked = false;
      while (Date.now() <= deadline) {
        menu = extractConnectorMenuCandidates(doc, { excludeNodes: preExistingNodes });
        if (menu.all.length > 0) break;
        if (!poked && Date.now() - startedAt >= 240) {
          poked = true;
          if (getEditorPlainText(editor).startsWith("@")) {
            assertCurrentEditor();
            moveCaretToStart(editor, doc, 1);
            fireAtMentionPoke(editor, doc);
          }
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
    }

    assertCurrentEditor();
    if (menu.all.length === 0) {
      await rollbackStashedOrAt();
      dismissFloatingMenus(doc);
      return { status: "menu_timeout" };
    }

    const wantedLower = wanted.toLowerCase();
    let matched = null;
    let autoDetected = false;

    const findWanted = (m) =>
      m.apps.find((it) => it.name.toLowerCase() === wantedLower) ||
      m.all.find((it) => it.name.toLowerCase() === wantedLower) ||
      m.customApps.find((it) => it.name.toLowerCase().includes(wantedLower)) ||
      null;

    if (wantedLower) {
      matched = findWanted(menu);
      // 未过滤的 @ 菜单常折叠自定义连接器：在 @ 后键入目标名称让 Gemini 过滤出对应候选
      if (
        !matched &&
        editor.tagName !== "TEXTAREA" &&
        editor.tagName !== "INPUT" &&
        typeof doc.execCommand === "function"
      ) {
        try {
          moveCaretToStart(editor, doc, 1);
          if (doc.execCommand("insertText", false, wanted)) {
            if (inserted.insertedText) {
              inserted = {
                ...inserted,
                insertedText: "@" + wanted + inserted.insertedText.slice(1),
              };
            } else {
              typedFilterOnReusedAt = wanted;
            }
            const filterDeadline = Date.now() + Math.min(Math.max(timeoutMs, 400), 1800);
            const extractOpts = preExistingNodes ? { excludeNodes: preExistingNodes } : undefined;
            while (Date.now() <= filterDeadline) {
              await new Promise((r) => setTimeout(r, pollMs));
              menu = extractConnectorMenuCandidates(doc, extractOpts);
              matched = findWanted(menu);
              if (matched) break;
            }
          }
        } catch {}
      }
    }

    assertCurrentEditor();
    if (!matched) {
      if (menu.customApps.length === 1) {
        matched = menu.customApps[0];
        autoDetected = true;
      } else if (menu.customApps.length > 1) {
        await rollbackStashedOrAt();
        dismissFloatingMenus(doc);
        return {
          status: "needs_choice",
          candidates: menu.customApps.map((it) => it.name),
        };
      } else {
        await rollbackStashedOrAt();
        dismissFloatingMenus(doc);
        return {
          status: "not_found",
          wanted,
          availableApps: menu.apps.map((it) => it.name),
        };
      }
    }

    dispatchSafeClick(matched.el);
    // 等待官方菜单彻底卸载再摘除透明遮罩，避免收尾闪出一帧残影
    const closeDeadline = Date.now() + 180;
    while (Date.now() < closeDeadline) {
      if (!matched.el.isConnected || extractConnectorMenuCandidates(doc).all.length === 0) break;
      await new Promise((r) => setTimeout(r, 16));
    }
    if (lexical) {
      // 菜单卸载可能早于 Lexical 提交芯片，不能在临时的 @ 后面填凭证。
      const attached = await waitForStableEditor(editor, () => hasConnectorMentionInEditor(editor, matched.name));
      assertCurrentEditor();
      if (!attached) {
        await rollbackStashedOrAt();
        dismissFloatingMenus(doc);
        throw new Error(tr("overlay.errMentionNotAttached", { name: matched.name }));
      }
    } else {
      await new Promise((r) => setTimeout(r, 25));
      assertCurrentEditor();
    }
    if (suppressedOverlay && rootEl?.removeAttribute) {
      rootEl.removeAttribute("data-gb-activating-mention");
      suppressedOverlay = false;
    }
    // 旧版过滤失败可能只留下「连接器名@」。仅在该连接器已挂载后丢弃这一整条残留。
    if (lexical && matched.name === wanted && stashedDraft.trim() === wanted + "@") stashedDraft = "";
    let beforeRestoreError = null;
    if (typeof beforeRestore === "function") {
      try {
        await beforeRestore({ editor, stashedDraft, name: matched.name, autoDetected });
      } catch (err) {
        beforeRestoreError = err;
      }
    }
    assertCurrentEditor();
    if (stashedDraft) {
      let textToRestore = stashedDraft;
      const editorNow = getEditorPlainText(editor);
      if (extractTicketTokens(editorNow).length > 0) {
        textToRestore = stripTicketMarkersFromText(textToRestore).replace(/^(?:[ \t]*\n)+/, "").replace(/^[ \t]+/, "");
      }
      if (textToRestore.trim().length > 0) {
        restoreEditorDraftText(editor, doc, textToRestore, { afterChip: true });
      } else {
        moveCaretToEnd(editor, doc);
      }
      stashedDraft = "";
    } else {
      moveCaretToEnd(editor, doc);
    }
    if (beforeRestoreError) throw beforeRestoreError;

    return {
      status: "activated",
      name: matched.name,
      autoDetected,
    };
  } finally {
    if (suppressedOverlay && rootEl?.removeAttribute) {
      rootEl.removeAttribute("data-gb-activating-mention");
    }
  }
}

export function pickAutoWebConsentButton(buttons) {
  return buttons?.persistentEl || buttons?.unspecifiedEl || buttons?.onceEl || null;
}

function normalizeConsentSource(text) {
  return String(text ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

const GEM_BANNER_CMD_SOURCES = new Set(["运行命令", "run command"]);
const TRANSFER_CMD_TOOL_RE = /\b(?:curl|wget)\b/i;
const TRANSFER_CMD_DANGER_RE =
  /\|\s*(?:sh|bash|zsh|dash|ksh|fish|python3?|perl|ruby|node)\b|\b(?:rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|sudo|mkfs|dd\s+if=|chmod\s+\+x|eval)\b/i;
const TRANSFER_TICKET_PATH_RE = /^\/(?:upload|download)\/[A-Za-z0-9._~-]{8,}$/;

function normalizeBridgeOrigin(rawOrigin) {
  if (typeof rawOrigin !== "string" || !rawOrigin.trim()) return "";
  try {
    const parsed = new URL(rawOrigin.trim());
    if (parsed.protocol === "https:") return parsed.origin;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
    ) {
      return parsed.origin;
    }
    return "";
  } catch {
    return "";
  }
}

function isBridgeTransferCommandCard(card, bridgeOrigin) {
  if (!card?.isGemBanner) return false;
  const source = normalizeConsentSource(card.source);
  if (!GEM_BANNER_CMD_SOURCES.has(source)) return false;
  const expectedOrigin = normalizeBridgeOrigin(bridgeOrigin);
  if (!expectedOrigin) return false;
  const cmd = String(card.commandText || card.detailText || "").trim();
  if (!cmd || !TRANSFER_CMD_TOOL_RE.test(cmd) || TRANSFER_CMD_DANGER_RE.test(cmd)) return false;

  // 剥离 User-Agent 字符串与 sed 文本替换参数中的非请求 URL，避免误判合法中转命令
  const stripped = cmd
    .replace(/(?:^|\s)(?:-A|--user-agent)(?:\s+|=)(?:'[^']*'|"[^"]*")/gi, " ")
    .replace(/\bsed\s+(?:-[a-zA-Z]+\s+)*(?:'[^']*'|"[^"]*")/g, " ");
  const urls = stripped.match(/https?:\/\/[^\s"'`<>|;)]+/gi) || [];
  if (urls.length === 0) return false;
  for (const rawUrl of urls) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.origin !== expectedOrigin) return false;
      if (!TRANSFER_TICKET_PATH_RE.test(parsed.pathname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function isBridgeConsentCard(card, allowedNames = [], options = {}) {
  if (!card) return false;
  const source = normalizeConsentSource(card.source);
  if (!source) return false;
  if (isBridgeTransferCommandCard(card, options?.bridgeOrigin)) return true;
  const allowed = (Array.isArray(allowedNames) ? allowedNames : [allowedNames])
    .map(normalizeConsentSource)
    .filter(Boolean);
  return allowed.length > 0 && allowed.includes(source);
}

const USER_MESSAGE_SELECTOR =
  'user-query, user-query-content, .user-query-container, .query-text, .msg-user, [data-message-author-role="user"], [data-test-id="user-query"]';
const MODEL_REPLY_SELECTOR =
  'model-response, message-content, .model-response-text, .msg-model, [data-message-author-role="model"], [data-message-author-role="assistant"], [data-test-id="model-response"]';

const FILE_CARD_REF_RE = /^gbf_[0-9a-f]{32}$/;
const FILE_CARD_MAX_ITEMS = 8;

export function parseFileCardsBlock(rawText) {
  const normalized = String(rawText ?? "").replace(/\r\n?/g, "\n").replace(/^\n+/, "");
  const nl = normalized.indexOf("\n");
  if (nl === -1) {
    return normalized.trim() === "GB_FILES_V1" ? { valid: false } : null;
  }
  const firstLine = normalized.slice(0, nl).trim();
  if (firstLine !== "GB_FILES_V1") return null;
  const body = normalized.slice(nl + 1).trim();
  if (!body) return { valid: false };
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { valid: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false };
  }
  if (!Array.isArray(parsed.files) || parsed.files.length === 0 || parsed.files.length > FILE_CARD_MAX_ITEMS) {
    return { valid: false };
  }
  const seen = new Set();
  const files = [];
  for (const item of parsed.files) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { valid: false };
    }
    if (typeof item.fileRef !== "string" || !FILE_CARD_REF_RE.test(item.fileRef)) {
      return { valid: false };
    }
    if (seen.has(item.fileRef)) {
      return { valid: false };
    }
    if (typeof item.label !== "string" || !item.label.trim()) {
      return { valid: false };
    }
    seen.add(item.fileRef);
    files.push({ label: item.label.trim(), fileRef: item.fileRef });
  }
  return { valid: true, files };
}

export function isCodeInModelReply(codeEl) {
  if (!codeEl || typeof codeEl.closest !== "function") return false;
  if (codeEl.closest(USER_MESSAGE_SELECTOR)) return false;
  return Boolean(codeEl.closest(MODEL_REPLY_SELECTOR));
}

const POSIX_ROOT_PREFIX_RE =
  /^\/(home|mnt|Users|tmp|var|opt|srv|media|run|workspace|workspaces|projects|data|etc|usr|root|Volumes)\//;
const WINDOWS_ABS_PATH_RE = /^[a-zA-Z]:[\\/][^<>:"|?*\r\n]+$/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?:\/\/|mailto:|data:)/i;
const SHELL_META_RE = /[|&;<>`$]/;
const LINE_SUFFIX_RE = /(?::\d+(?:[-:]\d+)?|#L\d+(?:-L?\d+)?)$/;
const REL_FILE_EXT_RE = /\.[a-zA-Z0-9]{1,10}$/;
const KNOWN_ROOT_FILE_RE =
  /^(?:README|LICENSE|CHANGELOG|CONTRIBUTING|Makefile|Dockerfile|docker-compose|Gemfile|Procfile|SKILL|AGENTS|CLAUDE|GEMINI|package|package-lock|pnpm-lock|yarn|tsconfig|jsconfig|pyproject|Cargo|go|requirements|setup|manifest|project)(?:\.[a-zA-Z0-9._-]+)?$/i;
const BARE_FILE_NAME_RE =
  /^[a-zA-Z0-9._-]+\.(?:md|txt|json|jsonc|ya?ml|toml|ini|env|sh|ps1|bat|py|js|mjs|cjs|ts|tsx|jsx|css|scss|html|xml|svg|png|jpe?g|webp|gif|mp4|mov|mp3|wav|pdf|gd|tscn|tres|cfg|lock|sql|rs|go|java|c|cpp|h|hpp)$/i;
const REL_DIR_PREFIX_RE =
  /^(?:\.[\\/]|(?:src|docs|backend|frontend|extension|plugins|scripts|skills|tests?|assets|public|components|pages|lib|app|config|dist|out|build|packages|remotion-promo|voiceover)[\\/])/i;
const DOMAIN_LIKE_RE = /^(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|app|gov|edu|cn|co|me|local|invalid|example)$/i;

function extractRevealParentDir(resolvedPath) {
  if (!resolvedPath || typeof resolvedPath !== "string") return "";
  const trimmed = resolvedPath.replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  if (/[\\/]$/.test(resolvedPath)) return trimmed;
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (lastSlash <= 0) return "";
  const lastSeg = trimmed.slice(lastSlash + 1);
  if (!REL_FILE_EXT_RE.test(lastSeg) && !KNOWN_ROOT_FILE_RE.test(lastSeg)) return "";
  return trimmed.slice(0, lastSlash);
}

export function extractRevealableLocalPath(
  rawText,
  { projects = [], hasWorkspace = false, parentDir = "" } = {}
) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (/[\r\n\t\0]/.test(trimmed)) return null;
  if (URL_SCHEME_RE.test(trimmed)) return null;
  if (SHELL_META_RE.test(trimmed)) return null;
  if (trimmed.startsWith("-") || trimmed.startsWith("//") || trimmed.startsWith("\\\\")) return null;

  const candidate = trimmed.replace(LINE_SUFFIX_RE, "");
  if (!candidate || candidate === "/" || candidate === "." || candidate === "..") return null;

  if (WINDOWS_ABS_PATH_RE.test(candidate)) {
    return candidate;
  }

  if (candidate.startsWith("/")) {
    const projectRoots = (Array.isArray(projects) ? projects : [])
      .map((p) => String(p?.path ?? "").replace(/\/+$/, ""))
      .filter((p) => p.startsWith("/") && p.length > 1);
    if (projectRoots.some((root) => candidate === root || candidate.startsWith(`${root}/`))) {
      return candidate;
    }
    if (POSIX_ROOT_PREFIX_RE.test(candidate)) {
      return candidate;
    }
    if (/^\/[^/\s]+\/[^/\s]+\.[a-zA-Z0-9]{1,10}$/.test(candidate)) {
      return candidate;
    }
    return null;
  }

  if (candidate.startsWith("../") || candidate.startsWith("..\\") || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(candidate)) {
    return null;
  }
  if (candidate.includes("://") || candidate.includes("()")) return null;

  const hasSep = candidate.includes("/") || candidate.includes("\\");
  if (hasSep) {
    if (!hasWorkspace) return null;
    if (/\s{2,}/.test(candidate)) return null;
    const segments = candidate.split(/[\\/]/).filter(Boolean);
    if (segments.length === 0) return null;
    const first = segments[0];
    const last = segments[segments.length - 1];
    if (/\s/.test(first) && !REL_FILE_EXT_RE.test(last)) return null;
    if (REL_FILE_EXT_RE.test(last) || candidate.endsWith("/") || candidate.endsWith("\\") || REL_DIR_PREFIX_RE.test(candidate)) {
      return candidate;
    }
    return null;
  }

  if (!/\s/.test(candidate) && !DOMAIN_LIKE_RE.test(candidate)) {
    const cleanParent = String(parentDir ?? "").trim().replace(/[\\/]+$/, "");
    if (cleanParent && (BARE_FILE_NAME_RE.test(candidate) || KNOWN_ROOT_FILE_RE.test(candidate))) {
      const sep = WINDOWS_ABS_PATH_RE.test(cleanParent) ? "\\" : "/";
      return `${cleanParent}${sep}${candidate}`;
    }
    if (hasWorkspace && KNOWN_ROOT_FILE_RE.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function isExtensionContextInvalidated(err) {
  const msg = typeof err === "string" ? err : err?.message ?? "";
  return /extension context invalidated|context invalidated/i.test(String(msg));
}

export function mountGeminiBridgeOverlay({ transport, theme = "dark", shadowMode = "closed" }) {
  const desktop = transport.mode === "desktop";
  const toolbarOnly = desktop && transport.toolbarOnly;
  let toolbarLayout = null;
  let toolbarFlight = null;
  let boundsFrame = 0;
  let lastBounds = "";
  let connectorVersion = 0;
  let readingConnector = false;
  const state = {
    theme,
    dashboard: null,
    transportError: null,
    approvals: [],
    activities: [],
    activityNextCursor: null,
    loading: false,
    loadingMoreActivity: false,

    approvalIndex: 0,
    lastAnimatedApprovalId: null,
    cardMinimized: false,
    webConsentIndex: 0,
    webCardMinimized: false,
    lastAnimatedWebFp: null,
    diffExpandedIds: new Set(),
    decidingIds: new Set(),
    stoppingCallIds: new Set(),
    allowChoiceById: new Map(), // approvalId -> selected decision (e.g. "allow_similar" | "allow_all")
    allowMenuItemId: null, // 当前展开分裂放行菜单的审批 id

    drawerTab: null, // null | "settings" | "records" | "notes" | "setup"
    nameDrafts: new Map(),
    moreSettingsOpen: false, // 每次打开设置卡片强制回到 false（默认只显示摘要）
    projectMenuOpen: false,
    islandExpanded: false, // 首页顶部灵动岛默认收拢，悬停/点击时展开

    noteDraft: "",
    noteMode: "note",
    noteScope: "session", // "session" | "global"
    noteCid: "*",
    noteSubmitting: false,
    cancellingNoteIds: new Set(),
    sessionModeSaving: false,
    sessionProjectSaving: false,
    sessionProjectWriteVersion: 0,
    lastSyncedSessionKey: "",
    lastSyncedSessionProject: null,
    pendingSessionProject: null,
    lastAnimatedDrawerTab: null,

    // 风险勾选确认框状态：{ kind: "auto_all" | "skip_web", checked: boolean } | null
    riskConfirm: null,

    // 添加工作区表单状态：{ path: string, name: string, makeDefault: boolean, submitting: boolean, error: string } | null
    workspaceAddForm: null,
    // 移除工作区二次确认/提交状态
    removingProjectConfirmId: null,
    removingProjectId: null,

    preferredConnectionId: transport.preferredConnectionId ?? "",
    selectedConnectionId: "",
    selectedProjectId: "",
    policyDraft: null,
    policyBaseline: null,
    policyRevision: 0,
    policyDirty: false,
    policySaveState: "idle",
    policySaveMessage: "",
    policySaveCode: null,

    expandedLogIds: new Set(),

    // 是否自动跳过网页权限确认
    skipWebConsent: false,
    completionNotificationsEnabled: transport.completionNotificationsEnabled === true,
    // 有自定义进度条时按需隐藏 Gemini 原生思考/步骤区（默认开启，纯聊天自动保留原生）
    replaceNativeSteps: transport.replaceNativeSteps !== false,
    // 本机图片/视频原生附入状态
    autoAttachMedia: transport.autoAttachMedia === true,
    mediaBusyId: null,
    autoAttemptedMediaIds: new Set(),
    mediaAutoTimer: null,
    // 整盘访问（盘符根项目）放行开关状态：开启需二次确认，切换请求进行中时置 saving
    driveRootsConfirm: false,
    driveRootsSaving: false,
    // Gemini 网页 @ 菜单挂载的目标 MCP 连接名称（空字符串表示回退至 transport.defaultConnectorName）
    connectorName: "",
    connectorNameDraft: "",
    activatingConnector: false,
    connectorDraftActive: false, // 当前输入框内是否实时挂载着目标芯片
    activatedChatPaths: new Set(), // 当前已挂载过工具的会话路径（持久化至 localStorage）
    deactivatedChatPaths: new Set(), // 主动取消激活的会话路径（持久化至 localStorage，覆盖后端会话记录兜底）
    pendingHomeActivatedAt: 0, // 首页激活后等待首条消息跳转到具体会话时承接状态
    connectorPicker: null, // { candidates: string[], draft: string, error: string } | null
    detectedConsentCards: [],
    handledCardEls: new WeakSet(),
    revealedCardEls: new WeakSet(), // 用户主动点「显示原卡」时临时解除隐藏
    handledFingerprints: new Map(), // fingerprint -> timestamp（短冷却防框架重绘连点，不永久拉黑后续新卡片）
    // MCP 调用实时侦测状态（后端审批执行 + 单查询 activeCalls/lastToolCall + 网页工具调用 DOM）
    activitySeeded: false,
    seenActivityIds: new Set(),
    lastToolCallSeeded: false,
    seenToolCallIds: new Set(),
    recentMcpCall: null, // { action, risk, sessionPath, until }
    domMcpCalling: false,
    glowActiveSince: 0,
    lastGlowMeta: null, // { mode, risk }
    glowFade: null, // { mode, risk, startedAt }
    activateMorph: null, // { startedAt, durationMs }
    noteCountDisplay: null, // number | null（用于消息数字逐格递减动画）
    noteCountTone: "cobalt",
    noteCountTickAt: 0,
    dotAbsorbUntil: 0,
    updateInfo: null,
    updateChecking: false,
    dismissedUpdateVersion: "",
    toast: null,
  };

  let unsubLangChange = onLangChange(() => {
    if (!destroyed) renderAll();
  });
  if (transport.mode === "extension") {
    loadCachedLangPref().then(() => {
      if (!destroyed) renderAll();
    });
  }
  let unsubSkipStorage = null;
  if (typeof transport.getSkipWebConsent === "function") {
    Promise.resolve(transport.getSkipWebConsent())
      .then((enabled) => {
        if (destroyed) return;
        const nextVal = Boolean(enabled);
        if (nextVal !== state.skipWebConsent) {
          state.skipWebConsent = nextVal;
          if (nextVal) state.handledFingerprints.clear();
          renderTop();
          scanWebConsent();
        }
      })
      .catch(() => {});
  } else if (transport.mode !== "extension") {
    try {
      state.skipWebConsent = localStorage.getItem("gemini_bridge_skip_web_consent_v2") === "1";
    } catch {}
  }
  if (typeof transport.onSkipWebConsentChange === "function") {
    unsubSkipStorage = transport.onSkipWebConsentChange((nextVal) => {
      if (destroyed) return;
      const enabled = Boolean(nextVal);
      if (enabled === state.skipWebConsent) return;
      state.skipWebConsent = enabled;
      if (enabled) state.handledFingerprints.clear();
      renderTop();
      renderBottom();
      scanWebConsent();
    });
  }

  let unsubReplaceNativeSteps = null;
  if (typeof transport.getReplaceNativeSteps === "function") {
    Promise.resolve(transport.getReplaceNativeSteps())
      .then((enabled) => {
        if (destroyed) return;
        const nextVal = enabled !== false;
        if (nextVal !== state.replaceNativeSteps) {
          state.replaceNativeSteps = nextVal;
          renderTop();
          syncInlineProgressCard(true);
        }
      })
      .catch(() => {});
  } else if (transport.mode !== "extension" && typeof transport.replaceNativeSteps !== "boolean") {
    try {
      const saved = localStorage.getItem("gemini_bridge_replace_native_steps_v1");
      if (saved === "0") state.replaceNativeSteps = false;
      else if (saved === "1") state.replaceNativeSteps = true;
    } catch {}
  }
  if (typeof transport.onReplaceNativeStepsChange === "function") {
    unsubReplaceNativeSteps = transport.onReplaceNativeStepsChange((nextVal) => {
      if (destroyed) return;
      const enabled = nextVal !== false;
      if (enabled === state.replaceNativeSteps) return;
      state.replaceNativeSteps = enabled;
      renderTop();
      syncInlineProgressCard(true);
    });
  }

  let unsubAutoAttachMedia = null;
  if (typeof transport.getAutoAttachMedia === "function") {
    Promise.resolve(transport.getAutoAttachMedia())
      .then((enabled) => {
        if (destroyed) return;
        const nextVal = Boolean(enabled);
        if (nextVal !== state.autoAttachMedia) {
          state.autoAttachMedia = nextVal;
          renderTop();
          scheduleAutoAttachMedia();
        }
      })
      .catch(() => {});
  } else if (transport.mode !== "extension" && typeof transport.autoAttachMedia !== "boolean") {
    try {
      state.autoAttachMedia = localStorage.getItem("gemini_bridge_auto_attach_media_v1") === "1";
    } catch {}
  }
  if (typeof transport.onAutoAttachMediaChange === "function") {
    unsubAutoAttachMedia = transport.onAutoAttachMediaChange((nextVal) => {
      if (destroyed) return;
      const enabled = Boolean(nextVal);
      if (enabled === state.autoAttachMedia) return;
      state.autoAttachMedia = enabled;
      renderTop();
      scheduleAutoAttachMedia();
    });
  }

  const defaultConnectorName = normalizeConnectorName(transport.defaultConnectorName || "Gemini Bridge") || "Gemini Bridge";
  state.connectorNameDraft = defaultConnectorName;

  function effectiveConnectorName() {
    const cleaned = normalizeConnectorName(state.connectorName);
    if (cleaned && !isNonConnectorMenuText(cleaned)) return cleaned;
    return defaultConnectorName;
  }

  function setConnectorName(nextName) {
    const previousName = effectiveConnectorName();
    const raw = normalizeConnectorName(nextName);
    const cleaned = isNonConnectorMenuText(raw) ? "" : raw;
    state.connectorName = cleaned;
    state.connectorNameDraft = cleaned || defaultConnectorName;
    if (typeof transport.setConnectorName === "function") {
      Promise.resolve(transport.setConnectorName(cleaned)).catch(() => {});
    } else if (transport.mode !== "extension") {
      try {
        localStorage.setItem("gemini_bridge_connector_name", cleaned);
      } catch {}
    }
    if (!desktop && effectiveConnectorName() !== previousName) scanWebConsent();
  }

  let unsubConnectorStorage = null;
  if (typeof transport.getConnectorName === "function") {
    Promise.resolve(transport.getConnectorName())
      .then((saved) => {
        if (destroyed) return;
        const raw = normalizeConnectorName(saved);
        const cleaned = isNonConnectorMenuText(raw) ? "" : raw;
        if (raw && !cleaned && typeof transport.setConnectorName === "function") {
          Promise.resolve(transport.setConnectorName("")).catch(() => {});
        }
        if (cleaned !== state.connectorName) {
          state.connectorName = cleaned;
          state.connectorNameDraft = cleaned || defaultConnectorName;
          scanWebConsent();
          renderTop();
          renderBottom();
        }
      })
      .catch(() => {});
  } else if (transport.mode !== "extension") {
    try {
      const saved = normalizeConnectorName(localStorage.getItem("gemini_bridge_connector_name") || "");
      state.connectorName = saved;
      state.connectorNameDraft = saved || defaultConnectorName;
    } catch {}
  }
  if (typeof transport.onConnectorNameChange === "function") {
    unsubConnectorStorage = transport.onConnectorNameChange((nextVal) => {
      if (destroyed) return;
      const cleaned = normalizeConnectorName(nextVal);
      if (cleaned === state.connectorName) return;
      state.connectorName = cleaned;
      state.connectorNameDraft = cleaned || defaultConnectorName;
      scanWebConsent();
      renderTop();
      renderBottom();
    });
  }

  if (toolbarOnly && !unsubConnectorStorage) {
    const onStorage = (e) => {
      if (destroyed) return;
      if (e.key === "gb.desktop.connection") {
        state.preferredConnectionId = e.newValue || "";
        state.selectedConnectionId = "";
        syncPolicySelection(true);
        renderBottom();
        return;
      }
      if (e.key !== "gemini_bridge_connector_name") return;
      state.connectorName = normalizeConnectorName(e.newValue || "");
      state.connectorDraftActive = false;
      connectorVersion++;
      renderBottom();
      readDesktopConnector();
    };
    window.addEventListener("storage", onStorage);
    unsubConnectorStorage = () => window.removeEventListener("storage", onStorage);
  }

  // 注入轻量接管隐藏样式：被正上方流光卡片接管的原卡直接不占位置，点击瞬间离屏实体盒确保事件生效；
  // 一键激活工具期间临时静默隐藏原生 @ 菜单（保留几何与点击性，肉眼零闪烁）；
  // 回复内本机路径旁轻量「打开位置」小图标按钮样式（深浅色通用，不干扰正文选中复制）
  let hijackStyle = document.getElementById("gemini-bridge-hijack-style");
  if (!hijackStyle) {
    hijackStyle = document.createElement("style");
    hijackStyle.id = "gemini-bridge-hijack-style";
    hijackStyle.textContent =
      '[data-gb-hijacked="1"]{display:none !important;}' +
      '[data-gb-file-cards-hidden="1"]{display:none !important;}' +
      '[data-gb-native-steps-hidden="1"]{display:none !important;}' +
      '[data-gb-hijacked="clicking"]{position:fixed !important;left:-9999px !important;top:-9999px !important;opacity:0 !important;pointer-events:none !important;}' +
      '[data-gb-chat-scroller="1"]::after{content:"";display:block;width:100%;height:var(--gb-chat-clearance,0px);flex:0 0 auto;pointer-events:none;}' +
      '[data-gb-activating-mention="1"] .cdk-overlay-container,[data-gb-activating-mention="1"] .cdk-overlay-pane,[data-gb-activating-mention="1"] [role="menu"],[data-gb-activating-mention="1"] [role="listbox"]{opacity:0 !important;pointer-events:none !important;transition:none !important;animation:none !important;}' +
      '.gb-path-reveal-btn{display:inline-flex;align-items:center;justify-content:center;vertical-align:middle;width:19px;height:19px;margin:0 2px 0 4px;padding:0;border-radius:5px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);background:color-mix(in srgb,currentColor 7%,transparent);color:inherit;opacity:.68;cursor:pointer;line-height:1;transition:opacity .15s ease,background-color .15s ease,border-color .15s ease,color .15s ease,transform .12s ease;}' +
      '.gb-path-reveal-btn:hover{opacity:1;color:#3367e8;border-color:rgba(51,103,232,.48);background:rgba(51,103,232,.14);}' +
      '.gb-path-reveal-btn:active{transform:scale(.94);}' +
      '.gb-path-reveal-btn[data-state="busy"]{opacity:.48;cursor:wait;}' +
      '.gb-path-reveal-btn[data-state="ok"]{opacity:1;color:#1ea362;border-color:rgba(30,163,98,.48);background:rgba(30,163,98,.14);}' +
      '.gb-path-reveal-btn[data-state="error"]{opacity:1;color:#d93829;border-color:rgba(217,56,41,.48);background:rgba(217,56,41,.14);}' +
      '.gb-path-reveal-toast{position:fixed;z-index:2147483645;max-width:340px;padding:6px 10px;border-radius:8px;font-size:12px;line-height:1.4;font-family:system-ui,-apple-system,sans-serif;color:#fff;background:rgba(20,24,33,.92);border:1px solid rgba(255,255,255,.14);box-shadow:0 8px 24px rgba(0,0,0,.28);pointer-events:none;}' +
      '.gb-path-reveal-toast[data-tone="error"]{background:rgba(166,34,26,.95);border-color:rgba(255,180,170,.3);}' +
      '.gb-file-cards{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;margin:8px 0 2px;padding:0;font-family:"Google Sans","Inter","Noto Sans CJK SC",system-ui,-apple-system,sans-serif;}' +
      '.gb-file-card-btn{display:inline-flex;align-items:center;gap:5px;max-width:100%;padding:2px 7px 2px 5px;border-radius:6px;border:none;background:transparent;color:#1a73e8;font:500 13.5px/1.45 "Google Sans","Inter","Noto Sans CJK SC",system-ui,-apple-system,sans-serif;cursor:pointer;transition:background-color .14s ease,color .14s ease,opacity .14s ease;}' +
      ':root[data-gb-theme="dark"] .gb-file-card-btn,body.dark-theme .gb-file-card-btn{color:#7cacf8;}' +
      '.gb-file-card-btn:hover{background:rgba(26,115,232,.10);}' +
      ':root[data-gb-theme="dark"] .gb-file-card-btn:hover,body.dark-theme .gb-file-card-btn:hover{background:rgba(124,172,248,.13);}' +
      '.gb-file-card-btn:hover .gb-file-card-label{text-decoration:underline;text-underline-offset:2px;}' +
      '.gb-file-card-btn[data-state="busy"]{opacity:.55;cursor:wait;}' +
      '.gb-file-card-btn[data-state="ok"]{color:#1ea362 !important;}' +
      '.gb-file-card-btn[data-state="error"]{color:#d93829 !important;}' +
      '.gb-file-card-icon{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:0 0 auto;}' +
      '.gb-file-card-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:300px;}' +
      '.gb-inline-progress{box-sizing:border-box;width:100%;max-width:100%;margin:0 0 14px;color:#202124;font-family:"Google Sans","Inter","Noto Sans CJK SC",system-ui,-apple-system,sans-serif;font-size:13px;line-height:1.5;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress,body.dark-theme .gb-inline-progress{color:#e3e3e3;}' +
      '.gb-inline-progress-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-height:28px;}' +
      '.gb-inline-progress-conv-btn{display:inline-flex;align-items:center;gap:5px;padding:3px 4px 3px 0;border:none;border-radius:8px;background:transparent;color:inherit;opacity:.62;cursor:pointer;font:400 13px/1.4 inherit;transition:opacity .15s ease;}' +
      '.gb-inline-progress-conv-btn:hover{opacity:.92;}' +
      '.gb-inline-progress[data-conv-open="true"] .gb-inline-progress-conv-btn{opacity:.82;}' +
      '.gb-inline-progress-chevron{display:inline-block;font-size:13px;line-height:1;transition:transform .22s cubic-bezier(.22,1,.36,1);}' +
      '.gb-inline-progress[data-conv-expanded="true"] .gb-inline-progress-chevron{transform:rotate(90deg);}' +
      '.gb-inline-progress-steps-btn{display:inline-flex;align-items:center;gap:6px;padding:3px 10px 3px 8px;border-radius:10px;border:1px solid rgba(15,23,42,.14);background:transparent;color:inherit;opacity:.78;cursor:pointer;font:450 12.5px/1.35 inherit;transition:background-color .16s ease,border-color .16s ease,opacity .16s ease;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-steps-btn,body.dark-theme .gb-inline-progress-steps-btn{border-color:rgba(255,255,255,.14);}' +
      '.gb-inline-progress-steps-btn:hover{opacity:1;background:rgba(15,23,42,.05);}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-steps-btn:hover,body.dark-theme .gb-inline-progress-steps-btn:hover{background:rgba(255,255,255,.06);}' +
      '.gb-inline-progress[data-steps-open="true"] .gb-inline-progress-steps-btn{opacity:1;background:rgba(15,23,42,.07);border-color:rgba(15,23,42,.22);}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress[data-steps-open="true"] .gb-inline-progress-steps-btn,body.dark-theme .gb-inline-progress[data-steps-open="true"] .gb-inline-progress-steps-btn{background:rgba(255,255,255,.09);border-color:rgba(255,255,255,.22);}' +
      '.gb-inline-progress-ring{width:9px;height:9px;border-radius:999px;border:2px solid #4285f4;box-sizing:border-box;flex:0 0 auto;transition:border-color .2s ease;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-ring,body.dark-theme .gb-inline-progress-ring{border-color:#60a5fa;}' +
      '.gb-inline-progress[data-all-done="true"] .gb-inline-progress-ring{border-color:#34a853;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress[data-all-done="true"] .gb-inline-progress-ring,body.dark-theme .gb-inline-progress[data-all-done="true"] .gb-inline-progress-ring{border-color:#4ade80;}' +
      '.gb-inline-progress[data-attention="true"] .gb-inline-progress-ring,.gb-inline-progress[data-stage="blocked"] .gb-inline-progress-ring{border-color:#f59e0b;}' +
      '.gb-inline-progress-attn{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11.5px;font-weight:500;background:rgba(217,119,6,.15);color:#b45309;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-attn,body.dark-theme .gb-inline-progress-attn{background:rgba(245,158,11,.18);color:#fbbf24;}' +
      '.gb-inline-progress-native-btn{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border-radius:7px;border:none;background:transparent;color:inherit;opacity:.52;cursor:pointer;transition:opacity .15s ease,background-color .15s ease,color .15s ease;}' +
      '.gb-inline-progress-native-btn:hover{opacity:.92;background:rgba(15,23,42,.06);}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-native-btn:hover,body.dark-theme .gb-inline-progress-native-btn:hover{background:rgba(255,255,255,.08);}' +
      '.gb-inline-progress-native-btn[aria-pressed="true"]{opacity:1;color:#1a73e8;background:rgba(66,133,244,.12);}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-native-btn[aria-pressed="true"],body.dark-theme .gb-inline-progress-native-btn[aria-pressed="true"]{color:#93c5fd;background:rgba(96,165,250,.16);}' +
      '.gb-inline-progress-steps-card .gb-inline-progress-native-btn{position:absolute;top:8px;right:8px;}' +
      '.gb-inline-progress-section{display:grid;grid-template-rows:0fr;opacity:0;pointer-events:none;transition:grid-template-rows .24s cubic-bezier(.22,1,.36,1),opacity .18s ease,margin-top .24s cubic-bezier(.22,1,.36,1);}' +
      '.gb-inline-progress-section-inner{overflow:hidden;min-height:0;}' +
      '.gb-inline-progress[data-steps-open="true"] .gb-inline-progress-steps-sec{grid-template-rows:1fr;opacity:1;pointer-events:auto;margin-top:8px;}' +
      '.gb-inline-progress[data-conv-open="true"] .gb-inline-progress-conv-sec{grid-template-rows:1fr;opacity:1;pointer-events:auto;margin-top:10px;}' +
      '.gb-inline-progress-steps-card{position:relative;overflow:hidden;padding:11px 14px;border-radius:14px;border:1px solid rgba(15,23,42,.11);background:rgba(15,23,42,.022);box-shadow:inset 0 1px 0 rgba(255,255,255,.65);}' +
      '.gb-inline-progress-steps-card::after{content:"";position:absolute;left:12%;right:12%;bottom:0;height:1px;pointer-events:none;background:linear-gradient(90deg,transparent 0%,rgba(66,133,244,.32) 50%,transparent 100%);opacity:.45;transition:opacity .25s ease;}' +
      '.gb-inline-progress-steps-card[data-has-native-btn="1"]{padding-right:38px;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-steps-card,body.dark-theme .gb-inline-progress-steps-card{border-color:rgba(255,255,255,.11);background:linear-gradient(180deg,rgba(255,255,255,.036) 0%,rgba(255,255,255,.018) 100%);box-shadow:inset 0 1px 0 rgba(255,255,255,.07);}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress[data-live="true"] .gb-inline-progress-steps-card::after,body.dark-theme .gb-inline-progress[data-live="true"] .gb-inline-progress-steps-card::after{background:linear-gradient(90deg,transparent 0%,rgba(96,165,250,.55) 50%,transparent 100%);opacity:.85;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress[data-all-done="true"] .gb-inline-progress-steps-card::after,body.dark-theme .gb-inline-progress[data-all-done="true"] .gb-inline-progress-steps-card::after{background:linear-gradient(90deg,transparent 0%,rgba(74,222,128,.45) 50%,transparent 100%);opacity:.7;}' +
      '.gb-inline-progress-plan{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;}' +
      '.gb-inline-progress-plan-item{display:flex;align-items:flex-start;gap:9px;font-size:13.5px;line-height:1.45;color:inherit;opacity:.86;}' +
      '.gb-inline-progress-plan-item[data-status="done"]{opacity:.62;}' +
      '.gb-inline-progress-plan-item[data-status="in_progress"]{opacity:1;font-weight:500;}' +
      '.gb-inline-progress-plan-item[data-status="blocked"]{color:#f28b82;opacity:1;}' +
      '.gb-inline-progress-plan-ico{position:relative;width:16px;height:16px;margin-top:2px;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;}' +
      '.gb-inline-progress-conv-list{display:flex;flex-direction:column;gap:10px;padding:2px 0 4px;}' +
      '.gb-inline-progress-msg{margin:0;font-size:14px;line-height:1.68;color:inherit;opacity:.9;word-break:break-word;}' +
      '.gb-inline-progress-msg code{padding:1px 5px;border-radius:5px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em;background:rgba(15,23,42,.07);color:inherit;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-msg code,body.dark-theme .gb-inline-progress-msg code{background:rgba(255,255,255,.09);color:#93c5fd;}' +
      '.gb-inline-progress-tool{border-radius:10px;border:1px solid rgba(15,23,42,.1);background:rgba(15,23,42,.018);transition:border-color .16s ease,background-color .16s ease;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-tool,body.dark-theme .gb-inline-progress-tool{border-color:rgba(255,255,255,.11);background:rgba(255,255,255,.022);}' +
      '.gb-inline-progress-tool-head{width:100%;display:flex;align-items:center;gap:8px;padding:6px 10px;border:none;border-radius:10px;background:transparent;color:inherit;cursor:pointer;text-align:left;font:400 12.5px/1.4 inherit;transition:background-color .14s ease;}' +
      '.gb-inline-progress-tool-head:hover{background:rgba(15,23,42,.04);}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-tool-head:hover,body.dark-theme .gb-inline-progress-tool-head:hover{background:rgba(255,255,255,.045);}' +
      '.gb-inline-progress-tool-dot{width:7px;height:7px;border-radius:999px;flex:0 0 auto;background:#34a853;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-tool-dot,body.dark-theme .gb-inline-progress-tool-dot{background:#4ade80;}' +
      '.gb-inline-progress-tool[data-status="running"] .gb-inline-progress-tool-dot{background:#4285f4;box-shadow:0 0 0 3px rgba(66,133,244,.22);}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-tool[data-status="running"] .gb-inline-progress-tool-dot,body.dark-theme .gb-inline-progress-tool[data-status="running"] .gb-inline-progress-tool-dot{background:#60a5fa;box-shadow:0 0 0 3px rgba(96,165,250,.22);}' +
      '.gb-inline-progress-tool[data-status="failed"] .gb-inline-progress-tool-dot,.gb-inline-progress-tool[data-status="denied"] .gb-inline-progress-tool-dot{background:#ea4335;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-tool[data-status="failed"] .gb-inline-progress-tool-dot,body.dark-theme .gb-inline-progress-tool[data-status="failed"] .gb-inline-progress-tool-dot,:root[data-gb-theme="dark"] .gb-inline-progress-tool[data-status="denied"] .gb-inline-progress-tool-dot,body.dark-theme .gb-inline-progress-tool[data-status="denied"] .gb-inline-progress-tool-dot{background:#f87171;}' +
      '.gb-inline-progress-tool[data-status="cancelled"] .gb-inline-progress-tool-dot,.gb-inline-progress-tool[data-status="interrupted"] .gb-inline-progress-tool-dot{background:currentColor;opacity:.4;}' +
      '.gb-inline-progress-tool-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.86;}' +
      '.gb-inline-progress-tool[data-status="running"] .gb-inline-progress-tool-title{opacity:1;font-weight:500;}' +
      '.gb-inline-progress-tool-meta{flex:0 0 auto;font-size:11.5px;opacity:.55;white-space:nowrap;}' +
      '.gb-inline-progress-tool-chev{flex:0 0 auto;font-size:12px;line-height:1;opacity:.55;transition:transform .2s cubic-bezier(.22,1,.36,1);}' +
      '.gb-inline-progress-tool[data-open="true"] .gb-inline-progress-tool-chev{transform:rotate(90deg);}' +
      '.gb-inline-progress-tool-body{display:grid;grid-template-rows:0fr;opacity:0;pointer-events:none;transition:grid-template-rows .22s cubic-bezier(.22,1,.36,1),opacity .16s ease;}' +
      '.gb-inline-progress-tool[data-open="true"] .gb-inline-progress-tool-body{grid-template-rows:1fr;opacity:1;pointer-events:auto;}' +
      '.gb-inline-progress-tool-body-inner{overflow:hidden;min-height:0;}' +
      '.gb-inline-progress-tool-detail{padding:0 10px 8px 25px;font-size:12px;line-height:1.5;opacity:.75;word-break:break-word;display:flex;flex-direction:column;gap:4px;}' +
      '.gb-inline-progress-tool-detail-meta{font-size:11.5px;opacity:.72;}' +
      '.gb-inline-progress-tool-sublist{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px;}' +
      '.gb-inline-progress-tool-subitem{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:12px;line-height:1.45;}' +
      '@keyframes gbProgPulse{0%{box-shadow:0 0 0 0 rgba(66,133,244,.46);}70%{box-shadow:0 0 0 6px rgba(66,133,244,0);}100%{box-shadow:0 0 0 0 rgba(66,133,244,0);}}' +
      '@keyframes gbProgPulseDark{0%{box-shadow:0 0 0 0 rgba(96,165,250,.5);}70%{box-shadow:0 0 0 6px rgba(96,165,250,0);}100%{box-shadow:0 0 0 0 rgba(96,165,250,0);}}' +
      '@keyframes gbProgSlideIn{0%{opacity:0;transform:translateY(8px);}100%{opacity:1;transform:translateY(0);}}' +
      '@keyframes gbProgDotBreathe{0%,100%{transform:scale(.76);opacity:.62;}50%{transform:scale(1.18);opacity:1;}}' +
      '@keyframes gbProgRingBreathe{0%,100%{transform:scale(.94);opacity:.48;}50%{transform:scale(1.04);opacity:1;}}' +
      '@keyframes gbProgMorphShrink{0%{transform:scale(1);opacity:1;}100%{transform:scale(.12);opacity:0;}}' +
      '@keyframes gbProgMorphExpand{0%{transform:scale(.15);opacity:0;}68%{transform:scale(1.08);opacity:1;}100%{transform:scale(1);opacity:1;}}' +
      '@keyframes gbProgCheckDraw{0%{stroke-dashoffset:14;}100%{stroke-dashoffset:0;}}' +
      '@keyframes gbProgHorizonPulse{0%{opacity:.55;transform:scaleX(.92);}32%{opacity:1;transform:scaleX(1);}100%{opacity:.68;transform:scaleX(1);}}' +
      '.gb-inline-progress[data-live="true"] .gb-inline-progress-ring{animation:gbProgPulse 1.8s ease-out infinite;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress[data-live="true"] .gb-inline-progress-ring,body.dark-theme .gb-inline-progress[data-live="true"] .gb-inline-progress-ring{animation:gbProgPulseDark 1.8s ease-out infinite;}' +
      '.gb-inline-progress-plan-item[data-status="in_progress"]{padding:4px 8px;margin:-4px -8px;border-radius:8px;background:rgba(66,133,244,.07);transition:background-color .2s ease;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-plan-item[data-status="in_progress"],body.dark-theme .gb-inline-progress-plan-item[data-status="in_progress"]{background:rgba(96,165,250,.11);}' +
      '.gb-inline-progress-plan-item[data-status="in_progress"] .gb-plan-dot{transform-box:fill-box;transform-origin:center;animation:gbProgDotBreathe 1.9s ease-in-out infinite;}' +
      '.gb-inline-progress-plan-item[data-status="in_progress"] .gb-plan-ring{transform-box:fill-box;transform-origin:center;animation:gbProgRingBreathe 1.9s ease-in-out infinite;}' +
      '.gb-inline-progress-plan-item[data-status="in_progress"] .gb-inline-progress-plan-ico svg{filter:drop-shadow(0 0 4px rgba(96,165,250,.42));}' +
      '.gb-inline-progress-plan-ico[data-morph-done="1"] .gb-plan-morph-out{position:absolute;inset:0;margin:auto;transform-origin:center;animation:gbProgMorphShrink .2s cubic-bezier(.4,0,.85,.35) forwards;}' +
      '.gb-inline-progress-plan-ico[data-morph-done="1"] .gb-plan-morph-in{transform-origin:center;animation:gbProgMorphExpand .34s cubic-bezier(.18,.89,.32,1.18) .16s both;}' +
      '.gb-inline-progress-plan-ico[data-morph-done="1"] .gb-plan-check{stroke-dasharray:14;stroke-dashoffset:14;animation:gbProgCheckDraw .26s cubic-bezier(.22,1,.36,1) .24s forwards;}' +
      '.gb-inline-progress-tool[data-status="running"]{border-color:rgba(66,133,244,.34);background:rgba(66,133,244,.045);}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-tool[data-status="running"],body.dark-theme .gb-inline-progress-tool[data-status="running"]{border-color:rgba(96,165,250,.36);background:rgba(96,165,250,.065);}' +
      '.gb-inline-progress-tool[data-status="running"] .gb-inline-progress-tool-dot{animation:gbProgPulse 1.6s ease-out infinite;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-tool[data-status="running"] .gb-inline-progress-tool-dot,body.dark-theme .gb-inline-progress-tool[data-status="running"] .gb-inline-progress-tool-dot{animation:gbProgPulseDark 1.6s ease-out infinite;}' +
      '.gb-inline-progress-conv-viewport{position:relative;}' +
      '.gb-inline-progress[data-ticker="true"] .gb-inline-progress-conv-viewport{max-height:216px;overflow-y:auto;overflow-x:hidden;scrollbar-width:thin;}' +
      '.gb-inline-progress[data-ticker="true"][data-ticker-overflow="true"] .gb-inline-progress-conv-viewport{-webkit-mask-image:linear-gradient(to bottom,transparent 0%,#000 28px,#000 calc(100% - 10px),rgba(0,0,0,.72) 100%);mask-image:linear-gradient(to bottom,transparent 0%,#000 28px,#000 calc(100% - 10px),rgba(0,0,0,.72) 100%);padding-top:8px;padding-bottom:6px;}' +
      '.gb-inline-progress-horizon{position:relative;height:1px;margin-top:2px;pointer-events:none;background:linear-gradient(90deg,transparent 0%,rgba(15,23,42,.12) 22%,rgba(15,23,42,.22) 50%,rgba(15,23,42,.12) 78%,transparent 100%);opacity:.42;transform-origin:center;transition:opacity .28s ease;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-horizon,body.dark-theme .gb-inline-progress-horizon{background:linear-gradient(90deg,transparent 0%,rgba(255,255,255,.11) 20%,rgba(255,255,255,.24) 50%,rgba(255,255,255,.11) 80%,transparent 100%);}' +
      '.gb-inline-progress-horizon::before{content:"";position:absolute;left:8%;right:8%;bottom:0;height:16px;pointer-events:none;background:radial-gradient(ellipse 68% 100% at 50% 100%,rgba(66,133,244,.14),transparent 74%);opacity:0;transition:opacity .28s ease;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-horizon::before,body.dark-theme .gb-inline-progress-horizon::before{background:radial-gradient(ellipse 68% 100% at 50% 100%,rgba(96,165,250,.2),transparent 74%);}' +
      '.gb-inline-progress[data-live="true"] .gb-inline-progress-horizon{background:linear-gradient(90deg,transparent 0%,rgba(66,133,244,.22) 22%,rgba(66,133,244,.52) 50%,rgba(66,133,244,.22) 78%,transparent 100%);opacity:.75;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress[data-live="true"] .gb-inline-progress-horizon,body.dark-theme .gb-inline-progress[data-live="true"] .gb-inline-progress-horizon{background:linear-gradient(90deg,transparent 0%,rgba(96,165,250,.24) 20%,rgba(147,197,253,.62) 50%,rgba(96,165,250,.24) 80%,transparent 100%);}' +
      '.gb-inline-progress[data-live="true"] .gb-inline-progress-horizon::before{opacity:.85;}' +
      '.gb-inline-progress[data-all-done="true"][data-live="false"] .gb-inline-progress-horizon{background:linear-gradient(90deg,transparent 0%,rgba(52,168,83,.16) 22%,rgba(52,168,83,.38) 50%,rgba(52,168,83,.16) 78%,transparent 100%);opacity:.55;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress[data-all-done="true"][data-live="false"] .gb-inline-progress-horizon,body.dark-theme .gb-inline-progress[data-all-done="true"][data-live="false"] .gb-inline-progress-horizon{background:linear-gradient(90deg,transparent 0%,rgba(74,222,128,.18) 20%,rgba(74,222,128,.44) 50%,rgba(74,222,128,.18) 80%,transparent 100%);}' +
      '.gb-inline-progress[data-all-done="true"][data-live="false"] .gb-inline-progress-horizon::before{background:radial-gradient(ellipse 68% 100% at 50% 100%,rgba(74,222,128,.12),transparent 74%);opacity:.5;}' +
      '.gb-inline-progress-horizon[data-pulse="1"]{animation:gbProgHorizonPulse .42s cubic-bezier(.22,1,.36,1) both;}' +
      '.gb-inline-progress[data-ticker="true"] .gb-inline-progress-item[data-history="true"]{opacity:.68;transition:opacity .2s ease;}' +
      '.gb-inline-progress[data-ticker="true"] .gb-inline-progress-item[data-history="true"]:hover{opacity:1;}' +
      '.gb-inline-progress-item[data-enter="1"]{animation:gbProgSlideIn .24s cubic-bezier(.22,1,.36,1) both;}' +
      '.gb-inline-progress-note{display:flex;align-items:flex-start;gap:8px;padding:6px 10px;border-radius:10px;border:1px solid rgba(66,133,244,.22);border-left:3px solid #4285f4;background:rgba(66,133,244,.055);font-size:12.5px;line-height:1.45;transition:border-color .2s ease,background-color .2s ease;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-note,body.dark-theme .gb-inline-progress-note{border-color:rgba(96,165,250,.24);border-left-color:#60a5fa;background:rgba(96,165,250,.08);}' +
      '.gb-inline-progress-note[data-status="delivered"]{border-color:rgba(52,168,83,.22);border-left-color:#34a853;background:rgba(52,168,83,.05);}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-note[data-status="delivered"],body.dark-theme .gb-inline-progress-note[data-status="delivered"]{border-color:rgba(74,222,128,.24);border-left-color:#4ade80;background:rgba(74,222,128,.07);}' +
      '.gb-inline-progress-note-badge{flex:0 0 auto;padding:1px 6px;border-radius:6px;font-size:11px;font-weight:500;background:rgba(66,133,244,.14);color:#1a73e8;white-space:nowrap;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-note-badge,body.dark-theme .gb-inline-progress-note-badge{background:rgba(96,165,250,.18);color:#93c5fd;}' +
      '.gb-inline-progress-note[data-status="delivered"] .gb-inline-progress-note-badge{background:rgba(52,168,83,.14);color:#188038;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-note[data-status="delivered"] .gb-inline-progress-note-badge,body.dark-theme .gb-inline-progress-note[data-status="delivered"] .gb-inline-progress-note-badge{background:rgba(74,222,128,.16);color:#86efac;}' +
      '.gb-inline-progress-note-text{flex:1 1 auto;min-width:0;word-break:break-word;opacity:.92;}' +
      '.gb-inline-progress-note-status{flex:0 0 auto;display:inline-flex;align-items:center;gap:4px;font-size:11px;opacity:.7;white-space:nowrap;}' +
      '.gb-inline-progress-note-dot{width:6px;height:6px;border-radius:999px;background:#4285f4;flex:0 0 auto;animation:gbProgPulse 1.6s ease-out infinite;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-note-dot,body.dark-theme .gb-inline-progress-note-dot{background:#60a5fa;animation:gbProgPulseDark 1.6s ease-out infinite;}' +
      '.gb-inline-progress-note[data-status="delivered"] .gb-inline-progress-note-dot{background:#34a853;animation:none;}' +
      ':root[data-gb-theme="dark"] .gb-inline-progress-note[data-status="delivered"] .gb-inline-progress-note-dot,body.dark-theme .gb-inline-progress-note[data-status="delivered"] .gb-inline-progress-note-dot{background:#4ade80;}' +
      '@media (prefers-reduced-motion:reduce){.gb-inline-progress[data-live="true"] .gb-inline-progress-ring,.gb-inline-progress-plan-item[data-status="in_progress"] .gb-plan-dot,.gb-inline-progress-plan-item[data-status="in_progress"] .gb-plan-ring,.gb-inline-progress-plan-ico[data-morph-done="1"] .gb-plan-morph-in,.gb-inline-progress-plan-ico[data-morph-done="1"] .gb-plan-check,.gb-inline-progress-tool[data-status="running"] .gb-inline-progress-tool-dot,.gb-inline-progress-note-dot,.gb-inline-progress-item[data-enter="1"],.gb-inline-progress-horizon[data-pulse="1"]{animation:none !important;}.gb-inline-progress-plan-ico[data-morph-done="1"] .gb-plan-morph-out{display:none !important;}.gb-inline-progress-plan-ico[data-morph-done="1"] .gb-plan-check{stroke-dashoffset:0 !important;}.gb-inline-progress[data-ticker="true"] .gb-inline-progress-conv-viewport{scroll-behavior:auto !important;}}';
    (document.head || document.documentElement).append(hijackStyle);
  }

  const overlayInstanceId = `gb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  try {
    if (typeof CustomEvent === "function" && typeof document.dispatchEvent === "function") {
      document.dispatchEvent(new CustomEvent("gemini-bridge:overlay-replace", { detail: { instanceId: overlayInstanceId } }));
    }
  } catch {}
  for (const staleHost of [...document.querySelectorAll("[data-gemini-bridge-host]")]) {
    staleHost.remove();
  }

  const topHost = document.createElement("div");
  topHost.setAttribute("data-gemini-bridge-host", "top");
  const bottomHost = document.createElement("div");
  bottomHost.setAttribute("data-gemini-bridge-host", "bottom");

  const topShadow = topHost.attachShadow({ mode: shadowMode });
  const bottomShadow = bottomHost.attachShadow({ mode: shadowMode });

  if (transport.reviewOnly) topHost.setAttribute("data-review-only", "");
  const topStyle = document.createElement("style");
  topStyle.textContent = OVERLAY_CSS;
  const bottomStyle = document.createElement("style");
  bottomStyle.textContent = OVERLAY_CSS;
  if (desktop && !toolbarOnly) {
    topStyle.textContent += `
      .gb-drawer, .gb-approval, .gb-approval-ring, .gb-approval-body {
        border-radius: 0 !important;
        box-shadow: none !important;
      }
      .gb-drawer {
        border: 0 !important;
        background: transparent !important;
      }
      .gb-approval {
        padding: 0 !important;
      }
      .gb-approval-halo, .gb-approval-ring {
        display: none !important;
      }
      .gb-approval-body {
        background: transparent !important;
      }
    `;
  }
  if (toolbarOnly) {
    bottomHost.style.visibility = "hidden";
    bottomStyle.textContent += `
      .gb-root .gb-bar-left {overflow:hidden}
      .gb-root .gb-brand-pill[role="button"] {cursor:pointer}
      .gb-root .gb-island-extra .gb-bar-btn-text-cap {max-width:90px}
      .gb-toolbar-message {overflow:hidden;text-overflow:ellipsis;color:var(--danger)}
      .gb-toolbar-message[data-tone="ok"] {color:var(--ok)}
      @media(max-width:440px) {
        .gb-bar .gb-bar-btn-text-cap,.gb-bar-records-hint {display:none}
        .gb-root .gb-bar-right {gap:0}
      }
      @media(max-width:320px) {
        .gb-root .gb-bar-shell .gb-bar {padding-inline:6px;gap:2px}
        .gb-root .gb-bar-btn {padding-inline:4px}
      }
    `;
  }

  const topRoot = el("div", { class: "gb-root", "data-theme": state.theme });
  const bottomRoot = el("div", { class: "gb-root", "data-theme": state.theme });
  document.documentElement?.setAttribute?.("data-gb-theme", state.theme);
  const particleLayer = el("div", { class: "gb-particle-layer", "aria-hidden": "true" });

  topShadow.append(topStyle, topRoot);
  bottomShadow.append(bottomStyle, bottomRoot);

  if (toolbarOnly && transport.moveAnchor) {
    // Screen coordinates remain stable as the host moves under the pointer.
    // Capture only after crossing the threshold so a records click stays a click.
    let drag = null;
    let suppressClick = false;
    bottomRoot.addEventListener("pointerdown", event => {
      suppressClick = false;
      if (event.button !== 0 || event.target?.closest?.("button") || !event.isPrimary) return;
      drag = { id: event.pointerId, x: event.screenX, y: event.screenY, moving: false };
    });
    bottomRoot.addEventListener("pointermove", event => {
      if (!drag || event.pointerId !== drag.id || !(event.buttons & 1)) return;
      const dx = event.screenX - drag.x, dy = event.screenY - drag.y;
      if (!drag.moving && Math.hypot(dx, dy) < 4) return;
      if (!drag.moving) {
        bottomRoot.setPointerCapture(event.pointerId);
        drag.moving = true;
        suppressClick = true;
      }
      drag.x = event.screenX;
      drag.y = event.screenY;
      if (dx || dy) transport.moveAnchor(dx, dy, false);
    });
    const finish = event => {
      if (!drag || event.pointerId !== drag.id) return;
      if (drag.moving) transport.moveAnchor(0, 0, true);
      drag = null;
    };
    bottomRoot.addEventListener("pointerup", finish);
    bottomRoot.addEventListener("pointercancel", finish);
    bottomRoot.addEventListener("lostpointercapture", finish);
    bottomRoot.addEventListener("click", event => {
      if (suppressClick && event.detail) event.stopPropagation();
      suppressClick = false;
    }, true);
  }

  // 阻止浮窗内输入框按键继续向宿主页冒泡（防止关闭态 Shadow DOM 触发宿主页快捷键抢焦点）
  const isolateEditableKeys = (rootNode) => {
    if (!rootNode?.addEventListener) return;
    const stopIfEditable = (ev) => {
      const path = typeof ev.composedPath === "function" ? ev.composedPath() : [ev.target];
      if (path.some(isEditableElement)) {
        ev.stopPropagation?.();
      }
    };
    rootNode.addEventListener("keydown", stopIfEditable);
    rootNode.addEventListener("keypress", stopIfEditable);
    rootNode.addEventListener("keyup", stopIfEditable);
  };
  isolateEditableKeys(topRoot);
  isolateEditableKeys(bottomRoot);

  let toastTimer = null;
  let pollTimer = null;
  let liveTimer = null;
  let countdownTimer = null;
  let recentCallTimer = null;
  let recentCallFadeTimer = null;
  let glowFadeTimer = null;
  let activateMorphTimer = null;
  let noteDecrementTimer = null;
  let dotAbsorbTimer = null;
  let updateCheckTimer = null;
  let islandHoverTimer = null;
  let islandHovered = false;
  let destroyed = false;

  function applyIslandCompactInPlace(compact) {
    const curBar = bottomRoot.querySelector(".gb-bar");
    const extraEl = curBar?.querySelector(".gb-island-extra");
    if (!curBar || !extraEl || curBar.getAttribute("data-island") !== "true") return false;
    curBar.setAttribute("data-island-compact", String(compact));
    curBar.setAttribute("aria-expanded", String(!compact));
    curBar.setAttribute("aria-label", compact ? tr("overlay.barAriaCompact") : tr("overlay.barAria"));
    if (compact) {
      curBar.setAttribute("role", "button");
      curBar.setAttribute("tabindex", "0");
    } else {
      curBar.removeAttribute("role");
      curBar.removeAttribute("tabindex");
    }
    extraEl.setAttribute("aria-hidden", String(compact));
    return true;
  }

  function setIslandExpanded(nextExpanded) {
    const val = Boolean(nextExpanded);
    if (state.islandExpanded === val) return;
    state.islandExpanded = val;
    const islandMode = !cachedFound?.explicit && lastIsHomeMode;
    if (islandMode && !shuttleState.active && !hasUrgentIslandActivityNow()) {
      if (applyIslandCompactInPlace(!val)) {
        syncAnchors(false);
        return;
      }
    }
    renderBottom();
  }

  const onIslandMouseEnter = () => {
    islandHovered = true;
    if (destroyed || !lastIsHomeMode || cachedFound?.explicit || shuttleState.active) return;
    clearTimeout(islandHoverTimer);
    islandHoverTimer = setTimeout(() => {
      if (destroyed || !lastIsHomeMode || state.islandExpanded) return;
      setIslandExpanded(true);
    }, 80);
  };
  const onIslandMouseLeave = () => {
    islandHovered = false;
    clearTimeout(islandHoverTimer);
    if (destroyed || !state.islandExpanded) return;
    islandHoverTimer = setTimeout(() => {
      if (destroyed || islandHovered || !state.islandExpanded) return;
      setIslandExpanded(false);
    }, 340);
  };
  bottomRoot.addEventListener("mouseenter", onIslandMouseEnter);
  bottomRoot.addEventListener("mouseleave", onIslandMouseLeave);

  const DEFAULT_REPO_URL = "https://github.com/Sword-New-New/Gemini-Bridge";
  const DEFAULT_RELEASES_URL = `${DEFAULT_REPO_URL}/releases/latest`;
  const DISMISSED_UPDATE_KEY = "gemini_bridge_dismissed_update_v1";

  function localExtensionVersion() {
    const fromTransport = String(transport.extensionVersion ?? "").trim();
    if (fromTransport) return fromTransport;
    try {
      const ext = globalThis.browser ?? globalThis.chrome;
      return String(ext?.runtime?.getManifest?.()?.version ?? "").trim();
    } catch {
      return "";
    }
  }

  function callCheckUpdate(force = false) {
    if (typeof transport.checkUpdate === "function") {
      return Promise.resolve(transport.checkUpdate(Boolean(force)));
    }
    if (transport.mode !== "extension") return Promise.resolve(null);
    const ext = globalThis.browser ?? globalThis.chrome;
    const payload = { channel: "gemini-bridge-v1", op: "update.check", force: Boolean(force) };
    if (globalThis.browser?.runtime?.sendMessage) {
      return ext.runtime.sendMessage(payload).then((reply) => (reply?.ok ? reply.data : null)).catch(() => null);
    }
    if (globalThis.chrome?.runtime?.sendMessage) {
      return new Promise((resolve) => {
        try {
          globalThis.chrome.runtime.sendMessage(payload, (reply) => {
            if (globalThis.chrome?.runtime?.lastError || !reply?.ok) return resolve(null);
            resolve(reply.data);
          });
        } catch {
          resolve(null);
        }
      });
    }
    return Promise.resolve(null);
  }

  function loadDismissedUpdateVersion() {
    if (typeof transport.getDismissedUpdateVersion === "function") {
      return Promise.resolve(transport.getDismissedUpdateVersion()).then((v) => String(v ?? "").trim()).catch(() => "");
    }
    const ext = globalThis.browser ?? globalThis.chrome;
    const area = ext?.storage?.local;
    if (area) {
      if (globalThis.browser?.storage?.local?.get) {
        return area.get(DISMISSED_UPDATE_KEY).then((r) => String(r?.[DISMISSED_UPDATE_KEY] ?? "").trim()).catch(() => "");
      }
      return new Promise((resolve) => {
        try {
          area.get([DISMISSED_UPDATE_KEY], (r) => resolve(String(r?.[DISMISSED_UPDATE_KEY] ?? "").trim()));
        } catch {
          resolve("");
        }
      });
    }
    try {
      return Promise.resolve(String(localStorage.getItem(DISMISSED_UPDATE_KEY) || "").trim());
    } catch {
      return Promise.resolve("");
    }
  }

  function saveDismissedUpdateVersion(ver) {
    const cleaned = String(ver ?? "").trim();
    state.dismissedUpdateVersion = cleaned;
    if (typeof transport.setDismissedUpdateVersion === "function") {
      Promise.resolve(transport.setDismissedUpdateVersion(cleaned)).catch(() => {});
      return;
    }
    const ext = globalThis.browser ?? globalThis.chrome;
    const area = ext?.storage?.local;
    if (area) {
      try {
        area.set({ [DISMISSED_UPDATE_KEY]: cleaned });
      } catch {}
      return;
    }
    try {
      localStorage.setItem(DISMISSED_UPDATE_KEY, cleaned);
    } catch {}
  }

  function hasPendingUpdateBanner() {
    const info = state.updateInfo;
    if (!info || !info.hasUpdate || !info.latestVersion) return false;
    return info.latestVersion !== state.dismissedUpdateVersion;
  }

  async function checkForRepoUpdate({ force = false, quiet = true } = {}) {
    if (state.updateChecking) return state.updateInfo;
    state.updateChecking = true;
    if (!quiet) renderTop();
    try {
      const info = await callCheckUpdate(force);
      if (destroyed) return null;
      if (info && typeof info === "object") {
        const curVer = String(info.currentVersion || localExtensionVersion() || "").trim();
        const latestVer = String(info.latestVersion || "").trim().replace(/^v/i, "");
        const hasUpdate =
          typeof info.hasUpdate === "boolean"
            ? info.hasUpdate
            : Boolean(curVer && latestVer && compareReleaseVersions(latestVer, curVer) > 0);
        state.updateInfo = {
          ...info,
          currentVersion: curVer,
          latestVersion: latestVer,
          latestTag: info.latestTag || (latestVer ? `v${latestVer}` : ""),
          hasUpdate,
          repoUrl: info.repoUrl || DEFAULT_REPO_URL,
          releaseUrl: info.releaseUrl || DEFAULT_RELEASES_URL,
        };
        if (!quiet) {
          if (info.ok === false) {
            showToast(info.error || tr("overlay.updateCheckFailed"), "error");
          } else if (hasUpdate) {
            if (state.dismissedUpdateVersion === latestVer) {
              saveDismissedUpdateVersion("");
            }
            showToast(tr("overlay.updateFound", { tag: state.updateInfo.latestTag }), "ok");
          } else {
            showToast(tr("overlay.updateLatest"), "ok");
          }
        }
      } else if (!quiet) {
        showToast(tr("overlay.updateUnsupported"), "info");
      }
      renderBottom();
      if (state.drawerTab === "settings") renderTop();
      return state.updateInfo;
    } finally {
      state.updateChecking = false;
      if (!destroyed && state.drawerTab === "settings") renderTop();
    }
  }

  function renderUpdateBannerNode() {
    if (!hasPendingUpdateBanner()) return null;
    const info = state.updateInfo;
    const latestLabel = info.latestTag || `v${info.latestVersion}`;
    const curLabel = info.currentVersion ? tr("overlay.updateCurrentVer", { ver: info.currentVersion }) : "";
    const dismissBtn = el("button", {
      type: "button",
      class: "gb-btn-ghost",
      "data-action": "dismiss-update",
      text: tr("overlay.updateDismiss"),
    });
    dismissBtn.addEventListener("click", () => {
      saveDismissedUpdateVersion(info.latestVersion);
      renderBottom();
      renderTop();
    });
    return el("div", { class: "gb-update-banner", "data-section": "repo-update-banner" }, [
      el("div", { class: "gb-update-banner-head" }, [
        el("h4", { class: "gb-update-banner-title", text: tr("overlay.updateFound", { tag: latestLabel }) }),
        curLabel ? el("span", { class: "gb-update-banner-ver", text: curLabel }) : null,
      ]),
      info.summary ? el("p", { class: "gb-update-banner-sub", text: info.summary }) : null,
      el("div", { class: "gb-update-banner-actions" }, [
        el("a", {
          class: "gb-update-link-btn",
          "data-action": "open-release",
          href: info.releaseUrl || DEFAULT_RELEASES_URL,
          target: "_blank",
          rel: "noopener noreferrer",
          text: tr("overlay.updateGoGithub"),
        }),
        dismissBtn,
      ]),
    ]);
  }

  function renderVersionFooterNode() {
    const info = state.updateInfo;
    const curVer = info?.currentVersion || localExtensionVersion();
    const verLabel = curVer ? `v${curVer}` : tr("overlay.verLocal");
    let statusText = "";
    if (state.updateChecking) {
      statusText = tr("overlay.verChecking");
    } else if (info?.hasUpdate && info.latestVersion) {
      statusText = tr("overlay.verNewAvailable", { tag: info.latestTag || `v${info.latestVersion}` });
    } else if (info?.ok === true) {
      statusText = tr("overlay.verUpToDate");
    } else if (info?.ok === false) {
      statusText = tr("overlay.verFailed");
    }

    const checkBtn = el("button", {
      type: "button",
      class: "gb-version-link",
      "data-action": "check-repo-update",
      disabled: state.updateChecking,
      text: state.updateChecking ? tr("overlay.verChecking") : tr("overlay.verCheckBtn"),
    });
    checkBtn.addEventListener("click", () => {
      checkForRepoUpdate({ force: true, quiet: false });
    });

    const repoLink = el("a", {
      class: "gb-version-link",
      href: info?.hasUpdate ? info.releaseUrl || DEFAULT_RELEASES_URL : info?.repoUrl || DEFAULT_REPO_URL,
      target: "_blank",
      rel: "noopener noreferrer",
      text: info?.hasUpdate ? tr("overlay.verDownloadBtn") : "GitHub",
    });

    return el("div", { class: "gb-version-foot", "data-section": "repo-version-footer" }, [
      el("span", {
        class: "gb-version-meta",
        text: statusText ? `Gemini Bridge ${verLabel} · ${statusText}` : `Gemini Bridge ${verLabel}`,
      }),
      el("span", { class: "gb-version-actions" }, [
        desktop ? el("a", {
          class: "gb-version-link", href: DEFAULT_RELEASES_URL, target: "_blank",
          rel: "noopener noreferrer", text: tr("overlay.verDownloadBtn"),
        }) : checkBtn,
        repoLink,
      ]),
    ]);
  }

  loadDismissedUpdateVersion().then((ver) => {
    if (destroyed || !ver) return;
    state.dismissedUpdateVersion = ver;
    renderBottom();
    if (state.drawerTab === "settings") renderTop();
  });

  function showToast(text, tone = "info") {
    state.toast = { text, tone };
    if (toolbarOnly) renderBottom();
    else renderTop();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (destroyed) return;
      state.toast = null;
      if (toolbarOnly) renderBottom();
      else renderTop();
    }, 3000);
  }

  function setTheme(nextTheme) {
    state.theme = nextTheme;
    topRoot.setAttribute("data-theme", nextTheme);
    bottomRoot.setAttribute("data-theme", nextTheme);
    document.documentElement?.setAttribute?.("data-gb-theme", nextTheme);
  }

  function setSkipWebConsent(enabled) {
    state.skipWebConsent = Boolean(enabled);
    if (state.skipWebConsent) state.handledFingerprints.clear();
    if (typeof transport.setSkipWebConsent === "function") {
      Promise.resolve(transport.setSkipWebConsent(state.skipWebConsent)).catch(() => {});
    } else if (transport.mode !== "extension") {
      try {
        localStorage.setItem("gemini_bridge_skip_web_consent_v2", state.skipWebConsent ? "1" : "0");
      } catch {}
    }
    scanWebConsent();
  }

  function setReplaceNativeSteps(enabled) {
    state.replaceNativeSteps = Boolean(enabled);
    if (typeof transport.setReplaceNativeSteps === "function") {
      Promise.resolve(transport.setReplaceNativeSteps(state.replaceNativeSteps)).catch(() => {});
    } else if (transport.mode !== "extension") {
      try {
        localStorage.setItem("gemini_bridge_replace_native_steps_v1", state.replaceNativeSteps ? "1" : "0");
      } catch {}
    }
    syncInlineProgressCard(true);
    renderTop();
  }

  function closeDrawerWithSmoothIsland() {
    if (desktop) return;
    state.drawerTab = null;
    state.moreSettingsOpen = false;
    state.projectMenuOpen = false;
    state.riskConfirm = null;
    state.driveRootsConfirm = false;
    state.workspaceAddForm = null;
    state.removingProjectConfirmId = null;
    state.connectorPicker = null;
    const shouldSmoothCollapse = Boolean(
      lastIsHomeMode && !islandHovered && !state.islandExpanded && !cachedFound?.explicit && !shuttleState.active
    );
    if (shouldSmoothCollapse) {
      state.islandExpanded = true;
      renderAll();
      requestAnimationFrame(() => {
        if (!destroyed && !islandHovered && !state.drawerTab && !state.connectorPicker) setIslandExpanded(false);
      });
      return;
    }
    renderAll();
  }

  function openOrToggleDrawer(tab) {
    if (toolbarOnly) return transport.openTab(tab);
    state.confirmDesktopAuth = null;
    if (
      !desktop &&
      tab === "setup" &&
      state.dashboard?.capabilities?.desktopDrawer &&
      typeof transport.openDesktopTab === "function"
    ) {
      if (state.drawerTab) closeDrawerWithSmoothIsland();
      Promise.resolve(transport.openDesktopTab("setup")).catch(() => {});
      return;
    }
    if (state.drawerTab === tab) {
      closeDrawerWithSmoothIsland();
      return;
    }
    if (tab === "setup") {
      const dash = state.dashboard;
      state.autoExitSetupOnPair = Boolean(
        dash?.service?.state === "ready" && (dash?.connections?.length ?? 0) === 0
      );
    }
    state.drawerTab = tab;
    // 每次打开设置卡片一律默认显示摘要！
    state.moreSettingsOpen = false;
    state.projectMenuOpen = false;
    state.riskConfirm = null;
    state.driveRootsConfirm = false;
    state.workspaceAddForm = null;
    state.removingProjectConfirmId = null;
    state.connectorPicker = null;
    if (tab === "records" || tab === "notes") {
      refreshAll(false, true);
    }
    renderAll();
  }

  const ACTIVATED_PATHS_KEY = "gemini_bridge_activated_paths_v1";
  const DEACTIVATED_PATHS_KEY = "gemini_bridge_deactivated_paths_v1";
  let homeDraftKey = null;
  let pendingHomeTicket = null;
  // 新版对话用本地化的作者标签标记轮次。只认完整标签，不能把模型引用的编号当成用户凭证。
  const userTurnLabel = /^(?:[你您](?:\s*\(\s*第\s*\d+\s*[轮輪]\s*\))?|You(?:\s*\(\s*Turn\s+\d+\s*\))?)$/i;
  function allUserTurns(doc = document) {
    const turns = [];
    const selector = 'user-query, [data-message-author-role="user"], [data-test-id="user-query"], section[aria-label]';
    for (const node of doc.querySelectorAll(selector)) {
      if (node.closest(MODEL_REPLY_SELECTOR)) continue;
      if (node.tagName === "SECTION" && node.getAttribute("data-message-author-role") !== "user" &&
          node.getAttribute("data-test-id") !== "user-query") {
        if (!node.closest("article")) continue;
        const label = node.getAttribute("aria-label").normalize("NFKC").trim();
        if (!userTurnLabel.test(label)) continue;
      }
      // 新旧标记可能嵌套，同一条消息只计一次。
      if (!turns.at(-1)?.contains(node)) turns.push(node);
    }
    return turns;
  }
  function findExistingTicketInUserTurns(turns = allUserTurns()) {
    for (const turn of turns) {
      const token = extractTicketTokens(turn?.textContent || "")[0];
      if (token) return token;
    }
    return undefined;
  }
  function bindSentHomeTicket(pathname) {
    const pending = pendingHomeTicket;
    if (!pending || isHomeUrlPath(pathname)) return;
    if ((pending.expires && Date.now() > pending.expires) || !/^\/(?:u\/\d+\/)?app\/[\w-]+$/.test(pathname) ||
        (pending.path && pending.path !== pathname)) {
      pendingHomeTicket = null;
      return;
    }
    pending.path = pathname;
    pending.expires ??= Date.now() + 30000;
    const turns = allUserTurns();
    const matched = turns.some((turn) => {
      const txt = turn?.textContent || "";
      return txt.includes(pending.marker) || extractTicketTokens(txt).some((t) => t.toLowerCase() === pending.token.toLowerCase());
    });
    if (!matched) {
      return;
    }
    if (pending.binding || (pending.retryAfter && Date.now() < pending.retryAfter)) return;
    pending.binding = true;
    // Bind only if the user's sent message contains this tab's pending ticket.
    // Clear pendingHomeTicket only after backend confirmation so transient failures can retry.
    transport.chatTicket(pending.cid, pathname, pending.token)
      .then(() => {
        if (pendingHomeTicket === pending) pendingHomeTicket = null;
        if (!destroyed) refreshAll(false, true);
      })
      .catch(() => {
        pending.binding = false;
        pending.retryAfter = Date.now() + 2000;
      });
  }
  async function fillCurrentChatTicket(...args) {
    if (state.sessionProjectSaving) throw new Error(tr("overlay.errSessionProjectFailed"));
    state.sessionProjectSaving = true;
    renderTop();
    try {
      await fillCurrentChatTicketLocked(...args);
    } finally {
      state.sessionProjectSaving = false;
      if (!destroyed) renderTop();
    }
  }

  async function fillCurrentChatTicketLocked(pathname, cid, fallbackDraftToken = null, { headerMode = false, mention = "" } = {}) {
    const editor = findComposerEditor(document, cachedFound?.pill || null);
    if (!editor || !cid) throw new Error(tr("overlay.errSelectConnAndEditor"));
    const lexical = isLexicalEditor(editor);
    const assertCurrentEditor = () => {
      if (location.pathname !== pathname || destroyed) throw new Error(tr("overlay.errChatSwitched"));
      if (cid !== state.selectedConnectionId || !editor.isConnected ||
          editor !== findComposerEditor(document, cachedFound?.pill || null)) {
        throw new Error(tr("overlay.errChatOrEditorSwitched"));
      }
      if (lexical && mention && !hasConnectorMentionInEditor(editor, mention)) {
        throw new Error(tr("overlay.errCannotInsert"));
      }
    };
    let key = pathname;
    let draftToken;
    let reply;
    if (isHomeUrlPath(pathname)) {
      homeDraftKey ??= "draft:" + crypto.randomUUID();
      key = homeDraftKey;
      draftToken = extractTicketTokens(getEditorPlainText(editor))[0] || fallbackDraftToken || undefined;
    } else if (!isAgentUrlPath(pathname)) {
      reply = await transport.chatTicket(cid, key, null, true);
      assertCurrentEditor();
      if (!reply.sessionToken) {
        const turns = allUserTurns();
        if (turns.length === 0) throw new Error(tr("overlay.errWaitHistory"));
        draftToken = findExistingTicketInUserTurns(turns);
      }
    }
    // /agent 是账号下唯一的常驻会话。直接按原路径取回或签发，不依赖普通聊天的历史节点。
    if (!reply?.sessionToken) reply = await transport.chatTicket(cid, key, draftToken);
    assertCurrentEditor();
    const pending = state.pendingSessionProject;
    if (
      pending?.cid === cid &&
      pending.path === pathname &&
      state.dashboard?.projects?.some((p) => p.id === pending.project)
    ) {
      if (reply.project !== pending.project) {
        if (!canBindSessionProject()) throw new Error(tr("overlay.errSessionProjectFailed"));
        const updated = await transport.setSessionProject(cid, key, pending.project);
        rememberSessionProject(updated);
      }
      assertCurrentEditor();
      if (state.pendingSessionProject === pending) state.pendingSessionProject = null;
    }
    if (lexical) {
      // 先把选区从菜单/工具栏交还给编辑器，让 Lexical 同步光标，再重新核对会话。
      moveCaretToEnd(editor, document);
      const ready = await waitForStableEditor(editor, () => !document.activeElement || document.activeElement === editor);
      assertCurrentEditor();
      if (!ready) throw new Error(tr("overlay.errCannotInsert"));
    }
    const before = lexical ? getEditorPlainText(editor) : "";
    fillChatTicketDraft(editor, reply.sessionToken, document, { headerMode });
    if (lexical) {
      const containsTicket = (text) => {
        const tokens = extractTicketTokens(text);
        return tokens.length === 1 && tokens[0].toLowerCase() === reply.sessionToken.toLowerCase();
      };
      let written = await waitForStableEditor(editor, containsTicket);
      assertCurrentEditor();
      // 有的粘贴处理器取消了事件却没写入。仅在原草稿和焦点都没变时重试一次，不重复签发。
      if (!written && document.activeElement === editor && document.getSelection?.()?.isCollapsed &&
          getEditorPlainText(editor) === before &&
          !extractTicketTokens(before).length) {
        const addition = ticketAddition(before, reply.sessionToken, headerMode);
        if (insertLexicalBeforeInput(editor, document, addition)) {
          written = await waitForStableEditor(editor, containsTicket);
          assertCurrentEditor();
        }
      }
      if (!written) throw new Error(tr("overlay.errCannotInsert"));
    }
    if (isHomeUrlPath(pathname)) {
      pendingHomeTicket = { cid, token: reply.sessionToken, marker: formatTicketMarker(reply.sessionToken) };
    }
    showToast(tr("overlay.toastTokenFilled"), "ok");
    refreshAll(false, true);
  }
  function loadPathSet(key, targetSet, fallbackStorage = null) {
    try {
      const raw = globalThis.localStorage?.getItem(key) ?? fallbackStorage?.getItem?.(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const p of parsed) {
            if (typeof p === "string" && p.startsWith("/")) targetSet.add(p);
          }
        }
      }
    } catch {}
  }
  loadPathSet(ACTIVATED_PATHS_KEY, state.activatedChatPaths, globalThis.sessionStorage);
  loadPathSet(DEACTIVATED_PATHS_KEY, state.deactivatedChatPaths);
  for (const p of state.deactivatedChatPaths) {
    state.activatedChatPaths.delete(p);
  }

  function persistPathSet(key, targetSet, maxItems = 100) {
    try {
      const arr = [...targetSet].slice(-maxItems);
      globalThis.localStorage?.setItem(key, JSON.stringify(arr));
    } catch {}
  }

  function markChatPathActivated(pathname) {
    if (!pathname || isHomeUrlPath(pathname)) return;
    if (state.deactivatedChatPaths.delete(pathname)) {
      persistPathSet(DEACTIVATED_PATHS_KEY, state.deactivatedChatPaths);
    }
    if (!state.activatedChatPaths.has(pathname)) {
      state.activatedChatPaths.add(pathname);
      persistPathSet(ACTIVATED_PATHS_KEY, state.activatedChatPaths);
    }
  }

  function unmarkChatPathActivated(pathname) {
    if (!pathname) return;
    if (!isHomeUrlPath(pathname) && !state.deactivatedChatPaths.has(pathname)) {
      state.deactivatedChatPaths.add(pathname);
      persistPathSet(DEACTIVATED_PATHS_KEY, state.deactivatedChatPaths);
    }
    if (state.activatedChatPaths.delete(pathname)) {
      persistPathSet(ACTIVATED_PATHS_KEY, state.activatedChatPaths);
    }
  }

  function hasSentConnectorInChat(doc, targetName) {
    if (!doc?.querySelectorAll) return false;
    const turns = allUserTurns(doc);
    if (!turns || turns.length === 0) return false;
    const wanted = normalizeConnectorName(targetName).toLowerCase();
    for (const turn of turns) {
      const txt = String(turn?.textContent ?? "");
      if (txt) {
        if (TICKET_MARKER.test(txt)) {
          TICKET_MARKER.lastIndex = 0;
          return true;
        }
        TICKET_MARKER.lastIndex = 0;
      }
      if (wanted && hasConnectorMentionInEditor(turn, wanted)) return true;
    }
    return false;
  }

  function isConnectorActiveNow() {
    if (toolbarOnly) return state.connectorDraftActive;
    if (state.connectorDraftActive) return true;
    const curPath = location.pathname || "/";
    if (!isHomeUrlPath(curPath)) {
      if (state.activatedChatPaths.has(curPath)) return true;
      if (!state.deactivatedChatPaths.has(curPath)) {
        if (currentChatSession()) return true;
        if (hasSentConnectorInChat(document, effectiveConnectorName())) {
          return true;
        }
      }
    }
    return false;
  }

  function commitPendingDraftActivation() {
    if (!state.connectorDraftActive) return;
    const curPath = location.pathname || "/";
    if (isHomeUrlPath(curPath)) {
      state.pendingHomeActivatedAt = Date.now();
    } else {
      markChatPathActivated(curPath);
    }
  }

  const ACTIVATE_MORPH_MS = 1150;

  function prefersReducedMotion() {
    try {
      return Boolean(globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    } catch {
      return false;
    }
  }

  function triggerActivateMorph() {
    if (prefersReducedMotion()) return;
    state.activateMorph = { startedAt: performance.now(), durationMs: ACTIVATE_MORPH_MS };
    clearTimeout(activateMorphTimer);
    activateMorphTimer = setTimeout(() => {
      state.activateMorph = null;
      activateMorphTimer = null;
      if (!destroyed) renderBottom(true);
    }, ACTIVATE_MORPH_MS + 40);
  }

  function triggerDotAbsorbFlash() {
    if (destroyed || prefersReducedMotion()) return;
    state.dotAbsorbUntil = performance.now() + 620;
    clearTimeout(dotAbsorbTimer);
    dotAbsorbTimer = setTimeout(() => {
      state.dotAbsorbUntil = 0;
      dotAbsorbTimer = null;
      if (!destroyed) renderBottom(true);
    }, 640);
    renderBottom(true);
  }

  function launchNoteParticlesToDot(tone = "cobalt") {
    if (destroyed || prefersReducedMotion()) return;
    const notesBtn = bottomRoot.querySelector('[data-action="open-notes"]');
    const dotEl = bottomRoot.querySelector(".gb-dot");
    if (!notesBtn || !dotEl) return;
    const hostRect = bottomHost.getBoundingClientRect?.();
    const srcRect = notesBtn.getBoundingClientRect?.();
    const dstRect = dotEl.getBoundingClientRect?.();
    if (
      !hostRect ||
      !srcRect ||
      !dstRect ||
      hostRect.width <= 0 ||
      srcRect.width <= 0 ||
      dstRect.width <= 0
    ) {
      return;
    }
    const sx = srcRect.left + srcRect.width / 2 - hostRect.left;
    const sy = srcRect.top + srcRect.height / 2 - hostRect.top;
    const tx = dstRect.left + dstRect.width / 2 - hostRect.left;
    const ty = dstRect.top + dstRect.height / 2 - hostRect.top;
    const dist = Math.hypot(tx - sx, ty - sy);
    if (!Number.isFinite(dist) || dist < 12) return;

    const count = 7;
    let maxEndMs = 0;
    for (let i = 0; i < count; i++) {
      const size = 2.6 + (i % 3) * 0.7;
      const angle = ((i / count) * Math.PI * 2) - 0.6;
      const burstR = 8 + (i % 3) * 4.5;
      const bx = sx + Math.cos(angle) * burstR;
      const by = sy + Math.sin(angle) * burstR;
      const arcLift = (i % 2 === 0 ? -1 : 1) * (10 + (i % 3) * 5);
      const mx = (sx + tx) * 0.5 + (i - 3) * 6;
      const my = (sy + ty) * 0.5 + arcLift;
      const delay = i * 42;
      const dur = 860 + (i % 3) * 85;
      if (delay + dur > maxEndMs) maxEndMs = delay + dur;

      const p = el("span", {
        class: "gb-note-particle",
        "data-tone": tone === "warn" ? "warn" : "cobalt",
      });
      p.style.width = `${size}px`;
      p.style.height = `${size}px`;
      p.style.setProperty("--sx", `${(sx - size / 2).toFixed(1)}px`);
      p.style.setProperty("--sy", `${(sy - size / 2).toFixed(1)}px`);
      p.style.setProperty("--bx", `${(bx - size / 2).toFixed(1)}px`);
      p.style.setProperty("--by", `${(by - size / 2).toFixed(1)}px`);
      p.style.setProperty("--mx", `${(mx - size / 2).toFixed(1)}px`);
      p.style.setProperty("--my", `${(my - size / 2).toFixed(1)}px`);
      p.style.setProperty("--tx", `${(tx - size / 2).toFixed(1)}px`);
      p.style.setProperty("--ty", `${(ty - size / 2).toFixed(1)}px`);
      p.style.setProperty("--delay", `${delay}ms`);
      p.style.setProperty("--dur", `${dur}ms`);
      particleLayer.append(p);
      setTimeout(() => p.remove(), delay + dur + 80);
    }
    setTimeout(() => triggerDotAbsorbFlash(), Math.max(420, maxEndMs - 140));
  }

  function syncNoteCountDisplay(actualCount, hasSteer) {
    if (hasSteer) state.noteCountTone = "warn";
    else if (actualCount > 0) state.noteCountTone = "cobalt";

    if (state.noteCountDisplay === null || prefersReducedMotion()) {
      clearTimeout(noteDecrementTimer);
      noteDecrementTimer = null;
      state.noteCountDisplay = actualCount;
      return state.noteCountDisplay;
    }

    if (actualCount >= state.noteCountDisplay) {
      clearTimeout(noteDecrementTimer);
      noteDecrementTimer = null;
      state.noteCountDisplay = actualCount;
      return state.noteCountDisplay;
    }

    // 真实排队数减少时，按 165ms 节拍逐个递减，归零瞬间炸成粒子飞向最左侧光点
    if (!noteDecrementTimer) {
      const stepDown = () => {
        noteDecrementTimer = null;
        if (destroyed) return;
        const latestQueued = (Array.isArray(state.dashboard?.ownerNotes) ? state.dashboard.ownerNotes : []).filter(
          (n) => n.status === "queued"
        );
        const target = latestQueued.length;
        if (state.noteCountDisplay === null || state.noteCountDisplay <= target) {
          state.noteCountDisplay = target;
          return;
        }
        const nextVal = state.noteCountDisplay - 1;
        state.noteCountDisplay = nextVal;
        state.noteCountTickAt = performance.now();
        const hitZero = nextVal === 0 && target === 0;
        const particleTone = state.noteCountTone;
        if (hitZero) {
          // 先在旧 DOM 上锁定按钮与光点坐标发射粒子，再重绘归零态
          launchNoteParticlesToDot(particleTone);
        }
        renderBottom(true);
        if (nextVal > target) {
          noteDecrementTimer = setTimeout(stepDown, 260);
        }
      };
      noteDecrementTimer = setTimeout(stepDown, 220);
    }
    return state.noteCountDisplay;
  }

  // The toolbar WebView cannot inspect Gemini's composer DOM. Only a confirmed
  // native read can light the checkmark; ignore reads older than a user action.
  async function readDesktopConnector() {
    if (readingConnector || state.activatingConnector) return;
    const version = connectorVersion;
    readingConnector = true;
    let active = false;
    try {
      const cid = state.selectedConnectionId;
      const result = await transport.connectorState(effectiveConnectorName(), cid);
      if (cid !== state.selectedConnectionId) return;
      const path = result?.chatPath;
      // Issuance alone is not activation. Also require confirmation in the current chat.
      const registered = result?.sent && path && cid && !isHomeUrlPath(path) &&
        !state.deactivatedChatPaths.has(`/${cid}${path}`);
      active = Boolean(result?.available && (result.active || registered));
    } catch {
      // The foreground app may have changed between the poll and the UIA read.
    } finally {
      readingConnector = false;
    }
    if (destroyed || connectorVersion !== version || active === state.connectorDraftActive) return;
    state.connectorDraftActive = active;
    if (active) triggerActivateMorph();
    renderBottom();
  }

  async function updateDesktopConnector(name, active) {
    if (state.activatingConnector) return { status: "busy" };
    const version = ++connectorVersion;
    state.activatingConnector = true;
    state.toast = null;
    renderBottom();
    try {
      const cid = state.selectedConnectionId;
      const result = await transport.setConnector(name, active, cid);
      if (destroyed || version !== connectorVersion || cid !== state.selectedConnectionId) return;
      if (!result?.available || result.active !== active) {
        throw new Error(result?.message || tr(result?.available ? "overlay.toastActivateFailed" : "overlay.toastNoEditor"));
      }
      if (result.chatPath && !isHomeUrlPath(result.chatPath)) {
        const key = `/${state.selectedConnectionId}${result.chatPath}`;
        if (active) state.deactivatedChatPaths.delete(key);
        else state.deactivatedChatPaths.add(key);
        persistPathSet(DEACTIVATED_PATHS_KEY, state.deactivatedChatPaths);
      }
      state.connectorDraftActive = active;
      if (active) triggerActivateMorph();
      if (result.ticketError) showToast(result.ticketError, "error");
      else if (result.ticketFilled) showToast(tr("overlay.toastTokenFilled"), "ok");
      return { status: active ? "activated" : "deactivated" };
    } catch (err) {
      if (!destroyed && version === connectorVersion) {
        showToast(err?.message || tr("overlay.toastActivateFailed"), "error");
      }
      return { status: "failed" };
    } finally {
      state.activatingConnector = false;
      if (!destroyed) renderBottom();
    }
  }

  function syncConnectorActiveState(triggerRender = true) {
    if (desktop) return state.connectorDraftActive;
    const prev = isConnectorActiveNow();
    const editor = findComposerEditor(document, cachedFound?.pill || null);
    const inDraft = Boolean(editor && hasConnectorMentionInEditor(editor, effectiveConnectorName()));
    state.connectorDraftActive = inDraft;
    if (inDraft && isHomeUrlPath(location.pathname || "/")) {
      state.pendingHomeActivatedAt = Date.now();
    }
    const next = isConnectorActiveNow();
    if (!prev && next && inDraft) {
      triggerActivateMorph();
    }
    if (triggerRender && next !== prev) {
      renderBottom();
    }
    return next;
  }

  function triggerDeactivateConnector() {
    if (toolbarOnly) return updateDesktopConnector(effectiveConnectorName(), false);
    const targetName = effectiveConnectorName();
    const curPath = location.pathname || "/";
    const res = deactivateGeminiConnector({
      doc: document,
      pillEl: cachedFound?.pill || findComposerPill(document)?.pill || null,
      targetName,
    });
    state.connectorDraftActive = false;
    state.pendingHomeActivatedAt = 0;
    pendingHomeTicket = null;
    homeDraftKey = null;
    unmarkChatPathActivated(curPath);
    state.connectorPicker = null;
    showToast(
      res.removedFromEditor ? tr("overlay.toastDeactivatedRemoved", { name: targetName }) : tr("overlay.toastDeactivated", { name: targetName }),
      "info"
    );
    renderAll();
    return res;
  }

  async function triggerActivateConnector(overrideName = "") {
    if (state.activatingConnector) return { status: "busy" };
    const targetName = normalizeConnectorName(overrideName) || effectiveConnectorName();
    if (toolbarOnly) return updateDesktopConnector(targetName, true);
    state.activatingConnector = true;
    const activationPath = location.pathname;
    const activationCid = state.selectedConnectionId;
    const isCurrent = () => !destroyed && location.pathname === activationPath && state.selectedConnectionId === activationCid;
    state.connectorPicker = null;
    renderBottom();
    renderTop();
    try {
      const shouldFillTicket = Boolean(state.dashboard?.capabilities?.sessionTickets && transport.chatTicket);
      let ticketFilledInHook = false;
      const res = await activateGeminiConnector({
        doc: document,
        pillEl: cachedFound?.pill || findComposerPill(document)?.pill || null,
        targetName,
        isCurrent,
        beforeRestore: shouldFillTicket
          ? async ({ stashedDraft, name }) => {
              const stashedToken = stashedDraft ? extractTicketTokens(stashedDraft)[0] || null : null;
              await fillCurrentChatTicket(activationPath, activationCid, stashedToken, { headerMode: true, mention: name });
              ticketFilledInHook = true;
            }
          : null,
      });
      if (!isCurrent()) return res;
      if (res.status === "activated" || res.status === "already_active") {
        if (res.autoDetected && res.name) {
          setConnectorName(res.name);
        }
        const wasActivated = isConnectorActiveNow();
        state.connectorDraftActive = true;
        const curPath = location.pathname || "/";
        if (isHomeUrlPath(curPath)) {
          state.pendingHomeActivatedAt = Date.now();
        }
        if (!wasActivated || res.status === "activated") {
          triggerActivateMorph();
        }
        if (shouldFillTicket && !ticketFilledInHook) {
          await fillCurrentChatTicket(activationPath, activationCid, null, { mention: res.name });
        } else if (ticketFilledInHook) {
          // fillCurrentChatTicket 已提示「凭证已填入草稿，请检查后发送」
        } else if (res.status === "already_active") {
          showToast(tr("overlay.toastAlreadyAttached", { name: res.name }), "ok");
        } else if (res.autoDetected) {
          showToast(tr("overlay.toastAutoDetected", { name: res.name }), "ok");
        } else {
          showToast(tr("overlay.toastActivated", { name: res.name }), "ok");
        }
      } else if (res.status === "needs_choice") {
        state.connectorPicker = {
          candidates: res.candidates || [],
          draft: effectiveConnectorName(),
          error: "",
        };
        showToast(tr("overlay.toastMultipleConns"), "info");
      } else if (res.status === "no_editor") {
        showToast(tr("overlay.toastNoEditor"), "error");
      } else if (res.status === "menu_timeout") {
        showToast(tr("overlay.toastNoMentionMenu"), "error");
      } else {
        state.connectorPicker = {
          candidates: [],
          draft: effectiveConnectorName(),
          error: tr("overlay.errConnNotInMenu", { name: targetName }),
        };
      }
      return res;
    } catch (err) {
      if (!destroyed) showToast(err?.message || tr("overlay.toastActivateFailed"), "error");
      return { status: "error", message: err?.message || "" };
    } finally {
      if (destroyed) return;
      state.activatingConnector = false;
      renderAll();
    }
  }

  function canAddWorkspace(dash = state.dashboard) {
    return Boolean(dash?.capabilities?.workspaceAdd) && typeof transport.addWorkspace === "function";
  }

  function canAddSshWorkspace() {
    return Boolean(state.dashboard?.capabilities?.workspaceAddSsh) && typeof transport.addSshWorkspace === "function";
  }

  function canPickWorkspaceDirectory(dash = state.dashboard) {
    return Boolean(dash?.capabilities?.workspacePick) && typeof transport.pickWorkspaceDirectory === "function";
  }

  function canRemoveWorkspace(dash = state.dashboard) {
    return Boolean(dash?.capabilities?.workspaceRemove) && typeof transport.removeWorkspace === "function";
  }

  function openWorkspaceAddForm() {
    const dash = state.dashboard;
    if (!canAddWorkspace(dash)) return;
    state.drawerTab = "settings";
    state.projectMenuOpen = false;
    state.riskConfirm = null;
    state.removingProjectConfirmId = null;
    state.driveRootsConfirm = false;
    state.workspaceAddForm = {
      kind: "local",
      ssh: { host: "", user: "", port: "", remoteRoot: "" },
      path: "",
      name: "",
      makeDefault: (dash?.projects?.length ?? 0) === 0,
      submitting: false,
      picking: false,
      drivePrompt: false,
      error: "",
    };
    renderAll();
  }

  async function pickWorkspaceDirectory() {
    const form = state.workspaceAddForm;
    if (!form || form.submitting || form.picking) return;
    if (!canPickWorkspaceDirectory(state.dashboard)) return;
    form.picking = true;
    form.error = "";
    renderTop();
    try {
      const result = await transport.pickWorkspaceDirectory(String(form.path ?? "").trim());
      if (destroyed || !state.workspaceAddForm) return;
      state.workspaceAddForm.picking = false;
      const picked = typeof result?.path === "string" ? result.path.trim() : "";
      if (!result?.cancelled && picked) {
        state.workspaceAddForm.drivePrompt = false;
        state.workspaceAddForm.path = picked;
        state.workspaceAddForm.error = "";
      }
      renderTop();
    } catch (err) {
      if (destroyed) return;
      if (state.workspaceAddForm) {
        state.workspaceAddForm.picking = false;
        state.workspaceAddForm.error = err?.message || tr("overlay.wsPickFailed");
        renderTop();
      }
    }
  }

  async function submitWorkspaceAdd() {
    const form = state.workspaceAddForm;
    if (!form || form.submitting || form.picking) return;
    const isSsh = form.kind === "ssh";
    if (isSsh ? !canAddSshWorkspace() : typeof transport.addWorkspace !== "function") {
      form.error = tr("overlay.wsAddUnsupported");
      renderTop();
      return;
    }
    const rawPath = (isSsh ? form.ssh.remoteRoot : form.path).trim();
    const rawName = String(form.name ?? "").trim();
    const makeDefault = Boolean(form.makeDefault);
    const host = form.ssh.host.trim();
    const user = form.ssh.user.trim();
    const portText = form.ssh.port.trim();
    const port = portText ? Number(portText) : null;
    if (isSsh && (!host || !rawPath.startsWith("/"))) {
      form.error = tr("overlay.wsSshRequired");
    } else if (isSsh && portText && (!/^\d+$/.test(portText) || port < 1 || port > 65535)) {
      form.error = tr("overlay.wsSshPortInvalid");
    } else if (!rawPath) {
      form.error = tr("overlay.wsPathRequired");
    } else {
      form.error = "";
    }
    if (form.error) {
      renderTop();
      return;
    }
    form.submitting = true;
    form.error = "";
    renderTop();
    try {
      const added = isSsh
        ? await transport.addSshWorkspace({ host, remoteRoot: rawPath, user: user || null, port, name: rawName, makeDefault })
        : await transport.addWorkspace(rawPath, rawName, makeDefault);
      if (destroyed) return;
      const nextId = typeof added?.id === "string" && added.id ? added.id : "";
      if (nextId) state.selectedProjectId = nextId;
      state.workspaceAddForm = null;
      state.projectMenuOpen = false;
      state.riskConfirm = null;
      await refreshAll(true, false);
      if (destroyed) return;
      if (nextId && state.dashboard?.projects?.some((p) => p.id === nextId)) {
        state.selectedProjectId = nextId;
        syncPolicySelection(true);
        renderAll();
      }
      showToast(
        added?.isDefault
          ? tr("overlay.wsReadyDefault", { name: nextId || rawPath })
          : tr("overlay.wsAddedSelected", { name: nextId || rawPath })
      );
    } catch (err) {
      if (destroyed) return;
      if (state.workspaceAddForm) {
        state.workspaceAddForm.submitting = false;
        if (err?.code === "drive_root_disabled" && state.dashboard?.driveRootsLocked) {
          state.workspaceAddForm.error = tr("overlay.driveRootsLocked");
        } else if (err?.code === "drive_root_disabled" && typeof transport.setDriveRoots === "function") {
          // 路径是盘符根且整盘访问未放行：提示是否放行
          state.workspaceAddForm.drivePrompt = true;
          state.workspaceAddForm.error = "";
        } else {
          state.workspaceAddForm.error = err?.message || tr(isSsh ? "overlay.wsSshAddFailed" : "overlay.wsAddFailed");
        }
        renderTop();
      }
    }
  }

  async function applyDriveRoots(next, form = null) {
    if (state.driveRootsSaving || state.dashboard?.driveRootsLocked ||
        (form && (form !== state.workspaceAddForm || form.submitting || form.picking))) return;
    state.driveRootsSaving = true;
    if (form) {
      form.submitting = true;
      form.drivePrompt = false;
      form.error = "";
    }
    renderTop();
    try {
      const result = await transport.setDriveRoots(next);
      if (destroyed) return;
      state.driveRootsConfirm = false;
      await refreshAll(false, false);
      if (destroyed) return;
      if (result?.driveRootsAllowed !== next || state.dashboard?.driveRootsAllowed !== next) {
        throw new Error(tr(result?.driveRootsLocked || state.dashboard?.driveRootsLocked
          ? "overlay.driveRootsLocked" : "overlay.driveRootsToggleFailed"));
      }
      if (form) {
        if (form !== state.workspaceAddForm) return;
        form.submitting = false;
        await submitWorkspaceAdd();
      } else {
        showToast(tr(next ? "overlay.driveRootsEnabledToast" : "overlay.driveRootsDisabledToast"), "ok");
      }
    } catch (err) {
      if (destroyed) return;
      const message = err?.message || tr("overlay.driveRootsToggleFailed");
      if (form) {
        form.submitting = false;
        form.error = message;
      } else {
        showToast(message, "error");
      }
    } finally {
      state.driveRootsSaving = false;
      if (!destroyed) renderTop();
    }
  }

  async function confirmRemoveWorkspace(projectId) {
    const targetId = String(projectId ?? "").trim();
    if (!targetId || state.removingProjectId || !canRemoveWorkspace(state.dashboard)) return;
    state.removingProjectId = targetId;
    renderTop();
    try {
      const res = await transport.removeWorkspace(targetId);
      if (destroyed) return;
      state.removingProjectConfirmId = null;
      state.removingProjectId = null;
      state.projectMenuOpen = false;
      state.riskConfirm = null;
      if (state.selectedProjectId === targetId) {
        const nextDefault = typeof res?.defaultProjectId === "string" && res.defaultProjectId ? res.defaultProjectId : "";
        state.selectedProjectId = nextDefault;
      }
      await refreshAll(true, false);
      if (destroyed) return;
      const remaining = state.dashboard?.projects ?? [];
      if (!remaining.some((p) => p.id === state.selectedProjectId)) {
        state.selectedProjectId = remaining.find((p) => p.isDefault)?.id || remaining[0]?.id || "";
      }
      syncPolicySelection(true);
      renderAll();
      showToast(tr("overlay.wsRemoved", { id: targetId }));
    } catch (err) {
      if (destroyed) return;
      state.removingProjectId = null;
      renderTop();
      showToast(err?.message || tr("overlay.wsRemoveFailed"), "error");
    }
  }

  let observedPill = null;
  let paddedContainer = null;
  let topPadContainer = null;
  let topPadOrig = "";
  let topPadBasePx = 0;
  let cachedScroller = null;
  let lastChatClearance = 0;
  let chatBarLift = 0;
  let lastIsHomeMode = isHomePage(document, null);
  let lastPathname = location.pathname || "/";
  let lastStableRect = null;
  const shuttleState = {
    active: false,
    targetIsHome: lastIsHomeMode,
    rafId: 0,
    cx: 0,
    y: 0,
    w: 0,
    startY: 0,
    vcx: 0,
    vy: 0,
    vwVel: 0,
    dirY: 1,
    minSafeW: 220,
    passedTarget: false,
    compactSwitched: false,
    lastTs: 0,
    elapsedMs: 0,
    holdFrames: 0,
  };
  let hasInitialAnchor = false;
  let handoffChecked = false;
  let bottomBaseStyled = false;
  let lastSavedHandoffSig = "";
  let trackRaf = 0;
  let trackUntil = 0;
  let routeWatchTimer = null;

  // 节点与样式缓存：避免动画期间每帧全页 querySelectorAll 与 getComputedStyle 导致主线程掉帧
  let cachedFound = null;
  let cachedModes = null;
  let cachedHeadingEl = null;
  let cachedBaseZ = 992;
  let lastDomScanAt = 0;
  let lastModesScanAt = 0;
  let lastMetaScanAt = 0;
  let lastSilentSig = "";

  const pillResizeObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          syncAnchors(false);
        })
      : null;

  const topResizeObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          syncChatBottomClearance();
        })
      : null;
  topResizeObserver?.observe(topHost);

  function restorePaddedContainer() {
    if (!paddedContainer) return;
    const { node, property, original } = paddedContainer;
    node.style[property] = original;
    node.removeAttribute("data-gb-padded");
    paddedContainer = null;
  }

  // Agent 可能在输入框正上方另放一条「补充回答 / 跳过」。只探测工具栏将占用的区域。
  function findUpperInput(pill, rect, barHeight) {
    const x = rect.left + rect.width / 2;
    const fields = 'textarea, [contenteditable="true"], [role="textbox"], input[type="text"]';
    let panel = null;
    for (const y of [rect.top - 24, rect.top - barHeight - 5]) {
      for (const node of document.elementsFromPoint?.(x, y) || []) {
        if (node === bottomHost || node === topHost || node.contains(pill)) continue;
        const r = node.getBoundingClientRect();
        if (r.top >= rect.top || r.bottom > rect.bottom || r.width < 150 || r.height > 260) continue;
        if (node.matches(fields) || node.querySelector(fields)) panel = node;
      }
      if (panel) break;
    }
    return panel;
  }

  // 普通会话与 Agent 的输入条布局不同。停泊与穿梭共用实测位置，不依赖模式名或 URL。
  function resolveChatDock(pill, rect) {
    const vh = window.innerHeight;
    // 用布局高度避免穿梭动画的缩放影响测量；工具栏初次渲染前按标准高度预留。
    const barHeight = Math.max(40, bottomHost.offsetHeight || 0);
    // 旧版给外壳加内边距；新版 form 本身就是输入条，用外边距抬起它，避免撑高输入条。
    const inputWrap = pill.closest("input-container, .input-area-container") || pill.closest("form");
    if (paddedContainer && (paddedContainer.node !== inputWrap || paddedContainer.pill !== pill)) {
      restorePaddedContainer();
      rect = pill.getBoundingClientRect();
    }
    // 按未抬高时的底边计算缺口，避免每帧重复加留白；窗口变大时归还多余空间。
    const naturalBottom = rect.bottom + (paddedContainer?.moved || 0);
    const needed = Math.max(0, Math.ceil(naturalBottom + barHeight + 8 - vh));
    // 卡片也可能在输入条已上移后才出现，或被用户跳过。变化时需重新判断能否一起上移。
    const upper = needed ? findUpperInput(pill, rect, barHeight) : null;
    if (inputWrap && (needed !== (paddedContainer?.needed || 0) || upper !== (paddedContainer?.upper || null))) {
      if (paddedContainer) {
        restorePaddedContainer();
        rect = pill.getBoundingClientRect();
      }
      if (needed) {
        const property = inputWrap.tagName === "FORM" ? "marginBottom" : "paddingBottom";
        const original = inputWrap.style[property] || "";
        const base = parseFloat(getComputedStyle(inputWrap)[property]) || 0;
        inputWrap.style[property] = `${base + needed}px`;
        const shifted = pill.getBoundingClientRect();
        const overlaps = upper && shifted.top < upper.getBoundingClientRect().bottom + 4;
        if (overlaps || shifted.bottom > vh - barHeight - 6) {
          // 固定定位不随留白移动，或抬高后会碰到独立的回答框：撤回这次尝试。
          inputWrap.style[property] = original;
        } else {
          inputWrap.setAttribute("data-gb-padded", "1");
          rect = shifted;
        }
        paddedContainer = { node: inputWrap, pill, property, original, needed, moved: naturalBottom - rect.bottom, upper };
      }
    }
    if (rect.bottom < vh * 0.78) {
      // 路由切换期间输入框还在屏幕中段，不能把中途位置当穿梭终点。
      return { rect, top: Math.max(60, vh - barHeight - 4), settled: false, lift: 0 };
    }
    const below = Math.min(Math.round(rect.bottom + 6), vh - barHeight - 2);
    if (below >= rect.bottom + 4) return { rect, top: below, settled: true, lift: 0 };

    // 无法抬起时才停在上方，让开补充回答框和原生「回到底部」按钮。
    let edge = upper ? upper.getBoundingClientRect().top : rect.top;
    const hit = document.elementsFromPoint?.(rect.left + rect.width / 2, edge - 24);
    const button = hit?.find((node) => node.matches('button, [role="button"]'));
    if (button) {
      const r = button.getBoundingClientRect();
      if (r.bottom <= edge && r.width <= 64 && r.height <= 64) edge = r.top;
    }
    const top = Math.max(4, Math.floor(edge - barHeight - 6));
    return { rect, top, settled: true, lift: rect.top - top };
  }

  function restoreChatClearance() {
    if (topPadContainer) {
      topPadContainer.style.paddingTop = topPadOrig;
      topPadContainer = null;
      topPadOrig = "";
      topPadBasePx = 0;
    }
    if (cachedScroller) {
      cachedScroller.removeAttribute("data-gb-chat-scroller");
      cachedScroller.style.removeProperty("--gb-chat-clearance");
    }
    lastChatClearance = 0;
  }

  function syncChatBottomClearance() {
    // 仅会话页（非本地预览页、非首页）需要给聊天滚动区腾出卡片高度留白，避免最新回答藏在卡片后面
    if (cachedFound?.explicit || lastIsHomeMode || !cachedFound?.pill?.isConnected) {
      if (lastChatClearance !== 0 || topPadContainer) restoreChatClearance();
      return;
    }

    const topRect = topHost.getBoundingClientRect();
    const topH = Math.ceil(topRect.height);
    const desired = Math.ceil(chatBarLift) + (topH > 4 ? topH + 22 : 0);

    if (!cachedScroller || !cachedScroller.isConnected) {
      cachedScroller = findChatScroller(document);
    }
    const scroller = cachedScroller;

    if (desired === 0) {
      if (lastChatClearance !== 0 || topPadContainer) restoreChatClearance();
      return;
    }

    if (
      desired === lastChatClearance &&
      (topPadContainer?.isConnected || scroller?.getAttribute("data-gb-chat-scroller") === "1")
    ) {
      return;
    }

    const prevClearance = lastChatClearance;
    const wasNearBottom = Boolean(
      scroller &&
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= Math.max(150, prevClearance + 48)
    );

    const pill = cachedFound.pill;
    const inputWrap = pill.closest("input-container") || pill.closest(".input-area-container");
    let usedPaddingTop = false;

    // 方案 1：优先给流内底部输入容器加 padding-top，直接把聊天滚动区物理底边抬到审批卡上方
    if (inputWrap && inputWrap !== pill && inputWrap.isConnected) {
      const pos = getComputedStyle(inputWrap).position;
      if (pos !== "absolute" && pos !== "fixed") {
        const pillTopBefore = pill.getBoundingClientRect().top;
        if (topPadContainer !== inputWrap) {
          if (topPadContainer) topPadContainer.style.paddingTop = topPadOrig;
          topPadContainer = inputWrap;
          topPadOrig = inputWrap.style.paddingTop || "";
          topPadBasePx = parseFloat(getComputedStyle(inputWrap).paddingTop) || 0;
        }
        inputWrap.style.paddingTop = `${Math.round(topPadBasePx + desired)}px`;

        const pillTopAfter = pill.getBoundingClientRect().top;
        const scrollerBottomAfter = scroller ? scroller.getBoundingClientRect().bottom : 0;
        const topHostTop = topHost.getBoundingClientRect().top;
        const pushedPill = Math.abs(pillTopAfter - pillTopBefore) > 6;
        const stillOverlaps = Boolean(scroller && scrollerBottomAfter > topHostTop + 14);

        if (!pushedPill && !stillOverlaps) {
          usedPaddingTop = true;
          if (scroller) {
            scroller.removeAttribute("data-gb-chat-scroller");
            scroller.style.removeProperty("--gb-chat-clearance");
          }
        } else {
          // 若页面改为绝对定位叠层或挤动输入框，立刻还原并切到方案 2
          inputWrap.style.paddingTop = topPadOrig;
          topPadContainer = null;
          topPadOrig = "";
          topPadBasePx = 0;
        }
      }
    }

    // 方案 2（通用兜底）：通过聊天滚动容器 ::after 末尾占位撑开滚动底部，绝不漏挡最新回答
    if (!usedPaddingTop && scroller) {
      scroller.setAttribute("data-gb-chat-scroller", "1");
      scroller.style.setProperty("--gb-chat-clearance", `${desired}px`);
    }

    lastChatClearance = desired;

    // 若用户原本正在看最底部最新回答，卡片弹出或变高时自动顺滑把回答顶出卡片上方
    if (scroller && wasNearBottom && desired > prevClearance) {
      scroller.scrollTop += desired - prevClearance;
    }
  }

  // 清理旧版本在首页「对话 / 任务」旁挂载的独立 Bridge 按钮，保持首页原有居中对称排版
  for (const staleBtn of document.querySelectorAll("[data-gb-bridge-mode-btn]")) {
    staleBtn.remove();
  }

  function hasUrgentIslandActivityNow() {
    const mcpSignal = getActiveMcpSignal();
    const active = activeApprovals();
    return Boolean(
      (mcpSignal.active && !mcpSignal.passiveGlow) ||
        active.length > 0 ||
        state.detectedConsentCards.length > 0 ||
        state.drawerTab ||
        state.connectorPicker
    );
  }

  function persistDockState(rect, isHome, force = false) {
    if (desktop || !rect || cachedFound?.explicit) return;
    const sig = `${Math.round(rect.left)}:${Math.round(rect.top)}:${Math.round(rect.width)}:${isHome ? 1 : 0}`;
    if (!force && sig === lastSavedHandoffSig) return;
    lastSavedHandoffSig = sig;
    saveDockHandoff(rect, isHome);
  }

  let horizontal = null;
  function stopHorizontal() {
    if (!horizontal) return;
    cancelAnimationFrame(horizontal.id);
    bottomHost.style.translate = "";
    bottomRoot.querySelector(".gb-bar-shell")?.removeAttribute("data-liquid");
    horizontal = null;
  }

  function moveHorizontal(from, to) {
    if (horizontal) {
      horizontal.goal = to;
      bottomHost.style.translate = `${horizontal.x - to}px 0`;
      return;
    }
    const m = horizontal = { x: from, goal: to, elapsed: 0, last: null, stretch: 0, speed: 0, dir: 1 };
    bottomHost.style.translate = `${from - to}px 0`;
    function step(ts) {
      if (horizontal !== m) return;
      const dt = m.last === null ? 0 : Math.min(.05, Math.max(0, (ts - m.last) / 1000));
      m.last = ts;
      m.elapsed += dt;
      const x = slideFrame(from, m.goal, m.elapsed);
      const dx = x - m.x;
      if (dx) m.dir = Math.sign(dx);
      m.x = x;
      let amount;
      [m.stretch, m.speed, amount] = liquidFrame(m.stretch, m.speed, dx, dt);
      bottomHost.style.translate = `${x - m.goal}px 0`;
      const shell = bottomRoot.querySelector(".gb-bar-shell");
      if (shell && amount && shell.getAttribute("data-glow") !== "on") {
        const extra = 38 * amount;
        const width = Math.max(90, shell.offsetWidth || lastStableRect.width) + extra;
        const height = shell.offsetHeight || 34;
        const shape = capsuleOutline(width, height, amount, m.dir);
        shell.style.setProperty("--gb-bleed", `${-extra / 2}px`);
        shell.style.setProperty("--gb-drift", `${m.dir * Math.max(0, extra) * .22}px`);
        shell.style.setProperty("--gb-outline", "polygon(" +
          shape.map(([a,b]) => `${a.toFixed(2)}px ${b.toFixed(2)}px`).join(",") + ")");
        shell.setAttribute("data-liquid", "true");
      } else shell?.removeAttribute("data-liquid");
      if (m.elapsed >= .29 && !m.speed && !m.stretch) stopHorizontal();
      else m.id = requestAnimationFrame(step);
    }
    m.id = requestAnimationFrame(step);
  }

  function applyBottomRestStyle({
    left,
    top,
    width,
    zIndex,
    opacity = 1,
    pointerEvents = "auto",
    withTransition = false,
  }) {
    if (!bottomBaseStyled) {
      bottomHost.style.cssText =
        "position:fixed;left:0;top:0;margin:0;box-sizing:border-box;transform-origin:50% 50%;will-change:transform,width;";
      bottomBaseStyled = true;
    }
    const shrinking = Boolean(lastStableRect && width < lastStableRect.width - 4);
    const oldCenter = lastStableRect && lastStableRect.left + lastStableRect.width / 2;
    const center = left + width / 2;
    if (lastStableRect && !shuttleState.active && !prefersReducedMotion() && toolbarLayout?.motion !== false &&
        Math.abs(lastStableRect.top - top) <= 1 && (horizontal || Math.abs(oldCenter - center) > 2)) {
      moveHorizontal(oldCenter, center);
    } else stopHorizontal();
    const nextTransition = withTransition && !horizontal && !prefersReducedMotion()
      ? shrinking
        ? "transform 320ms cubic-bezier(0.22,1,0.36,1), width 320ms cubic-bezier(0.22,1,0.36,1), opacity 180ms ease"
        : "transform 360ms cubic-bezier(0.32,1.24,0.62,1), width 360ms cubic-bezier(0.32,1.24,0.62,1), opacity 180ms ease"
      : "none";
    const nextTransform = `translate3d(${left}px,${top}px,0)`;
    const nextWidth = `${width}px`;
    const nextZ = String(zIndex);
    const nextOpacity = String(opacity);
    if (bottomHost.style.transition !== nextTransition) bottomHost.style.transition = nextTransition;
    if (bottomHost.style.transform !== nextTransform) bottomHost.style.transform = nextTransform;
    if (bottomHost.style.width !== nextWidth) bottomHost.style.width = nextWidth;
    if (bottomHost.style.zIndex !== nextZ) bottomHost.style.zIndex = nextZ;
    if (bottomHost.style.opacity !== nextOpacity) bottomHost.style.opacity = nextOpacity;
    if (bottomHost.style.pointerEvents !== pointerEvents) bottomHost.style.pointerEvents = pointerEvents;
  }

  function measureIslandWidth(maxWidth, forceCompact = false) {
    const bar = bottomRoot.querySelector(".gb-bar");
    const domCompact = bar?.getAttribute("data-island-compact") === "true";
    const isCompact = forceCompact || domCompact;
    const brandEl = bar?.querySelector(".gb-brand-pill");
    const extraEl = bar?.querySelector(".gb-island-extra");
    let natural = isCompact ? 142 : 344;
    if (brandEl && extraEl) {
      // 首页顶部灵动岛统一单结构：严格按品牌宽与右侧抽屉宽精准计算，紧凑态左右 14px+1px 完全对称
      const bw = brandEl.scrollWidth || brandEl.getBoundingClientRect().width;
      const ew = extraEl.scrollWidth || extraEl.getBoundingClientRect().width;
      if (bw > 20) {
        if (isCompact) {
          natural = Math.ceil(bw + 30);
        } else {
          natural = ew > 4 ? Math.ceil(bw + ew + 28) : Math.ceil(bw + 30);
        }
      }
    } else {
      const leftEl = bar?.querySelector(".gb-bar-left");
      const rightEl = bar?.querySelector(".gb-bar-right");
      if (leftEl) {
        const lw = leftEl.scrollWidth || leftEl.getBoundingClientRect().width;
        const rw = rightEl ? rightEl.scrollWidth || rightEl.getBoundingClientRect().width : 0;
        if (lw > 20) {
          natural = rw > 8 ? Math.ceil(lw + rw + 48) : Math.ceil(lw + 32);
        }
      }
    }
    const minW = isCompact ? Math.min(126, maxWidth) : Math.min(200, maxWidth);
    return Math.round(Math.min(Math.max(natural, minW), maxWidth));
  }

  function cancelShuttle() {
    stopHorizontal();
    if (shuttleState.rafId) {
      cancelAnimationFrame(shuttleState.rafId);
      shuttleState.rafId = 0;
    }
    shuttleState.active = false;
  }

  function snapshotBottomRect() {
    const r = bottomHost.getBoundingClientRect();
    if (r.width >= 120 && r.height >= 20 && r.bottom > -20 && r.top < window.innerHeight + 20) {
      return { left: r.left, top: r.top, width: r.width };
    }
    return lastStableRect ? { ...lastStableRect } : null;
  }

  function resolveLiveTarget(targetIsHome) {
    if (toolbarOnly && toolbarLayout) {
      const { cx, top, width, left, right, above } = toolbarLayout;
      const w = targetIsHome
        ? measureIslandWidth(width, !state.islandExpanded && !hasUrgentIslandActivityNow())
        : width;
      return { cx: Math.max(left + w/2, Math.min(cx, right - w/2)), top,
        width: w, pillSettled: true, aboveComposer: above };
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let found = cachedFound;
    const pillRectNow = found?.pill?.isConnected ? found.pill.getBoundingClientRect() : null;
    if (
      !found?.pill?.isConnected ||
      !isVisibleRect(pillRectNow, 120, 24) ||
      (!targetIsHome && pillRectNow.bottom < vh * 0.78)
    ) {
      const fresh = findComposerPill(document);
      if (fresh) {
        found = fresh;
        cachedFound = fresh;
      }
    }

    if (targetIsHome) {
      if (paddedContainer) restorePaddedContainer();
      let centerX = estimateMainCenterX(document, vw);
      let maxW = Math.min(680, vw - 28);
      if (found?.pill) {
        const pr = found.pill.getBoundingClientRect();
        if (isVisibleRect(pr, 120, 24)) {
          maxW = Math.round(Math.min(Math.max(pr.width, 300), vw - 24));
          const pLeft = Math.round(Math.max(12, Math.min(pr.left, vw - maxW - 12)));
          centerX = pLeft + maxW / 2;
        }
      }
      const wantCompact = !state.islandExpanded && !hasUrgentIslandActivityNow();
      const barWidth = measureIslandWidth(maxW, wantCompact);
      const barLeft = Math.round(Math.max(12, Math.min(centerX - barWidth / 2, vw - barWidth - 12)));
      return { cx: barLeft + barWidth / 2, top: 14, width: barWidth, pillSettled: true };
    }

    if (found?.pill) {
      const pill = found.pill;
      const pillRect = pill.getBoundingClientRect();
      if (isVisibleRect(pillRect, 120, 24)) {
        const dock = resolveChatDock(pill, pillRect);
        const pillWidth = Math.round(Math.min(Math.max(dock.rect.width, 300), vw - 24));
        const pillLeft = Math.round(Math.max(12, Math.min(dock.rect.left, vw - pillWidth - 12)));
        return {
          cx: pillLeft + pillWidth / 2,
          top: dock.top,
          width: pillWidth,
          pillSettled: dock.settled,
          aboveComposer: dock.lift > 0,
        };
      }
    }

    const centerX = estimateMainCenterX(document, vw);
    const barWidth = Math.round(Math.min(720, vw - 28));
    const barLeft = Math.round(Math.max(12, Math.min(centerX - barWidth / 2, vw - barWidth - 12)));
    return {
      cx: barLeft + barWidth / 2,
      top: Math.round(Math.max(60, vh - 44)),
      width: barWidth,
      pillSettled: false,
    };
  }

  function startIslandShuttle(targetIsHome) {
    stopHorizontal();
    const fromRect = shuttleState.active
      ? { left: shuttleState.cx - shuttleState.w / 2, top: shuttleState.y, width: shuttleState.w }
      : lastStableRect || snapshotBottomRect();

    const wasActive = shuttleState.active;
    if (shuttleState.rafId) {
      cancelAnimationFrame(shuttleState.rafId);
      shuttleState.rafId = 0;
    }
    if (!fromRect) {
      shuttleState.active = false;
      return;
    }

    clearTimeout(islandHoverTimer);
    if (targetIsHome) state.islandExpanded = false;

    const barEl = bottomRoot.querySelector(".gb-bar");
    if (barEl) {
      // 保留起始形态 1 帧避免闪跳，起飞后切为目标形态随飞行平滑变色
      barEl.setAttribute("data-island", String(!targetIsHome));
    }

    shuttleState.active = true;
    shuttleState.targetIsHome = targetIsHome;
    shuttleState.cx = fromRect.left + fromRect.width / 2;
    shuttleState.y = fromRect.top;
    shuttleState.w = fromRect.width;
    shuttleState.startY = fromRect.top;
    shuttleState.compactSwitched = false;
    if (!wasActive) {
      shuttleState.vcx = 0;
      shuttleState.vy = 0;
      shuttleState.vwVel = 0;
    }
    shuttleState.dirY = targetIsHome ? -1 : 1;
    shuttleState.passedTarget = false;
    shuttleState.lastTs = 0;
    shuttleState.elapsedMs = 0;
    // 新会话 -> 旧会话跨过 1 帧让已缓存旧会话先完成大批量排版，保证飞行全程可见且不被主线程尖峰吞掉
    shuttleState.holdFrames = wasActive ? 0 : 1;

    // 切为逐帧实时弹簧控制（关闭 CSS transition 避免打架），飞行全程维持最顶层绝不被任何页面图层遮挡
    bottomBaseStyled = false;
    const startLeft = Math.round(shuttleState.cx - shuttleState.w / 2);
    const startTop = Math.round(shuttleState.y);
    const startWidth = Math.round(shuttleState.w);
    bottomHost.style.cssText =
      `position:fixed;left:0;top:0;margin:0;box-sizing:border-box;opacity:1;` +
      `transform-origin:50% 50%;will-change:transform,width;transition:none;z-index:${SHUTTLE_Z};`;
    bottomHost.style.width = `${startWidth}px`;
    bottomHost.style.transform = `translate3d(${startLeft}px,${startTop}px,0)`;

    // 去程保持畅快的展开过冲弹性；返程使用略高阻尼平滑收束，避免宽度收窄撞死限幅截平
    const step = (ts) => {
      shuttleState.rafId = 0;
      if (!shuttleState.active) return;

      if (shuttleState.holdFrames > 0) {
        shuttleState.holdFrames -= 1;
        shuttleState.lastTs = ts;
        shuttleState.rafId = requestAnimationFrame(step);
        return;
      }

      const target = resolveLiveTarget(shuttleState.targetIsHome);
      const curBar = bottomRoot.querySelector(".gb-bar");
      if (!shuttleState.targetIsHome) {
        if (curBar && curBar.getAttribute("data-island") !== "false") {
          renderBottom(true);
        }
      } else {
        // 返程前半程先切深色灵动岛材质并柔和淡出右侧按钮；飞过中段宽度缩窄时再切为对称紧凑小药丸
        if (curBar && curBar.getAttribute("data-island") !== "true") {
          renderBottom(true);
        } else if (!shuttleState.compactSwitched) {
          const spanY = Math.max(1, Math.abs(shuttleState.startY - target.top));
          const progY = Math.max(0, Math.min(1, Math.abs(shuttleState.startY - shuttleState.y) / spanY));
          if (progY >= 0.56 || shuttleState.w <= Math.max(target.width + 130, 270) || shuttleState.elapsedMs >= 160) {
            shuttleState.compactSwitched = true;
            curBar?.removeAttribute("data-shuttle-returning");
            if (!applyIslandCompactInPlace(true)) {
              renderBottom(true);
            }
          }
        }
      }

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const rawDt = shuttleState.lastTs ? (ts - shuttleState.lastTs) / 1000 : 1 / 60;
      shuttleState.lastTs = ts;
      // dt 限幅 <= 25ms：即使遇到已缓存会话 300ms 排版卡顿也不会跳过动画，且 60Hz/144Hz 手感完全一致
      const dt = Math.max(0.002, Math.min(0.025, rawDt));
      shuttleState.elapsedMs += dt * 1000;

      const minSafeW = shuttleState.targetIsHome
        ? Math.max(118, Math.min(fromRect.width, target.width) - 10)
        : Math.max(124, Math.min(fromRect.width, target.width) - 4);

      const home = shuttleState.targetIsHome;
      [shuttleState.y, shuttleState.vy] = flightAxis(shuttleState.y, shuttleState.vy, target.top, dt, home);
      [shuttleState.cx, shuttleState.vcx] = flightAxis(shuttleState.cx, shuttleState.vcx, target.cx, dt, home);
      [shuttleState.w, shuttleState.vwVel] = flightAxis(shuttleState.w, shuttleState.vwVel, target.width, dt, home, true);

      if (shuttleState.dirY > 0) {
        const capY = target.aboveComposer ? target.top : Math.min(vh - 34, target.top + 11);
        if (shuttleState.y > capY) {
          shuttleState.y = capY;
          if (shuttleState.vy > 0) shuttleState.vy *= -0.05;
        }
        if (shuttleState.y >= target.top) shuttleState.passedTarget = true;
      } else {
        const capY = Math.max(4, target.top - 10);
        if (shuttleState.y < capY) {
          shuttleState.y = capY;
          if (shuttleState.vy < 0) shuttleState.vy *= -0.05;
        }
        if (shuttleState.y <= target.top) shuttleState.passedTarget = true;
      }

      const renderW = Math.max(minSafeW, Math.min(vw - 16, shuttleState.w));
      const renderX = Math.max(8, Math.min(vw - renderW - 8, shuttleState.cx - renderW / 2));
      const renderY = Math.max(4, Math.min(vh - 34, shuttleState.y));

      // 苹果灵动岛果冻形变：高速飞行纵向拉伸 + 撞停过冲横向轻压 + 回正
      const [sx, sy] = flightScale(shuttleState.vy, shuttleState.passedTarget
        ? (shuttleState.y - target.top) * shuttleState.dirY : 0);

      bottomHost.style.width = `${renderW.toFixed(1)}px`;
      bottomHost.style.transform = `translate3d(${renderX.toFixed(1)}px,${renderY.toFixed(1)}px,0) scale(${sx.toFixed(4)},${sy.toFixed(4)})`;

      const settled =
        target.pillSettled &&
        Math.abs(target.top - shuttleState.y) < 0.4 &&
        Math.abs(target.cx - shuttleState.cx) < 0.5 &&
        Math.abs(target.width - shuttleState.w) < 0.6 &&
        Math.abs(shuttleState.vy) < 4.5 &&
        Math.abs(shuttleState.vcx) < 4.5 &&
        Math.abs(shuttleState.vwVel) < 4.5;

      if (settled || shuttleState.elapsedMs > 1500) {
        shuttleState.active = false;
        shuttleState.compactSwitched = true;
        renderBottom(true);
        const finalTarget = resolveLiveTarget(shuttleState.targetIsHome);
        const finalLeft = Math.round(
          Math.max(12, Math.min(finalTarget.cx - finalTarget.width / 2, vw - finalTarget.width - 12))
        );
        lastStableRect = { left: finalLeft, top: finalTarget.top, width: finalTarget.width };
        persistDockState(lastStableRect, shuttleState.targetIsHome, true);
        // 落地后立刻降回安全层级（仍低于原生 @/+ 弹窗层）并锁定精确位置
        syncAnchors(false);
        return;
      }

      shuttleState.rafId = requestAnimationFrame(step);
    };

    shuttleState.rafId = requestAnimationFrame(step);
  }

  // Only the current capsule accepts pointer input. The native host gets
  // geometry, never animation frames or a copy of the rendered pixels.
  function trackToolbarBounds() {
    if (!transport.reportBounds || boundsFrame || !toolbarLayout) return;
    let last = -Infinity;
    const sample = ts => {
      boundsFrame = 0;
      if (destroyed || !toolbarLayout || toolbarFlight) return;
      const moving = shuttleState.active || horizontal || bottomHost.getAnimations?.().length;
      if (!moving || ts - last >= 32) {
        last = ts;
        const rect = bottomRoot.querySelector(".gb-bar")?.getBoundingClientRect();
        const dot = bottomRoot.querySelector(".gb-dot")?.getBoundingClientRect();
        if (rect && rect.width > 0) {
          const values = [rect.left, rect.top, rect.width, rect.height,
            dot?.width ? dot.left + dot.width / 2 : rect.left + rect.width / 2].map(Math.round);
          const key = [toolbarLayout.id, ...values].join(",");
          if (lastBounds !== key) {
            lastBounds = key;
            transport.reportBounds(toolbarLayout.id, ...values);
          }
        }
      }
      if (moving) boundsFrame = requestAnimationFrame(sample);
    };
    boundsFrame = requestAnimationFrame(sample);
  }

  function setToolbarLayout(layout) {
    if (!toolbarOnly || destroyed) return;
    toolbarFlight?.cancel();
    toolbarFlight = null;
    if (layout?.depart) {
      cancelShuttle();
      const r = bottomHost.getBoundingClientRect();
      const left = r.left + layout.offsetX, top = r.top + layout.offsetY;
      const dx = layout.x - left - r.width / 2;
      const dy = layout.y - top - r.height / 2;
      toolbarFlight = bottomHost.animate([0, .25, .5, .75, 1].map(t => {
        const p = t*t*(3-2*t), bend = .34*p*(1-p);
        return { transform: `translate3d(${left + dx*(p+bend)}px,${top + dy*(p-bend)}px,0) scale(${1-p-bend},${1-p+bend})` };
      }), { duration: 400, fill: "forwards" });
      return;
    }
    const previous = toolbarLayout;
    toolbarLayout = layout;
    if (!layout || layout.reset) {
      cancelShuttle();
      lastStableRect = null;
      lastBounds = "";
      state.islandExpanded = islandHovered = false;
      clearTimeout(islandHoverTimer);
      if (!layout) {
        bottomHost.style.visibility = "hidden";
        return;
      }
    }
    lastIsHomeMode = layout.home;
    if (lastStableRect && previous?.home !== layout.home && layout.motion && !prefersReducedMotion()) {
      startIslandShuttle(layout.home);
    } else if (!shuttleState.active) {
      if (!lastStableRect || previous?.home !== layout.home) renderBottom(true);
      syncAnchors(false);
    }
    trackToolbarBounds();
  }

  function syncAnchors(forceRescan = false) {
    if (desktop) {
      // Keep the two native WebViews mutually exclusive.
      if (toolbarOnly) {
        if (!bottomHost.parentElement) document.body.append(bottomHost);
        if (!toolbarLayout || shuttleState.active || toolbarFlight) return;
        const target = resolveLiveTarget(toolbarLayout.home);
        const left = Math.round(target.cx - target.width / 2);
        const { top, width } = target;
        applyBottomRestStyle({ left, top, width, zIndex: SHUTTLE_Z,
          withTransition: Boolean(lastStableRect && toolbarLayout.motion && toolbarLayout.home && lastStableRect.top === top) });
        bottomHost.style.visibility = "visible";
        lastStableRect = { left, top, width };
        trackToolbarBounds();
        return;
      }
      if (!topHost.parentElement) document.body.append(topHost);
      // The native host sizes its viewport from this element. Avoid a resize feedback loop.
      topRoot.style.setProperty("--gb-top-max-h", "584px");
      return;
    }
    const now = performance.now();
    const curPath = location.pathname || "/";
    const pathChanged = curPath !== lastPathname;
    if (pathChanged) {
      homeDraftKey = null;
      const standalone = isHomeUrlPath(curPath) || isAgentUrlPath(curPath);
      if (standalone) pendingHomeTicket = null;
      const prevPath = lastPathname;
      lastPathname = curPath;
      forceRescan = true;
      // 上一个会话的光晕不能在新会话里继续渐隐。
      state.glowActiveSince = 0;
      state.lastGlowMeta = null;
      state.glowFade = null;
      clearTimeout(glowFadeTimer);
      glowFadeTimer = null;
      state.domMcpCalling = false;
      ensureRunningPoll();
      // 首页激活工具后发出首条消息跳进具体对话时，自动将该会话记为已激活
      if (
        isHomeUrlPath(prevPath) &&
        !standalone &&
        state.pendingHomeActivatedAt > 0 &&
        Date.now() - state.pendingHomeActivatedAt < 10 * 60 * 1000
      ) {
        markChatPathActivated(curPath);
        state.pendingHomeActivatedAt = 0;
      } else if (standalone) {
        state.pendingHomeActivatedAt = 0;
      }
      syncPolicySelection(true);
      refreshAll(false, true);
      syncConnectorActiveState(false);
      renderBottom(true);
      if (state.drawerTab) renderTop();
      refreshAll(false, true);
    }

    // 低频同步主题与弹窗层 z-index（至多 1.5 秒查一次，绝不在 rAF 中反复调 getComputedStyle）
    if (forceRescan || now - lastMetaScanAt > 1500) {
      bindSentHomeTicket(curPath);
      lastMetaScanAt = now;
      if (transport.mode === "extension") {
        const detected = detectPageTheme(document);
        if (detected && detected !== state.theme) {
          setTheme(detected);
        }
      }
      cachedBaseZ = computeSafeZIndex(document);
    }

    // 优先复用已缓存的输入胶囊节点；路由切换或节点卸载时立刻重扫
    const pillStale = !cachedFound?.pill || !cachedFound.pill.isConnected;
    const needDomScan = pathChanged || pillStale || (forceRescan && now - lastDomScanAt > 350);
    if (needDomScan) {
      lastDomScanAt = now;
      cachedFound = findComposerPill(document);
    }
    let found = cachedFound;

    // 1) 本地预览页：保持原有流内插入
    if (found?.explicit && found.pill.parentElement) {
      cancelShuttle();
      restorePaddedContainer();
      chatBarLift = 0;
      restoreChatClearance();
      bottomBaseStyled = false;
      const composer = found.pill;
      if (topHost.parentElement !== composer.parentElement || topHost.nextSibling !== composer) {
        topHost.style.cssText = "width:100%;margin:0 auto 10px;position:relative;z-index:20;";
        composer.parentElement.insertBefore(topHost, composer);
      }
      if (bottomHost.parentElement !== composer.parentElement || composer.nextSibling !== bottomHost) {
        bottomHost.style.cssText = "width:100%;margin:8px auto 0;position:relative;z-index:20;";
        composer.parentElement.insertBefore(bottomHost, composer.nextSibling);
      }
      topRoot.style.removeProperty("--gb-top-max-h");
      if (needDomScan || !cachedModes?.container?.isConnected) {
        cachedModes = findModesInfo(document, null);
      }
      return;
    }

    // 2) 真实 Gemini 网页：挂载到 document.body，静止时严控 z-index 低于原生弹窗，穿梭时临时置顶并用弹性弹簧飞行
    if (topHost.parentElement !== document.body) document.body.append(topHost);
    if (bottomHost.parentElement !== document.body) document.body.append(bottomHost);
    const baseZ = cachedBaseZ;
    const topZ = baseZ + 4;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // 若旧输入胶囊短暂隐藏或已卸载，立刻重扫；若暂无可见胶囊，不提前 return，直接落入无 pill 分支避免漏掉返程路由翻转
    let pillRect = null;
    if (found?.pill) {
      pillRect = found.pill.getBoundingClientRect();
      if (!isVisibleRect(pillRect, 120, 24)) {
        const fresh = findComposerPill(document);
        if (fresh?.pill && fresh.pill !== found.pill) {
          cachedFound = fresh;
          found = fresh;
          pillRect = fresh.pill.getBoundingClientRect();
        } else if (!fresh?.pill) {
          cachedFound = null;
          found = null;
          pillRect = null;
        } else {
          return;
        }
      }
    }

    if (found?.pill && pillRect) {
      const pill = found.pill;
      if (pillResizeObserver && observedPill !== pill) {
        if (observedPill) pillResizeObserver.unobserve(observedPill);
        pillResizeObserver.observe(pill);
        observedPill = pill;
      }

      const modeRefNode = cachedModes?.refBtn || cachedModes?.container;
      const modesInvalid =
        cachedModes &&
        (!cachedModes.container?.isConnected ||
          (cachedModes.refBtn && !cachedModes.refBtn.isConnected) ||
          !isVisibleRect(modeRefNode.getBoundingClientRect(), 20, 16));
      const homePathNow = isHomeUrlPath(curPath);
      const needModesRescan =
        needDomScan || modesInvalid || (homePathNow && !cachedModes && now - lastModesScanAt > 90);
      if (needModesRescan) {
        lastModesScanAt = now;
        cachedModes = findModesInfo(document, pillRect);
        cachedHeadingEl = cachedModes ? findHomeHeadingEl(document, pillRect) : null;
      }
      const modes = cachedModes;
      const isHomeMode = isHomePage(document, modes);
      const modeFlipped = hasInitialAnchor && isHomeMode !== lastIsHomeMode;
      lastIsHomeMode = isHomeMode;

      const wasAbove = chatBarLift > 0;
      const dock = isHomeMode ? null : resolveChatDock(pill, pillRect);
      chatBarLift = dock?.lift || 0;
      if (dock) {
        pillRect = dock.rect;
      } else if (paddedContainer) {
        restorePaddedContainer();
        pillRect = pill.getBoundingClientRect();
      }

      const pillWidth = Math.round(Math.min(Math.max(pillRect.width, 300), vw - 24));
      const pillLeft = Math.round(Math.max(12, Math.min(pillRect.left, vw - pillWidth - 12)));
      const centerX = pillLeft + pillWidth / 2;

      let barWidth;
      let barLeft;
      let bottomTop;
      let nextTopCss;
      let maxDrawerH;

      if (isHomeMode) {
        // 首页灵动岛态：紧凑胶囊停泊在主内容区顶部正中（top: 14px），抽屉紧贴灵动岛正下方展开
        const drawerTop = 60;
        const drawerWidth = Math.round(Math.min(Math.max(pillWidth, 520), vw - 28));
        const drawerLeft = Math.round(Math.max(12, Math.min(centerX - drawerWidth / 2, vw - drawerWidth - 12)));
        maxDrawerH = Math.max(200, Math.min(480, Math.floor(vh - drawerTop - 22)));
        nextTopCss =
          `position:fixed;left:${drawerLeft}px;top:${drawerTop}px;width:${drawerWidth}px;` +
          `z-index:${topZ};margin:0;box-sizing:border-box;pointer-events:none;`;
      } else {
        // 上移的工具栏也占用聊天区，审批卡和抽屉必须随之上移。
        const topBottom = chatBarLift > 0
          ? vh - dock.top + 10
          : Math.round(Math.min(Math.max(58, vh - pillRect.top + 10), Math.max(58, vh - 190)));
        maxDrawerH = Math.max(160, Math.min(480, Math.floor(vh - topBottom - 16)));
        nextTopCss =
          `position:fixed;left:${pillLeft}px;bottom:${topBottom}px;width:${pillWidth}px;` +
          `z-index:${topZ};margin:0;box-sizing:border-box;pointer-events:none;`;
      }

      if (topHost.style.cssText !== nextTopCss) topHost.style.cssText = nextTopCss;
      if (topRoot.style.getPropertyValue("--gb-top-max-h") !== `${maxDrawerH}px`) {
        topRoot.style.setProperty("--gb-top-max-h", `${maxDrawerH}px`);
      }

      // 跨文档跳转/整页重载接力：若刚从另一形态跳转回来，首次挂载即续播平滑穿梭动画
      if (!handoffChecked && !hasInitialAnchor) {
        handoffChecked = true;
        const handoff = consumeDockHandoff(isHomeMode);
        if (handoff) {
          lastStableRect = { left: handoff.left, top: handoff.top, width: handoff.width };
          hasInitialAnchor = true;
          startIslandShuttle(isHomeMode);
          syncChatBottomClearance();
          return;
        }
      }

      if (modeFlipped) {
        startIslandShuttle(isHomeMode);
      } else if (!shuttleState.active) {
        const barEl = bottomRoot.querySelector(".gb-bar");
        if (barEl && barEl.getAttribute("data-island") !== String(isHomeMode)) {
          renderBottom(true);
        }
        if (isHomeMode) {
          barWidth = measureIslandWidth(pillWidth);
          barLeft = Math.round(Math.max(12, Math.min(centerX - barWidth / 2, vw - barWidth - 12)));
          bottomTop = 14;
        } else {
          barWidth = pillWidth;
          barLeft = pillLeft;
          bottomTop = dock.top;
        }
        applyBottomRestStyle({
          left: barLeft,
          top: bottomTop,
          width: barWidth,
          zIndex: baseZ,
          opacity: 1,
          pointerEvents: "auto",
          // 输入框变高或切换停泊侧时立即避让，不让过渡动画划过输入区。
          withTransition: hasInitialAnchor && !wasAbove && !chatBarLift,
        });
        lastStableRect = { left: barLeft, top: bottomTop, width: barWidth };
        persistDockState(lastStableRect, isHomeMode);
      }

      if (!hasInitialAnchor) {
        requestAnimationFrame(() => {
          hasInitialAnchor = true;
        });
      }
      syncChatBottomClearance();
    } else {
      chatBarLift = 0;
      restorePaddedContainer();
      restoreChatClearance();
      const homeUrl = isHomePage(document, null);
      const modeFlipped = hasInitialAnchor && homeUrl !== lastIsHomeMode;
      lastIsHomeMode = homeUrl;
      const centerX = estimateMainCenterX(document, vw);

      if (homeUrl) {
        const drawerWidth = Math.round(Math.min(680, vw - 28));
        const drawerLeft = Math.round(Math.max(12, Math.min(centerX - drawerWidth / 2, vw - drawerWidth - 12)));
        topHost.style.cssText =
          `position:fixed;left:${drawerLeft}px;top:60px;width:${drawerWidth}px;z-index:${topZ};pointer-events:none;`;
        topRoot.style.setProperty("--gb-top-max-h", `${Math.max(200, Math.min(480, vh - 82))}px`);
      } else {
        const barWidth = Math.round(Math.min(720, vw - 28));
        const barLeft = Math.round(Math.max(12, Math.min(centerX - barWidth / 2, vw - barWidth - 12)));
        topHost.style.cssText =
          `position:fixed;left:${barLeft}px;bottom:58px;width:${barWidth}px;z-index:${topZ};pointer-events:none;`;
        topRoot.style.setProperty("--gb-top-max-h", "468px");
      }

      if (!handoffChecked && !hasInitialAnchor && homeUrl) {
        handoffChecked = true;
        const handoff = consumeDockHandoff(true);
        if (handoff) {
          lastStableRect = { left: handoff.left, top: handoff.top, width: handoff.width };
          hasInitialAnchor = true;
          startIslandShuttle(true);
          return;
        }
      }

      if (modeFlipped) {
        startIslandShuttle(homeUrl);
      } else if (!shuttleState.active) {
        const barEl = bottomRoot.querySelector(".gb-bar");
        if (barEl && barEl.getAttribute("data-island") !== String(homeUrl)) {
          renderBottom(true);
        }
        if (homeUrl) {
          // 首页刚刷新且输入胶囊尚未挂载时：直接一步就位顶部灵动岛，彻底消除闪底再跳上
          const barWidth = measureIslandWidth(Math.min(680, vw - 28));
          const barLeft = Math.round(Math.max(12, Math.min(centerX - barWidth / 2, vw - barWidth - 12)));
          applyBottomRestStyle({
            left: barLeft,
            top: 14,
            width: barWidth,
            zIndex: baseZ,
            opacity: 1,
            pointerEvents: "auto",
            withTransition: hasInitialAnchor,
          });
          lastStableRect = { left: barLeft, top: 14, width: barWidth };
          persistDockState(lastStableRect, true);
          if (!hasInitialAnchor) {
            requestAnimationFrame(() => {
              hasInitialAnchor = true;
            });
          }
        } else {
          // 旧对话页刷新初始几十毫秒：先隐身等输入框落位，避免首帧底部乱闪
          const barWidth = Math.round(Math.min(720, vw - 28));
          const barLeft = Math.round(Math.max(12, Math.min(centerX - barWidth / 2, vw - barWidth - 12)));
          const bottomTop = Math.round(Math.max(60, vh - 46));
          applyBottomRestStyle({
            left: barLeft,
            top: bottomTop,
            width: barWidth,
            zIndex: baseZ,
            opacity: hasInitialAnchor ? 1 : 0,
            pointerEvents: hasInitialAnchor ? "auto" : "none",
            withTransition: hasInitialAnchor,
          });
          if (hasInitialAnchor) {
            lastStableRect = { left: barLeft, top: bottomTop, width: barWidth };
            persistDockState(lastStableRect, false);
          }
        }
      }
    }
  }

  function scheduleTrack(durationMs = 320, rescanFirst = false) {
    if (destroyed || document.hidden) return;
    if (rescanFirst) syncAnchors(true);
    const endAt = performance.now() + durationMs;
    if (endAt > trackUntil) trackUntil = endAt;
    if (trackRaf) return;
    const tick = () => {
      if (destroyed || document.hidden) {
        trackRaf = 0;
        return;
      }
      syncAnchors(false);
      if (performance.now() < trackUntil) {
        trackRaf = requestAnimationFrame(tick);
      } else {
        trackRaf = 0;
      }
    };
    trackRaf = requestAnimationFrame(tick);
  }

  function syncPolicySelection(forceReset = false) {
    const dash = state.dashboard;
    if (!dash) return;
    if (dash.connections.length === 0) {
      state.selectedConnectionId = dash.enforcement === "active" ? "" : "preview";
    } else if (!dash.connections.some((c) => c.id === state.selectedConnectionId)) {
      state.selectedConnectionId = dash.connections.find((c) => c.id === state.preferredConnectionId)?.id
        ?? dash.connections[0].id;
    }
    if (dash.projects.length === 0) {
      state.selectedProjectId = "";
      state.lastSyncedSessionKey = "";
      state.lastSyncedSessionProject = null;
      state.policyDraft = null;
      state.policyBaseline = null;
      state.policyRevision = 0;
      state.policyDirty = false;
      return;
    }
    const curPath = currentChatPath();
    const curSess = currentChatSession(dash);
    const sessionKey = `${state.selectedConnectionId}\0${curPath}`;
    const serverSessionProject =
      curSess?.project && dash.projects.some((p) => p.id === curSess.project)
        ? curSess.project
        : null;
    const sessionChanged = sessionKey !== state.lastSyncedSessionKey;
    const serverBindingChanged = Boolean(curSess) && serverSessionProject !== state.lastSyncedSessionProject;
    const pending = state.pendingSessionProject;
    if (pending && (pending.path !== curPath || pending.cid !== state.selectedConnectionId)) {
      const keepPendingFromHome =
        pending.cid === state.selectedConnectionId &&
        isHomeUrlPath(pending.path) &&
        !isHomeUrlPath(curPath) &&
        Boolean(pendingHomeTicket) &&
        pendingHomeTicket.cid === state.selectedConnectionId;
      state.pendingSessionProject = keepPendingFromHome ? { ...pending, path: curPath } : null;
    }
    if (sessionChanged || serverBindingChanged) {
      state.lastSyncedSessionKey = sessionKey;
      state.lastSyncedSessionProject = serverSessionProject;
      if (state.pendingSessionProject?.project === serverSessionProject) {
        state.pendingSessionProject = null;
      }
      const validPendingProj =
        state.pendingSessionProject?.project &&
        dash.projects.some((p) => p.id === state.pendingSessionProject.project)
          ? state.pendingSessionProject.project
          : null;
      state.selectedProjectId =
        validPendingProj ||
        serverSessionProject ||
        (dash.projects.find((p) => p.isDefault) ?? dash.projects[0]).id;
      forceReset = true;
    }
    if (!dash.projects.some((p) => p.id === state.selectedProjectId)) {
      const def = dash.projects.find((p) => p.isDefault) ?? dash.projects[0];
      state.selectedProjectId = def.id;
    }
    const project = dash.projects.find((p) => p.id === state.selectedProjectId);
    const installedPlugins = Array.isArray(dash.plugins) ? dash.plugins : [];
    const matched = dash.policies.find(
      (entry) =>
        entry.projectId === state.selectedProjectId &&
        entry.policy?.connectionId === state.selectedConnectionId
    );
    const withCommand = supportsCommandPolicy(dash, matched?.policy);
    const serverPolicy = normalizePolicy(
      matched?.policy,
      state.selectedConnectionId,
      project,
      installedPlugins,
      withCommand
    );
    const serverRevision = matched?.revision ?? 0;
    if (forceReset || !state.policyDirty || !state.policyDraft) {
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

  function activeApprovals() {
    return state.approvals.filter((a) => a.status === "pending" || (!transport.reviewOnly && a.status === "running"));
  }

  async function submitDecision(item, decision) {
    if (!item || state.decidingIds.has(item.id)) return;
    state.allowMenuItemId = null;
    state.decidingIds.add(item.id);
    renderTop();
    try {
      const updated = await transport.decideApproval(item.id, decision);
      if (destroyed) return;
      if (!transport.reviewOnly) state.lastDecisionId = item.id;
      const idx = state.approvals.findIndex((x) => x.id === item.id);
      // Keep the selected request until the authoritative queue refresh completes.
      if (!transport.reviewOnly && idx >= 0 && updated) state.approvals[idx] = updated;

      await refreshAll(decision === "allow_all" || decision === "allow_similar", true);
      ensureRunningPoll();
    } catch (error) {
      if (error?.code === "already_decided" || error?.code === "revision_conflict") {
        showToast(error?.message || tr("overlay.errStateUpdated"), "error");
        await refreshAll(false, true);
      } else {
        showToast(error?.message || tr("overlay.errOpFailed"), "error");
      }
    } finally {
      state.decidingIds.delete(item.id);
      renderAll();
    }
  }

  async function submitStopCall(callId) {
    if (!callId || state.stoppingCallIds.has(callId) || typeof transport.stopCall !== "function") return;
    state.stoppingCallIds.add(callId);
    renderAll();
    try {
      await transport.stopCall(callId);
      showToast(tr("overlay.toastCmdStopped"));
      await refreshAll(false, true);
    } catch (error) {
      if (error?.code === "not_found" || error?.code === "already_finished") {
        await refreshAll(false, true);
      } else {
        showToast(error?.message || tr("overlay.errStopCmdFailed"), "error");
      }
    } finally {
      state.stoppingCallIds.delete(callId);
      renderAll();
    }
  }

  async function submitEnqueueNote(overrideText = null) {
    const isQuick = typeof overrideText === "string";
    const text = (isQuick ? overrideText : state.noteDraft ?? "").trim();
    if (!text || state.noteSubmitting || typeof transport.enqueueNote !== "function") return false;
    state.noteSubmitting = true;
    renderTop();
    try {
      const curPath = currentChatPath();
      const curSess = currentChatSession(state.dashboard);
      const useSessionScope = Boolean(!isHomeUrlPath(curPath) && curSess && state.noteScope !== "global");
      const targetCid = useSessionScope
        ? curSess.cid || state.selectedConnectionId || state.dashboard?.connections?.[0]?.id || "*"
        : state.noteCid || "*";
      const opts = useSessionScope ? { sessionPath: curPath, scope: "session" } : { scope: "global" };
      await transport.enqueueNote(text, "note", targetCid, opts);
      if (!isQuick) state.noteDraft = "";
      showToast(
        useSessionScope
          ? tr("overlay.toastNoteSessionQueued")
          : tr("overlay.toastNoteGlobalQueued"),
        "ok"
      );
      await refreshAll(false, true);
      return true;
    } catch (error) {
      showToast(error?.message || tr("overlay.errSendNoteFailed"), "error");
      return false;
    } finally {
      state.noteSubmitting = false;
      renderAll();
    }
  }

  async function submitCancelNote(noteId) {
    if (!noteId || state.cancellingNoteIds.has(noteId) || typeof transport.cancelNote !== "function") return;
    state.cancellingNoteIds.add(noteId);
    renderTop();
    try {
      const res = await transport.cancelNote(noteId);
      showToast(res?.note ? tr("overlay.toastNoteCancelled") : tr("overlay.toastNoteAlreadyDone"));
      await refreshAll(false, true);
    } catch (error) {
      showToast(error?.message || tr("overlay.errCancelNoteFailed"), "error");
    } finally {
      state.cancellingNoteIds.delete(noteId);
      renderAll();
    }
  }

  function currentChatPath(dash = state.dashboard) {
    return desktop ? dash?.desktopChatPath || "/" : location.pathname || "/";
  }

  function currentChatSession(dash = state.dashboard) {
    const cid = state.selectedConnectionId || dash?.connections?.[0]?.id || "";
    const curPath = currentChatPath();
    if (!cid || isHomeUrlPath(curPath)) return null;
    const list = Array.isArray(dash?.chatSessions) ? dash.chatSessions : [];
    const session = list.find((s) => s.cid === cid && s.path === curPath);
    // 不同连接的私人助理都使用同一个路由，不能只凭路径套用另一连接的项目或模式。
    if (desktop || session || isAgentUrlPath(curPath)) return session || null;
    return list.find((s) => s.path === curPath) || null;
  }

  async function submitSessionMode(mode) {
    const dash = state.dashboard;
    const cid = state.selectedConnectionId || dash?.connections?.[0]?.id || "";
    const curPath = currentChatPath();
    if (!cid || isHomeUrlPath(curPath) || state.sessionModeSaving || typeof transport.setSessionMode !== "function") {
      return;
    }
    const curSess = currentChatSession(dash);
    const sessCid = curSess?.cid || cid;
    state.sessionModeSaving = true;
    renderTop();
    try {
      await transport.setSessionMode(sessCid, curPath, mode);
      const modeOpt = SESSION_MODE_OPTIONS.find((o) => o.value === mode);
      const label = modeOpt ? tr(modeOpt.labelKey) : mode;
      showToast(tr("overlay.toastSessionModeSet", { label }), "ok");
      await refreshAll(false, true);
    } catch (error) {
      showToast(error?.message || tr("overlay.errSessionModeFailed"), "error");
    } finally {
      state.sessionModeSaving = false;
      renderAll();
    }
  }

  function canBindSessionProject() {
    return Boolean((!desktop || currentChatSession()) && state.selectedConnectionId && state.dashboard?.capabilities?.sessionProjects &&
      typeof transport.setSessionProject === "function");
  }

  function rememberSessionProject(updated) {
    state.sessionProjectWriteVersion++;
    if (!updated || !state.dashboard || typeof updated.path !== "string" || updated.path.startsWith("draft:")) return;
    const sessions = state.dashboard.chatSessions ?? [];
    state.dashboard.chatSessions = [
      ...sessions.filter((s) => s.cid !== updated.cid || s.path !== updated.path), updated,
    ];
  }

  async function submitSessionProject(projectId) {
    if (state.sessionProjectSaving) return;
    const dash = state.dashboard;
    const cid = state.selectedConnectionId;
    const curPath = currentChatPath();
    const targetProject = projectId || null;
    const fallbackDefaultId = () =>
      (dash?.projects?.find((p) => p.isDefault) ?? dash?.projects?.[0])?.id || "";
    const home = isHomeUrlPath(curPath);
    const draftPath = home && pendingHomeTicket?.cid === cid ? homeDraftKey : null;
    const curSess = currentChatSession(dash);
    const canBind = canBindSessionProject();
    if (!canBind || (!curSess && !draftPath)) {
      if (canBind) {
        state.pendingSessionProject = targetProject
          ? { cid, path: curPath, project: targetProject }
          : null;
      }
      const nextProj = targetProject || fallbackDefaultId();
      if (nextProj) state.selectedProjectId = nextProj;
      syncPolicySelection(true);
      renderAll();
      return;
    }
    if (curSess && (curSess.project || null) === targetProject) {
      state.pendingSessionProject = null;
      const nextProj = targetProject || fallbackDefaultId();
      if (nextProj) state.selectedProjectId = nextProj;
      syncPolicySelection(true);
      renderAll();
      return;
    }
    const sessCid = curSess?.cid || cid;
    state.sessionProjectSaving = true;
    renderAll();
    try {
      const updated = await transport.setSessionProject(sessCid, draftPath || curPath, targetProject);
      rememberSessionProject(updated);
      if (!destroyed && currentChatPath() === curPath && state.selectedConnectionId === cid) {
        if (draftPath) {
          state.pendingSessionProject = targetProject
            ? { cid, path: curPath, project: targetProject }
            : null;
        } else {
          state.pendingSessionProject = null;
          if (!updated && curSess) {
            curSess.project = targetProject;
          }
        }
        const nextProj = targetProject || fallbackDefaultId();
        if (nextProj) state.selectedProjectId = nextProj;
        syncPolicySelection(true);
        showToast(
          targetProject
            ? tr("overlay.toastSessionProjectSet", { name: targetProject })
            : tr("overlay.toastSessionProjectUnbound"),
          "ok"
        );
      }
    } catch (error) {
      if (!destroyed) showToast(error?.message || tr("overlay.errSessionProjectFailed"), "error");
    } finally {
      state.sessionProjectSaving = false;
      if (!destroyed) {
        renderAll();
        refreshAll(false, true);
      }
    }
  }

  async function savePolicyObject(policyObj, successLabel) {
    if (!policyObj || !state.selectedProjectId) return false;
    state.policySaveState = "saving";
    state.policySaveMessage = "";
    state.policySaveCode = null;
    renderAll();
    try {
      const saved = await transport.saveProjectPolicy(
        state.selectedProjectId,
        policyObj,
        state.policyRevision
      );
      state.policyRevision = saved?.revision ?? state.policyRevision + 1;
      state.policyBaseline = JSON.stringify(saved?.policy ?? policyObj);
      state.policyDraft = JSON.parse(state.policyBaseline);
      state.policyDirty = false;
      state.policySaveState = "saved";
      await refreshAll(true, true);
      state.policySaveState = "saved";
      return true;
    } catch (error) {
      state.policySaveState = "error";
      state.policySaveCode = error?.code ?? null;
      state.policySaveMessage =
        error?.code === "revision_conflict"
          ? tr("overlay.errPolicyConflict")
          : tr("overlay.errSaveFailed", { msg: error?.message || tr("overlay.errUnknown") });
      showToast(state.policySaveMessage, "error");
      return false;
    } finally {
      renderAll();
    }
  }

  async function applyApproveMode() {
    const dash = state.dashboard;
    if (!dash || !state.selectedProjectId) return;
    const project = dash.projects.find((p) => p.id === state.selectedProjectId);
    const installedPlugins = Array.isArray(dash.plugins) ? dash.plugins : [];
    const withCommand = supportsCommandPolicy(dash, state.policyDraft);
    const nextPolicy = buildPresetPolicy("approve", state.selectedConnectionId, project, installedPlugins, withCommand);
    state.policyDraft = nextPolicy;
    state.policyDirty = JSON.stringify(nextPolicy) !== state.policyBaseline;
    if (dash.enforcement !== "active") {
      renderAll();
      return;
    }
    const ok = await savePolicyObject(nextPolicy, tr("overlay.toastSwitchedApprove"));
    if (ok) {
      renderAll();
    }
  }

  async function executeRiskConfirm() {
    const req = state.riskConfirm;
    if (!req || !req.checked) return;
    state.riskConfirm = null;

    if (req.kind === "skip_web") {
      setSkipWebConsent(true);
      renderAll();
      return;
    }

    if (req.kind === "auto_all") {
      const dash = state.dashboard;
      if (!dash || !state.selectedProjectId) return;
      const project = dash.projects.find((p) => p.id === state.selectedProjectId);
      const installedPlugins = Array.isArray(dash.plugins) ? dash.plugins : [];
      const withCommand = supportsCommandPolicy(dash, state.policyDraft);
      const nextPolicy = buildPresetPolicy("auto", state.selectedConnectionId, project, installedPlugins, withCommand);
      state.policyDraft = nextPolicy;
      state.policyDirty = JSON.stringify(nextPolicy) !== state.policyBaseline;
      if (dash.enforcement !== "active") {
        renderAll();
        return;
      }
      const ok = await savePolicyObject(nextPolicy);
      if (ok) {
        renderAll();
      }
    }
  }

  function renderDiffBlock(diffText) {
    const pre = el("pre", { class: "gb-diff-pre", tabindex: "0" });
    for (const line of diffText.split("\n")) {
      let kind = "ctx";
      if (line.startsWith("@@")) kind = "hunk";
      else if (line.startsWith("+") && !line.startsWith("+++")) kind = "add";
      else if (line.startsWith("-") && !line.startsWith("---")) kind = "del";
      pre.append(el("span", { class: "gb-diff-line", "data-kind": kind, text: line }));
    }
    return el("div", { class: "gb-diff-box" }, [pre]);
  }

  function renderApprovalCard() {
    if (!desktop && !transport.reviewOnly && state.dashboard?.capabilities?.desktopDrawer) {
      state.lastAnimatedApprovalId = null;
      return null;
    }
    const queue = activeApprovals();
    if (desktop && state.noticeApprovalId) {
      const index = queue.findIndex(item => item.id === state.noticeApprovalId);
      if (index >= 0) {
        state.approvalIndex = index;
        state.noticeApprovalId = null;
      }
    }
    if (queue.length === 0 || state.cardMinimized) {
      state.lastAnimatedApprovalId = null;
      return null;
    }
    if (state.approvalIndex >= queue.length) state.approvalIndex = 0;
    const item = queue[state.approvalIndex];
    const busy = state.decidingIds.has(item.id);
    const highRisk = isHighRiskItem(item);
    const actionTitle = formatAction(item.action, item.actionLabel);
    const shouldAnimateEnter = state.lastAnimatedApprovalId !== item.id;
    state.lastAnimatedApprovalId = item.id;

    // 墙钟同步负 animation-delay，确保定时刷新重绘时钴蓝旋转光晕丝滑连续不跳帧
    const durMs = item.status === "running" ? 3400 : 5600;
    const delayStr = `-${((performance.now() % durMs) / 1000).toFixed(3)}s`;
    const haloOrbit = el("div", { class: "gb-approval-orbit" });
    haloOrbit.style.animationDelay = delayStr;
    const ringOrbit = el("div", { class: "gb-approval-orbit" });
    ringOrbit.style.animationDelay = delayStr;

    const inner = el("div", { class: "gb-approval-body" });
    const card = el(
      "section",
      {
        class: "gb-approval",
        "data-risk": highRisk ? "high" : "normal",
        "data-status": item.status,
        "data-animate": String(shouldAnimateEnter),
        role: "region",
        "aria-label": tr("overlay.approvalAria", { title: actionTitle }),
      },
      [
        el("div", { class: "gb-approval-halo", "aria-hidden": "true" }, [haloOrbit]),
        el("div", { class: "gb-approval-ring", "aria-hidden": "true" }, [ringOrbit]),
        inner,
      ]
    );

    const headRight = el("div", { class: "gb-apr-right" });
    const remainSec = Math.ceil((Date.parse(item.expiresAt) - Date.now()) / 1000);
    if (item.status === "pending" && Number.isFinite(remainSec) && remainSec <= 60) {
      headRight.append(
        el("span", {
          class: "gb-chip",
          "data-tone": "warn",
          "data-countdown-for": item.id,
          "data-expires-at": item.expiresAt,
          text: formatRemaining(item.expiresAt),
        })
      );
    }

    if (queue.length > 1) {
      const prevBtn = el("button", { type: "button", class: "gb-mini-btn", title: tr("overlay.prevItem"), "aria-label": tr("overlay.prevItem") }, [
        svgIcon("chevLeft", 13),
      ]);
      prevBtn.addEventListener("click", () => {
        state.approvalIndex = (state.approvalIndex - 1 + queue.length) % queue.length;
        renderTop();
      });
      const nextBtn = el("button", { type: "button", class: "gb-mini-btn", title: tr("overlay.nextItem"), "aria-label": tr("overlay.nextItem") }, [
        svgIcon("chevRight", 13),
      ]);
      nextBtn.addEventListener("click", () => {
        state.approvalIndex = (state.approvalIndex + 1) % queue.length;
        renderTop();
      });
      headRight.append(
        el("div", { class: "gb-pager" }, [
          prevBtn,
          el("span", { class: "gb-pager-num", text: `${state.approvalIndex + 1}/${queue.length}` }),
          nextBtn,
        ])
      );
    }

    const collapseBtn = el("button", { type: "button", class: "gb-mini-btn", title: tr("overlay.collapse"), "aria-label": tr("overlay.collapse") }, [
      svgIcon("minus", 14),
    ]);
    collapseBtn.addEventListener("click", () => {
      if (transport.reviewOnly) return transport.closeDrawer();
      state.cardMinimized = true;
      renderAll();
    });
    headRight.append(collapseBtn);

    const isRunning = item.status === "running";
    inner.append(
      el("div", { class: "gb-apr-head" }, [
        el("div", { class: "gb-apr-title-wrap" }, [
          el("span", { class: "gb-icon-badge", "data-tone": highRisk ? "danger" : "cobalt" }, [
            svgIcon(actionIconName(item.action), 13),
          ]),
          el("h3", {
            class: "gb-apr-title",
            text: isRunning ? tr("overlay.approvalRunning", { title: actionTitle }) : tr("overlay.approvalAsk", { title: actionTitle }),
          }),
        ]),
        headRight,
      ])
    );

    if (item.source) inner.append(el("div", {
      class: "gb-source", text: tr("connection.source", { name: item.source }), title: item.source,
    }));
    const cmdBox = el("div", { class: "gb-cmd-box" });
    if (typeof item.command === "string" && item.command.trim()) {
      cmdBox.append(
        el("div", { class: "gb-cmd-code" }, [
          el("span", { class: "gb-cmd-prompt", text: "$", "aria-hidden": "true" }),
          el("span", { text: item.command }),
        ])
      );
      if (item.cwd) {
        cmdBox.append(el("div", { class: "gb-cmd-cwd", text: tr("overlay.cmdCwd", { cwd: item.cwd }) }));
      }
    } else {
      const targetLine = Array.isArray(item.targets) && item.targets.length > 0 ? item.targets.join("  ·  ") : item.action;
      cmdBox.append(el("div", { class: "gb-cmd-path", text: targetLine }));
    }
    if (item.impact) cmdBox.append(el("p", { class: "gb-cmd-impact", text: item.impact }));
    inner.append(cmdBox);

    const diffOpen = Boolean(item.diff) && state.diffExpandedIds.has(item.id);
    if (diffOpen) inner.append(renderDiffBlock(item.diff));

    const leftFoot = el("div", { class: "gb-apr-left" });
    if (item.diff) {
      const stat = summarizeDiff(item.diff);
      const chev = svgIcon("chevRight", 12, "gb-chev");
      chev.setAttribute("data-open", String(diffOpen));
      const diffBtn = el(
        "button",
        {
          type: "button",
          class: "gb-link-btn",
          "aria-expanded": String(diffOpen),
        },
        [
          el("span", { text: diffOpen ? tr("overlay.hideDiff") : tr("overlay.viewDiff", { add: stat.add, del: stat.del }) }),
          chev,
        ]
      );
      diffBtn.addEventListener("click", () => {
        if (diffOpen) state.diffExpandedIds.delete(item.id);
        else state.diffExpandedIds.add(item.id);
        renderTop();
      });
      leftFoot.append(diffBtn);
    }

    if (isRunning) {
      const stoppableActive = (state.dashboard?.activeCalls ?? []).find((c) => c?.stoppable && c.approvalId === item.id);
      const runningControls = [
        el("div", { class: "gb-running-inline", role: "status", "aria-live": "polite" }, [
          el("span", { class: "gb-spinner", "aria-hidden": "true" }),
          el("span", { text: tr("overlay.runningBadge") }),
        ]),
      ];
      if (stoppableActive && typeof transport.stopCall === "function") {
        const stopping = state.stoppingCallIds.has(stoppableActive.id);
        const stopBtn = el(
          "button",
          {
            type: "button",
            class: "gb-btn-danger",
            disabled: stopping,
            title: tr("overlay.stopCmdTitle"),
            text: stopping ? tr("overlay.stopping") : tr("overlay.stop"),
          }
        );
        stopBtn.addEventListener("click", () => submitStopCall(stoppableActive.id));
        runningControls.push(stopBtn);
      }
      inner.append(
        el("div", { class: "gb-apr-foot" }, [
          leftFoot,
          el("div", { class: "gb-apr-actions" }, runningControls),
        ])
      );
      return card;
    }

    const allowOnceBtn = el("button", {
      type: "button",
      class: "gb-btn-primary",
      disabled: busy,
      text: busy ? tr("overlay.processing") : tr("overlay.allowOnce"),
    });
    allowOnceBtn.addEventListener("click", () => submitDecision(item, "allow_once"));

    const rawAllowOpts = Array.isArray(item.allowOptions)
      ? item.allowOptions.filter((o) => o && typeof o.decision === "string" && typeof o.label === "string")
      : [];

    let allowMultiControl;
    if (rawAllowOpts.length >= 2) {
      const savedChoice = state.allowChoiceById.get(item.id);
      const selectedOpt = rawAllowOpts.find((o) => o.decision === savedChoice) || rawAllowOpts[0];
      const menuOpen = state.allowMenuItemId === item.id;

      const splitMain = el("button", {
        type: "button",
        class: "gb-split-main",
        disabled: busy,
        title: selectedOpt.hint || selectedOpt.label,
        "data-decision": selectedOpt.decision,
        text: selectedOpt.label,
      });
      splitMain.addEventListener("click", () => submitDecision(item, selectedOpt.decision));

      const splitCaret = el(
        "button",
        {
          type: "button",
          class: "gb-split-caret",
          disabled: busy,
          title: tr("overlay.allowScopeTitle"),
          "aria-label": tr("overlay.allowScopeAria"),
          "aria-haspopup": "menu",
          "aria-expanded": String(menuOpen),
        },
        [svgIcon("chevRight", 11)]
      );
      splitCaret.addEventListener("click", (ev) => {
        ev.stopPropagation();
        state.allowMenuItemId = menuOpen ? null : item.id;
        renderTop();
      });

      const splitWrap = el("div", { class: "gb-split-wrap" }, [
        el("div", { class: "gb-split-btn" }, [splitMain, splitCaret]),
      ]);

      if (menuOpen) {
        const menu = el("div", { class: "gb-split-menu", role: "menu", "aria-label": tr("overlay.allowScopeMenuAria") });
        for (const opt of rawAllowOpts) {
          const picked = opt.decision === selectedOpt.decision;
          const optBtn = el(
            "button",
            {
              type: "button",
              class: "gb-split-opt",
              role: "menuitemradio",
              "aria-checked": String(picked),
              "data-decision": opt.decision,
            },
            [
              el("span", { class: "gb-split-opt-body" }, [
                el("span", { class: "gb-split-opt-title", text: opt.label }),
                opt.hint ? el("span", { class: "gb-split-opt-hint", text: opt.hint }) : null,
              ]),
              picked ? el("span", { class: "gb-split-check", text: "✓", "aria-hidden": "true" }) : null,
            ]
          );
          optBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            state.allowChoiceById.set(item.id, opt.decision);
            state.allowMenuItemId = null;
            renderTop();
          });
          menu.append(optBtn);
        }
        splitWrap.append(menu);
      }
      allowMultiControl = splitWrap;
    } else if (rawAllowOpts.length === 1) {
      const onlyOpt = rawAllowOpts[0];
      allowMultiControl = el("button", {
        type: "button",
        class: "gb-btn-tonal",
        disabled: busy,
        title: onlyOpt.hint || onlyOpt.label,
        text: onlyOpt.label,
      });
      allowMultiControl.addEventListener("click", () => submitDecision(item, onlyOpt.decision));
    }

    const denyBtn = el("button", {
      type: "button",
      class: "gb-btn-danger",
      disabled: busy,
      text: tr("overlay.deny"),
    });
    denyBtn.addEventListener("click", () => submitDecision(item, "deny"));

    inner.append(
      el("div", { class: "gb-apr-foot" }, [
        leftFoot,
        el("div", { class: "gb-apr-actions" }, [allowOnceBtn, allowMultiControl, denyBtn]),
      ])
    );

    return card;
  }

  function renderTri(value, disabled, onPick) {
    const grp = el("div", { class: "gb-tri", role: "radiogroup" });
    for (const o of TRI_OPTIONS) {
      const b = el("button", {
        type: "button",
        class: "gb-tri-btn",
        role: "radio",
        "aria-checked": String(value === o.value),
        "data-v": o.value,
        disabled,
        text: tr(o.labelKey),
      });
      b.addEventListener("click", () => {
        if (!disabled && value !== o.value) onPick(o.value);
      });
      grp.append(b);
    }
    return grp;
  }

  function buildSkipWebPolicyBlocks() {
    const tipBlock = el("div", { class: "gb-risk-tip" }, [
      el("strong", { text: tr("overlay.officialAuthTitle") }),
      el("p", {
        text: tr("overlay.officialAuthBody"),
      }),
    ]);

    const policyLink = (item) =>
      el("a", {
        href: item.href,
        target: "_blank",
        rel: "noopener noreferrer",
        text: tr(item.labelKey),
      });

    const warnBlock = el("div", { class: "gb-risk-warning" }, [
      el("strong", { text: tr("overlay.platformRiskTitle") }),
      el("p", {}, [
        tr("overlay.platformRiskBefore"),
        policyLink(POLICY_LINKS[0]),
        tr("overlay.platformRiskOr"),
        policyLink(POLICY_LINKS[1]),
        tr("overlay.platformRiskAfter"),
      ]),
    ]);

    return [tipBlock, warnBlock];
  }

  function renderRiskConfirmBox() {
    const req = state.riskConfirm;
    const isLocalAll = req.kind === "auto_all";
    const box = el("div", { class: "gb-risk-confirm", role: "alertdialog", "aria-label": tr("overlay.riskConfirmAria") });
    box.append(
      el("div", { class: "gb-risk-head" }, [
        el("span", { class: "gb-icon-badge", "data-tone": "danger" }, [svgIcon("alert", 14)]),
        el("h4", {
          class: "gb-risk-title",
          text: isLocalAll ? tr("overlay.riskTitleAutoAll") : tr("overlay.riskTitleSkipWeb"),
        }),
      ]),
      el("p", {
        class: "gb-risk-msg",
        text: isLocalAll ? tr("overlay.riskPromptLocal") : tr("overlay.riskPromptCloud"),
      }),
      ...(isLocalAll ? [] : buildSkipWebPolicyBlocks())
    );

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = Boolean(req.checked);

    const checkLabel = el(
      "label",
      { class: "gb-risk-check", "data-checked": String(Boolean(req.checked)) },
      [checkbox, el("span", { text: tr("overlay.riskCheckText") })]
    );

    const cancelBtn = el("button", { type: "button", class: "gb-btn-ghost", text: tr("overlay.cancel") });
    cancelBtn.addEventListener("click", () => {
      state.riskConfirm = null;
      renderTop();
    });

    const confirmBtn = el("button", {
      type: "button",
      class: "gb-btn-danger-solid",
      disabled: !req.checked,
      text: tr("overlay.confirm"),
    });
    confirmBtn.addEventListener("click", () => executeRiskConfirm());

    checkbox.addEventListener("change", () => {
      req.checked = checkbox.checked;
      checkLabel.setAttribute("data-checked", String(req.checked));
      confirmBtn.disabled = !req.checked;
    });

    box.append(checkLabel, el("div", { class: "gb-risk-foot" }, [cancelBtn, confirmBtn]));
    return box;
  }

  function renderWorkspaceAddBox() {
    const formState = state.workspaceAddForm;
    const win = isWindowsPlatform();
    const isSsh = formState.kind === "ssh";
    const form = el("form", {
      class: "gb-ws-box",
      role: "dialog",
      "aria-label": tr("overlay.wsAddTitle"),
      novalidate: "novalidate",
    });

    form.append(
      el("div", { class: "gb-ws-head" }, [
        el("div", { class: "gb-ws-head-main" }, [
          el("span", { class: "gb-icon-badge", "data-tone": "cobalt" }, [svgIcon("folder", 14)]),
          el("h4", { class: "gb-ws-title", text: tr("overlay.wsAddTitle") }),
        ]),
      ]),
      el("p", {
        class: "gb-ws-hint",
        text: tr(isSsh ? "overlay.wsSshDesc" : "overlay.wsAddDesc"),
      })
    );

    const busy = Boolean(formState.submitting || formState.picking);
    if (canAddSshWorkspace()) {
      const kind = el("select", {
        class: "gb-ws-input", "data-field": "workspace-kind", disabled: busy,
      }, [
        el("option", { value: "local", text: tr("overlay.wsKindLocal") }),
        el("option", { value: "ssh", text: tr("overlay.wsKindSsh") }),
      ]);
      kind.value = formState.kind;
      kind.addEventListener("change", () => {
        if (formState.submitting || formState.picking) return;
        formState.kind = kind.value === "ssh" ? "ssh" : "local";
        formState.error = "";
        formState.drivePrompt = false;
        renderTop();
        topRoot.querySelector('[data-field="workspace-kind"]')?.focus?.();
      });
      form.append(el("label", { class: "gb-ws-field" }, [
        el("span", { class: "gb-ws-label", text: tr("overlay.wsKindLabel") }), kind,
      ]));
    }

    const pathInput = document.createElement("input");
    pathInput.type = "text";
    pathInput.className = "gb-ws-input";
    pathInput.name = "workspace-path";
    pathInput.setAttribute("data-field", "workspace-path");
    pathInput.setAttribute("autocomplete", "off");
    pathInput.setAttribute("spellcheck", "false");
    pathInput.placeholder = sampleProjectPath(win);
    pathInput.value = formState.path || "";
    pathInput.disabled = busy;

    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "gb-ws-input";
    nameInput.name = "workspace-name";
    nameInput.setAttribute("data-field", "workspace-name");
    nameInput.setAttribute("autocomplete", "off");
    nameInput.setAttribute("spellcheck", "false");
    nameInput.placeholder = tr("overlay.wsNamePlaceholder");
    nameInput.value = formState.name || "";
    nameInput.disabled = busy;

    const defCheckbox = document.createElement("input");
    defCheckbox.type = "checkbox";
    defCheckbox.setAttribute("data-field", "workspace-default");
    defCheckbox.checked = Boolean(formState.makeDefault);
    defCheckbox.disabled = busy;

    const defLabel = el(
      "label",
      { class: "gb-ws-check", "data-checked": String(Boolean(formState.makeDefault)) },
      [defCheckbox, el("span", { text: tr("overlay.wsSetDefault") })]
    );

    const cancelBtn = el("button", {
      type: "button",
      class: "gb-btn-ghost",
      disabled: busy,
      text: tr("overlay.cancel"),
    });
    cancelBtn.addEventListener("click", () => {
      if (state.workspaceAddForm?.submitting || state.workspaceAddForm?.picking) return;
      state.workspaceAddForm = null;
      renderAll();
    });

    const submitBtn = el("button", {
      type: "submit",
      class: "gb-btn-primary",
      "data-action": "submit-workspace-add",
      disabled: busy || (isSsh ? !formState.ssh.host.trim() || !formState.ssh.remoteRoot.trim() : !formState.path.trim()),
      text: tr(isSsh ? (formState.submitting ? "overlay.wsSshTesting" : "overlay.wsSshTestAndAdd")
        : (formState.submitting ? "overlay.wsAdding" : "overlay.wsAddTitle")),
    });

    const handleFieldKeyDown = (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        if (!state.workspaceAddForm?.submitting && !state.workspaceAddForm?.picking) {
          if (state.workspaceAddForm?.drivePrompt) state.workspaceAddForm.drivePrompt = false;
          else state.workspaceAddForm = null;
          renderAll();
        }
      } else if (ev.key === "Enter" && !ev.isComposing) {
        ev.stopPropagation();
      }
    };

    pathInput.addEventListener("input", () => {
      formState.path = pathInput.value;
      if (formState.drivePrompt) {
        formState.drivePrompt = false;
        form.querySelector('[data-role="drive-roots-prompt"]')?.remove();
      }
      submitBtn.disabled = Boolean(formState.submitting || formState.picking) || !String(formState.path || "").trim();
    });
    pathInput.addEventListener("keydown", handleFieldKeyDown);

    nameInput.addEventListener("input", () => {
      formState.name = nameInput.value;
    });
    nameInput.addEventListener("keydown", handleFieldKeyDown);

    defCheckbox.addEventListener("change", () => {
      formState.makeDefault = defCheckbox.checked;
      defLabel.setAttribute("data-checked", String(formState.makeDefault));
    });

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      submitWorkspaceAdd();
    });

    let pathControl = pathInput;
    if (!isSsh && canPickWorkspaceDirectory(state.dashboard)) {
      const browseBtn = el(
        "button",
        {
          type: "button",
          class: "gb-ws-browse-btn",
          "data-action": "pick-workspace-dir",
          title: tr("overlay.wsBrowseTitle"),
          disabled: busy,
        },
        [svgIcon("folder", 13), el("span", { text: formState.picking ? tr("overlay.wsBrowsing") : tr("overlay.wsBrowse") })]
      );
      browseBtn.addEventListener("click", () => pickWorkspaceDirectory());
      pathControl = el("div", { class: "gb-ws-path-row" }, [pathInput, browseBtn]);
    }

    if (isSsh) {
      for (const [key, field, label, placeholder] of [
        ["host", "ssh-host", "overlay.wsSshHost", "build-server"],
        ["user", "ssh-user", "overlay.wsSshUser", ""],
        ["port", "ssh-port", "overlay.wsSshPort", "22"],
        ["remoteRoot", "ssh-remote-root", "overlay.wsSshRoot", "/home/user/project"],
      ]) {
        const input = el("input", {
          type: "text", class: "gb-ws-input", "data-field": field, disabled: busy,
          autocomplete: "off", spellcheck: "false", placeholder,
          ...(key === "port" ? { inputmode: "numeric" } : {}),
        });
        input.value = formState.ssh[key];
        input.addEventListener("keydown", handleFieldKeyDown);
        input.addEventListener("input", () => {
          formState.ssh[key] = input.value;
          submitBtn.disabled = busy || !formState.ssh.host.trim() || !formState.ssh.remoteRoot.trim();
        });
        form.append(el("label", { class: "gb-ws-field" }, [
          el("span", { class: "gb-ws-label", text: tr(label) }), input,
        ]));
      }
    } else {
      form.append(el("div", { class: "gb-ws-field" }, [
        el("span", { class: "gb-ws-label", text: tr("overlay.wsPathLabel") }),
        pathControl,
      ]));
    }
    form.append(
      el("label", { class: "gb-ws-field" }, [
        el("span", { class: "gb-ws-label", text: tr("overlay.wsNameLabel") }),
        nameInput,
      ]),
      defLabel
    );

    if (formState.error) {
      form.append(el("div", { class: "gb-ws-error", role: "alert", text: formState.error }));
    }

    if (formState.drivePrompt) {
      const allowAddBtn = el("button", {
        type: "button",
        class: "gb-btn-primary",
        "data-action": "allow-drive-roots-add",
        disabled: busy,
        text: formState.submitting ? tr("overlay.wsAdding") : tr("overlay.driveRootsAllowAndAdd"),
      });
      const denyAddBtn = el("button", {
        type: "button",
        class: "gb-btn-ghost",
        "data-action": "deny-drive-roots-add",
        disabled: busy,
        text: tr("overlay.cancel"),
      });
      allowAddBtn.addEventListener("click", () => applyDriveRoots(true, formState));
      denyAddBtn.addEventListener("click", () => {
        if (state.workspaceAddForm?.submitting || state.workspaceAddForm?.picking) return;
        state.workspaceAddForm.drivePrompt = false;
        renderTop();
      });
      form.append(
        el("div", { class: "gb-ws-field", "data-role": "drive-roots-prompt" }, [
          el("div", { class: "gb-ws-error", role: "alert", text: tr("overlay.driveRootsConfirmText") }),
          el("div", { class: "gb-ws-foot" }, [denyAddBtn, allowAddBtn]),
        ])
      );
    }

    form.append(el("div", { class: "gb-ws-foot" }, [cancelBtn, submitBtn]));
    return form;
  }

  function renderSetupGuideContent() {
    if (isExtensionContextInvalidated(state.transportError)) {
      const reloadBtn = el(
        "button",
        {
          type: "button",
          class: "gb-btn-primary",
          "data-action": "reload-page",
        },
        [svgIcon("refresh", 13), el("span", { text: tr("overlay.contextInvalidatedReloadBtn") })]
      );
      reloadBtn.addEventListener("click", () => {
        globalThis.location?.reload?.();
      });
      return el("div", { class: "gb-setup", "data-mode": "context-invalidated" }, [
        el("div", { class: "gb-setup-reload" }, [
          el("div", { class: "gb-setup-reload-head" }, [
            el("span", { class: "gb-setup-reload-badge", "aria-hidden": "true" }, [svgIcon("refresh", 13)]),
            el("h4", { class: "gb-setup-reload-title", text: tr("overlay.contextInvalidatedTitle") }),
          ]),
          el("p", {
            class: "gb-setup-intro",
            text: tr("overlay.contextInvalidatedDesc"),
          }),
          el("div", { class: "gb-setup-reload-actions" }, [reloadBtn]),
        ]),
      ]);
    }

    const dash = state.dashboard;
    const svcReady = !state.transportError && dash?.service?.state === "ready";
    const needsPair = svcReady && dash?.enforcement === "active" && (dash?.connections?.length ?? 0) === 0;
    const isOfflineOnly = !state.transportError && !svcReady;
    const isChromium = transport.browserKind === "chromium";
    const extId = transport.extensionId || "";
    const win = isWindowsPlatform();
    const step1Cmd = formatInstallCommand({ isWindows: win, extId: isChromium ? extId : "" });
    const sampleProj = sampleProjectPath(win);
    const canStartTunnel = typeof transport.startTunnel === "function";
    const canLaunchShared =
      !canStartTunnel &&
      typeof transport.launchDesktop === "function" &&
      Boolean(dash?.capabilities?.launchDesktop);
    const canApproveInline = typeof transport.approveLink === "function";

    const buildStartTunnelButton = () => {
      const startBtn = el("button", {
        type: "button",
        class: "gb-btn-primary",
        "data-action": "start-tunnel",
        text: tr("overlay.setupStartTunnelBtn"),
      });
      startBtn.addEventListener("click", async () => {
        if (startBtn.disabled) return;
        startBtn.disabled = true;
        startBtn.textContent = tr("overlay.setupStartingTunnel");
        try {
          const res = canStartTunnel
            ? await transport.startTunnel()
            : await transport.launchDesktop();
          if (res && res.ok === false) throw new Error(res.error || "Failed");
          if (res && res.error) throw new Error(res.error);
          // Poll briefly until the shared background service + public tunnel comes online.
          for (let i = 0; i < 12 && !destroyed; i++) {
            await new Promise((r) => setTimeout(r, 1200));
            await refreshAll(true, false);
            const origin = state.dashboard?.service?.origin || "";
            if (state.dashboard?.service?.state === "ready" && /^https:\/\//i.test(origin)) {
              break;
            }
          }
        } catch (err) {
          showToast(err?.message || String(err), "error");
        } finally {
          startBtn.disabled = false;
          startBtn.textContent = tr("overlay.setupStartTunnelBtn");
        }
      });
      const rowChildren = [startBtn];
      if (typeof transport.openService === "function") {
        const svcBtn = el("button", {
          type: "button",
          class: "gb-btn-ghost",
          text: tr("overlay.setupOpenServiceBtn"),
        });
        svcBtn.addEventListener("click", () => transport.openService());
        rowChildren.push(svcBtn);
      }
      return el("div", { class: "gb-setup-primary-row" }, rowChildren);
    };

    const copyTextSafe = async (value) => {
      if (typeof transport.copyText === "function") {
        try {
          await transport.copyText(value);
          return true;
        } catch {}
      }
      try {
        await navigator.clipboard.writeText(value);
        return true;
      } catch {
        return false;
      }
    };

    const renderStepNode = (s) => {
      const children = [
        el("div", { class: "gb-setup-head" }, [
          el("span", { class: "gb-setup-num", text: s.num }),
          el("span", { class: "gb-setup-title", text: s.title }),
        ]),
      ];
      if (s.cmd) {
        const copyBtn = el("button", { type: "button", class: "gb-copy-btn", text: tr("overlay.copy") });
        copyBtn.addEventListener("click", async () => {
          if (await copyTextSafe(s.cmd)) {
            copyBtn.textContent = tr("overlay.copied");
            setTimeout(() => {
              copyBtn.textContent = tr("overlay.copy");
            }, 1600);
          } else {
            showToast(tr("overlay.copyManual"), "error");
          }
        });
        const actionChildren = [copyBtn];
        if (s.actionLink?.href) {
          actionChildren.push(
            el("a", {
              class: "gb-setup-link",
              href: s.actionLink.href,
              target: "_blank",
              rel: "noopener noreferrer",
              text: s.actionLink.label,
            })
          );
        }
        children.push(
          el("div", { class: "gb-setup-cmd-row" }, [
            el("code", { class: "gb-setup-cmd", text: s.cmd }),
            el("div", { class: "gb-setup-actions" }, actionChildren),
          ])
        );
      }
      if (s.extraNode) children.push(s.extraNode);
      return el("div", { class: "gb-setup-step" }, children);
    };

    let steps = [];
    let advancedSteps = [];
    let primaryNode = null;
    let introText;
    let statusHint;

    if (svcReady) {
      const origin = dash?.service?.origin || "";
      const hasPublicOrigin = /^https:\/\//i.test(origin);
      introText = hasPublicOrigin
        ? tr("overlay.setupReadyDesc")
        : tr("overlay.setupLocalOnlyDesc");
      statusHint = hasPublicOrigin
        ? tr("overlay.setupReadyStatus")
        : tr("overlay.setupLocalOnlyStatus");
      if (hasPublicOrigin) {
        let pairExtra = null;
        if (canApproveInline) {
          const input = el("input", {
            type: "text",
            class: "gb-setup-pair-input",
            placeholder: tr("overlay.setupPairCodePlaceholder"),
            "aria-label": tr("overlay.setupPairCodePlaceholder"),
          });
          const approveBtn = el("button", {
            type: "button",
            class: "gb-btn-primary",
            text: tr("overlay.setupPairApproveBtn"),
          });
          const submitPair = async () => {
            const raw = input.value.trim();
            if (!raw || approveBtn.disabled) return;
            approveBtn.disabled = true;
            approveBtn.textContent = tr("overlay.setupPairApproving");
            try {
              const res = await transport.approveLink(raw);
              if (res && res.ok === false) throw new Error(res.error || "Failed");
              input.value = "";
              showToast(tr("overlay.setupPairApproved"), "ok");
              await refreshAll(true, false);
            } catch (err) {
              showToast(err?.message || String(err), "error");
            } finally {
              approveBtn.disabled = false;
              approveBtn.textContent = tr("overlay.setupPairApproveBtn");
            }
          };
          approveBtn.addEventListener("click", submitPair);
          input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submitPair();
            }
          });
          pairExtra = el("div", { class: "gb-setup-pair-row" }, [input, approveBtn]);
        }
        steps = [
          {
            num: "1",
            title: tr("overlay.setupStepCopyMcp"),
            cmd: `${origin.replace(/\/$/, "")}/mcp`,
            actionLink: {
              href: GEMINI_CONNECTED_APPS_URL,
              label: tr("overlay.setupOpenConnectedApps"),
            },
          },
          {
            num: "2",
            title: canApproveInline ? tr("overlay.setupPairDesktopHint") : tr("overlay.setupStepPairCode"),
            extraNode: pairExtra,
          },
        ];
        if (!canApproveInline) {
          advancedSteps = [
            { num: "CLI", title: tr("overlay.setupStepPairCode"), cmd: tr("overlay.setupCmdApprove") },
          ];
        }
      } else if (canStartTunnel || canLaunchShared) {
        primaryNode = buildStartTunnelButton();
        if (canLaunchShared) {
          advancedSteps = [
            { num: "1", title: tr("overlay.setupStepTunnelA"), cmd: "gemini-bridge tunnel" },
            { num: "B", title: tr("overlay.setupStepReverseProxyB"), cmd: tr("overlay.setupCmdServeOrigin") },
          ];
        }
      } else {
        steps = [
          {
            num: "1",
            title: tr("overlay.setupStepTunnelA"),
            cmd: "gemini-bridge tunnel",
          },
        ];
        advancedSteps = [
          {
            num: "B",
            title: tr("overlay.setupStepReverseProxyB"),
            cmd: tr("overlay.setupCmdServeOrigin"),
          },
          {
            num: "CLI",
            title: tr("overlay.setupStepPairCode"),
            cmd: tr("overlay.setupCmdApprove"),
          },
        ];
      }
    } else if (isOfflineOnly) {
      introText = tr("overlay.setupOfflineDesc");
      statusHint = tr("overlay.setupOfflineStatus");
      if (canStartTunnel || canLaunchShared) {
        primaryNode = buildStartTunnelButton();
        if (canLaunchShared) {
          advancedSteps = [
            { num: "1", title: tr("overlay.setupOfflineStep1"), cmd: "gemini-bridge tunnel" },
            { num: "2", title: tr("overlay.setupOfflineStep2"), cmd: "gemini-bridge serve" },
          ];
        }
      } else {
        steps = [
          { num: "1", title: tr("overlay.setupOfflineStep1"), cmd: "gemini-bridge tunnel" },
        ];
        advancedSteps = [
          { num: "2", title: tr("overlay.setupOfflineStep2"), cmd: "gemini-bridge serve" },
        ];
      }
    } else {
      introText = tr("overlay.setupNotInstalledDesc");
      statusHint = state.transportError || tr("overlay.setupNotInstalledStatus");
      steps = [
        { num: "1", title: tr("overlay.setupNotInstalledStep1"), cmd: step1Cmd },
        { num: "2", title: tr("overlay.setupNotInstalledStep2"), cmd: `gemini-bridge add ${sampleProj}` },
        { num: "3", title: tr("overlay.setupNotInstalledStep3"), cmd: "gemini-bridge tunnel" },
      ];
    }

    const wrap = el("div", { class: "gb-setup" }, [
      el("p", {
        class: "gb-setup-intro",
        text: introText,
      }),
    ]);

    if (primaryNode) wrap.append(primaryNode);

    if (steps.length > 0) {
      const list = el("div", { class: "gb-setup-list" });
      for (const s of steps) list.append(renderStepNode(s));
      wrap.append(list);
    }

    if (svcReady) {
      const nameInput = el("input", {
        type: "text",
        class: "gb-setup-pair-input",
        value: state.connectorNameDraft,
        placeholder: tr("overlay.connNamePlaceholder", { name: defaultConnectorName }),
        "aria-label": tr("overlay.connNameAria"),
        "data-field": "setup-connector-name",
      });
      nameInput.addEventListener("input", () => {
        state.connectorNameDraft = nameInput.value;
      });
      const saveName = () => {
        const next = normalizeConnectorName(nameInput.value);
        setConnectorName(next);
        showToast(tr("overlay.connNameSaved", { name: effectiveConnectorName() }), "ok");
        renderAll();
      };
      nameInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          saveName();
        }
      });
      const nameSaveBtn = el("button", {
        type: "button",
        class: "gb-btn-ghost",
        text: tr("overlay.save"),
      });
      nameSaveBtn.addEventListener("click", saveName);
      wrap.append(
        el("div", { class: "gb-setup-step" }, [
          el("div", { class: "gb-setup-head" }, [
            el("span", { class: "gb-setup-title", text: tr("overlay.connNameBoxTitle") }),
          ]),
          el("div", { class: "gb-setup-pair-row" }, [nameInput, nameSaveBtn]),
        ])
      );
    }

    if (advancedSteps.length > 0) {
      const advList = el("div", { class: "gb-setup-list" });
      for (const s of advancedSteps) advList.append(renderStepNode(s));
      wrap.append(
        el("details", { class: "gb-setup-advanced" }, [
          el("summary", { text: tr("overlay.setupAdvancedSummary") }),
          advList,
        ])
      );
    }

    const retryBtn = el("button", {
      type: "button",
      class: "gb-btn-primary",
      disabled: state.loading,
      text: state.loading ? tr("overlay.checking") : tr("overlay.recheckConn"),
    });
    retryBtn.addEventListener("click", () => refreshAll(true, false));

    const connCard = renderConnectionSettingsCard(dash);
    if (connCard) wrap.append(connCard);

    wrap.append(
      el("div", { class: "gb-setup-foot" }, [
        el("span", {
          style: "font-size:11.5px;color:var(--ink-muted);",
          text: statusHint,
        }),
        retryBtn,
      ])
    );
    return wrap;
  }

  function renderConnectionSettingsCard(dash) {
    if (
      desktop ||
      transport.managed ||
      dash?.capabilities?.desktopDrawer ||
      !dash?.capabilities?.connectionSettings ||
      typeof transport.saveConnectionPrefs !== "function"
    ) {
      return null;
    }
    const prefs = dash?.connectionPrefs && typeof dash.connectionPrefs === "object" ? dash.connectionPrefs : null;
    if (!prefs) return null;

    if (!state.connForm || !state.connFormDirty) {
      state.connForm = {
        mode: prefs.mode === "serve" ? "serve" : "tunnel",
        tunnelProvider: ["cloudflare", "relay", "tailscale"].includes(prefs.tunnelProvider)
          ? prefs.tunnelProvider
          : "cloudflare",
        origin: prefs.origin || "",
        port: prefs.port ? String(prefs.port) : "",
        authMode: prefs.authMode === "secret-url" ? "secret-url" : "oauth",
        relayUrl: prefs.relayUrl || "https://relay.gemini-bridge.bar",
        relayToken: "",
        tunnelToken: "",
      };
    }
    const form = state.connForm;
    const busy = Boolean(state.connFormSaving);
    const isTunnel = form.mode === "tunnel";
    const isRelay = isTunnel && form.tunnelProvider === "relay";
    const isTailscale = isTunnel && form.tunnelProvider === "tailscale";

    const fieldRow = (labelText, control) =>
      el("div", { style: "display:flex;flex-direction:column;gap:4px;margin-top:8px;" }, [
        el("div", { style: "font-size:11.5px;color:var(--ink-muted);", text: labelText }),
        control,
      ]);

    const modeSel = el("select", {
      class: "gb-select",
      "data-field": "conn-mode",
      "aria-label": tr("overlay.connModeLabel"),
      disabled: busy,
    }, [
      el("option", { value: "tunnel", text: tr("overlay.connModeTunnel") }),
      el("option", { value: "serve", text: tr("overlay.connModeServe") }),
    ]);
    modeSel.value = form.mode;
    modeSel.addEventListener("change", () => {
      form.mode = modeSel.value === "serve" ? "serve" : "tunnel";
      state.connFormDirty = true;
      renderTop();
    });

    const boxChildren = [
      el("h4", { class: "gb-box-title", text: tr("overlay.connSettingsTitle") }),
      el("div", { class: "gb-setup-intro", text: tr("overlay.connSettingsHint") }),
      fieldRow(tr("overlay.connModeLabel"), modeSel),
    ];

    if (isTunnel) {
      const provSel = el("select", {
        class: "gb-select",
        "data-field": "conn-provider",
        "aria-label": tr("overlay.connProviderLabel"),
        disabled: busy,
      }, [
        el("option", { value: "cloudflare", text: "Cloudflare" }),
        el("option", { value: "relay", text: tr("desktop.relayProvider") }),
        el("option", { value: "tailscale", text: "Tailscale Funnel" }),
      ]);
      provSel.value = form.tunnelProvider;
      provSel.addEventListener("change", () => {
        form.tunnelProvider = provSel.value;
        state.connFormDirty = true;
        renderTop();
      });
      boxChildren.push(fieldRow(tr("overlay.connProviderLabel"), provSel));
    }

    if (isRelay) {
      const relayUrlInput = el("input", {
        type: "text",
        class: "gb-ws-input",
        value: form.relayUrl,
        placeholder: "https://relay.gemini-bridge.bar",
        "aria-label": tr("overlay.connRelayUrlLabel"),
        "data-field": "conn-relay-url",
        disabled: busy,
      });
      relayUrlInput.addEventListener("input", () => {
        form.relayUrl = relayUrlInput.value;
        state.connFormDirty = true;
      });
      const relayLoginBtn = el("button", {
        type: "button",
        class: "gb-btn-primary",
        "data-action": "conn-relay-login",
        disabled: busy || typeof transport.startRelayLogin !== "function",
        text: tr("overlay.connRelayGet"),
      });
      relayLoginBtn.addEventListener("click", async () => {
        const target = (form.relayUrl || "").trim() || "https://relay.gemini-bridge.bar";
        relayLoginBtn.disabled = true;
        try {
          await transport.startRelayLogin(target);
          showToast(tr("overlay.connRelayLoginOpened"), "ok");
        } catch (err) {
          showToast(err?.message || String(err), "error");
        } finally {
          relayLoginBtn.disabled = false;
        }
      });
      boxChildren.push(
        fieldRow(
          tr("overlay.connRelayUrlLabel"),
          el("div", { class: "gb-connector-inline-form" }, [relayUrlInput, relayLoginBtn])
        )
      );

      const relayTokenInput = el("input", {
        type: "password",
        class: "gb-ws-input",
        value: form.relayToken,
        placeholder: prefs.hasRelayToken ? tr("overlay.connRelayTokenSaved") : tr("overlay.connRelayTokenEmpty"),
        "aria-label": tr("overlay.connRelayTokenLabel"),
        "data-field": "conn-relay-token",
        disabled: busy,
      });
      relayTokenInput.addEventListener("input", () => {
        form.relayToken = relayTokenInput.value;
        state.connFormDirty = true;
      });
      boxChildren.push(fieldRow(tr("overlay.connRelayTokenLabel"), relayTokenInput));
    } else if (!isTailscale) {
      const originInput = el("input", {
        type: "text",
        class: "gb-ws-input",
        value: form.origin,
        placeholder: tr("desktop.originPlaceholder"),
        "aria-label": tr("overlay.connOriginLabel"),
        "data-field": "conn-origin",
        disabled: busy,
      });
      originInput.addEventListener("input", () => {
        form.origin = originInput.value;
        state.connFormDirty = true;
      });
      boxChildren.push(fieldRow(tr("overlay.connOriginLabel"), originInput));

      if (isTunnel) {
        const tokenInput = el("input", {
          type: "password",
          class: "gb-ws-input",
          value: form.tunnelToken,
          placeholder: prefs.hasTunnelToken ? tr("overlay.connTokenSaved") : tr("desktop.tokenPlaceholder"),
          "aria-label": tr("overlay.connTunnelTokenLabel"),
          "data-field": "conn-tunnel-token",
          disabled: busy,
        });
        tokenInput.addEventListener("input", () => {
          form.tunnelToken = tokenInput.value;
          state.connFormDirty = true;
        });
        boxChildren.push(fieldRow(tr("overlay.connTunnelTokenLabel"), tokenInput));
      }
    }

    const portInput = el("input", {
      type: "text",
      class: "gb-ws-input",
      value: form.port,
      placeholder: tr("desktop.portPlaceholder"),
      "aria-label": tr("overlay.connPortLabel"),
      "data-field": "conn-port",
      disabled: busy,
    });
    portInput.addEventListener("input", () => {
      form.port = portInput.value;
      state.connFormDirty = true;
    });
    boxChildren.push(fieldRow(tr("overlay.connPortLabel"), portInput));

    const authSel = el("select", {
      class: "gb-select",
      "data-field": "conn-auth",
      "aria-label": tr("overlay.connAuthLabel"),
      disabled: busy,
    }, [
      el("option", { value: "oauth", text: tr("overlay.connAuthOAuth") }),
      el("option", { value: "secret-url", text: tr("overlay.connAuthSecret") }),
    ]);
    authSel.value = form.authMode;
    authSel.addEventListener("change", () => {
      form.authMode = authSel.value === "secret-url" ? "secret-url" : "oauth";
      state.connFormDirty = true;
    });
    boxChildren.push(fieldRow(tr("overlay.connAuthLabel"), authSel));

    const buildPayload = () => {
      const portText = String(form.port || "").trim();
      let port = null;
      if (portText) {
        const parsed = Number.parseInt(portText, 10);
        if (!Number.isFinite(parsed) || parsed < 1024 || parsed > 65535) {
          throw new Error(tr("overlay.connPortInvalid"));
        }
        port = parsed;
      }
      const payload = {
        mode: form.mode,
        tunnelProvider: form.tunnelProvider,
        origin: String(form.origin || "").trim(),
        port,
        authMode: form.authMode,
        relayUrl: String(form.relayUrl || "").trim() || "https://relay.gemini-bridge.bar",
      };
      if (String(form.relayToken || "").trim()) payload.relayToken = String(form.relayToken).trim();
      if (String(form.tunnelToken || "").trim()) payload.tunnelToken = String(form.tunnelToken).trim();
      return payload;
    };

    const submitConnectionPrefs = async (alsoApply) => {
      if (state.connFormSaving) return;
      let payload;
      try {
        payload = buildPayload();
      } catch (err) {
        showToast(err?.message || String(err), "error");
        return;
      }
      state.connFormSaving = true;
      renderTop();
      try {
        const saved = await transport.saveConnectionPrefs(payload);
        if (saved && dash) dash.connectionPrefs = saved;
        state.connFormDirty = false;
        if (state.connForm) {
          state.connForm.relayToken = "";
          state.connForm.tunnelToken = "";
        }
        if (alsoApply && typeof transport.applyConnectionPrefs === "function") {
          const applied = await transport.applyConnectionPrefs();
          if (applied?.managedExternally) {
            showToast(tr("overlay.connAppliedExternal"), "ok");
          } else {
            showToast(tr("overlay.connApplied"), "ok");
          }
        } else {
          showToast(tr("overlay.connSaved"), "ok");
        }
        await refreshAll(true, false);
      } catch (err) {
        showToast(err?.message || String(err), "error");
      } finally {
        state.connFormSaving = false;
        renderTop();
      }
    };

    const saveBtn = el("button", {
      type: "button",
      class: "gb-btn-ghost",
      "data-action": "conn-save",
      disabled: busy,
      text: busy ? tr("overlay.saving") : tr("overlay.connSaveBtn"),
    });
    saveBtn.addEventListener("click", () => submitConnectionPrefs(false));

    const actions = [saveBtn];
    if (typeof transport.applyConnectionPrefs === "function") {
      const applyBtn = el("button", {
        type: "button",
        class: "gb-btn-primary",
        "data-action": "conn-apply",
        disabled: busy,
        text: tr("overlay.connApplyBtn"),
      });
      applyBtn.addEventListener("click", () => submitConnectionPrefs(true));
      actions.push(applyBtn);
    }
    boxChildren.push(el("div", { class: "gb-apr-actions", style: "margin-top:10px;" }, actions));

    if (prefs.cliCommand) {
      const copyCmdBtn = el("button", { type: "button", class: "gb-copy-btn", text: tr("overlay.copy") });
      copyCmdBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(prefs.cliCommand);
          copyCmdBtn.textContent = tr("overlay.copied");
          setTimeout(() => { copyCmdBtn.textContent = tr("overlay.copy"); }, 1500);
        } catch {
          showToast(tr("overlay.copyManual"), "error");
        }
      });
      boxChildren.push(
        el("div", { style: "margin-top:10px;" }, [
          el("div", { style: "font-size:11px;color:var(--ink-muted);margin-bottom:4px;", text: tr("overlay.connCliLabel") }),
          el("div", { class: "gb-setup-cmd-row" }, [
            el("code", { class: "gb-setup-cmd", text: prefs.cliCommand }),
            el("div", { class: "gb-setup-actions" }, [copyCmdBtn]),
          ]),
        ])
      );
    }

    return el("div", { class: "gb-box", "data-section": "connection-settings" }, boxChildren);
  }

  function desktopLinkSettings(dash) {
    const enabled = dash?.capabilities?.desktopSecretUrl;
    const box = el("div", { class: "gb-box", "data-section": "desktop-link" }, [
      el("h4", { class: "gb-box-title", text: tr("desktop.compatAuth") }),
      el("div", { class: "gb-setup-intro", text: tr("desktop.clientOnly") }),
    ]);
    if (typeof enabled !== "boolean" || !transport.setDesktopSecretUrl) {
      box.append(el("div", { class: "gb-setup-intro", text: tr("desktop.clientHint") }),
        el("code", { class: "gb-setup-cmd", text: "gemini-bridge tunnel --auth secret-url" }));
      return box;
    }
    const button = el("button", {
      type: "button", class: "gb-btn-ghost", "data-action": "desktop-auth",
      text: tr(enabled ? "desktop.useOAuth" : "desktop.useSecret"),
    });
    button.addEventListener("click", async (event) => {
      if (!event.isTrusted || button.disabled) return;
      if (state.confirmDesktopAuth !== !enabled) {
        state.confirmDesktopAuth = !enabled;
        renderTop();
        return;
      }
      state.confirmDesktopAuth = null;
      button.disabled = true;
      try {
        const result = await transport.setDesktopSecretUrl(!enabled);
        dash.capabilities.desktopSecretUrl = result.enabled;
        showToast(tr("desktop.nextStart"), "ok");
        await refreshAll(false, true);
      } catch (error) {
        showToast(error.message, "error");
      }
      renderTop();
    });
    if (state.confirmDesktopAuth === !enabled) {
      box.append(el("div", { class: "gb-setup-intro", text: tr("desktop.authWarning") }));
      button.textContent = tr("overlay.save");
      const cancel = el("button", { type: "button", class: "gb-btn-ghost", text: tr("approval.cancel") });
      cancel.addEventListener("click", () => { state.confirmDesktopAuth = null; renderTop(); });
      box.append(cancel);
    }
    box.append(button);
    return box;
  }

  function renderDrawer() {
    if (!state.drawerTab) {
      state.lastAnimatedDrawerTab = null;
      return null;
    }
    const animateDrawer = state.drawerTab !== state.lastAnimatedDrawerTab;
    state.lastAnimatedDrawerTab = state.drawerTab;
    const contextInvalidated = isExtensionContextInvalidated(state.transportError);
    const svcReady = !state.transportError && state.dashboard?.service?.state === "ready";
    const needsPair =
      svcReady &&
      state.dashboard?.enforcement === "active" &&
      (state.dashboard?.connections?.length ?? 0) === 0;
    // 仅在首次未配对打开引导抽屉、且配对刚完成时自动切到权限设置；用户主动重开配对页或重连配对时不得踢回设置
    if (state.drawerTab === "setup" && svcReady && !needsPair && state.autoExitSetupOnPair) {
      state.autoExitSetupOnPair = false;
      state.drawerTab = "settings";
    }
    const isSetup = state.drawerTab === "setup";
    const isSettings = state.drawerTab === "settings";
    const isNotes = state.drawerTab === "notes";
    const drawerTitle = contextInvalidated
      ? tr("overlay.contextInvalidatedTitle")
      : isSetup
        ? needsPair
          ? tr("overlay.drawerSetupPair")
          : tr("overlay.drawerSetupConnect")
        : isSettings
          ? tr("overlay.drawerSettings")
          : isNotes
            ? tr("overlay.drawerNotes")
            : tr("overlay.drawerRecords");
    const drawer = el("section", {
      class: "gb-drawer",
      role: "dialog",
      "aria-label": drawerTitle,
      "data-animate": animateDrawer ? "true" : null,
    });

    const dash = state.dashboard;
    const titleWrap = el("div", { class: "gb-drawer-title" }, [
      svgIcon(contextInvalidated ? "refresh" : isSetup ? "terminal" : isSettings ? "sliders" : isNotes ? "message" : "clock", 14),
      el("span", { text: drawerTitle }),
    ]);

    const allowWorkspaceAdd = canAddWorkspace(dash);
    const allowWorkspaceRemove = canRemoveWorkspace(dash);
    const curSessForHeader = currentChatSession(dash);
    const canUnbindSessionProj = Boolean(
      curSessForHeader?.project &&
        dash?.capabilities?.sessionProjects &&
        typeof transport.setSessionProject === "function"
    );
    const hasInteractiveProjectMenu = Boolean(
      isSettings &&
        dash &&
        dash.service?.state === "ready" &&
        (dash.projects.length > 1 ||
          (dash.projects.length === 1 && (allowWorkspaceAdd || allowWorkspaceRemove || canUnbindSessionProj)))
    );

    if (hasInteractiveProjectMenu) {
      const chev = svgIcon("chevRight", 11, "gb-chev");
      chev.setAttribute("data-open", String(state.projectMenuOpen));
      const trigger = el(
        "button",
        {
          type: "button",
          class: "gb-proj-trigger",
          disabled: Boolean(state.sessionProjectSaving),
          "aria-haspopup": "listbox",
          "aria-expanded": String(state.projectMenuOpen),
          "aria-label": allowWorkspaceAdd ? tr("overlay.switchWorkspaceAria") : tr("overlay.switchProjectAria"),
        },
        [el("span", { text: state.selectedProjectId || dash.projects[0]?.id || "" }), chev]
      );
      trigger.addEventListener("click", () => {
        if (state.sessionProjectSaving) return;
        state.projectMenuOpen = !state.projectMenuOpen;
        if (!state.projectMenuOpen) state.removingProjectConfirmId = null;
        renderTop();
      });

      const wrap = el("div", { class: "gb-select-wrap" }, [trigger]);
      if (state.projectMenuOpen) {
        const curSessForMenu = currentChatSession(dash);
        const menu = el("div", { class: "gb-proj-menu", role: "listbox", "aria-label": tr("overlay.selectWorkspaceAria") });
        for (const p of dash.projects) {
          const selected = p.id === state.selectedProjectId;
          const boundToSession = Boolean(curSessForMenu?.project && curSessForMenu.project === p.id);
          const confirmingThis = allowWorkspaceRemove && state.removingProjectConfirmId === p.id;
          const busyRemovingThis = state.removingProjectId === p.id;
          if (confirmingThis) {
            const confirmBtn = el("button", {
              type: "button",
              class: "gb-proj-confirm-ok",
              "data-action": "confirm-workspace-remove",
              "data-project-id": p.id,
              disabled: busyRemovingThis,
              title: tr("overlay.removeWsConfirmTitle"),
              text: busyRemovingThis ? tr("overlay.removing") : tr("overlay.confirmRemove"),
            });
            confirmBtn.addEventListener("click", (ev) => {
              ev.stopPropagation();
              confirmRemoveWorkspace(p.id);
            });
            const cancelBtn = el("button", {
              type: "button",
              class: "gb-proj-confirm-cancel",
              "data-action": "cancel-workspace-remove",
              disabled: busyRemovingThis,
              text: tr("overlay.cancel"),
            });
            cancelBtn.addEventListener("click", (ev) => {
              ev.stopPropagation();
              state.removingProjectConfirmId = null;
              renderTop();
            });
            menu.append(
              el("div", { class: "gb-proj-confirm-row", role: "group", "aria-label": tr("overlay.removeWsAria", { id: p.id }) }, [
                el("span", {
                  class: "gb-proj-confirm-text",
                  title: tr("overlay.removeWsPromptTitle", { id: p.id }),
                  text: tr("overlay.removeWsPrompt", { id: p.id }),
                }),
                el("div", { class: "gb-proj-confirm-acts" }, [confirmBtn, cancelBtn]),
              ])
            );
            continue;
          }

          const item = el(
            "button",
            {
              type: "button",
              class: "gb-proj-item",
              role: "option",
              disabled: Boolean(state.sessionProjectSaving),
              "aria-selected": String(selected),
              title: p.path || p.id,
            },
            [
              el("span", { class: "gb-proj-item-main" }, [
                el("span", { class: "gb-proj-item-name", text: p.id }),
                boundToSession ? el("span", { class: "gb-proj-default", text: tr("overlay.sessionBoundBadge") }) : null,
                p.isDefault ? el("span", { class: "gb-proj-default", text: tr("overlay.defaultBadge") }) : null,
                p.driveRootDisabled ? el("span", { class: "gb-proj-default", text: tr("overlay.driveRootDisabledBadge") }) : null,
              ]),
              selected ? el("span", { class: "gb-chip-dot" }) : null,
            ]
          );
          item.addEventListener("click", () => {
            if (state.sessionProjectSaving) return;
            state.projectMenuOpen = false;
            state.riskConfirm = null;
            state.workspaceAddForm = null;
            state.removingProjectConfirmId = null;
            submitSessionProject(p.id);
          });

          if (!allowWorkspaceRemove) {
            menu.append(item);
          } else {
            const delBtn = el(
              "button",
              {
                type: "button",
                class: "gb-proj-del-btn",
                "data-action": "request-workspace-remove",
                "data-project-id": p.id,
                disabled: Boolean(state.removingProjectId),
                title: tr("overlay.removeWsBtnTitle", { id: p.id }),
                "aria-label": tr("overlay.removeWsBtnAria", { id: p.id }),
              },
              [svgIcon("trash", 12)]
            );
            delBtn.addEventListener("click", (ev) => {
              ev.stopPropagation();
              state.removingProjectConfirmId = p.id;
              renderTop();
            });
            menu.append(el("div", { class: "gb-proj-row" }, [item, delBtn]));
          }
        }
        if (canUnbindSessionProj) {
          const defProj = dash.projects.find((p) => p.isDefault) ?? dash.projects[0];
          menu.append(el("div", { class: "gb-proj-sep", role: "separator" }));
          const unbindItem = el(
            "button",
            {
              type: "button",
              class: "gb-proj-item",
              role: "option",
              "data-action": "unbind-session-project",
              disabled: Boolean(state.sessionProjectSaving),
              title: tr("overlay.sessionProjectUnbindTitle", { name: defProj?.id || "" }),
            },
            [
              el("span", { class: "gb-proj-item-main" }, [
                el("span", { class: "gb-proj-item-name", text: tr("overlay.sessionProjectUnbind") }),
                defProj ? el("span", { class: "gb-proj-default", text: defProj.id }) : null,
              ]),
            ]
          );
          unbindItem.addEventListener("click", () => {
            if (state.sessionProjectSaving) return;
            state.projectMenuOpen = false;
            state.riskConfirm = null;
            state.workspaceAddForm = null;
            state.removingProjectConfirmId = null;
            submitSessionProject(null);
          });
          menu.append(unbindItem);
        }
        if (allowWorkspaceAdd) {
          menu.append(el("div", { class: "gb-proj-sep", role: "separator" }));
          const addItem = el(
            "button",
            {
              type: "button",
              class: "gb-proj-item gb-proj-add",
              "data-action": "open-workspace-add",
            },
            [el("span", { text: tr("overlay.addWorkspaceBtn") })]
          );
          addItem.addEventListener("click", () => openWorkspaceAddForm());
          menu.append(addItem);
        }
        wrap.append(menu);
      }
      titleWrap.append(wrap);
    } else if (isSettings && dash && dash.service?.state === "ready" && dash.projects.length === 0 && allowWorkspaceAdd && !state.workspaceAddForm) {
      const addTrigger = el(
        "button",
        {
          type: "button",
          class: "gb-proj-trigger",
          disabled: state.sessionProjectSaving,
          "data-accent": "cobalt",
          "data-action": "open-workspace-add",
          "aria-label": tr("overlay.wsAddTitle"),
        },
        [el("span", { text: tr("overlay.addWorkspaceBtn") })]
      );
      addTrigger.addEventListener("click", () => openWorkspaceAddForm());
      titleWrap.append(addTrigger);
    } else if (isSettings && state.selectedProjectId) {
      titleWrap.append(el("span", { class: "gb-chip", text: state.selectedProjectId }));
    }

    const hasExternalNav = Boolean(desktop && transport.externalNav);
    const headActions = [];
    if (isSettings && svcReady && !needsPair && !hasExternalNav) {
      const repairBtn = el(
        "button",
        {
          type: "button",
          class: "gb-mini-btn",
          "data-action": "open-setup-drawer",
          title: tr("overlay.repairMcp"),
          "aria-label": tr("overlay.repairMcp"),
        },
        [svgIcon("terminal", 14)]
      );
      repairBtn.addEventListener("click", () => {
        state.autoExitSetupOnPair = false;
        openOrToggleDrawer("setup");
      });
      headActions.push(repairBtn);

      const recordsSwitchBtn = el(
        "button",
        {
          type: "button",
          class: "gb-mini-btn",
          "data-action": "open-records-drawer",
          title: tr("overlay.viewRecords"),
          "aria-label": tr("overlay.viewRecords"),
        },
        [svgIcon("clock", 14)]
      );
      recordsSwitchBtn.addEventListener("click", () => openOrToggleDrawer("records"));
      headActions.push(recordsSwitchBtn);
    }

    if (!hasExternalNav) {
      const closeBtn = el("button", { type: "button", class: "gb-mini-btn", title: tr("overlay.closeEsc"), "aria-label": tr("overlay.close") }, [
        svgIcon("close", 14),
      ]);
      closeBtn.addEventListener("click", () => {
        if (desktop) return transport.closeDrawer();
        closeDrawerWithSmoothIsland();
      });
      headActions.push(closeBtn);
    }

    const showDrawerHead = !hasExternalNav || (isSettings && !needsPair);
    if (showDrawerHead) {
      drawer.append(
        el("div", { class: "gb-drawer-head" }, [
          titleWrap,
          headActions.length > 0
            ? el("div", { style: "display:inline-flex;align-items:center;gap:4px;" }, headActions)
            : null,
        ])
      );
    }
    const body = el("div", { class: "gb-drawer-body" });

    if (isSetup || state.transportError) {
      body.append(renderSetupGuideContent());
    } else if (!dash) {
      body.append(el("div", { class: "gb-empty", text: tr("overlay.loading") }));
    } else if (isSettings) {
      const updateBanner = renderUpdateBannerNode();
      if (updateBanner) body.append(updateBanner);
      const notInstalled = dash.enforcement !== "active";
      if (dash.service?.state !== "ready") {
        body.append(renderSetupGuideContent());
      } else if (state.workspaceAddForm) {
        body.append(renderWorkspaceAddBox());
      } else if (dash.projects.length === 0) {
        if (allowWorkspaceAdd) {
          const addBtn = el(
            "button",
            {
              type: "button",
              class: "gb-btn-primary",
              "data-action": "open-workspace-add",
            },
            [el("span", { text: tr("overlay.addWorkspaceBtn") })]
          );
          addBtn.addEventListener("click", () => openWorkspaceAddForm());
          body.append(
            el("div", { class: "gb-empty-box" }, [
              el("div", { class: "gb-empty-title", text: tr("overlay.noWsTitle") }),
              el("p", {
                class: "gb-empty-sub",
                text: tr("overlay.noWsDesc"),
              }),
              addBtn,
            ])
          );
        } else {
          body.append(el("div", { class: "gb-empty", text: tr("overlay.noProjectHint", { path: sampleProjectPath() }) }));
        }
      } else if (!notInstalled && dash.connections.length === 0) {
        body.append(renderSetupGuideContent());
      } else if (state.riskConfirm) {
        // 统一的风险勾选确认页（打钩后才可点确认）
        body.append(renderRiskConfirmBox());
      } else {
        const project = dash.projects.find((p) => p.id === state.selectedProjectId) ?? dash.projects[0];
        if (project.driveRootDisabled && typeof transport.setDriveRoots === "function") {
          body.append(renderDriveRootsControl(state, applyDriveRoots, renderTop, true));
        }
        const installedPlugins = Array.isArray(dash.plugins) ? dash.plugins : [];
        const draft = state.policyDraft;
        const saving = state.policySaveState === "saving";
        const effectivePolicy = state.policyBaseline || draft;
        const summary = describePolicySummary(effectivePolicy, project, installedPlugins);
        const simpleMode = summary.mode;

        if ((!desktop || currentChatSession(dash)) && dash?.capabilities?.sessionModes && typeof transport.setSessionMode === "function") {
          const curSess = currentChatSession(dash);
          const curMode = curSess?.mode || "inherit";
          const canSwitch = Boolean(curSess) && !state.sessionModeSaving;
          const seg = el("div", { class: "gb-session-seg", role: "group", "aria-label": tr("overlay.sessionPermTitle") });
          for (const opt of SESSION_MODE_OPTIONS) {
            const btn = el("button", {
              type: "button",
              class: "gb-session-seg-btn",
              "data-action": "session-mode",
              "data-mode": opt.value,
              "aria-pressed": String(curMode === opt.value),
              disabled: !canSwitch,
              text: tr(opt.labelKey),
            });
            btn.addEventListener("click", () => {
              if (opt.value !== curMode) submitSessionMode(opt.value);
            });
            seg.append(btn);
          }
          body.append(
            el("div", { class: "gb-session-box", "data-section": "session-mode" }, [
              el("div", { class: "gb-session-head" }, [
                el("h4", { class: "gb-session-title", text: tr("overlay.sessionPermTitle") }),
                curSess && curMode !== "inherit"
                  ? el("span", {
                      class: "gb-chip",
                      "data-tone": curMode === "disabled" ? "danger" : "cobalt",
                      text: SESSION_MODE_BADGE_KEYS[curMode] ? tr(SESSION_MODE_BADGE_KEYS[curMode]) : curMode,
                    })
                  : null,
              ]),
              seg,
              el("p", {
                class: "gb-session-hint",
                text: curSess
                  ? tr("overlay.sessionPermDescActive")
                  : tr("overlay.sessionPermDescNoTicket"),
              }),
            ])
          );
        }

        // 1. 默认摘要：审批 / 自动放行（完全放开）二选一
        const approveCard = el(
          "button",
          {
            type: "button",
            class: "gb-mode-card",
            role: "radio",
            "aria-checked": String(simpleMode === "approve"),
            disabled: saving,
          },
          [
            el("span", { class: "gb-mode-head" }, [
              el("span", { class: "gb-mode-title" }, [
                el("span", { class: "gb-icon-badge", "data-tone": simpleMode === "approve" ? "cobalt" : "neutral" }, [
                  svgIcon("shield", 13),
                ]),
                tr("overlay.modeApproveTitle"),
              ]),
              simpleMode === "approve"
                ? el("span", { class: "gb-chip", "data-tone": "cobalt", text: tr("overlay.enabledBadge") })
                : null,
            ]),
            el("span", {
              class: "gb-mode-desc",
              text: tr("overlay.modeApproveDesc"),
            }),
          ]
        );
        approveCard.addEventListener("click", () => applyApproveMode());

        const autoCard = el(
          "button",
          {
            type: "button",
            class: "gb-mode-card",
            role: "radio",
            "aria-checked": String(simpleMode === "auto"),
            "data-auto": "true",
            disabled: saving,
          },
          [
            el("span", { class: "gb-mode-head" }, [
              el("span", { class: "gb-mode-title" }, [
                el("span", { class: "gb-icon-badge", "data-tone": simpleMode === "auto" ? "auto" : "neutral" }, [
                  svgIcon("bolt", 13),
                ]),
                tr("overlay.modeAutoTitle"),
              ]),
              simpleMode === "auto"
                ? el("span", { class: "gb-chip", "data-tone": "auto", text: tr("overlay.enabledBadge") })
                : null,
            ]),
            el("span", {
              class: "gb-mode-desc",
              text: tr("overlay.modeAutoDesc"),
            }),
          ]
        );
        autoCard.addEventListener("click", () => {
          if (simpleMode === "auto") return;
          state.riskConfirm = { kind: "auto_all", checked: false };
          renderTop();
        });

        body.append(
          el("div", { class: "gb-mode-grid", role: "radiogroup", "aria-label": tr("overlay.permModeAria") }, [
            approveCard,
            autoCard,
          ])
        );

        if (simpleMode === "custom") {
          const summaryText = summary.detail
            ? tr("overlay.activePolicyWithDetail", { label: summary.label, detail: summary.detail })
            : tr("overlay.activePolicy", { label: summary.label });
          body.append(
            el("div", {
              class: "gb-custom-summary",
              "data-elevated": String(Boolean(summary.elevated)),
              text: state.policyDirty ? `${summaryText}${tr("overlay.unsavedSuffix")}` : summaryText,
            })
          );
        }

        // 2. 摘要区开关：允许单独开启/关闭「自动跳过网页权限确认」（开启时弹出完整风险确认框）
        const skipToggle = el("button", {
          type: "button",
          class: "gb-toggle-pill",
          role: "switch",
          "aria-checked": String(state.skipWebConsent),
          "aria-label": tr("overlay.skipWebLabel"),
        });
        skipToggle.addEventListener("click", () => {
          if (state.skipWebConsent) {
            setSkipWebConsent(false);
            renderAll();
          } else {
            state.riskConfirm = { kind: "skip_web", checked: false };
            renderTop();
          }
        });

        if (!desktop) body.append(
          el("div", { class: "gb-switch-row", "data-on": String(state.skipWebConsent) }, [
            el("div", { class: "gb-switch-left" }, [
              el("span", { class: "gb-icon-badge", "data-tone": state.skipWebConsent ? "cobalt" : "neutral" }, [
                svgIcon("cloud", 13),
              ]),
              el("div", { class: "gb-switch-info" }, [
                el("div", { class: "gb-switch-title", text: tr("overlay.skipWebLabel") }),
              ]),
            ]),
            skipToggle,
          ])
        );

        if (state.policySaveState === "error") {
          const errRow = el(
            "div",
            { style: "display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;" },
            [el("span", { style: "font-size:12px;color:var(--danger);", text: state.policySaveMessage })]
          );
          if (state.policySaveCode === "revision_conflict") {
            const reloadBtn = el("button", { type: "button", class: "gb-btn-ghost", text: tr("overlay.reloadConfig") });
            reloadBtn.addEventListener("click", () => refreshAll(true, false));
            errRow.append(reloadBtn);
          }
          body.append(errRow);
        }

        // 3. 全部细粒度控制默认收起在「更多设置」
        const moreChev = svgIcon("chevRight", 12, "gb-chev");
        moreChev.setAttribute("data-open", String(state.moreSettingsOpen));
        const moreBtn = el(
          "button",
          {
            type: "button",
            class: "gb-more-toggle",
            "aria-expanded": String(state.moreSettingsOpen),
          },
          [
            moreChev,
            el("span", { text: state.moreSettingsOpen ? tr("overlay.hideMoreSettings") : tr("overlay.moreSettings") }),
          ]
        );
        moreBtn.addEventListener("click", () => {
          state.moreSettingsOpen = !state.moreSettingsOpen;
          state.confirmDesktopAuth = null;
          state.driveRootsConfirm = false;
          renderTop();
        });
        body.append(moreBtn);

        if (state.moreSettingsOpen) {
          const adv = el("div", { class: "gb-advanced-wrap" });

          if (dash.connections.length > 1) {
            const connSel = el("select", { class: "gb-select", "aria-label": tr("overlay.connIdentityAria") });
            for (const c of dash.connections) {
              const opt = el("option", { value: c.id, text: c.label || c.id });
              if (c.id === state.selectedConnectionId) opt.selected = true;
              connSel.append(opt);
            }
            connSel.addEventListener("change", () => {
              state.selectedConnectionId = connSel.value;
              state.preferredConnectionId = connSel.value;
              transport.setPreferredConnectionId?.(connSel.value);
              syncPolicySelection(true);
              renderAll();
            });
            adv.append(el("div", {}, [el("span", { class: "gb-select-wrap" }, [connSel])]));

            const current = dash.connections.find(c => c.id === state.selectedConnectionId);
            if (current && transport.setConnectionName) {
              const form = connectionNameForm(current, tr, transport.setConnectionName, () => {
                state.nameDrafts.delete(current.id);
                return refreshAll(false);
              });
              const input = form.querySelector("input");
              input.setAttribute("data-field", "connection-name");
              input.value = state.nameDrafts.get(current.id) ?? "";
              input.addEventListener("input", () => state.nameDrafts.set(current.id, input.value));
              adv.append(el("div", { text: tr("connection.label") }), form);
            }
          }

          if (curSessForHeader?.number && transport.setSessionName) {
            const { number, name } = curSessForHeader;
            const title = tr("session.label", { number });
            const form = connectionNameForm({ id: number, label: name || title }, tr,
              transport.setSessionName, () => {
                state.nameDrafts.delete(number);
                return refreshAll(false);
              });
            const input = form.querySelector("input");
            input.setAttribute("data-field", "session-name");
            input.value = state.nameDrafts.get(number) ?? "";
            input.addEventListener("input", () => state.nameDrafts.set(number, input.value));
            adv.append(el("div", { text: title }), form);
          }

          const setField = (k, v) => {
            draft[k] = v;
            state.policyDirty = JSON.stringify(draft) !== state.policyBaseline;
            state.policySaveState = "idle";
            renderTop();
          };
          const setTask = (taskName, v) => {
            draft.tasks = { ...(draft.tasks ?? {}), [taskName]: v };
            state.policyDirty = JSON.stringify(draft) !== state.policyBaseline;
            state.policySaveState = "idle";
            renderTop();
          };
          const setPlugin = (permKey, v) => {
            draft.plugins = { ...(draft.plugins ?? {}), [permKey]: v };
            state.policyDirty = JSON.stringify(draft) !== state.policyBaseline;
            state.policySaveState = "idle";
            renderTop();
          };
          const makeRow = (name, sub, value, onPick, warn = false) =>
            el("div", { class: "gb-prow" }, [
              el("div", { class: "gb-prow-info" }, [
                el("div", { class: "gb-prow-name", text: name }),
                sub ? el("div", { class: warn ? "gb-prow-sub warn" : "gb-prow-sub", text: sub }) : null,
              ]),
              renderTri(value, saving, onPick),
            ]);

          const hasCommandCap = supportsCommandPolicy(dash, draft);
          const removeCmdPrefix = (prefix) => {
            draft.commandAllowPrefixes = sanitizeCommandPrefixes(
              (draft.commandAllowPrefixes ?? []).filter((p) => p !== prefix)
            );
            state.policyDirty = JSON.stringify(draft) !== state.policyBaseline;
            state.policySaveState = "idle";
            renderTop();
          };
          const leftRows = [
            el("h4", { class: "gb-box-title", text: tr("overlay.finePermTitle", { path: project.path }) }),
            makeRow(tr("overlay.permRead"), tr("overlay.permReadDesc"), draft.read, (v) => setField("read", v)),
            makeRow(tr("overlay.permWrite"), tr("overlay.permWriteDesc"), draft.write, (v) => setField("write", v)),
          ];
          if (hasCommandCap) {
            leftRows.push(
              makeRow(
                tr("overlay.permCmd"),
                tr("overlay.permCmdDesc"),
                draft.command ?? "deny",
                (v) => setField("command", v),
                draft.command === "allow"
              )
            );
            const prefixes = sanitizeCommandPrefixes(draft.commandAllowPrefixes);
            if (prefixes.length > 0 && draft.command === "ask") {
              leftRows.push(
                el("div", { class: "gb-prefix-bar", "aria-label": tr("overlay.allowedPrefixesAria") }, [
                  el("span", { class: "gb-prefix-label", text: tr("overlay.allowedPrefixesLabel") }),
                  ...prefixes.map((prefix) => {
                    const delBtn = el("button", {
                      type: "button",
                      class: "gb-prefix-del",
                      disabled: saving,
                      title: tr("overlay.revokePrefixTitle", { prefix }),
                      "aria-label": tr("overlay.revokePrefixTitle", { prefix }),
                      text: "×",
                    });
                    delBtn.addEventListener("click", () => removeCmdPrefix(prefix));
                    return el("span", { class: "gb-prefix-chip" }, [el("span", { text: prefix }), delBtn]);
                  }),
                ])
              );
            }
          }
          for (const t of project.tasks) {
            leftRows.push(makeRow(tr("overlay.taskRow", { name: t }), "", draft.tasks?.[t] ?? "deny", (v) => setTask(t, v)));
          }
          const leftBox = el("div", { class: "gb-box" }, leftRows);

          const rightBox = el("div", { class: "gb-box gb-box-danger" }, [
            el("h4", { class: "gb-box-title", text: tr("overlay.highRiskTitle") }),
            makeRow(tr("overlay.permDelete"), tr("overlay.permDeleteDesc"), draft.delete, (v) => setField("delete", v)),
            makeRow(tr("overlay.permPush"), tr("overlay.permPushDesc"), draft.push, (v) => setField("push", v)),
            makeRow(tr("overlay.permPower"), tr("overlay.permPowerDesc"), draft.power, (v) => setField("power", v), true),
          ]);

          adv.append(el("div", { class: "gb-perm-cols" }, [leftBox, rightBox]));

          // 仅当后端加载了可选插件（如 Godot 扩展包）时才动态渲染插件权限分组
          if (installedPlugins.length > 0) {
            const pluginBox = el("div", { class: "gb-box" }, [
              el("h4", { class: "gb-box-title", text: tr("overlay.pluginsTitle", { count: installedPlugins.length }) }),
              ...installedPlugins.map((pl) =>
                makeRow(
                  pl.name || pl.id,
                  pl.description || tr("overlay.pluginFallbackDesc", { key: pl.permissionKey }),
                  draft.plugins?.[pl.permissionKey] ?? "deny",
                  (v) => setPlugin(pl.permissionKey, v),
                  pl.risk === "high"
                )
              ),
            ]);
            adv.append(pluginBox);
          }

          const footActions = el("div", { class: "gb-apr-actions" });
          if (state.policyDirty && !saving) {
            const resetBtn = el("button", { type: "button", class: "gb-btn-ghost", text: tr("overlay.reset") });
            resetBtn.addEventListener("click", () => {
              state.policyDraft = JSON.parse(state.policyBaseline);
              state.policyDirty = false;
              renderTop();
            });
            footActions.append(resetBtn);
          }
          const saveBtn = el("button", {
            type: "button",
            class: "gb-btn-primary",
            disabled: notInstalled || saving || !state.policyDirty,
            text: notInstalled ? tr("overlay.backendNotConnected") : saving ? tr("overlay.saving") : tr("overlay.saveFineSettings"),
          });
          saveBtn.addEventListener("click", () => savePolicyObject(state.policyDraft));
          footActions.append(saveBtn);

          adv.append(
            el("div", { class: "gb-perm-foot" }, [
              el("span", {
                style: "font-size:11.5px;color:var(--ink-muted);",
                text: notInstalled
                  ? tr("overlay.previewNotEnforced")
                  : state.policyDirty
                    ? tr("overlay.unsavedChanges")
                    : tr("overlay.policyVersion", { rev: state.policyRevision }),
              }),
              footActions,
            ])
          );

          // Gemini 网页 @ 菜单挂载的目标连接名称（供「激活工具」按钮精准选中）
          const connInput = el("input", {
            type: "text",
            class: "gb-ws-input",
            value: state.connectorNameDraft,
            placeholder: tr("overlay.connNamePlaceholder", { name: defaultConnectorName }),
            "aria-label": tr("overlay.connNameAria"),
            "data-field": "connector-name",
          });
          connInput.addEventListener("input", () => {
            state.connectorNameDraft = connInput.value;
          });
          const saveConnectorName = () => {
            const next = normalizeConnectorName(connInput.value);
            setConnectorName(next);
            showToast(tr("overlay.connNameSaved", { name: effectiveConnectorName() }), "ok");
            renderAll();
          };
          connInput.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter") {
              ev.preventDefault();
              saveConnectorName();
            }
          });
          const connSaveBtn = el("button", {
            type: "button",
            class: "gb-btn-ghost",
            "data-action": "save-connector-name",
            text: tr("overlay.save"),
          });
          connSaveBtn.addEventListener("click", saveConnectorName);

          const connectorBox = el("div", { class: "gb-box", "data-section": "connector-name" }, [
            el("h4", { class: "gb-box-title", text: tr("overlay.connNameBoxTitle") }),
            el("div", { class: "gb-connector-inline-form" }, [connInput, connSaveBtn]),
            el("div", {
              style: "font-size:11.5px;color:var(--ink-muted);margin-top:6px;line-height:1.45;",
              text: tr("overlay.connNameBoxHint", { name: defaultConnectorName }),
            }),
          ]);
          adv.append(connectorBox);

          // 界面语言切换（与侧边栏、桌面托盘和后端共享偏好）
          const langSel = el("select", {
            class: "gb-select",
            "aria-label": tr("lang.toggleAria"),
            "data-field": "ui-language",
          });
          const curLangPref = getLangPref();
          for (const opt of LANG_OPTIONS) {
            const label = opt.labelKey ? tr(opt.labelKey) : opt.label;
            const o = el("option", { value: opt.code, text: label });
            if (opt.code === curLangPref) o.selected = true;
            langSel.append(o);
          }
          langSel.value = curLangPref;
          langSel.addEventListener("change", () => {
            const next = langSel.value;
            setLangPref(next);
            if (typeof transport.setLanguage === "function") {
              transport.setLanguage(next).catch(() => {});
            }
            const optObj = LANG_OPTIONS.find((x) => x.code === next);
            const label = !optObj || optObj.labelKey ? tr(optObj?.labelKey || "lang.auto") : optObj.label;
            showToast(tr("lang.saved", { current: label }), "ok");
            renderAll();
          });
          const langBox = el("div", { class: "gb-box", "data-section": "ui-language" }, [
            el("h4", { class: "gb-box-title", text: tr("overlay.langBoxTitle") }),
            langSel,
            el("div", {
              style: "font-size:11.5px;color:var(--ink-muted);margin-top:6px;line-height:1.45;",
              text: tr("overlay.langBoxHint"),
            }),
          ]);
          adv.append(langBox);

          if (typeof transport.notifyCompletion === "function") {
            const notifyToggle = el("button", {
              type: "button",
              class: "gb-toggle-pill",
              role: "switch",
              "data-action": "toggle-completion-notify",
              "aria-checked": String(state.completionNotificationsEnabled),
              "aria-label": tr("overlay.notifyBoxTitle"),
            });
            notifyToggle.addEventListener("click", async () => {
              const next = !state.completionNotificationsEnabled;
              notifyToggle.disabled = true;
              try {
                await transport.setCompletionNotifications(next);
                applyCompletionNotifications(next);
              } catch {
                if (!destroyed) showToast(tr("overlay.notifySaveFailed"), "error");
              } finally {
                notifyToggle.disabled = false;
              }
            });
            const testNotifyBtn = el("button", {
              type: "button",
              class: "gb-btn-ghost",
              "data-action": "test-completion-notify",
              text: tr("overlay.notifyTestBtn"),
            });
            testNotifyBtn.addEventListener("click", async () => {
              testNotifyBtn.disabled = true;
              try {
                const res = await transport.notifyCompletion({
                  title: tr("overlay.notifyDoneTitle"),
                  message: tr("overlay.notifyTestBody"),
                });
                if (res?.denied) {
                  showToast(tr("overlay.notifyTestDenied"), "error");
                } else if (res?.notified) {
                  showToast(tr("overlay.notifyTestOk"), "ok");
                } else {
                  showToast(tr("overlay.notifyTestFailed", { reason: res?.reason || "unknown" }), "error");
                }
              } catch (err) {
                showToast(tr("overlay.notifyTestFailed", { reason: err?.message || "unknown" }), "error");
              } finally {
                testNotifyBtn.disabled = false;
              }
            });
            const notifyBox = el("div", { class: "gb-box", "data-section": "completion-notify" }, [
              el("div", { class: "gb-switch-row", "data-on": String(state.completionNotificationsEnabled) }, [
                el("div", { class: "gb-switch-info" }, [
                  el("div", { class: "gb-switch-title", text: tr("overlay.notifyBoxTitle") }),
                  el("div", { class: "gb-switch-detail", text: tr("overlay.notifyBoxHint") }),
                ]),
                notifyToggle,
              ]),
              testNotifyBtn,
            ]);
            adv.append(notifyBox);
          }

          if (!desktop) {
            const replaceNativeToggle = el("button", {
              type: "button",
              class: "gb-toggle-pill",
              role: "switch",
              "data-action": "toggle-replace-native-steps",
              "aria-checked": String(state.replaceNativeSteps),
              "aria-label": tr("overlay.replaceNativeStepsTitle"),
            });
            replaceNativeToggle.addEventListener("click", () => {
              setReplaceNativeSteps(!state.replaceNativeSteps);
            });
            const replaceNativeBox = el("div", { class: "gb-box", "data-section": "replace-native-steps" }, [
              el("div", { class: "gb-switch-row", "data-on": String(state.replaceNativeSteps) }, [
                el("div", { class: "gb-switch-info" }, [
                  el("div", { class: "gb-switch-title", text: tr("overlay.replaceNativeStepsTitle") }),
                  el("div", { class: "gb-switch-detail", text: tr("overlay.replaceNativeStepsHint") }),
                ]),
                replaceNativeToggle,
              ]),
            ]);
            adv.append(replaceNativeBox);
          }

          if (!project.driveRootDisabled && typeof transport.setDriveRoots === "function" &&
              typeof dash.driveRootsAllowed === "boolean") {
            adv.append(renderDriveRootsControl(state, applyDriveRoots, renderTop, true));
          }

          body.append(adv);
        }
      }
      if (!transport.managed && (state.moreSettingsOpen || !dash.projects?.length || !svcReady)) {
        const connCard = renderConnectionSettingsCard(dash);
        body.append(connCard || desktopLinkSettings(dash));
      }
      body.append(renderVersionFooterNode());
    } else if (isNotes) {
      const notes = Array.isArray(dash.ownerNotes) ? dash.ownerNotes : [];
      const connections = Array.isArray(dash.connections) ? dash.connections : [];
      const submitting = state.noteSubmitting;

      const wrap = el("div", { class: "gb-notes-wrap" });

      const curPath = currentChatPath();
      const curSess = currentChatSession(dash);
      const canScopeSession = Boolean(!isHomeUrlPath(curPath) && curSess);
      const effectiveScope = canScopeSession && state.noteScope !== "global" ? "session" : "global";

      const scopeSeg = canScopeSession
        ? (() => {
            const sessBtn = el("button", {
              type: "button",
              class: "gb-notes-seg-btn",
              "data-scope": "session",
              "aria-pressed": String(effectiveScope === "session"),
              disabled: submitting,
              text: tr("overlay.noteScopeSession"),
            });
            const globalBtn = el("button", {
              type: "button",
              class: "gb-notes-seg-btn",
              "data-scope": "global",
              "aria-pressed": String(effectiveScope === "global"),
              disabled: submitting,
              text: tr("overlay.noteScopeGlobal"),
            });
            sessBtn.addEventListener("click", () => {
              state.noteScope = "session";
              renderTop();
            });
            globalBtn.addEventListener("click", () => {
              state.noteScope = "global";
              renderTop();
            });
            return el("div", { class: "gb-notes-seg", role: "group", "aria-label": tr("overlay.noteScopeAria") }, [sessBtn, globalBtn]);
          })()
        : null;

      const visibleNotes = notes.filter((n) => {
        if (n.scope === "session" && n.sessionPath && !isHomeUrlPath(curPath)) {
          return n.sessionPath === curPath;
        }
        return true;
      });
      const queuedCount = visibleNotes.filter((n) => n.status === "queued").length;
      if (scopeSeg || queuedCount > 0) {
        wrap.append(
          el("div", { class: "gb-notes-bar" }, [
            scopeSeg,
            queuedCount > 0 ? el("span", { class: "gb-chip", "data-tone": "cobalt", text: tr("overlay.noteQueuedCount", { count: queuedCount }) }) : null,
          ])
        );
      }
      wrap.append(
        el("p", {
          class: "gb-notes-hint",
          "data-mode": "note",
          text: tr("overlay.noteNormalHint"),
        })
      );

      if (connections.length > 1 && effectiveScope !== "session") {
        const sel = el("select", {
          class: "gb-notes-select",
          "aria-label": tr("overlay.noteTargetConnAria"),
          disabled: submitting,
        });
        sel.append(el("option", { value: "*", text: tr("overlay.noteAllConns") }));
        for (const c of connections) {
          sel.append(el("option", { value: c.id, text: c.label || c.id }));
        }
        sel.value = connections.some((c) => c.id === state.noteCid) ? state.noteCid : "*";
        sel.addEventListener("change", () => {
          state.noteCid = sel.value || "*";
        });
        wrap.append(sel);
      }

      const sendBtn = el("button", {
        type: "button",
        class: "gb-btn-primary",
        "data-action": "gb-note-send",
        disabled: submitting || !state.noteDraft.trim(),
        text: submitting ? tr("overlay.noteSending") : tr("overlay.noteSendNote"),
      });
      const textarea = el("textarea", {
        class: "gb-notes-textarea",
        rows: "2",
        "data-gb-note-input": "1",
        disabled: submitting,
        placeholder: tr("overlay.noteNormalPlaceholder"),
        "aria-label": tr("overlay.noteInputAria"),
      });
      textarea.value = state.noteDraft;
      textarea.addEventListener("input", () => {
        state.noteDraft = textarea.value;
        sendBtn.disabled = submitting || !textarea.value.trim();
      });
      textarea.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          if (!submitting && textarea.value.trim()) submitEnqueueNote();
        }
      });
      sendBtn.addEventListener("click", () => submitEnqueueNote());

      wrap.append(
        el("div", { class: "gb-notes-composer" }, [
          textarea,
          el("div", { class: "gb-notes-actions" }, [sendBtn]),
        ])
      );

      if (visibleNotes.length === 0) {
        wrap.append(el("div", { class: "gb-empty", text: tr("overlay.noteEmpty") }));
      } else {
        const list = el("div", { class: "gb-notes-list", "aria-label": tr("overlay.noteListAria") });
        const connMap = new Map(connections.map((c) => [c.id, c.label || c.id]));
        for (const note of visibleNotes.slice(0, 10)) {
          const stRaw = OWNER_NOTE_STATUS_META[note.status];
          const stMeta = stRaw ? { label: tr(stRaw.labelKey), tone: stRaw.tone } : { label: note.status, tone: "neutral" };
          const isSteer = note.mode === "steer";
          const sender = String(note.from ?? "").trim();
          const isAgentSender = Boolean(sender && sender.toLowerCase() !== "owner");
          const cancelling = state.cancellingNoteIds.has(note.id);
          const tagChildren = [
            el("span", {
              class: "gb-chip",
              "data-tone": isSteer ? "danger" : "neutral",
              text: isSteer ? tr("overlay.noteTagSteer") : tr("overlay.noteTagNote"),
            }),
            el("span", { class: "gb-chip", "data-tone": stMeta.tone, text: stMeta.label }),
          ];
          if (note.scope === "global") {
            tagChildren.push(el("span", { class: "gb-chip", "data-tone": "neutral", text: tr("overlay.noteTagBroadcast") }));
          } else if (note.scope === "session") {
            tagChildren.push(el("span", { class: "gb-chip", "data-tone": "neutral", text: tr("overlay.noteScopeSession") }));
          }
          if (isAgentSender) {
            tagChildren.push(
              el("span", {
                class: "gb-chip",
                "data-tone": "cobalt",
                "data-sender": sender,
                text: tr("overlay.noteFrom", { sender }),
              })
            );
          }
          const row = el(
            "div",
            {
              class: "gb-note-row",
              "data-note-id": note.id,
              "data-status": note.status,
              "data-mode": note.mode,
              "data-from": sender || "owner",
            },
            [
              el("div", { class: "gb-note-head" }, [
                el("div", { class: "gb-note-tags" }, tagChildren),
                el("span", { class: "gb-note-time", text: formatTime(note.createdAt) }),
              ]),
              el("p", { class: "gb-note-text", text: note.text }),
            ]
          );

          const metaParts = [];
          if (note.deliveredTool) metaParts.push(tr("overlay.noteDelivered", { tool: formatAction(note.deliveredTool) }));
          if (note.cid && note.cid !== "*") metaParts.push(tr("overlay.noteConn", { conn: connMap.get(note.cid) || note.cid }));
          const canCancelNote =
            note.status === "queued" ||
            note.status === "unassigned" ||
            (note.scope === "global" && note.status === "delivered");
          if (metaParts.length > 0 || canCancelNote) {
            const foot = el("div", { class: "gb-note-foot" }, [
              el("span", { class: "gb-note-meta", text: metaParts.join(" · ") }),
            ]);
            if (canCancelNote && typeof transport.cancelNote === "function") {
              const cancelBtn = el("button", {
                type: "button",
                class: "gb-btn-ghost",
                "data-action": "gb-note-cancel",
                "data-note-id": note.id,
                disabled: cancelling,
                text: cancelling ? tr("overlay.noteCancelling") : tr("overlay.noteCancel"),
              });
              cancelBtn.addEventListener("click", () => submitCancelNote(note.id));
              foot.append(cancelBtn);
            }
            row.append(foot);
          }
          list.append(row);
        }
        wrap.append(list);
      }
      body.append(wrap);
    } else {
      if (state.activities.length === 0) {
        body.append(el("div", { class: "gb-empty", text: tr("overlay.recordsEmpty") }));
      } else {
        for (const a of state.activities) {
          const rawMeta = STATUS_META[a.status];
          const meta = rawMeta ? { label: tr(rawMeta.labelKey), tone: rawMeta.tone } : { label: a.status, tone: "neutral" };
          const row = el("div", { class: "gb-list-row" }, [
            el("div", { class: "gb-list-head" }, [
              el("strong", { text: formatAction(a.action, a.actionLabel) }),
              el("span", { class: "gb-chip", "data-tone": meta.tone, text: meta.label }),
            ]),
            el("div", {
              style: "font-size:11.5px;color:var(--ink-muted);margin-bottom:3px;",
              text: `${a.projectId || ""} · ${formatTime(a.createdAt)}`.replace(/^ · /, ""),
            }),
            el("div", { style: "font-size:12.5px;color:var(--ink-sec);", text: a.summary || "" }),
          ]);
          if (a.log) {
            const det = el("details", { class: "gb-log-details", open: state.expandedLogIds.has(a.id) }, [
              el("summary", { text: tr("overlay.recordsViewLog") }),
              el("pre", { class: "gb-log-pre", text: a.log }),
            ]);
            det.addEventListener("toggle", () => {
              if (det.open) state.expandedLogIds.add(a.id);
              else state.expandedLogIds.delete(a.id);
            });
            row.append(det);
          }
          body.append(row);
        }
        if (state.activityNextCursor) {
          const moreBtn = el("button", {
            type: "button",
            class: "gb-btn-ghost",
            disabled: state.loadingMoreActivity,
            text: state.loadingMoreActivity ? tr("overlay.recordsLoadingMore") : tr("overlay.recordsLoadMore"),
          });
          moreBtn.addEventListener("click", async () => {
            state.loadingMoreActivity = true;
            renderTop();
            try {
              const res = await transport.listActivity(state.activityNextCursor);
              const seen = new Set(state.activities.map((x) => x.id));
              for (const x of res.items ?? []) {
                if (!seen.has(x.id)) state.activities.push(x);
              }
              state.activityNextCursor = res.nextCursor ?? null;
            } catch (err) {
              showToast(err?.message || tr("overlay.recordsLoadFailed"), "error");
            } finally {
              state.loadingMoreActivity = false;
              renderTop();
            }
          });
          body.append(el("div", { style: "text-align:center;margin-top:4px;" }, [moreBtn]));
        }
      }
    }

    drawer.append(body);
    return drawer;
  }

  function syncHijackedCards(cards) {
    const shouldHide = new Set();
    for (const c of cards) {
      const hostEl = c.hideEl || c.cardEl;
      if (hostEl && hostEl.isConnected && !state.revealedCardEls.has(hostEl)) {
        shouldHide.add(hostEl);
      }
    }
    for (const elNode of document.querySelectorAll('[data-gb-hijacked="1"]')) {
      if (!shouldHide.has(elNode)) {
        elNode.removeAttribute("data-gb-hijacked");
      }
    }
    for (const hostEl of shouldHide) {
      if (hostEl.getAttribute("data-gb-hijacked") !== "1" && hostEl.getAttribute("data-gb-hijacked") !== "clicking") {
        hostEl.setAttribute("data-gb-hijacked", "1");
      }
    }
  }

  function safeClickHiddenCardButton(card, targetBtn) {
    const hostEl = card.hideEl || card.cardEl;
    const wasHidden = Boolean(hostEl && hostEl.getAttribute("data-gb-hijacked") === "1");
    if (hostEl) {
      hostEl.setAttribute("data-gb-hijacked", "clicking");
    }
    targetBtn.click();
    if (hostEl) {
      setTimeout(() => {
        if (hostEl.getAttribute("data-gb-hijacked") === "clicking") {
          hostEl.removeAttribute("data-gb-hijacked");
          if (wasHidden) scanWebConsent();
        }
      }, 360);
    }
  }

  function actOnWebConsentCard(card, kind) {
    if (!card) return;
    const targetBtn =
      kind === "once"
        ? card.buttons.onceEl || card.buttons.unspecifiedEl
        : kind === "persistent"
          ? card.buttons.persistentEl
          : card.buttons.denyEl;
    if (!targetBtn || !targetBtn.isConnected) {
      scanWebConsent();
      return;
    }
    const hostEl = card.hideEl || card.cardEl;
    state.handledCardEls.add(card.cardEl);
    if (hostEl) state.handledCardEls.add(hostEl);
    state.handledFingerprints.set(card.fingerprint, Date.now());
    state.detectedConsentCards = state.detectedConsentCards.filter(
      (c) => c.cardEl !== card.cardEl && (c.hideEl || c.cardEl) !== hostEl
    );
    safeClickHiddenCardButton(card, targetBtn);
    syncHijackedCards(state.detectedConsentCards);
    renderTop();
    renderBottom();
    // 网页卡放行后，后端可能会在 0.5~1.3 秒内生成需要本机确认的二次审批卡，主动快刷衔接
    if (kind === "once" || kind === "persistent") {
      setTimeout(() => refreshAll(false, true), 450);
      setTimeout(() => refreshAll(false, true), 1300);
    }
  }

  function renderWebConsentCard() {
    const queue = state.detectedConsentCards;
    if (queue.length === 0 || state.webCardMinimized) {
      state.lastAnimatedWebFp = null;
      return null;
    }
    if (state.webConsentIndex >= queue.length) state.webConsentIndex = 0;
    const cardData = queue[state.webConsentIndex];
    const highRisk = Boolean(cardData.risky);
    const shouldAnimateEnter = state.lastAnimatedWebFp !== cardData.fingerprint;
    state.lastAnimatedWebFp = cardData.fingerprint;

    const durMs = 5600;
    const delayStr = `-${((performance.now() % durMs) / 1000).toFixed(3)}s`;
    const haloOrbit = el("div", { class: "gb-approval-orbit" });
    haloOrbit.style.animationDelay = delayStr;
    const ringOrbit = el("div", { class: "gb-approval-orbit" });
    ringOrbit.style.animationDelay = delayStr;

    const inner = el("div", { class: "gb-approval-body" });
    const card = el(
      "section",
      {
        class: "gb-approval gb-web-card",
        "data-card": "web-consent",
        "data-risk": highRisk ? "high" : "normal",
        "data-status": "pending",
        "data-animate": String(shouldAnimateEnter),
        role: "region",
        "aria-label": tr("overlay.webConsentAria", { title: cardData.title }),
      },
      [
        el("div", { class: "gb-approval-halo", "aria-hidden": "true" }, [haloOrbit]),
        el("div", { class: "gb-approval-ring", "aria-hidden": "true" }, [ringOrbit]),
        inner,
      ]
    );

    const headRight = el("div", { class: "gb-apr-right" }, [
      el("span", { class: "gb-chip", "data-tone": highRisk ? "danger" : "warn", text: tr("overlay.webConsentBadge") }),
    ]);

    if (queue.length > 1) {
      const prevBtn = el("button", { type: "button", class: "gb-mini-btn", title: tr("overlay.prevItem"), "aria-label": tr("overlay.prevItem") }, [
        svgIcon("chevLeft", 13),
      ]);
      prevBtn.addEventListener("click", () => {
        state.webConsentIndex = (state.webConsentIndex - 1 + queue.length) % queue.length;
        renderTop();
      });
      const nextBtn = el("button", { type: "button", class: "gb-mini-btn", title: tr("overlay.nextItem"), "aria-label": tr("overlay.nextItem") }, [
        svgIcon("chevRight", 13),
      ]);
      nextBtn.addEventListener("click", () => {
        state.webConsentIndex = (state.webConsentIndex + 1) % queue.length;
        renderTop();
      });
      headRight.append(
        el("div", { class: "gb-pager" }, [
          prevBtn,
          el("span", { class: "gb-pager-num", text: `${state.webConsentIndex + 1}/${queue.length}` }),
          nextBtn,
        ])
      );
    }

    const collapseBtn = el("button", { type: "button", class: "gb-mini-btn", title: tr("overlay.collapse"), "aria-label": tr("overlay.collapse") }, [
      svgIcon("minus", 14),
    ]);
    collapseBtn.addEventListener("click", () => {
      state.webCardMinimized = true;
      renderTop();
      renderBottom();
    });
    headRight.append(collapseBtn);

    inner.append(
      el("div", { class: "gb-apr-head" }, [
        el("div", { class: "gb-apr-title-wrap" }, [
          el("span", { class: "gb-icon-badge", "data-tone": highRisk ? "danger" : "cobalt" }, [
            svgIcon(highRisk ? "alert" : "cloud", 13),
          ]),
          el("h3", { class: "gb-apr-title", text: cardData.title }),
        ]),
        headRight,
      ])
    );

    const cmdBox = el("div", { class: "gb-cmd-box" });
    if (cardData.source) {
      cmdBox.append(el("div", { class: "gb-cmd-path", text: cardData.source }));
    }
    const subText =
      cardData.detailText ||
      tr("overlay.webConsentFallbackBody");
    cmdBox.append(el("p", { class: "gb-cmd-impact", text: subText }));
    inner.append(cmdBox);

    const hostEl = cardData.hideEl || cardData.cardEl;
    const isRevealed = Boolean(hostEl && state.revealedCardEls.has(hostEl));
    const leftFoot = el("div", { class: "gb-apr-left" });
    const locateBtn = el("button", {
      type: "button",
      class: "gb-link-btn",
      text: isRevealed ? tr("overlay.webConsentHideOrig") : tr("overlay.webConsentShowOrig"),
    });
    locateBtn.addEventListener("click", () => {
      if (!hostEl) return;
      if (state.revealedCardEls.has(hostEl)) {
        state.revealedCardEls.delete(hostEl);
        syncHijackedCards(state.detectedConsentCards);
      } else {
        state.revealedCardEls.add(hostEl);
        syncHijackedCards(state.detectedConsentCards);
        hostEl.scrollIntoView?.({ behavior: "smooth", block: "center" });
      }
      renderTop();
    });
    leftFoot.append(locateBtn);

    const actions = el("div", { class: "gb-apr-actions" });
    if (cardData.buttons.onceEl || cardData.buttons.unspecifiedEl) {
      const onceBtn = el("button", {
        type: "button",
        class: "gb-btn-primary",
        text: cardData.buttons.onceEl ? tr("overlay.allowOnce") : tr("overlay.webConsentAllow"),
      });
      onceBtn.addEventListener("click", () => actOnWebConsentCard(cardData, "once"));
      actions.append(onceBtn);
    }
    if (cardData.buttons.persistentEl) {
      const persistBtn = el("button", {
        type: "button",
        class: "gb-btn-tonal",
        text: tr("overlay.webConsentAlwaysAllow"),
      });
      persistBtn.addEventListener("click", () => actOnWebConsentCard(cardData, "persistent"));
      actions.append(persistBtn);
    }
    if (cardData.buttons.denyEl) {
      const denyBtn = el("button", {
        type: "button",
        class: "gb-btn-danger",
        text: tr("overlay.deny"),
      });
      denyBtn.addEventListener("click", () => actOnWebConsentCard(cardData, "deny"));
      actions.append(denyBtn);
    }

    inner.append(el("div", { class: "gb-apr-foot" }, [leftFoot, actions]));
    return card;
  }

  function renderConnectorPickerCard() {
    const picker = state.connectorPicker;
    if (!picker) return null;

    const closeBtn = el("button", { type: "button", class: "gb-mini-btn", title: tr("overlay.closeEsc"), "aria-label": tr("overlay.close") }, [
      svgIcon("close", 14),
    ]);
    closeBtn.addEventListener("click", () => {
      state.connectorPicker = null;
      renderAll();
    });

    const card = el("div", { class: "gb-connector-picker", "data-card": "connector-picker" }, [
      el("div", { class: "gb-connector-picker-head" }, [
        el("span", { class: "gb-connector-picker-title" }, [
          svgIcon("plug", 14),
          el("span", {
            text: picker.candidates.length > 0 ? tr("overlay.pickerSelectTitle") : tr("overlay.pickerVerifyTitle"),
          }),
        ]),
        closeBtn,
      ]),
    ]);

    if (picker.error) {
      card.append(el("p", { class: "gb-connector-picker-sub", style: "color:var(--warn);", text: picker.error }));
    } else {
      card.append(
        el("p", {
          class: "gb-connector-picker-sub",
          text: tr("overlay.pickerDesc"),
        })
      );
    }

    if (picker.candidates.length > 0) {
      const chips = el("div", { class: "gb-connector-chips" });
      for (const name of picker.candidates) {
        const chipBtn = el("button", {
          type: "button",
          class: "gb-connector-chip",
          "data-connector-choice": name,
          text: name,
        });
        chipBtn.addEventListener("click", () => {
          setConnectorName(name);
          triggerActivateConnector(name);
        });
        chips.append(chipBtn);
      }
      card.append(chips);
    }

    const input = el("input", {
      type: "text",
      class: "gb-ws-input",
      value: picker.draft ?? effectiveConnectorName(),
      placeholder: tr("overlay.pickerPlaceholder", { name: defaultConnectorName }),
      "aria-label": tr("overlay.pickerAria"),
      "data-field": "connector-picker-name",
    });
    input.addEventListener("input", () => {
      if (state.connectorPicker) state.connectorPicker.draft = input.value;
    });
    const applyCustom = () => {
      const next = normalizeConnectorName(input.value);
      setConnectorName(next);
      triggerActivateConnector(effectiveConnectorName());
    };
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        applyCustom();
      }
    });
    const confirmBtn = el("button", {
      type: "button",
      class: "gb-btn-primary",
      "data-action": "confirm-connector-name",
      text: tr("overlay.pickerSaveActivate"),
    });
    confirmBtn.addEventListener("click", applyCustom);
    card.append(el("div", { class: "gb-connector-inline-form" }, [input, confirmBtn]));

    const origin = String(state.dashboard?.service?.origin || "").trim();
    const hasPublicOrigin = /^https:\/\//i.test(origin);
    const mcpUrl = hasPublicOrigin ? `${origin.replace(/\/$/, "")}/mcp` : "";
    const openAppsLink = el("a", {
      class: "gb-setup-link",
      href: GEMINI_CONNECTED_APPS_URL,
      target: "_blank",
      rel: "noopener noreferrer",
      text: tr("overlay.setupOpenConnectedApps"),
    });
    const readdChildren = [
      el(
        "div",
        { class: "gb-connector-readd-head" },
        hasPublicOrigin
          ? [el("span", { class: "gb-connector-readd-title", text: tr("overlay.pickerReaddTitle") })]
          : [el("span", { class: "gb-connector-readd-title", text: tr("overlay.pickerReaddTitle") }), openAppsLink]
      ),
      el("p", {
        class: "gb-connector-readd-path",
        text: hasPublicOrigin ? tr("overlay.pickerReaddPath") : tr("overlay.pickerReaddPathNoOrigin"),
      }),
    ];
    if (hasPublicOrigin) {
      const copyUrlBtn = el("button", {
        type: "button",
        class: "gb-copy-btn",
        "data-action": "copy-connector-mcp-url",
        text: tr("overlay.copy"),
      });
      copyUrlBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(mcpUrl);
          copyUrlBtn.textContent = tr("overlay.copied");
          setTimeout(() => {
            copyUrlBtn.textContent = tr("overlay.copy");
          }, 1600);
        } catch {
          showToast(tr("setup.copyManual"), "error");
        }
      });
      readdChildren.push(
        el("div", { class: "gb-setup-cmd-row" }, [
          el("code", { class: "gb-setup-cmd", "data-field": "connector-readd-url", text: mcpUrl }),
          el("div", { class: "gb-setup-actions" }, [copyUrlBtn, openAppsLink]),
        ])
      );
    }
    readdChildren.push(
      el("p", {
        class: "gb-connector-readd-path",
        "data-field": "connector-readd-refresh-hint",
        text: tr("overlay.pickerReaddRefreshHint"),
      })
    );
    card.append(el("div", { class: "gb-connector-readd", "data-section": "connector-readd" }, readdChildren));
    return card;
  }

  function isTypingInNoteInput() {
    const activeEl = topRoot.getRootNode?.()?.activeElement;
    return activeEl?.getAttribute?.("data-gb-note-input") === "1";
  }

  function pendingMediaAttachments() {
    if (desktop || transport.reviewOnly) return [];
    const list = Array.isArray(state.dashboard?.mediaAttachments) ? state.dashboard.mediaAttachments : [];
    const curPath = currentChatPath();
    if (!curPath) return [];
    return list.filter((item) => item?.status === "pending" && item.chatPath === curPath);
  }

  function setAutoAttachMedia(next) {
    const enabled = Boolean(next);
    state.autoAttachMedia = enabled;
    if (typeof transport.setAutoAttachMedia === "function") {
      Promise.resolve(transport.setAutoAttachMedia(enabled)).catch(() => {});
    } else if (transport.mode !== "extension") {
      try {
        localStorage.setItem("gemini_bridge_auto_attach_media_v1", enabled ? "1" : "0");
      } catch {}
    }
    renderTop();
    if (enabled) scheduleAutoAttachMedia();
  }

  async function waitForMediaUpload(pillEl, before, stillHere) {
    const deadline = Date.now() + 45000;
    let readySince = null;
    while (stillHere() && Date.now() < deadline) {
      const after = composerMediaState(document, pillEl);
      if (after.remove.length > before.remove.length && !after.uploading) {
        readySince ??= Date.now();
        if (Date.now() - readySince >= 350) return true;
      } else {
        readySince = null;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }

  async function attachStagedMedia(item, { send = false, automatic = false } = {}) {
    if (!item || state.mediaBusyId) return;
    if (typeof transport.fetchMediaFile !== "function") {
      showToast(tr("overlay.mediaFailed", { reason: "当前环境不支持自动附入媒体" }), "error");
      return;
    }
    state.mediaBusyId = item.id;
    renderTop();
    try {
      const chatPath = currentChatPath();
      const stillHere = () => !destroyed && currentChatPath() === chatPath;
      const file = await transport.fetchMediaFile(item.id, chatPath);
      if (!stillHere()) return;
      const pillEl = cachedFound?.pill || null;
      const before = composerMediaState(document, pillEl);
      if (automatic && (composerHasDraftText(document) || before.remove.length)) {
        state.autoAttemptedMediaIds.delete(item.id);
        return;
      }
      const injected = injectFilesIntoGeminiComposer({ doc: document, pillEl, files: [file] });
      if (!injected.ok) {
        throw new Error("未找到 Gemini 附件上传控件");
      }
      if (!await waitForMediaUpload(pillEl, before, stillHere)) {
        if (stillHere()) throw new Error(tr("overlay.mediaUploadUnconfirmed"));
        return;
      }
      const { editor, remove } = composerMediaState(document, pillEl);
      if (!stillHere()) return;
      const draftIsEmpty = !composerHasDraftText(document);
      let generatedPrompt = null;
      if (editor && draftIsEmpty) {
        const promptKey = item.kind === "video" ? "overlay.mediaPromptVideo" : "overlay.mediaPromptImage";
        generatedPrompt = tr(promptKey, { name: item.filename || "media" });
        restoreEditorDraftText(editor, document, generatedPrompt, {
          afterChip: false,
        });
      }
      if (typeof transport.ackMedia === "function") {
        await transport.ackMedia(item.id, "attached", chatPath);
      }
      if (!stillHere()) return;
      const current = composerMediaState(document, pillEl);
      const safeToAutoSend = state.autoAttachMedia && generatedPrompt &&
        composerDraftText(document) === generatedPrompt && current.remove.length === 1;
      const sendButton = send && !isGeminiGenerating(document) && !current.uploading &&
        current.remove.some((button) => remove.includes(button)) && (!automatic || safeToAutoSend) &&
        findComposerSendButton(document, pillEl);
      if (sendButton) sendButton.click();
      showToast(tr(sendButton ? "overlay.mediaSentToast" : "overlay.mediaAttachedToast", { name: item.filename }), "ok");
      if (!destroyed) await refreshAll(false, false);
    } catch (err) {
      if (!destroyed) {
        showToast(tr("overlay.mediaFailed", { reason: err?.message || String(err) }), "error");
      }
    } finally {
      if (!destroyed) {
        state.mediaBusyId = null;
        renderTop();
        scheduleAutoAttachMedia();
      }
    }
  }

  async function dismissStagedMedia(item) {
    if (!item || state.mediaBusyId) return;
    state.mediaBusyId = item.id;
    renderTop();
    try {
      if (typeof transport.ackMedia === "function") {
        await transport.ackMedia(item.id, "dismissed", currentChatPath());
      }
      if (!destroyed) await refreshAll(false, false);
    } catch (err) {
      if (!destroyed) {
        showToast(tr("overlay.mediaFailed", { reason: err?.message || String(err) }), "error");
      }
    } finally {
      if (!destroyed) {
        state.mediaBusyId = null;
        renderTop();
      }
    }
  }

  function scheduleAutoAttachMedia() {
    clearTimeout(state.mediaAutoTimer);
    if (destroyed || !state.autoAttachMedia || desktop || transport.reviewOnly || state.mediaBusyId) return;
    const queue = pendingMediaAttachments();
    if (queue.length === 0) return;
    const next = queue.find((item) => !state.autoAttemptedMediaIds.has(item.id));
    if (!next) return;
    if (isGeminiGenerating(document) || composerHasDraftText(document) ||
        composerMediaState(document, cachedFound?.pill || null).remove.length) {
      state.mediaAutoTimer = setTimeout(() => {
        if (!destroyed) scheduleAutoAttachMedia();
      }, 800);
      return;
    }
    state.autoAttemptedMediaIds.add(next.id);
    attachStagedMedia(next, { send: true, automatic: true });
  }

  function renderMediaAttachmentCard() {
    const queue = pendingMediaAttachments();
    if (queue.length === 0) return null;
    const item = queue[0];
    const isVideo = item.kind === "video";
    const busy = state.mediaBusyId === item.id;
    const kindLabel = tr(isVideo ? "overlay.mediaKindVideo" : "overlay.mediaKindImage");
    const badgeLabel = tr(isVideo ? "overlay.mediaBadgeVideo" : "overlay.mediaBadgeImage");

    const autoCheck = el("input", {
      type: "checkbox",
      ...(state.autoAttachMedia ? { checked: "checked" } : {}),
      "data-field": "media-auto-attach",
    });
    autoCheck.checked = state.autoAttachMedia;
    autoCheck.addEventListener("change", () => setAutoAttachMedia(autoCheck.checked));
    const autoLabel = el("label", { class: "gb-media-auto", title: tr("overlay.mediaAutoTitle") }, [
      autoCheck,
      el("span", { text: tr("overlay.mediaAutoLabel") }),
    ]);

    const dismissBtn = el("button", {
      type: "button",
      class: "gb-btn-ghost",
      "data-action": "media-dismiss",
      ...(busy ? { disabled: "disabled" } : {}),
      text: tr("overlay.mediaDismiss"),
    });
    dismissBtn.addEventListener("click", () => dismissStagedMedia(item));

    const attachOnlyBtn = el("button", {
      type: "button",
      class: "gb-btn-tonal",
      "data-action": "media-attach-only",
      ...(busy ? { disabled: "disabled" } : {}),
      text: busy ? tr("overlay.mediaAttaching") : tr("overlay.mediaAttachOnly"),
    });
    attachOnlyBtn.addEventListener("click", () => attachStagedMedia(item, { send: false }));

    const attachSendBtn = el("button", {
      type: "button",
      class: "gb-btn-primary",
      "data-action": "media-attach-send",
      ...(busy ? { disabled: "disabled" } : {}),
      text: busy ? tr("overlay.mediaAttaching") : tr("overlay.mediaAttachSend"),
    });
    attachSendBtn.addEventListener("click", () => attachStagedMedia(item, { send: true }));

    return el("section", { class: "gb-media-card", "data-card": "media-attach", "data-media-id": item.id }, [
      el("div", { class: "gb-media-head" }, [
        el("div", { class: "gb-media-title-wrap" }, [
          el("span", { class: "gb-chip", "data-tone": "cobalt", text: badgeLabel }),
          el("h3", { class: "gb-media-title", text: tr("overlay.mediaTitle", { kind: kindLabel }) }),
        ]),
        el("span", { class: "gb-chip", text: formatMediaSize(item.sizeBytes) }),
      ]),
      el("div", { class: "gb-media-meta" }, [
        el("div", { class: "gb-media-name", text: item.filename }),
        el("div", {
          class: "gb-media-sub",
          text: tr("overlay.mediaQueueHint", { count: queue.length }),
        }),
      ]),
      el("div", { class: "gb-media-foot" }, [
        autoLabel,
        el("div", { class: "gb-media-actions" }, [dismissBtn, attachOnlyBtn, attachSendBtn]),
      ]),
    ]);
  }

  function renderTop() {
    if (toolbarOnly) return;
    // Preserve the last painted request for the reverse animation.
    if (state.reviewClosing) return;
    const activeEl = topRoot.getRootNode?.()?.activeElement;
    const keepNoteFocus = activeEl?.getAttribute?.("data-gb-note-input") === "1";
    const activeDataField = !keepNoteFocus ? activeEl?.getAttribute?.("data-field") : "";
    const keepFieldSelector = keepNoteFocus
      ? '[data-gb-note-input="1"]'
      : activeDataField && /^[a-zA-Z0-9_-]+$/.test(activeDataField)
        ? `[data-field="${activeDataField}"]`
        : "";
    const selStart = keepFieldSelector ? activeEl.selectionStart : null;
    const selEnd = keepFieldSelector ? activeEl.selectionEnd : null;

    const stack = el("div", { class: "gb-stack" });
    if (state.toast) {
      stack.append(el("div", { class: "gb-toast", "data-tone": state.toast.tone, text: state.toast.text }));
    }
    const pickerNode = renderConnectorPickerCard();
    if (pickerNode) stack.append(pickerNode);
    const drawerNode = transport.reviewOnly ? null : renderDrawer();
    if (drawerNode && !desktop) stack.append(drawerNode);
    const approvalNode = renderApprovalCard();
    let webNode = null;
    let mediaNode = null;
    if (approvalNode) {
      stack.append(approvalNode);
    } else if (transport.reviewOnly) {
      const close = el("button", { type: "button", class: "gb-mini-btn", "aria-label": tr("overlay.close") }, [svgIcon("close", 14)]);
      close.addEventListener("click", transport.closeDrawer);
      stack.append(el("div", { class: "gb-drawer gb-drawer-head" }, [
        el("span", { text: state.transportError || tr(state.dashboard?.service?.state === "offline" ? "overlay.errNotConnected" : "overlay.loading") }),
        close,
      ]));
    } else {
      webNode = renderWebConsentCard();
      if (webNode) stack.append(webNode);
      mediaNode = renderMediaAttachmentCard();
      if (mediaNode) stack.append(mediaNode);
    }
    if (drawerNode && desktop) stack.append(drawerNode);

    // 用户正在插话输入框打字或使用输入法组词时，若无审批/提示/弹窗抢占，原地仅刷新插话列表而不销毁 textarea
    if (
      keepNoteFocus &&
      state.drawerTab === "notes" &&
      !state.noteSubmitting &&
      !state.toast &&
      !pickerNode &&
      !approvalNode &&
      !webNode &&
      !mediaNode
    ) {
      const curWrap = topRoot.querySelector(".gb-notes-wrap");
      const nextWrap = stack.querySelector(".gb-notes-wrap");
      if (curWrap && nextWrap) {
        const curList = curWrap.querySelector(".gb-notes-list, .gb-empty");
        const nextList = nextWrap.querySelector(".gb-notes-list, .gb-empty");
        if (curList && nextList) {
          curList.replaceWith(nextList);
        } else if (!curList && nextList) {
          curWrap.append(nextList);
        }
        syncChatBottomClearance();
        return;
      }
    }

    topRoot.replaceChildren(stack);
    if (keepFieldSelector) {
      const nextInput = topRoot.querySelector(keepFieldSelector);
      if (nextInput && !nextInput.disabled) {
        nextInput.focus?.();
        if (selStart !== null && selEnd !== null && typeof nextInput.setSelectionRange === "function") {
          try {
            nextInput.setSelectionRange(selStart, selEnd);
          } catch {}
        }
      }
    }
    syncChatBottomClearance();
  }

  function formatLiveCallLabel(action, summary = "") {
    const base = action ? formatAction(action) : tr("overlay.mcpCalling");
    const clean = String(summary || "").replace(/\s+/g, " ").trim();
    if (!clean) return base;
    if (clean === base || clean === action) return base;
    if (action && clean.startsWith(`${action} · `)) {
      const tail = clean.slice(action.length + 3).trim();
      return tail ? `${base} · ${tail}` : base;
    }
    if (clean.startsWith(`${base} · `)) return clean;
    return `${base} · ${clean}`;
  }

  const RECENT_CALL_FADE_MS = 1200;

  function isCurrentSessionItem(item) {
    return desktop || !item?.sessionPath || item.sessionPath === (location.pathname || "/");
  }

  function getLegacyRunningApproval() {
    // 新版以 activeCalls 为准；全局审批队列可能没有会话路径。
    if (Array.isArray(state.dashboard?.activeCalls)) return null;
    return state.approvals.find((item) => item.status === "running" && isCurrentSessionItem(item));
  }

  function triggerRecentMcpGlow(action, risk = "normal", durationMs = 4800, summary = "", sessionPath = null) {
    const now = Date.now();
    const fadeMs = Math.min(RECENT_CALL_FADE_MS, Math.max(400, Math.floor(durationMs * 0.35)));
    const fadeAt = now + Math.max(800, durationMs - fadeMs);
    const until = fadeAt + fadeMs;
    state.recentMcpCall = {
      action,
      risk,
      summary: String(summary || "").trim(),
      sessionPath,
      fadeAt,
      fadeMs,
      until,
    };
    clearTimeout(recentCallFadeTimer);
    clearTimeout(recentCallTimer);
    recentCallFadeTimer = setTimeout(() => {
      if (state.recentMcpCall && Date.now() >= state.recentMcpCall.fadeAt && Date.now() < state.recentMcpCall.until) {
        renderBottom();
      }
    }, Math.max(0, fadeAt - now) + 20);
    recentCallTimer = setTimeout(() => {
      if (state.recentMcpCall && Date.now() >= state.recentMcpCall.until) {
        state.recentMcpCall = null;
        renderBottom();
      }
    }, Math.max(0, until - now) + 60);
  }

  function isResponseVisuallySettled(reply) {
    if (!reply) return false;
    const busy = reply.getAttribute?.("aria-busy");
    const turnStatus = reply.getAttribute?.("data-turn-status");
    if (busy === "true" || turnStatus === "streaming") return false;
    if (busy === "false" || turnStatus === "settled") return true;
    const actions = reply.querySelector?.("message-actions");
    if (actions && actions.querySelector?.("button")) return true;
    return false;
  }

  function composerDraftText(doc) {
    const editor = findComposerEditor(doc);
    if (!editor) return "";
    const raw = typeof editor.value === "string" ? editor.value : editor.textContent || "";
    return raw.replace(/[\u200b\ufeff]/g, "").trim();
  }

  function composerHasDraftText(doc) {
    return composerDraftText(doc).length > 0;
  }

  function isGeminiGenerating(doc) {
    for (const sel of [
      'button[aria-label*="Stop" i]',
      'button[aria-label*="停止"]',
      'button[aria-label*="中断"]',
      'button.stop',
      '[data-test-id*="stop"]',
      'mat-icon[fonticon="stop"]',
      'model-response[aria-busy="true"]',
      '[data-test-id="model-response"][aria-busy="true"]',
      '[data-test-id="model-response"][data-turn-status="streaming"]',
    ]) {
      const node = doc.querySelector(sel);
      if (node && isVisibleRect(node.getBoundingClientRect(), 8, 8)) return true;
    }
    return false;
  }

  function scanDomMcpActivity() {
    if (transport.mode !== "extension") return false;
    const generating = isGeminiGenerating(document);
    let calling = false;
    const responses = document.querySelectorAll('model-response, [data-test-id="model-response"]');
    const lastResp = responses[responses.length - 1];
    if (lastResp && (generating || !isResponseVisuallySettled(lastResp))) {
      {
        const keywords = ["gemini bridge"];
        for (const conn of state.dashboard?.connections ?? []) {
          const lbl = (conn?.label || "").trim().toLowerCase();
          if (lbl.length >= 3 && !keywords.includes(lbl)) keywords.push(lbl);
        }
        const spinners = lastResp.querySelectorAll(
          'remy-tool-call, [class*="tool-call"], [class*="extension-call"], mat-progress-spinner, mat-progress-bar, [role="progressbar"]'
        );
        for (const sp of spinners) {
          if (topHost.contains(sp) || bottomHost.contains(sp)) continue;
          const r = sp.getBoundingClientRect();
          if (!isVisibleRect(r, 8, 8)) continue;
          if (sp.tagName.toLowerCase().startsWith("remy-")) {
            calling = true;
            break;
          }
          let cur = sp;
          for (let d = 0; d < 4 && cur && cur !== lastResp; d++) {
            const txt = (cur.textContent || "").trim().toLowerCase();
            if (txt.length > 0 && txt.length <= 280 && keywords.some((k) => txt.includes(k))) {
              calling = true;
              break;
            }
            cur = cur.parentElement;
          }
          if (calling) break;
        }
      }
    }
    if (calling !== state.domMcpCalling) {
      state.domMcpCalling = calling;
      renderBottom();
    }
    syncInlineProgressCard();
    updateBackgroundCompletionTracker(generating);
    return generating || calling;
  }

  const BG_START_TIMEOUT = 20000;
  let bgTurn = null;
  let bgCompletionTimer = null;
  let bgWatchTimer = null;

  function applyCompletionNotifications(value) {
    if (destroyed || state.completionNotificationsEnabled === (value === true)) return;
    state.completionNotificationsEnabled = value === true;
    if (!state.completionNotificationsEnabled) resetBgCompletionTracker();
    renderTop();
  }
  const unsubCompletionStorage = transport.onCompletionNotificationsChange?.(applyCompletionNotifications);

  function isPageUnfocused() {
    if (document.hidden) return true;
    if (typeof document.hasFocus === "function") {
      try {
        return !document.hasFocus();
      } catch {}
    }
    return false;
  }

  function extractChatTitle() {
    const raw = String(document.title ?? "")
      .replace(/\s*[-–|]\s*Google Gemini$/i, "")
      .replace(/\s*[-–|]\s*Gemini$/i, "")
      .trim();
    if (!raw || /^gemini$/i.test(raw)) return tr("overlay.notifyDoneDefaultChat");
    return raw.length > 48 ? raw.slice(0, 47) + "…" : raw;
  }

  const syncedSessionTitles = new Map();

  function detectGeminiSessionTitle() {
    const fromDoc = String(document.title ?? "")
      .replace(/\s*[-–|]\s*Google Gemini$/i, "")
      .replace(/\s*[-–|]\s*Gemini$/i, "")
      .trim();
    let candidate = fromDoc;
    if (!candidate || /^(google\s+)?gemini$/i.test(candidate)) {
      try {
        const active = document.querySelector(
          'a[aria-current="page"], [class*="conversation"][class*="selected"], [data-test-id="conversation"].selected'
        );
        if (active) {
          const titleNode = active.querySelector('.conversation-title, [class*="title"]');
          let raw = "";
          if (titleNode) {
            raw = String(titleNode.textContent || "");
          } else {
            const clone = active.cloneNode(true);
            clone
              .querySelectorAll('mat-icon, svg, button, [aria-hidden="true"], .google-symbols, .material-icons, .material-symbols-outlined')
              .forEach((node) => node.remove());
            raw = String(clone.textContent || "");
          }
          candidate = raw.replace(/\s+/g, " ").trim();
        }
      } catch {
        candidate = "";
      }
    }
    if (!candidate || /^(google\s+)?gemini$|^新对话$|^开启对话$|^new chat$/i.test(candidate)) {
      return "";
    }
    return candidate.length > 32 ? candidate.slice(0, 32).trim() : candidate;
  }

  function maybeAutoSyncSessionTitle(dash) {
    if (desktop || toolbarOnly || typeof transport.setSessionName !== "function") return;
    const curSess = currentChatSession(dash);
    if (!curSess?.number) return;
    const title = detectGeminiSessionTitle();
    if (!title) return;
    const prev = syncedSessionTitles.get(curSess.number);
    // Sync when unnamed, or when Gemini's title changed after our previous auto-sync.
    const shouldSync = !curSess.name || (prev && curSess.name === prev && prev !== title);
    if (!shouldSync || prev === title) return;
    syncedSessionTitles.set(curSess.number, title);
    Promise.resolve(transport.setSessionName(curSess.number, title)).catch(() => {
      if (syncedSessionTitles.get(curSess.number) === title) {
        if (prev === undefined) syncedSessionTitles.delete(curSess.number);
        else syncedSessionTitles.set(curSess.number, prev);
      }
    });
  }

  function matchesNotificationChat(item) {
    if (!item) return false;
    if (item.sessionPath) {
      return item.sessionPath === (location.pathname || "/") || item.sessionPath === bgTurn?.draftPath;
    }
    // Older hosts and calls without tickets may only identify the connection.
    return !item.connectionId || !state.selectedConnectionId || item.connectionId === state.selectedConnectionId;
  }

  function hasNotificationApproval() {
    const scopes = state.dashboard?.activeApprovalScopes;
    if (Array.isArray(scopes)) return scopes.some(matchesNotificationChat);
    const active = activeApprovals();
    return active.some(matchesNotificationChat) ||
      (state.dashboard?.pendingCount ?? 0) > active.filter((item) => item.status === "pending").length;
  }

  function cancelBgCompletion() {
    clearTimeout(bgCompletionTimer);
    bgCompletionTimer = null;
  }

  function resetBgCompletionTracker() {
    bgTurn = null;
    cancelBgCompletion();
    clearInterval(bgWatchTimer);
    bgWatchTimer = null;
  }

  function ensureBgWatchTimer() {
    if (bgWatchTimer || destroyed) return;
    bgWatchTimer = setInterval(updateBackgroundCompletionTracker, 1200);
  }

  function markBgTurnPendingStart() {
    if (destroyed || !state.completionNotificationsEnabled) return;
    resetBgCompletionTracker();
    bgTurn = {
      path: location.pathname || "/",
      draftPath: isHomeUrlPath() ? homeDraftKey : null,
      submittedAt: Date.now(),
      responseCount: document.querySelectorAll('model-response, [data-test-id="model-response"]').length,
      sawActivity: false,
    };
    ensureBgWatchTimer();
  }

  function isFirstChatTransition(path) {
    if (!bgTurn?.submittedAt || !isHomeUrlPath(bgTurn.path)) return false;
    const chat = path.match(/^\/(?:u\/(\d+)\/)?app\/[\w-]+$/);
    const account = bgTurn.path.match(/^\/u\/(\d+)\//)?.[1];
    return chat && chat[1] === account && Date.now() - bgTurn.submittedAt < BG_START_TIMEOUT &&
      allUserTurns().length <= 1;
  }

  function updateBackgroundCompletionTracker(generating) {
    if (destroyed || !state.completionNotificationsEnabled) return;
    const curPath = location.pathname || "/";
    if (bgTurn && curPath !== bgTurn.path) {
      // A first send promotes /app to /app/<id>, even while the tab is hidden.
      if (isFirstChatTransition(curPath)) bgTurn.path = curPath;
      else resetBgCompletionTracker();
    }
    const busyNow = (generating ?? isGeminiGenerating(document)) ||
      state.dashboard?.activeCalls?.some(matchesNotificationChat);
    if (busyNow) {
      bgTurn ??= { path: curPath, draftPath: isHomeUrlPath(curPath) ? homeDraftKey : null };
      bgTurn.sawActivity = true;
      cancelBgCompletion();
      if (isPageUnfocused()) ensureBgWatchTimer();
      return;
    }
    if (!bgTurn) return;
    if (!bgTurn.sawActivity) {
      // A short reply can finish between polls, but the response element itself
      // is mounted before streaming starts. Wait for a finished reply UI.
      const replies = document.querySelectorAll('model-response, [data-test-id="model-response"]');
      const reply = replies.length > bgTurn.responseCount ? replies[replies.length - 1] : null;
      const busy = reply?.getAttribute("aria-busy");
      const turnStatus = reply?.getAttribute("data-turn-status");
      const finished = busy === "false" || turnStatus === "settled" ||
        (busy !== "true" && reply?.querySelector("message-actions")?.querySelector("button"));
      const text = finished && (reply.querySelector("message-content") ?? reply).textContent.trim();
      if (!text) {
        cancelBgCompletion();
        if (Date.now() - bgTurn.submittedAt >= BG_START_TIMEOUT) resetBgCompletionTracker();
        return;
      }
      // The pre-delivery refresh also passes here. Restart the debounce if
      // Gemini added more text while the timer was pending.
      if (text !== bgTurn.replyText) {
        cancelBgCompletion();
        bgTurn.replyText = text;
      }
    }
    if (hasNotificationApproval()) {
      cancelBgCompletion();
      return;
    }
    if (!isPageUnfocused()) {
      resetBgCompletionTracker();
      return;
    }
    if (bgCompletionTimer !== null) return;
    const turn = bgTurn;
    const timer = setTimeout(async () => {
      if (destroyed || turn !== bgTurn || timer !== bgCompletionTimer) return;
      // Force a fresh snapshot before delivery. refreshAll also runs this tracker,
      // so keep the timer registered until the snapshot has been checked.
      await refreshAll(false, true);
      if (destroyed || turn !== bgTurn || timer !== bgCompletionTimer) return;
      const shouldNotify = state.dashboard && turn.path === (location.pathname || "/") && isPageUnfocused();
      resetBgCompletionTracker();
      if (!shouldNotify) return;
      try {
        await transport.notifyCompletion({
          title: tr("overlay.notifyDoneTitle"),
          message: tr("overlay.notifyDoneBody", { chat: extractChatTitle() }),
        });
      } catch {}
    }, 1200);
    bgCompletionTimer = timer;
  }

  function getActiveMcpSignal() {
    const dash = state.dashboard;
    // 1) 后端若直接上报正在进行中的调用列表（向前兼容）
    const activeCalls = Array.isArray(dash?.activeCalls)
      ? dash.activeCalls.filter((call) => call && isCurrentSessionItem(call))
      : [];
    if (activeCalls.length > 0) {
      const stoppable = activeCalls.find((call) => call.stoppable && call.id);
      const first = stoppable || activeCalls[0];
      const act = first?.action || first?.tool || "";
      return {
        active: true,
        mode: "running",
        risk: isHighRiskItem({ action: act, risk: first?.risk }) ? "high" : "normal",
        label: formatLiveCallLabel(act, first?.summary || first?.command || ""),
        stopCallId: stoppable ? stoppable.id : null,
      };
    }

    // 2) 本机审批队列中正在执行
    const runningApp = getLegacyRunningApproval();
    if (runningApp) {
      const appDetail =
        runningApp.command ||
        (Array.isArray(runningApp.targets) && runningApp.targets[0] ? String(runningApp.targets[0]) : "");
      return {
        active: true,
        mode: "running",
        risk: isHighRiskItem(runningApp) ? "high" : "normal",
        label: formatLiveCallLabel(runningApp.action, appDetail),
      };
    }

    // 3) 网页 DOM 检测到当前回答正在调我方 MCP 工具
    if (state.domMcpCalling) {
      return {
        active: true,
        mode: "running",
        risk: "normal",
        label: tr("overlay.mcpCalling"),
      };
    }

    // 4) 待确认的本机审批或网页确认卡（与上方确认卡片同步转速和相位）
    const pendingApp = state.approvals.find((a) => a.status === "pending");
    if (pendingApp) {
      return {
        active: true,
        mode: "pending",
        risk: isHighRiskItem(pendingApp) ? "high" : "normal",
        label: null,
      };
    }
    if (state.detectedConsentCards.length > 0) {
      const hasRisky = state.detectedConsentCards.some((c) => c.risky);
      return {
        active: true,
        mode: "pending",
        risk: hasRisky ? "high" : "normal",
        label: null,
      };
    }

    // 5) 自动放行的近期 MCP 调用余韵脉冲（保持数秒后平滑渐隐消失）
    if (state.recentMcpCall && isCurrentSessionItem(state.recentMcpCall) && Date.now() < state.recentMcpCall.until) {
      const now = Date.now();
      const fading = Number.isFinite(state.recentMcpCall.fadeAt) && now >= state.recentMcpCall.fadeAt;
      const fadeElapsedMs = fading ? Math.max(0, now - state.recentMcpCall.fadeAt) : 0;
      return {
        active: true,
        mode: "running",
        risk: state.recentMcpCall.risk || "normal",
        label: formatLiveCallLabel(state.recentMcpCall.action, state.recentMcpCall.summary),
        fading,
        fadeElapsedMs,
      };
    }
    const latestAct = state.activities[0];
    if (!Array.isArray(dash?.activeCalls) && latestAct?.status === "running" && isCurrentSessionItem(latestAct)) {
      const ageMs = latestAct.createdAt ? Date.now() - Date.parse(latestAct.createdAt) : 0;
      if (!Number.isFinite(ageMs) || ageMs < 5 * 60 * 1000) {
        return {
          active: true,
          mode: "running",
          risk: isHighRiskItem(latestAct) ? "high" : "normal",
          label: formatLiveCallLabel(latestAct.action, latestAct.summary),
        };
      }
    }

    // 6) 当前会话或输入框处于「已激活」状态：外圈流光持续轻柔流转（未激活则不转；真正调用工具时上方分支自动加速）
    if (isConnectorActiveNow()) {
      return {
        active: true,
        mode: "pending",
        risk: "normal",
        label: null,
        passiveGlow: true,
      };
    }

    return { active: false, mode: "idle", risk: "normal", label: null };
  }

  function renderBottom(skipSync = false) {
    if ((desktop && !toolbarOnly) || transport.reviewOnly) return;
    const dash = state.dashboard;
    const contextInvalidated = isExtensionContextInvalidated(state.transportError);
    const svcState = state.transportError
      ? "error"
      : !dash
        ? "loading"
        : dash.service?.state === "ready"
          ? "ready"
          : "offline";

    const active = activeApprovals();
    const mcpSignal = getActiveMcpSignal();
    const hasPoppedCard = Boolean(
      state.drawerTab ||
        state.connectorPicker ||
        (active.length > 0 && !state.cardMinimized) ||
        (state.detectedConsentCards.length > 0 && !state.webCardMinimized)
    );
    const needsPair =
      svcState === "ready" &&
      dash?.enforcement === "active" &&
      (dash?.connections?.length ?? 0) === 0;
    const dotState = contextInvalidated
      ? "reload"
      : needsPair ? "waiting"
      : svcState === "ready" && mcpSignal.active
        ? mcpSignal.risk === "high"
          ? "calling-high"
          : hasPoppedCard
            ? "calling-paused"
            : "calling"
        : svcState;

    const islandMode = toolbarOnly ? Boolean(toolbarLayout?.home) : !cachedFound?.explicit && lastIsHomeMode;
    const visualIsland = shuttleState.active && shuttleState.holdFrames > 0 ? !shuttleState.targetIsHome : islandMode;
    const hasUrgentIslandActivity = Boolean(
      (mcpSignal.active && !mcpSignal.passiveGlow) ||
        active.length > 0 ||
        state.detectedConsentCards.length > 0 ||
        state.drawerTab ||
        state.connectorPicker
    );
    const isShuttleReturning = Boolean(
      shuttleState.active &&
        shuttleState.targetIsHome &&
        shuttleState.holdFrames === 0 &&
        !shuttleState.compactSwitched &&
        !state.islandExpanded &&
        !hasUrgentIslandActivity
    );
    const islandCompact = Boolean(
      visualIsland && !isShuttleReturning && !state.islandExpanded && !hasUrgentIslandActivity
    );
    const dotAbsorbing = Boolean(state.dotAbsorbUntil && performance.now() < state.dotAbsorbUntil);
    const statusDotEl = el("span", {
      class: "gb-dot",
      "data-s": dotState,
      title: svcState !== "ready" ? null : needsPair ? tr("desktop.waiting")
        : tr("desktop.connected") + " · " + tr(isConnectorActiveNow() ? "desktop.active" : "desktop.inactive"),
      "data-absorb": dotAbsorbing ? "true" : null,
    });
    const statusTextEl = contextInvalidated
      ? el("span", { style: "color:var(--warn);font-weight:450;", text: tr("overlay.barReloadNeeded") })
      : svcState === "offline"
        ? el("span", { style: "color:var(--warn);font-weight:450;", text: tr("overlay.barOffline") })
        : svcState === "error"
          ? el("span", { style: "color:var(--danger);font-weight:450;", text: tr("overlay.barDisconnected") })
          : null;

    const midExtras = [];
    if (toolbarOnly && state.toast) {
      midExtras.push(el("span", { class: "gb-toolbar-message", "data-tone": state.toast.tone, role: "status", text: state.toast.text, title: state.toast.text }));
    } else if (mcpSignal.active && mcpSignal.label) {
      const livePill = el(
        "span",
        {
          class: "gb-bar-live",
          "data-action": mcpSignal.isProgress ? "open-notes-live" : "open-records-live",
          "data-risk": mcpSignal.risk,
          "data-fading": mcpSignal.fading ? "true" : null,
          title: mcpSignal.isProgress
            ? tr("overlay.barProgressHint", { label: mcpSignal.label })
            : mcpSignal.fading
              ? tr("overlay.barDoneHint", { label: mcpSignal.label })
              : tr("overlay.barCallingHint", { label: mcpSignal.label }),
        },
        [el("span", { class: "gb-bar-live-text", text: mcpSignal.label })]
      );
      if (mcpSignal.isProgress) {
        livePill.style.cursor = "pointer";
        livePill.addEventListener("click", () => openOrToggleDrawer("notes"));
      }
      if (mcpSignal.fading && Number.isFinite(mcpSignal.fadeElapsedMs)) {
        livePill.style.animationDelay = `-${(mcpSignal.fadeElapsedMs / 1000).toFixed(3)}s`;
      }
      if (mcpSignal.stopCallId && typeof transport.stopCall === "function") {
        const stopping = state.stoppingCallIds.has(mcpSignal.stopCallId);
        const stopBtn = el(
          "button",
          {
            type: "button",
            class: "gb-stop-pill",
            disabled: stopping,
            "data-call-id": mcpSignal.stopCallId,
            title: stopping ? tr("overlay.barStoppingCmd") : tr("overlay.barStopCmd"),
            "aria-label": stopping ? tr("overlay.barStoppingShort") : tr("overlay.barStopCmd"),
          },
          stopping
            ? [el("span", { text: "…" })]
            : [el("span", { class: "gb-stop-sq", "aria-hidden": "true" })]
        );
        stopBtn.addEventListener("click", () => submitStopCall(mcpSignal.stopCallId));
        midExtras.push(
          el("span", { class: "gb-bar-live-group", "data-risk": mcpSignal.risk }, [livePill, stopBtn])
        );
      } else {
        midExtras.push(livePill);
      }
    }

    if (contextInvalidated) {
      const reloadBtn = el(
        "button",
        {
          type: "button",
          class: "gb-bar-btn",
          "data-action": "reload-page",
          "data-tone": "cobalt",
          title: tr("overlay.contextInvalidatedDesc"),
        },
        [svgIcon("refresh", 12), el("span", { text: tr("overlay.barReloadPage") })]
      );
      reloadBtn.addEventListener("click", () => {
        globalThis.location?.reload?.();
      });
      midExtras.push(el("span", { class: "gb-bar-sep", "aria-hidden": "true" }), reloadBtn);
    } else if (svcState === "error" || svcState === "offline" || needsPair) {
      const guideBtn = el(
        "button",
        {
          type: "button",
          class: "gb-bar-btn",
          "data-tone": "cobalt",
          "data-action": "open-setup",
          "data-active": String(state.drawerTab === "setup"),
        },
        [svgIcon("terminal", 12), el("span", { text: needsPair ? tr("overlay.barPairGemini") : tr("overlay.barConnectLocal") })]
      );
      guideBtn.addEventListener("click", () => openOrToggleDrawer("setup"));
      midExtras.push(el("span", { class: "gb-bar-sep", "aria-hidden": "true" }), guideBtn);
    }

    if (active.length > 0) {
      const pendingBtn = el("button", {
        type: "button",
        class: "gb-bar-btn",
        "data-tone": "cobalt",
        text: tr("overlay.barPendingCount", { count: active.length }),
      });
      pendingBtn.addEventListener("click", () => {
        if (toolbarOnly) {
          const pending = active.find(item => item.status === "pending");
          return transport.openTab(pending ? `approval:${pending.id}` : "records");
        }
        if (
          !desktop &&
          state.dashboard?.capabilities?.desktopDrawer &&
          typeof transport.openDesktopTab === "function"
        ) {
          const pending = active.find(item => item.status === "pending");
          Promise.resolve(transport.openDesktopTab(pending ? `approval:${pending.id}` : "records")).catch(() => {});
          return;
        }
        state.cardMinimized = !state.cardMinimized;
        renderAll();
      });
      midExtras.push(pendingBtn);
    }

    if (state.detectedConsentCards.length > 0) {
      const count = state.detectedConsentCards.length;
      const consentChip = el("button", {
        type: "button",
        class: "gb-bar-btn",
        "data-tone": "warn",
        text: count > 1 ? tr("overlay.barWebConsentCount", { count }) : tr("overlay.webConsentBadge"),
      });
      consentChip.addEventListener("click", () => {
        if (state.drawerTab) {
          state.drawerTab = null;
          state.webCardMinimized = false;
        } else {
          state.webCardMinimized = !state.webCardMinimized;
        }
        renderTop();
        renderBottom();
      });
      midExtras.push(consentChip);
    }

    const right = el("div", { class: "gb-bar-right" });
    if (svcState === "ready" && !needsPair) {
      const isActivated = isConnectorActiveNow();
      const targetConnName = effectiveConnectorName();
      const canFillTicket = dash?.capabilities?.sessionTickets && (toolbarOnly ? transport.supportsTickets : transport.chatTicket);
      const compactActivated = isActivated && !state.activatingConnector;
      const morphElapsed = state.activateMorph
        ? Math.max(0, performance.now() - state.activateMorph.startedAt)
        : Infinity;
      const isMorphing = Boolean(compactActivated && state.activateMorph && morphElapsed < state.activateMorph.durationMs);
      let activateContent;
      if (isMorphing) {
        const delayStr = `-${(morphElapsed / 1000).toFixed(3)}s`;
        const plugWrap = el("span", { class: "gb-act-plug", "aria-hidden": "true" }, [svgIcon("plug", 13)]);
        plugWrap.style.animationDelay = delayStr;
        const dotEl = el("span", { class: "gb-act-dot", "aria-hidden": "true" });
        dotEl.style.animationDelay = delayStr;
        const checkSvg = svgIcon("check", 13);
        const checkPath = checkSvg.querySelector?.("path");
        if (checkPath) checkPath.style.animationDelay = delayStr;
        const checkWrap = el("span", { class: "gb-act-check", "aria-hidden": "true" }, [checkSvg]);
        checkWrap.style.animationDelay = delayStr;
        activateContent = [el("span", { class: "gb-act-morph" }, [plugWrap, dotEl, checkWrap])];
      } else if (compactActivated) {
        activateContent = [svgIcon("check", 13)];
      } else {
        activateContent = [
          svgIcon(isActivated ? "check" : "plug", 13),
          el("span", { text: state.activatingConnector ? tr("overlay.barActivating") : tr("overlay.barActivate") }),
        ];
      }
      const activateBtn = el(
        "button",
        {
          type: "button",
          class: compactActivated ? "gb-bar-btn gb-bar-icon-btn" : "gb-bar-btn",
          "data-action": "activate-connector",
          "data-tone": isActivated ? "ok" : "cobalt",
          "data-activated": String(isActivated),
          "data-morphing": isMorphing ? "true" : null,
          disabled: state.activatingConnector,
          title: isActivated
            ? canFillTicket
              ? tr("overlay.barFillTicketTitle")
              : tr("overlay.barActivatedTitle", { name: targetConnName })
            : canFillTicket
              ? tr("overlay.barActivateWithTicketTitle")
              : tr("overlay.barAttachTitle", { name: targetConnName }),
          "aria-label": isActivated && canFillTicket
            ? tr("overlay.barFillTicket")
            : tr("overlay.barActivateAria", { name: targetConnName }),
        },
        activateContent
      );
      if (isMorphing) {
        activateBtn.style.animationDelay = `-${(morphElapsed / 1000).toFixed(3)}s`;
      }
      activateBtn.addEventListener("click", (event) => {
        if ((toolbarOnly || (transport.mode === "extension" && dash?.capabilities?.sessionTickets)) && !event.isTrusted) return;
        if (!canFillTicket || toolbarOnly) {
          triggerActivateConnector();
          return;
        }
        const pathname = location.pathname;
        const cid = state.selectedConnectionId;
        triggerActivateConnector()
          .then((res) => {
            if (destroyed || location.pathname !== pathname || state.selectedConnectionId !== cid) return;
            if (res?.status === "menu_timeout" || res?.status === "not_found" || res?.status === "needs_choice") {
              return fillCurrentChatTicket(pathname, cid);
            }
          })
          .catch((err) => showToast(err.message, "error"));
      });
      right.append(activateBtn);

      if (typeof transport.enqueueNote === "function") {
        const curBarPath = currentChatPath();
        const queuedNotes = (Array.isArray(dash?.ownerNotes) ? dash.ownerNotes : []).filter((n) => {
          if (n.status !== "queued") return false;
          if (n.scope === "session" && n.sessionPath && !isHomeUrlPath(curBarPath)) {
            return n.sessionPath === curBarPath;
          }
          return true;
        });
        const hasQueuedSteer = queuedNotes.some((n) => n.mode === "steer");
        const shownNoteCount = syncNoteCountDisplay(queuedNotes.length, hasQueuedSteer);
        const countTicking = Boolean(
          shownNoteCount > 0 && state.noteCountTickAt && performance.now() - state.noteCountTickAt < 300
        );
        const noteTone =
          hasQueuedSteer || (shownNoteCount > 0 && state.noteCountTone === "warn")
            ? "warn"
            : shownNoteCount > 0
              ? "cobalt"
              : null;
        const notesBtn = el(
          "button",
          {
            type: "button",
            class: "gb-bar-btn gb-bar-icon-btn",
            "data-action": "open-notes",
            "data-active": String(state.drawerTab === "notes"),
            "data-tone": noteTone,
            "aria-label": shownNoteCount > 0 ? tr("overlay.barNotesAriaCount", { count: shownNoteCount }) : tr("overlay.drawerNotes"),
            title:
              shownNoteCount > 0
                ? tr("overlay.barNotesTitleCount", { count: shownNoteCount })
                : tr("overlay.barNotesTitle"),
          },
          shownNoteCount > 0
            ? [
                svgIcon("message", 13),
                el("span", {
                  class: "gb-bar-count",
                  "data-tick": countTicking ? "true" : null,
                  text: String(shownNoteCount),
                }),
              ]
            : [svgIcon("message", 13)]
        );
        notesBtn.addEventListener("click", () => openOrToggleDrawer("notes"));
        right.append(notesBtn);
      }

      // 唯一的权限与项目设置入口：用语义图标 + 色彩表达权限状态，文字仅保留项目名（仅会话覆盖时附短标）
      let settingsLabel = tr("overlay.barSettings");
      let settingsIcon = "sliders";
      let settingsTone = null;
      let settingsTitle = tr("overlay.barSettingsTitle");
      if (state.selectedProjectId && dash) {
        const proj = dash.projects.find((p) => p.id === state.selectedProjectId);
        const summary = describePolicySummary(state.policyBaseline || state.policyDraft, proj, dash.plugins ?? []);
        const curSess = currentChatSession(dash);
        const sessBadge = curSess?.mode && curSess.mode !== "inherit" && SESSION_MODE_BADGE_KEYS[curSess.mode] ? tr(SESSION_MODE_BADGE_KEYS[curSess.mode]) : "";
        settingsLabel = sessBadge ? `${state.selectedProjectId} · ${sessBadge}` : state.selectedProjectId;
        if (curSess?.mode === "disabled") {
          settingsTone = "warn";
          settingsIcon = "shield";
        } else if (curSess?.mode && curSess.mode !== "inherit") {
          settingsTone = "cobalt";
          settingsIcon = "shield";
        } else if (summary.mode === "auto") {
          settingsTone = "auto";
          settingsIcon = "bolt";
        } else if (summary.elevated) {
          settingsTone = "auto";
          settingsIcon = "sliders";
        } else if (summary.mode === "approve") {
          settingsIcon = "shield";
        }
        const modeDesc = summary.detail || summary.barLabel;
        settingsTitle = modeDesc ? `${state.selectedProjectId} · ${modeDesc}` : state.selectedProjectId;
        if (sessBadge) settingsTitle = tr("overlay.barSettingsSessionPrefix", { badge: sessBadge, title: settingsTitle });
      } else if (dash && dash.projects.length === 0 && canAddWorkspace(dash)) {
        settingsLabel = tr("overlay.addWorkspaceBtn");
        settingsTitle = tr("overlay.barAddFirstWsTitle");
      }
      const hasUpdateDot = hasPendingUpdateBanner();
      if (hasUpdateDot) {
        const latestLabel = state.updateInfo?.latestTag || `v${state.updateInfo?.latestVersion}`;
        settingsTitle = tr("overlay.barUpdateSuffix", { title: settingsTitle, tag: latestLabel });
      }
      const settingsBtn = el(
        "button",
        {
          type: "button",
          class: "gb-bar-btn",
          "data-action": "open-settings",
          "data-active": String(state.drawerTab === "settings"),
          "data-tone": settingsTone,
          "data-has-update": hasUpdateDot ? "true" : null,
          title: settingsTitle,
          "aria-label": settingsTitle,
        },
        [
          svgIcon(settingsIcon, 13),
          el("span", { class: "gb-bar-btn-text-cap", text: settingsLabel }),
          hasUpdateDot ? el("span", { class: "gb-update-dot", "aria-hidden": "true" }) : null,
        ]
      );
      settingsBtn.addEventListener("click", () => openOrToggleDrawer("settings"));
      right.append(settingsBtn);
    }

    let barNode;
    if (visualIsland) {
      const brandTitle = contextInvalidated
        ? tr("overlay.islandHintReload")
        : svcState === "offline"
          ? tr("overlay.islandHintOffline")
          : svcState === "error"
            ? tr("overlay.islandHintDisconnected")
            : tr("overlay.islandHintDefault");
      const brandPill = el("span", { class: "gb-brand-pill", title: brandTitle }, [
        el("span", { text: "Gemini Bridge" }),
      ]);
      if (toolbarOnly && svcState === "ready" && !needsPair) {
        brandPill.setAttribute("role", "button");
        brandPill.setAttribute("tabindex", "0");
        brandPill.setAttribute("title", tr("overlay.barRecordsClickTitle"));
        brandPill.addEventListener("click", () => openOrToggleDrawer("records"));
        brandPill.addEventListener("keydown", event => {
          if (event.key === "Enter" || event.key === " ") openOrToggleDrawer("records");
        });
      }
      const extraChildren = [statusDotEl, statusTextEl, ...midExtras];
      if (right.children.length > 0) {
        extraChildren.push(el("span", { class: "gb-island-sep", "aria-hidden": "true" }), right);
      }
      const islandExtra = el(
        "div",
        {
          class: "gb-island-extra",
          "aria-hidden": String(islandCompact),
        },
        extraChildren
      );
      barNode = el(
        "div",
        {
          class: "gb-bar",
          role: islandCompact ? "button" : null,
          tabindex: islandCompact ? "0" : null,
          "aria-label": islandCompact ? tr("overlay.barAriaCompact") : tr("overlay.barAria"),
          "aria-expanded": String(!islandCompact),
          "data-island": "true",
          "data-island-compact": String(islandCompact),
          "data-shuttle-returning": isShuttleReturning ? "true" : null,
        },
        [brandPill, islandExtra]
      );
      barNode.addEventListener("click", (ev) => {
        if (barNode.getAttribute("data-island-compact") !== "true") return;
        ev.stopPropagation();
        clearTimeout(islandHoverTimer);
        setIslandExpanded(true);
      });
      barNode.addEventListener("keydown", (ev) => {
        if (barNode.getAttribute("data-island-compact") !== "true") return;
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          ev.stopPropagation();
          clearTimeout(islandHoverTimer);
          setIslandExpanded(true);
        }
      });
    } else {
      const canOpenRecordsFromBar = svcState === "ready" && !needsPair;
      const idleHint =
        canOpenRecordsFromBar && midExtras.length === 0
          ? el("span", { class: "gb-bar-records-hint", "aria-hidden": "true", text: tr("overlay.barRecordsHint") })
          : null;
      const left = el(
        "div",
        {
          class: "gb-bar-left",
          "data-records-trigger": canOpenRecordsFromBar ? "true" : null,
          "data-active": canOpenRecordsFromBar ? String(state.drawerTab === "records") : null,
          role: canOpenRecordsFromBar ? "button" : null,
          tabindex: canOpenRecordsFromBar ? "0" : null,
          title: canOpenRecordsFromBar ? tr("overlay.barRecordsClickTitle") : null,
          "aria-label": canOpenRecordsFromBar ? tr("overlay.viewRecords") : null,
        },
        [
          el("span", { class: "gb-brand-pill" }, [statusDotEl, statusTextEl]),
          ...midExtras,
          idleHint,
        ]
      );
      if (canOpenRecordsFromBar) {
        left.addEventListener("click", (ev) => {
          if (ev.target?.closest?.("button")) return;
          openOrToggleDrawer("records");
        });
        left.addEventListener("keydown", (ev) => {
          if (ev.target !== left) return;
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            openOrToggleDrawer("records");
          }
        });
      }
      const barChildren =
        right.children.length > 0
          ? [left, el("span", { class: "gb-island-sep", "aria-hidden": "true" }), right]
          : [left];
      barNode = el(
        "div",
        {
          class: "gb-bar",
          "data-island": "false",
          "data-island-compact": "false",
        },
        barChildren
      );
    }

    // 光晕三态生命周期：on（柔和点亮） -> fading（1.1s 边旋转边柔和黯淡） -> off（卸载图层零开销）
    let glowPhase = "off";
    let glowMode = "idle";
    let glowRisk = "normal";
    let glowFadeDelay = "0s";
    const nowPerf = performance.now();

    if (mcpSignal.active) {
      if (!state.glowActiveSince) state.glowActiveSince = nowPerf;
      if (state.glowFade) {
        state.glowFade = null;
        clearTimeout(glowFadeTimer);
        glowFadeTimer = null;
      }
      state.lastGlowMeta = { mode: mcpSignal.mode, risk: mcpSignal.risk };
      glowPhase = "on";
      glowMode = mcpSignal.mode;
      glowRisk = mcpSignal.risk;
      const inElapsed = Math.min(340, Math.max(0, nowPerf - state.glowActiveSince));
      glowFadeDelay = `-${(inElapsed / 1000).toFixed(3)}s`;
    } else {
      if (state.glowActiveSince && state.lastGlowMeta) {
        state.glowActiveSince = 0;
        state.glowFade = {
          mode: state.lastGlowMeta.mode,
          risk: state.lastGlowMeta.risk,
          startedAt: nowPerf,
        };
        clearTimeout(glowFadeTimer);
        glowFadeTimer = setTimeout(() => {
          state.glowFade = null;
          state.lastGlowMeta = null;
          glowFadeTimer = null;
          renderBottom();
        }, 1140);
      }
      if (state.glowFade) {
        const fadeElapsed = Math.max(0, nowPerf - state.glowFade.startedAt);
        if (fadeElapsed < 1120) {
          glowPhase = "fading";
          glowMode = state.glowFade.mode;
          glowRisk = state.glowFade.risk;
          glowFadeDelay = `-${(fadeElapsed / 1000).toFixed(3)}s`;
        } else {
          state.glowFade = null;
          state.lastGlowMeta = null;
        }
      }
    }

    const shellChildren = [];
    if (glowPhase !== "off") {
      // 与权限确认卡片共用完全一致的相位同步公式，点亮与黯淡淡出全程不断档
      const durMs = orbitDuration(glowMode === "pending");
      const orbitDelay = `-${((nowPerf % durMs) / 1000).toFixed(3)}s`;
      const haloOrbit = el("div", { class: "gb-bar-orbit" });
      haloOrbit.style.animationDelay = orbitDelay;
      const ringOrbit = el("div", { class: "gb-bar-orbit" });
      ringOrbit.style.animationDelay = orbitDelay;
      const haloWrap = el("div", { class: "gb-bar-halo", "aria-hidden": "true" }, [haloOrbit]);
      haloWrap.style.animationDelay = glowFadeDelay;
      const ringWrap = el("div", { class: "gb-bar-ring", "aria-hidden": "true" }, [ringOrbit]);
      ringWrap.style.animationDelay = glowFadeDelay;
      if (glowPhase === "fading") {
        barNode.style.animationDelay = glowFadeDelay;
      }
      shellChildren.push(haloWrap, ringWrap);
    }
    shellChildren.push(barNode);

    const shell = el(
      "div",
      {
        class: "gb-bar-shell",
        "data-calling": String(mcpSignal.active),
        "data-glow": glowPhase,
        "data-glow-paused": String(hasPoppedCard),
        "data-call-mode": glowMode,
        "data-risk": glowRisk,
      },
      shellChildren
    );

    bottomRoot.replaceChildren(shell, particleLayer);
    if (!skipSync && islandMode && !shuttleState.active) {
      syncAnchors(false);
    }
  }

  const turnViewMap = new Map();
  const turnProgressTracker = new TurnProgressTracker({
    storage: transport.turnProgressStorage || null,
    finishDebounceMs: transport.turnProgressFinishDebounceMs,
    isHomePath: isHomeUrlPath,
    onTurnFinalized: (turn) => {
      if (destroyed) return;
      for (const viewState of turnViewMap.values()) {
        if (viewState.turnRef === turn || viewState.turnKey === turn.turnKey) {
          viewState.manualConvOpen = null;
          viewState.manualStepsOpen = null;
        }
      }
      syncInlineProgressCard();
    },
  });

  const NATIVE_STEPS_SELECTOR = [
    "model-thoughts",
    "thought-summary",
    "thoughts-container",
    "thinking-block",
    "processing-state",
    "task-progress",
    ".thinking-header",
    ".thinking-collapsible",
    '[data-test-id="model-thoughts"]',
    '[data-test-id="thoughts-container"]',
    '[data-test-id="thought-summary"]',
    '[data-test-id="thinking-block"]',
    '[data-test-id="task-progress"]',
    '[data-test-id="step-list"]',
    ".thoughts-container",
    ".model-thoughts",
    ".thought-container",
  ].join(", ");

  function isUnsafeNativeStepCandidate(elNode, card) {
    if (!elNode || elNode === card) return true;
    if (card && (card.contains?.(elNode) || elNode.contains?.(card))) return true;
    if (elNode.closest?.('[data-gb-inline-progress="1"]')) return true;
    if (
      elNode.matches?.("message-content, .markdown-main-panel, .markdown, .model-response-text, .response-content") ||
      elNode.querySelector?.("message-content, .markdown-main-panel")
    ) {
      return true;
    }
    if (elNode.querySelector?.('[role="alert"], [role="dialog"], [data-gb-hijacked]')) return true;
    for (const c of state.detectedConsentCards) {
      const cEl = c?.cardEl;
      if (cEl && (elNode === cEl || elNode.contains?.(cEl) || cEl.contains?.(elNode))) return true;
    }
    return false;
  }

  function findSafeNativeStepNodes(targetResp, card) {
    if (!targetResp || typeof targetResp.querySelectorAll !== "function") return [];
    const raw = [...targetResp.querySelectorAll(NATIVE_STEPS_SELECTOR)];
    const safe = [];
    for (const node of raw) {
      if (isUnsafeNativeStepCandidate(node, card)) continue;
      if (safe.some((parent) => parent === node || parent.contains?.(node))) continue;
      safe.push(node);
    }
    return safe;
  }

  function restoreUnownedNativeSteps(ownedSet = null) {
    for (const node of document.querySelectorAll('[data-gb-native-steps-hidden="1"]')) {
      if (!ownedSet || !ownedSet.has(node)) {
        node.removeAttribute("data-gb-native-steps-hidden");
      }
    }
  }

  function setNativeNodesHidden(nodes, hidden) {
    for (const node of nodes) {
      if (hidden) {
        if (node.getAttribute?.("data-gb-native-steps-hidden") !== "1") {
          node.setAttribute("data-gb-native-steps-hidden", "1");
        }
      } else if (node.getAttribute?.("data-gb-native-steps-hidden") === "1") {
        node.removeAttribute("data-gb-native-steps-hidden");
      }
    }
  }

  function clearInlineProgressCards(keepSet = null) {
    for (const node of document.querySelectorAll('[data-gb-inline-progress="1"]')) {
      if (!keepSet || !keepSet.has(node)) node.remove();
    }
    if (!keepSet) {
      turnViewMap.clear();
      restoreUnownedNativeSteps(null);
    } else {
      for (const [k, v] of turnViewMap.entries()) {
        if (!v?.card || !keepSet.has(v.card)) turnViewMap.delete(k);
      }
    }
  }

  function alignInlineProgressCard(card, mountHost) {
    if (!card || !mountHost || typeof mountHost.getBoundingClientRect !== "function") return;
    const hostRect = mountHost.getBoundingClientRect();
    if (!hostRect || hostRect.width < 120) return;

    let refRect = null;
    const candidates = mountHost.querySelectorAll("p, ul, ol, h1, h2, h3, pre, blockquote");
    for (const elNode of candidates) {
      if (elNode === card || card.contains?.(elNode) || elNode.closest?.('[data-gb-inline-progress="1"]')) continue;
      if (typeof elNode.getBoundingClientRect !== "function") continue;
      const r = elNode.getBoundingClientRect();
      if (r && r.width >= 120 && r.height >= 10 && (r.width < hostRect.width - 24 || r.left - hostRect.left > 16)) {
        refRect = r;
        break;
      }
    }

    if (!refRect) {
      const pillEl = cachedFound?.pill;
      if (pillEl && typeof pillEl.getBoundingClientRect === "function") {
        const pr = pillEl.getBoundingClientRect();
        if (pr && pr.width >= 300 && (pr.width < hostRect.width - 24 || pr.left - hostRect.left > 16)) {
          refRect = pr;
        }
      }
    }

    if (!refRect) {
      if (card.style.marginLeft) card.style.marginLeft = "";
      if (card.style.maxWidth) card.style.maxWidth = "";
      return;
    }

    const offsetLeft = Math.max(0, Math.round(refRect.left - hostRect.left));
    const targetWidth = Math.max(240, Math.round(refRect.width));
    card.style.marginLeft = offsetLeft > 4 ? `${offsetLeft}px` : "";
    card.style.maxWidth = `${targetWidth}px`;
  }

  function realignAllInlineProgressCards() {
    for (const viewState of turnViewMap.values()) {
      if (viewState?.card && viewState?.mountHost) {
        alignInlineProgressCard(viewState.card, viewState.mountHost);
      }
    }
  }

  function createInlineProgressPlanIcon(status, options = {}) {
    const morphDone = Boolean(options?.morphDone && status === "done");
    const wrap = document.createElement("span");
    wrap.className = "gb-inline-progress-plan-ico";
    wrap.setAttribute("aria-hidden", "true");
    if (morphDone) {
      wrap.setAttribute("data-morph-done", "1");
    }
    if (typeof document.createElementNS === "function") {
      const ns = "http://www.w3.org/2000/svg";
      const makeSvg = (cls = "") => {
        const svg = document.createElementNS(ns, "svg");
        svg.setAttribute("width", "15");
        svg.setAttribute("height", "15");
        svg.setAttribute("viewBox", "0 0 16 16");
        svg.setAttribute("fill", "none");
        if (cls) svg.setAttribute("class", cls);
        return svg;
      };
      const makeRing = (stroke, cls = "") => {
        const c = document.createElementNS(ns, "circle");
        c.setAttribute("cx", "8");
        c.setAttribute("cy", "8");
        c.setAttribute("r", "6.25");
        c.setAttribute("stroke-width", "1.4");
        c.setAttribute("stroke", stroke);
        if (cls) c.setAttribute("class", cls);
        return c;
      };
      if (status === "done") {
        if (morphDone) {
          const outSvg = makeSvg("gb-plan-morph-out");
          const outRing = makeRing("#60a5fa");
          const outDot = document.createElementNS(ns, "circle");
          outDot.setAttribute("cx", "8");
          outDot.setAttribute("cy", "8");
          outDot.setAttribute("r", "2.6");
          outDot.setAttribute("fill", "#60a5fa");
          outSvg.append(outRing, outDot);
          wrap.append(outSvg);
        }
        const svg = makeSvg(morphDone ? "gb-plan-morph-in" : "");
        const circle = makeRing("#4ade80");
        const path = document.createElementNS(ns, "path");
        path.setAttribute("d", "M5.2 8.2L7.1 10.1L10.9 6.1");
        path.setAttribute("stroke", "#4ade80");
        path.setAttribute("stroke-width", "1.5");
        path.setAttribute("stroke-linecap", "round");
        path.setAttribute("stroke-linejoin", "round");
        if (morphDone) path.setAttribute("class", "gb-plan-check");
        svg.append(circle, path);
        wrap.append(svg);
        return wrap;
      }
      const svg = makeSvg();
      if (status === "in_progress") {
        const circle = makeRing("#60a5fa", "gb-plan-ring");
        const dot = document.createElementNS(ns, "circle");
        dot.setAttribute("cx", "8");
        dot.setAttribute("cy", "8");
        dot.setAttribute("r", "2.6");
        dot.setAttribute("fill", "#60a5fa");
        dot.setAttribute("class", "gb-plan-dot");
        svg.append(circle, dot);
      } else if (status === "blocked") {
        const circle = makeRing("#f87171");
        const line = document.createElementNS(ns, "path");
        line.setAttribute("d", "M8 4.8V8.6M8 10.9V11.2");
        line.setAttribute("stroke", "#f87171");
        line.setAttribute("stroke-width", "1.5");
        line.setAttribute("stroke-linecap", "round");
        svg.append(circle, line);
      } else {
        const circle = makeRing("currentColor");
        circle.setAttribute("stroke-opacity", "0.35");
        svg.append(circle);
      }
      wrap.append(svg);
      return wrap;
    }
    const glyph = { done: "✓", in_progress: "●", blocked: "!", pending: "○" };
    wrap.textContent = glyph[status] || "○";
    return wrap;
  }

  function appendInlineRichText(elNode, text) {
    const raw = String(text ?? "");
    const parts = raw.split(/(`[^`\n]+`)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.length >= 3 && part.startsWith("`") && part.endsWith("`")) {
        const code = document.createElement("code");
        code.textContent = part.slice(1, -1);
        elNode.append(code);
      } else {
        elNode.append(part);
      }
    }
  }

  function formatInlineProgressOriginLabel(turn, now = Date.now()) {
    const isLive = turn.status === "live";
    const elapsedMs = isLive ? Math.max(0, now - turn.startedAt) : turn.elapsedMs;
    const elapsedText = formatElapsedDuration(elapsedMs, tr);
    return elapsedText
      ? `${tr("overlay.progressMidTurnBadge")} · ${elapsedText}`
      : tr("overlay.progressMidTurnBadge");
  }

  function createNativeSwapIcon() {
    if (typeof document.createElementNS === "function") {
      const ns = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(ns, "svg");
      svg.setAttribute("width", "14");
      svg.setAttribute("height", "14");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", "2");
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");
      svg.setAttribute("aria-hidden", "true");
      for (const d of [
        "M16 3l4 4-4 4",
        "M20 7H4",
        "M8 21l-4-4 4-4",
        "M4 17h16",
      ]) {
        const p = document.createElementNS(ns, "path");
        p.setAttribute("d", d);
        svg.append(p);
      }
      return svg;
    }
    const span = document.createElement("span");
    span.setAttribute("aria-hidden", "true");
    span.textContent = "⇄";
    return span;
  }

  function applyInlineProgressToggleState(card, isLive, convOpen, stepsOpen) {
    const tickerOverflow = card.getAttribute("data-ticker-overflow") === "true";
    const inTicker = card.getAttribute("data-ticker") === "true" && tickerOverflow;
    const convExpanded = Boolean(convOpen && !inTicker);
    card.setAttribute("data-live", isLive ? "true" : "false");
    card.setAttribute("data-conv-open", convOpen ? "true" : "false");
    card.setAttribute("data-conv-expanded", convExpanded ? "true" : "false");
    card.setAttribute("data-steps-open", stepsOpen ? "true" : "false");
    card.setAttribute("data-collapsed", !convOpen && !stepsOpen ? "true" : "false");
    const convBtn = card.querySelector('[data-gb-inline-progress-conv-toggle="1"]');
    if (convBtn) convBtn.setAttribute("aria-expanded", convExpanded ? "true" : "false");
    const stepsBtn = card.querySelector('[data-gb-inline-progress-steps-toggle="1"]');
    if (stepsBtn) stepsBtn.setAttribute("aria-expanded", stepsOpen ? "true" : "false");
  }

  function tickLiveInlineProgressElapsed() {
    if (destroyed || document.hidden) return;
    const now = Date.now();
    for (const viewState of turnViewMap.values()) {
      const turn = viewState?.turnRef;
      if (!turn || turn.status !== "live" || !viewState.card) continue;
      const labelNode = viewState.card.querySelector('[data-gb-inline-progress-label="1"]');
      if (labelNode) {
        const nextText = formatInlineProgressOriginLabel(turn, now);
        if (labelNode.textContent !== nextText) {
          labelNode.textContent = nextText;
        }
      }
      const runningMetaNodes = viewState.card.querySelectorAll?.('[data-gb-inline-progress-tool-elapsed="1"]') ?? [];
      for (const node of runningMetaNodes) {
        const startedAt = Number(node.getAttribute?.("data-started-at"));
        if (!Number.isFinite(startedAt) || startedAt <= 0) continue;
        const durText = formatToolDuration(Math.max(1000, now - startedAt), tr);
        const stLabel = buildToolStatusLabel("running");
        const nextMeta = durText ? `${stLabel} · ${durText}` : stLabel;
        if (node.textContent !== nextMeta) node.textContent = nextMeta;
      }
    }
  }

  function createInlineProgressNoteRow(entry) {
    const status = String(entry.status || "queued");
    const row = document.createElement("div");
    row.className = "gb-inline-progress-note gb-inline-progress-item";
    row.setAttribute("data-gb-inline-progress-note", "1");
    row.setAttribute("data-note-id", String(entry.id || ""));
    row.setAttribute("data-status", status);

    const badge = document.createElement("span");
    badge.className = "gb-inline-progress-note-badge";
    badge.textContent = tr("overlay.progressNoteBadge");

    const text = document.createElement("span");
    text.className = "gb-inline-progress-note-text";
    text.textContent = String(entry.text || "");

    const statusWrap = document.createElement("span");
    statusWrap.className = "gb-inline-progress-note-status";
    const dot = document.createElement("span");
    dot.className = "gb-inline-progress-note-dot";
    dot.setAttribute("aria-hidden", "true");
    const statusKey = `overlay.progressNoteStatus.${status}`;
    const statusLabel = tr(statusKey);
    const statusText = document.createElement("span");
    statusText.textContent = statusLabel === statusKey ? status : statusLabel;
    statusWrap.append(dot, statusText);

    row.append(badge, text, statusWrap);
    return row;
  }

  function buildToolStatusLabel(status) {
    const key = `overlay.progressToolStatus.${status}`;
    const translated = tr(key);
    return translated === key ? String(status || "") : translated;
  }

  function createInlineProgressToolRow(entry, viewState) {
    const isGroup = entry.type === "tool_group";
    const rowId = String(entry.id || "");
    const isOpen = viewState.expandedTools.has(rowId);
    const status = isGroup ? "succeeded" : String(entry.status || "succeeded");

    const row = document.createElement("div");
    row.className = "gb-inline-progress-tool gb-inline-progress-item";
    row.setAttribute("data-gb-inline-progress-tool", "1");
    row.setAttribute("data-tool-id", rowId);
    row.setAttribute("data-status", status);
    row.setAttribute("data-open", isOpen ? "true" : "false");
    if (isGroup) row.setAttribute("data-tool-group", "1");

    const head = document.createElement("button");
    head.type = "button";
    head.className = "gb-inline-progress-tool-head";
    head.setAttribute("data-gb-inline-progress-tool-toggle", "1");
    head.setAttribute("aria-expanded", isOpen ? "true" : "false");

    const dot = document.createElement("span");
    dot.className = "gb-inline-progress-tool-dot";
    dot.setAttribute("aria-hidden", "true");

    const title = document.createElement("span");
    title.className = "gb-inline-progress-tool-title";
    title.textContent = isGroup
      ? tr("overlay.progressToolReadGroup", { count: entry.items.length })
      : formatToolRowTitle(entry, tr, formatAction);

    const meta = document.createElement("span");
    meta.className = "gb-inline-progress-tool-meta";
    if (!isGroup) {
      const stLabel = buildToolStatusLabel(status);
      if (status === "running") {
        const startedAt = Number(entry.startedAtMs || entry.ts || 0);
        const liveDur = startedAt > 0 && Date.now() - startedAt >= 1000
          ? formatToolDuration(Date.now() - startedAt, tr)
          : "";
        meta.setAttribute("data-gb-inline-progress-tool-elapsed", "1");
        if (startedAt > 0) meta.setAttribute("data-started-at", String(startedAt));
        meta.textContent = liveDur ? `${stLabel} · ${liveDur}` : stLabel;
      } else {
        const dur = formatToolDuration(entry.durationMs, tr);
        meta.textContent = dur ? `${stLabel} · ${dur}` : stLabel;
      }
    }

    const chev = document.createElement("span");
    chev.className = "gb-inline-progress-tool-chev";
    chev.setAttribute("aria-hidden", "true");
    chev.textContent = "›";

    head.append(dot, title);
    if (meta.textContent) head.append(meta);
    head.append(chev);

    head.addEventListener("click", (ev) => {
      ev?.preventDefault?.();
      ev?.stopPropagation?.();
      const nextOpen = row.getAttribute("data-open") !== "true";
      if (nextOpen) viewState.expandedTools.add(rowId);
      else viewState.expandedTools.delete(rowId);
      row.setAttribute("data-open", nextOpen ? "true" : "false");
      head.setAttribute("aria-expanded", nextOpen ? "true" : "false");
    });

    const body = document.createElement("div");
    body.className = "gb-inline-progress-tool-body";
    const bodyInner = document.createElement("div");
    bodyInner.className = "gb-inline-progress-tool-body-inner";
    const detail = document.createElement("div");
    detail.className = "gb-inline-progress-tool-detail";

    if (isGroup) {
      const ul = document.createElement("ul");
      ul.className = "gb-inline-progress-tool-sublist";
      for (const sub of entry.items) {
        const li = document.createElement("li");
        li.className = "gb-inline-progress-tool-subitem";
        const subTitle = document.createElement("span");
        subTitle.textContent = sub.summary || formatToolRowTitle(sub, tr, formatAction);
        const subDur = document.createElement("span");
        subDur.className = "gb-inline-progress-tool-meta";
        subDur.textContent = formatToolDuration(sub.durationMs, tr);
        li.append(subTitle);
        if (subDur.textContent) li.append(subDur);
        ul.append(li);
      }
      detail.append(ul);
    } else {
      const summaryLine = document.createElement("div");
      summaryLine.textContent = entry.summary || formatAction(entry.action, entry.actionLabel);
      detail.append(summaryLine);

      const metaParts = [];
      if (entry.projectId) metaParts.push(entry.projectId);
      metaParts.push(buildToolStatusLabel(status));
      const dur = formatToolDuration(entry.durationMs, tr);
      if (dur) metaParts.push(dur);
      const metaLine = document.createElement("div");
      metaLine.className = "gb-inline-progress-tool-detail-meta";
      metaLine.textContent = metaParts.join(" · ");
      detail.append(metaLine);

      if (entry.log) {
        const logLine = document.createElement("div");
        logLine.className = "gb-inline-progress-tool-detail-meta";
        logLine.textContent = entry.log;
        detail.append(logLine);
      }
    }

    bodyInner.append(detail);
    body.append(bodyInner);
    row.append(head, body);
    return row;
  }

  function renderTurnProgressCard(domTurnKey, turn, targetResp, force = false) {
    let viewState = turnViewMap.get(domTurnKey);
    if (!viewState) {
      viewState = {
        turnKey: domTurnKey,
        turnRef: turn,
        card: null,
        mountedTarget: null,
        mountHost: null,
        lastContentKey: "",
        manualConvOpen: null,
        manualStepsOpen: null,
        showNativeSteps: false,
        nativeNodes: [],
        expandedTools: new Set(),
        planStatusByKey: new Map(),
        tickerExpanded: false,
        userScrolledUp: false,
        lastScrollTop: null,
        autoScrollUntil: 0,
        seenItemIds: new Set(),
      };
      turnViewMap.set(domTurnKey, viewState);
    } else {
      viewState.turnRef = turn;
    }

    const isLive = turn.status === "live";
    const latestPlan = Array.isArray(turn.plan) ? turn.plan : [];
    const hasSteps = latestPlan.length > 0;
    const convOpen = viewState.manualConvOpen !== null ? viewState.manualConvOpen : isLive;
    const stepsOpen = hasSteps
      ? (viewState.manualStepsOpen !== null ? viewState.manualStepsOpen : isLive)
      : false;
    const doneCount = latestPlan.filter((i) => i?.status === "done").length;
    const allDone = hasSteps && doneCount === latestPlan.length;
    const originText = formatInlineProgressOriginLabel(turn);
    const displayTimeline = buildDisplayTimeline(turn.timeline);

    const mountHost =
      targetResp.querySelector(".markdown-main-panel, .markdown, message-content, .model-response-text, .response-content") ||
      targetResp;
    let card = viewState.card;
    if (!card || !targetResp.contains?.(card)) {
      card = targetResp.querySelector('[data-gb-inline-progress="1"]');
    }

    const nativeNodes = findSafeNativeStepNodes(targetResp, card);
    viewState.nativeNodes = nativeNodes;
    const hasNativeToggle = state.replaceNativeSteps && nativeNodes.length > 0;
    const shouldHideNative = hasNativeToggle && !viewState.showNativeSteps;
    setNativeNodesHidden(nativeNodes, shouldHideNative);

    const tickerOverflow = displayTimeline.length >= 4;
    const tickerActive = Boolean(isLive && convOpen && !viewState.tickerExpanded);

    const contentKey = JSON.stringify([
      displayTimeline.map((item) =>
        item.type === "message"
          ? ["m", item.id, item.summary]
          : item.type === "note"
            ? ["n", item.id, item.text, item.status]
            : item.type === "tool_group"
              ? ["g", item.id, item.items.map((x) => [x.id, x.summary, x.durationMs ?? 0])]
              : ["t", item.id, item.action, item.status, item.summary, item.durationMs ?? 0, item.log ?? ""]
      ),
      turn.stage,
      turn.step ?? "",
      Boolean(turn.needAttention),
      latestPlan.map((i) => [i?.item, i?.status]),
      isLive ? "live" : originText,
      tr("overlay.progressMidTurnBadge"),
      hasNativeToggle,
      tickerActive,
    ]);

    // 内容未变时仅就地更新展开态与耗时文案，保证 CSS 过渡动画不被打断
    if (!force && card && viewState.mountedTarget === targetResp && viewState.lastContentKey === contentKey) {
      const labelNode = card.querySelector('[data-gb-inline-progress-label="1"]');
      if (labelNode && labelNode.textContent !== originText) {
        labelNode.textContent = originText;
      }
      const nativeBtn = card.querySelector('[data-gb-inline-progress-native-toggle="1"]');
      if (nativeBtn) {
        const nativeLabel = viewState.showNativeSteps
          ? tr("overlay.progressHideNative")
          : tr("overlay.progressShowNative");
        nativeBtn.setAttribute("aria-pressed", viewState.showNativeSteps ? "true" : "false");
        nativeBtn.setAttribute("title", nativeLabel);
        nativeBtn.setAttribute("aria-label", nativeLabel);
      }
      applyInlineProgressToggleState(card, isLive, convOpen, stepsOpen);
      if (card.parentElement !== mountHost || mountHost.firstChild !== card) {
        mountHost.insertBefore(card, mountHost.firstChild);
      }
      alignInlineProgressCard(card, mountHost);
      viewState.card = card;
      viewState.mountHost = mountHost;
      return { card, hiddenNativeNodes: shouldHideNative ? nativeNodes : [] };
    }

    if (!card) {
      card = document.createElement("div");
      card.className = "gb-inline-progress";
      card.setAttribute("data-gb-inline-progress", "1");
    }
    card.setAttribute("data-turn-key", domTurnKey);
    card.setAttribute("data-progress-id", String(turn.latestProgressId ?? ""));
    card.setAttribute("data-stage", String(turn.stage ?? "explore"));
    card.setAttribute("data-attention", turn.needAttention ? "true" : "false");
    card.setAttribute("data-all-done", allDone ? "true" : "false");
    card.setAttribute("data-ticker", tickerActive ? "true" : "false");
    card.setAttribute("data-ticker-overflow", tickerOverflow ? "true" : "false");

    const bar = document.createElement("div");
    bar.className = "gb-inline-progress-bar";

    const convBtn = document.createElement("button");
    convBtn.type = "button";
    convBtn.className = "gb-inline-progress-conv-btn";
    convBtn.setAttribute("data-gb-inline-progress-conv-toggle", "1");
    const convLabel = document.createElement("span");
    convLabel.setAttribute("data-gb-inline-progress-label", "1");
    convLabel.textContent = originText;
    const chevron = document.createElement("span");
    chevron.className = "gb-inline-progress-chevron";
    chevron.setAttribute("aria-hidden", "true");
    chevron.textContent = "›";
    convBtn.append(convLabel, chevron);
    convBtn.addEventListener("click", (ev) => {
      ev?.preventDefault?.();
      ev?.stopPropagation?.();
      const liveNow = card.getAttribute("data-live") === "true";
      const curConv = card.getAttribute("data-conv-open") === "true";
      const curSteps = card.getAttribute("data-steps-open") === "true";
      const overflowNow = card.getAttribute("data-ticker-overflow") === "true";
      if (liveNow && curConv && overflowNow) {
        viewState.tickerExpanded = !viewState.tickerExpanded;
        if (!viewState.tickerExpanded) viewState.userScrolledUp = false;
        renderTurnProgressCard(domTurnKey, turn, targetResp, true);
        return;
      }
      const nextConv = !curConv;
      viewState.manualConvOpen = nextConv;
      applyInlineProgressToggleState(card, liveNow, nextConv, curSteps);
    });
    bar.append(convBtn);

    if (hasSteps) {
      const stepsBtn = document.createElement("button");
      stepsBtn.type = "button";
      stepsBtn.className = "gb-inline-progress-steps-btn";
      stepsBtn.setAttribute("data-gb-inline-progress-steps-toggle", "1");
      const ring = document.createElement("span");
      ring.className = "gb-inline-progress-ring";
      ring.setAttribute("aria-hidden", "true");
      const stepsLabel = document.createElement("span");
      stepsLabel.textContent = tr("overlay.progressSteps", { done: doneCount, total: latestPlan.length });
      stepsBtn.append(ring, stepsLabel);
      stepsBtn.addEventListener("click", (ev) => {
        ev?.preventDefault?.();
        ev?.stopPropagation?.();
        const curConv = card.getAttribute("data-conv-open") === "true";
        const nextSteps = card.getAttribute("data-steps-open") !== "true";
        viewState.manualStepsOpen = nextSteps;
        applyInlineProgressToggleState(card, card.getAttribute("data-live") === "true", curConv, nextSteps);
      });
      bar.append(stepsBtn);
    }

    if (turn.needAttention) {
      const attn = document.createElement("span");
      attn.className = "gb-inline-progress-attn";
      attn.textContent = tr("overlay.progressAttention");
      bar.append(attn);
    }

    const buildNativeToggleBtn = () => {
      const nativeBtn = document.createElement("button");
      nativeBtn.type = "button";
      nativeBtn.className = "gb-inline-progress-native-btn";
      nativeBtn.setAttribute("data-gb-inline-progress-native-toggle", "1");
      const nativeLabel = viewState.showNativeSteps
        ? tr("overlay.progressHideNative")
        : tr("overlay.progressShowNative");
      nativeBtn.setAttribute("aria-pressed", viewState.showNativeSteps ? "true" : "false");
      nativeBtn.setAttribute("title", nativeLabel);
      nativeBtn.setAttribute("aria-label", nativeLabel);
      nativeBtn.append(createNativeSwapIcon());
      nativeBtn.addEventListener("click", (ev) => {
        ev?.preventDefault?.();
        ev?.stopPropagation?.();
        viewState.showNativeSteps = !viewState.showNativeSteps;
        const latestNative = findSafeNativeStepNodes(targetResp, card);
        viewState.nativeNodes = latestNative;
        setNativeNodesHidden(latestNative, state.replaceNativeSteps && !viewState.showNativeSteps);
        const nextLabel = viewState.showNativeSteps
          ? tr("overlay.progressHideNative")
          : tr("overlay.progressShowNative");
        nativeBtn.setAttribute("aria-pressed", viewState.showNativeSteps ? "true" : "false");
        nativeBtn.setAttribute("title", nextLabel);
        nativeBtn.setAttribute("aria-label", nextLabel);
      });
      return nativeBtn;
    };

    if (hasNativeToggle && !hasSteps) {
      bar.append(buildNativeToggleBtn());
    }

    const children = [bar];

    if (hasSteps) {
      const stepsSec = document.createElement("div");
      stepsSec.className = "gb-inline-progress-section gb-inline-progress-steps-sec";
      const stepsInner = document.createElement("div");
      stepsInner.className = "gb-inline-progress-section-inner";
      const stepsCard = document.createElement("div");
      stepsCard.className = "gb-inline-progress-steps-card";
      if (hasNativeToggle) {
        stepsCard.setAttribute("data-has-native-btn", "1");
        stepsCard.append(buildNativeToggleBtn());
      }
      const ul = document.createElement("ul");
      ul.className = "gb-inline-progress-plan";
      const prevPlanStatuses = viewState.planStatusByKey instanceof Map ? viewState.planStatusByKey : new Map();
      const nextPlanStatuses = new Map();
      for (let planIdx = 0; planIdx < latestPlan.length; planIdx++) {
        const item = latestPlan[planIdx];
        const st = item?.status || "pending";
        const itemText = String(item?.item || "");
        const planKey = `${planIdx}:${itemText}`;
        const prevSt = prevPlanStatuses.get(planKey);
        const morphDone = Boolean(prevSt && prevSt !== "done" && st === "done");
        nextPlanStatuses.set(planKey, st);
        const li = document.createElement("li");
        li.className = "gb-inline-progress-plan-item";
        li.setAttribute("data-status", st);
        const txt = document.createElement("span");
        txt.textContent = itemText;
        li.append(createInlineProgressPlanIcon(st, { morphDone }), txt);
        ul.append(li);
      }
      viewState.planStatusByKey = nextPlanStatuses;
      stepsCard.append(ul);
      stepsInner.append(stepsCard);
      stepsSec.append(stepsInner);
      children.push(stepsSec);
    }

    const convSec = document.createElement("div");
    convSec.className = "gb-inline-progress-section gb-inline-progress-conv-sec";
    const convInner = document.createElement("div");
    convInner.className = "gb-inline-progress-section-inner";
    const convViewport = document.createElement("div");
    convViewport.className = "gb-inline-progress-conv-viewport";
    convViewport.setAttribute("data-gb-inline-progress-viewport", "1");
    convViewport.addEventListener("scroll", () => {
      const sh = Number(convViewport.scrollHeight || 0);
      const st = Number(convViewport.scrollTop || 0);
      const ch = Number(convViewport.clientHeight || 0);
      viewState.lastScrollTop = st;
      if (Date.now() < Number(viewState.autoScrollUntil || 0)) return;
      if (sh > ch) {
        viewState.userScrolledUp = sh - st - ch > 24;
      }
    });
    const convList = document.createElement("div");
    convList.className = "gb-inline-progress-conv-list";
    const historyCutoff = Math.max(0, displayTimeline.length - 2);
    let hasNewItems = false;
    for (let idx = 0; idx < displayTimeline.length; idx++) {
      const entry = displayTimeline[idx];
      const itemKey = `${entry.type}:${entry.id || idx}`;
      const isNewItem = isLive && !viewState.seenItemIds.has(itemKey);
      if (isNewItem) hasNewItems = true;
      viewState.seenItemIds.add(itemKey);
      let rowNode;
      if (entry.type === "message") {
        const p = document.createElement("p");
        p.className = "gb-inline-progress-msg gb-inline-progress-item";
        appendInlineRichText(p, entry.summary);
        rowNode = p;
      } else if (entry.type === "note") {
        rowNode = createInlineProgressNoteRow(entry);
      } else {
        rowNode = createInlineProgressToolRow(entry, viewState);
      }
      if (tickerActive && idx < historyCutoff) {
        rowNode.setAttribute("data-history", "true");
      }
      if (isNewItem) {
        rowNode.setAttribute("data-enter", "1");
      }
      convList.append(rowNode);
    }
    convViewport.append(convList);
    convInner.append(convViewport);
    const convHorizon = document.createElement("div");
    convHorizon.className = "gb-inline-progress-horizon";
    convHorizon.setAttribute("aria-hidden", "true");
    if (hasNewItems && isLive) {
      convHorizon.setAttribute("data-pulse", "1");
    }
    convInner.append(convHorizon);
    convSec.append(convInner);
    children.push(convSec);

    const wasTicker = card.getAttribute("data-ticker") === "true";
    const prevViewport = wasTicker ? card.querySelector?.('[data-gb-inline-progress-viewport="1"]') : null;
    const prevScrollTop = !wasTicker
      ? null
      : prevViewport && typeof prevViewport.scrollTop === "number"
        ? prevViewport.scrollTop
        : typeof viewState.lastScrollTop === "number"
          ? viewState.lastScrollTop
          : null;

    card.replaceChildren(...children);
    applyInlineProgressToggleState(card, isLive, convOpen, stepsOpen);

    if (card.parentElement !== mountHost || mountHost.firstChild !== card) {
      mountHost.insertBefore(card, mountHost.firstChild);
    }
    alignInlineProgressCard(card, mountHost);

    if (tickerActive && typeof convViewport.scrollHeight === "number") {
      const maxScroll = Math.max(0, convViewport.scrollHeight - (Number(convViewport.clientHeight) || 0));
      if (viewState.userScrolledUp && prevScrollTop !== null) {
        const keepTop = Math.min(prevScrollTop, maxScroll);
        convViewport.scrollTop = keepTop;
        viewState.lastScrollTop = keepTop;
      } else {
        convViewport.scrollTop = maxScroll;
        viewState.lastScrollTop = maxScroll;
        const scrollDelta = prevScrollTop !== null ? maxScroll - prevScrollTop : 0;
        if (hasNewItems && scrollDelta > 2) {
          const reduceMotion = Boolean(
            typeof window !== "undefined" &&
              typeof window.matchMedia === "function" &&
              window.matchMedia("(prefers-reduced-motion: reduce)").matches
          );
          if (!reduceMotion && typeof convList.animate === "function") {
            const shiftPx = Math.min(scrollDelta, 140);
            try {
              convList.animate(
                [{ transform: `translateY(${shiftPx}px)` }, { transform: "translateY(0)" }],
                { duration: 300, easing: "cubic-bezier(.22, 1, .36, 1)" }
              );
            } catch {}
          }
        }
      }
    }

    viewState.card = card;
    viewState.mountedTarget = targetResp;
    viewState.mountHost = mountHost;
    viewState.lastContentKey = contentKey;
    return { card, hiddenNativeNodes: shouldHideNative ? nativeNodes : [] };
  }

  function isTypingMidLiveTurn(doc, responses = null) {
    if (!turnProgressTracker?.activeTurn) return false;
    if (!composerHasDraftText(doc)) return false;
    const list = responses || doc.querySelectorAll('model-response, [data-test-id="model-response"]');
    const last = list.length > 0 ? list[list.length - 1] : null;
    // Gemini 在生成中一旦输入框有字，就会把「停止」按钮切回「发送」按钮；
    // 只要最新回复尚未出现完成态标记（aria-busy="false" / settled / message-actions），就视为仍在生成中。
    return Boolean(last && !isResponseVisuallySettled(last));
  }

  function syncInlineProgressCard(force = false) {
    if (destroyed || toolbarOnly || transport.reviewOnly) return;
    const progressAll = Array.isArray(state.dashboard?.progressUpdates) ? state.dashboard.progressUpdates : [];
    const activeCalls = Array.isArray(state.dashboard?.activeCalls) ? state.dashboard.activeCalls : [];
    const curPath = currentChatPath();
    const responses = document.querySelectorAll('model-response, [data-test-id="model-response"]');
    const userTurns = allUserTurns(document);
    const generatingNow = isGeminiGenerating(document) || isTypingMidLiveTurn(document, responses);

    const matched = turnProgressTracker.sync({
      curPath,
      responses,
      userTurns,
      generating: generatingNow,
      domMcpCalling: state.domMcpCalling,
      progressUpdates: progressAll,
      activeCalls,
      activities: state.activities,
      ownerNotes: Array.isArray(state.dashboard?.ownerNotes) ? state.dashboard.ownerNotes : [],
      onHydrated: () => {
        if (!destroyed) syncInlineProgressCard();
      },
      checkStillIdle: () => {
        if (destroyed) return false;
        const latestResps = document.querySelectorAll('model-response, [data-test-id="model-response"]');
        const last = latestResps.length > 0 ? latestResps[latestResps.length - 1] : null;
        const respBusy = Boolean(
          last &&
            (last.getAttribute?.("aria-busy") === "true" ||
              last.getAttribute?.("data-turn-status") === "streaming")
        );
        const nowPath = currentChatPath();
        const hasCall = (state.dashboard?.activeCalls ?? []).some(
          (c) => c && (isHomeUrlPath(nowPath) ? true : Boolean(c.sessionPath) && c.sessionPath === nowPath)
        );
        return (
          !respBusy &&
          !isGeminiGenerating(document) &&
          !isTypingMidLiveTurn(document, latestResps) &&
          !hasCall &&
          !state.domMcpCalling
        );
      },
    });

    if (matched.length === 0) {
      clearInlineProgressCards();
      return;
    }

    const activeCards = new Set();
    const ownedHiddenNativeNodes = new Set();
    for (const { domTurnKey, turn, respEl } of matched) {
      const rendered = renderTurnProgressCard(domTurnKey, turn, respEl, force);
      if (rendered?.card) activeCards.add(rendered.card);
      for (const n of rendered?.hiddenNativeNodes ?? []) ownedHiddenNativeNodes.add(n);
    }
    clearInlineProgressCards(activeCards);
    restoreUnownedNativeSteps(ownedHiddenNativeNodes);
  }

  function renderAll() {
    syncAnchors();
    renderTop();
    renderBottom();
    syncInlineProgressCard();
  }

  function scanWebConsent() {
    const cards = scanGeminiConsentCards(document, topHost).filter((c) => !bottomHost.contains(c.cardEl));

    // 开启「自动跳过网页权限确认」时彻底放开，自动跳过页面上所有确认卡（不再按连接名或命令源拦截）；
    // 关闭时仅将当前已配置 Bridge 连接的网页确认卡接管展示到灵动岛，其他应用保留原生卡片。
    const allowedConsentSources = [effectiveConnectorName()];
    const bridgeOrigin = state.dashboard?.service?.origin || "";
    const now = Date.now();
    const COOLDOWN_MS = 500;
    const remaining = [];
    const prevSig = state.detectedConsentCards.map((c) => c.fingerprint).join("|");
    const prevCount = state.detectedConsentCards.length;
    for (const card of cards) {
      const hostEl = card.hideEl || card.cardEl;
      if (state.handledCardEls.has(card.cardEl) || (hostEl && state.handledCardEls.has(hostEl))) continue;
      const lastHandledAt = state.handledFingerprints.get(card.fingerprint) ?? 0;
      const recentlyHandled = now - lastHandledAt < COOLDOWN_MS;
      if (state.skipWebConsent) {
        if (!recentlyHandled) {
          const targetBtn = pickAutoWebConsentButton(card.buttons);
          if (targetBtn) {
            state.handledCardEls.add(card.cardEl);
            if (hostEl) state.handledCardEls.add(hostEl);
            state.handledFingerprints.set(card.fingerprint, now);
            safeClickHiddenCardButton(card, targetBtn);
            continue;
          }
        }
        continue;
      }
      if (!isBridgeConsentCard(card, allowedConsentSources, { bridgeOrigin })) {
        continue;
      }
      remaining.push(card);
    }
    const nextSig = remaining.map((c) => c.fingerprint).join("|");
    state.detectedConsentCards = remaining;
    syncHijackedCards(remaining);
    if (remaining.length > prevCount) state.webCardMinimized = false;
    if (nextSig !== prevSig) {
      renderTop();
      renderBottom();
    }
  }

  let pathRevealToastEl = null;
  let pathRevealToastTimer = null;

  function canUseFileCards() {
    const dash = state.dashboard;
    return (
      dash?.capabilities?.fileCards === true &&
      typeof transport.resolveFileCard === "function" &&
      typeof transport.revealFileCard === "function"
    );
  }

  function canRevealPath() {
    const dash = state.dashboard;
    if (dash?.capabilities?.fileCards === true) return false;
    return Boolean(dash?.capabilities?.pathReveal) && typeof transport.revealPath === "function";
  }

  function clearPathRevealToast() {
    clearTimeout(pathRevealToastTimer);
    pathRevealToastTimer = null;
    pathRevealToastEl?.remove?.();
    pathRevealToastEl = null;
  }

  function showPathRevealToast(anchorEl, message, tone = "info") {
    clearPathRevealToast();
    if (!message || !document.body) return;
    const toast = document.createElement("div");
    toast.className = "gb-path-reveal-toast";
    toast.setAttribute("data-gb-path-toast", "1");
    toast.setAttribute("data-tone", tone);
    toast.setAttribute("role", "status");
    toast.textContent = message;
    const rect = anchorEl?.getBoundingClientRect?.();
    if (rect && rect.width > 0 && rect.height > 0) {
      const vw = window.innerWidth || 1280;
      const left = Math.max(12, Math.min(vw - 352, rect.left));
      const top = rect.top > 48 ? rect.top - 38 : rect.bottom + 8;
      toast.style.left = `${Math.round(left)}px`;
      toast.style.top = `${Math.round(top)}px`;
    } else {
      toast.style.right = "16px";
      toast.style.bottom = "16px";
    }
    document.body.append(toast);
    pathRevealToastEl = toast;
    pathRevealToastTimer = setTimeout(() => clearPathRevealToast(), tone === "error" ? 3200 : 1800);
  }

  function clearRevealablePathButtons() {
    clearPathRevealToast();
    for (const btn of document.querySelectorAll('[data-gb-path-reveal="1"]')) {
      btn.remove();
    }
  }

  function setRevealButtonVisual(btn, visual) {
    btn.setAttribute("data-state", visual);
    const iconName = visual === "ok" ? "check" : visual === "error" ? "alert" : "folder";
    btn.replaceChildren(svgIcon(iconName, 12));
  }

  function createPathRevealButton(targetPath) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "gb-path-reveal-btn";
    btn.setAttribute("data-gb-path-reveal", "1");
    btn.setAttribute("data-gb-path", targetPath);
    btn.setAttribute("data-state", "idle");
    btn.setAttribute("title", tr("overlay.revealPathTitle", { path: targetPath }));
    btn.setAttribute("aria-label", tr("overlay.revealPathTitle", { path: targetPath }));
    btn.append(svgIcon("folder", 12));

    let resetTimer = null;
    btn.addEventListener("click", async (event) => {
      // 防御网页恶意脚本伪造点击：真实扩展环境下仅响应用户真实点击
      if (transport.mode === "extension" && event && event.isTrusted !== true) {
        return;
      }
      event?.preventDefault?.();
      event?.stopPropagation?.();
      if (btn.getAttribute("data-state") === "busy") return;
      if (!canRevealPath()) return;
      clearTimeout(resetTimer);
      btn.setAttribute("data-state", "busy");
      const currentPath = btn.getAttribute("data-gb-path") || targetPath;
      try {
        await transport.revealPath(currentPath, state.selectedProjectId || null);
        setRevealButtonVisual(btn, "ok");
        btn.setAttribute("title", tr("overlay.revealPathDone", { path: currentPath }));
        resetTimer = setTimeout(() => {
          setRevealButtonVisual(btn, "idle");
          btn.setAttribute("title", tr("overlay.revealPathTitle", { path: currentPath }));
        }, 1500);
      } catch (err) {
        const msg = err?.message || tr("overlay.revealPathFailed");
        setRevealButtonVisual(btn, "error");
        btn.setAttribute("title", msg);
        showPathRevealToast(btn, msg, "error");
        resetTimer = setTimeout(() => {
          setRevealButtonVisual(btn, "idle");
          btn.setAttribute("title", tr("overlay.revealPathTitle", { path: currentPath }));
        }, 2800);
      }
    });
    return btn;
  }

  const FILE_CARD_CACHE_MAX = 256;
  const fileCardBlockState = new WeakMap();
  const resolvedFileCardsCache = new Map();
  const failedFileCardsCache = new Set();
  let fileCardRetryEpoch = 0;

  function setBoundedMap(map, key, val, max = FILE_CARD_CACHE_MAX) {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > max) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }

  function addBoundedSet(set, key, max = FILE_CARD_CACHE_MAX) {
    if (set.has(key)) set.delete(key);
    set.add(key);
    while (set.size > max) {
      const oldest = set.values().next().value;
      set.delete(oldest);
    }
  }

  function isTerminalFileCardError(err) {
    const code = String(err?.code ?? "").trim().toLowerCase();
    return code === "not_found" || code === "invalid_request";
  }

  function isReplyStillGenerating(node) {
    const resp = node?.closest?.('model-response, [data-test-id="model-response"]');
    if (resp?.getAttribute?.("aria-busy") === "true" || resp?.getAttribute?.("data-turn-status") === "streaming") return true;
    if (!isGeminiGenerating(document)) return false;
    if (!resp) return true;
    const allResp = document.querySelectorAll('model-response, [data-test-id="model-response"]');
    return allResp.length > 0 && allResp[allResp.length - 1] === resp;
  }

  function createFileCardButton(item, chatPath) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "gb-file-card-btn";
    btn.setAttribute("data-gb-file-card", "1");
    btn.setAttribute("data-gb-file-ref", item.fileRef);
    btn.setAttribute("data-gb-chat-path", chatPath);
    btn.setAttribute("data-state", "idle");
    const defaultTitle = tr("overlay.revealPathTitle", { path: item.path || item.label });
    btn.setAttribute("title", defaultTitle);
    btn.setAttribute("aria-label", defaultTitle);
    const iconWrap = document.createElement("span");
    iconWrap.className = "gb-file-card-icon";
    iconWrap.append(setiFileIcon(item.label, item.kind, 16));
    const labelSpan = document.createElement("span");
    labelSpan.className = "gb-file-card-label";
    labelSpan.textContent = item.label;
    btn.append(iconWrap, labelSpan);

    let resetTimer = null;
    btn.addEventListener("click", async (event) => {
      if (transport.mode === "extension" && event && event.isTrusted !== true) {
        return;
      }
      event?.preventDefault?.();
      event?.stopPropagation?.();
      if (btn.getAttribute("data-state") === "busy") return;
      if (!canUseFileCards()) return;
      if ((location.pathname || "/") !== chatPath) return;
      clearTimeout(resetTimer);
      btn.setAttribute("data-state", "busy");
      try {
        await transport.revealFileCard(item.fileRef, chatPath);
        btn.setAttribute("data-state", "ok");
        iconWrap.replaceChildren(svgIcon("check", 14));
        btn.setAttribute("title", tr("overlay.revealPathDone", { path: item.path || item.label }));
        resetTimer = setTimeout(() => {
          btn.setAttribute("data-state", "idle");
          iconWrap.replaceChildren(setiFileIcon(item.label, item.kind, 16));
          btn.setAttribute("title", defaultTitle);
        }, 1500);
      } catch (err) {
        const msg = err?.message || tr("overlay.revealPathFailed");
        btn.setAttribute("data-state", "error");
        iconWrap.replaceChildren(svgIcon("alert", 14));
        btn.setAttribute("title", msg);
        showPathRevealToast(btn, msg, "error");
        resetTimer = setTimeout(() => {
          btn.setAttribute("data-state", "idle");
          iconWrap.replaceChildren(setiFileIcon(item.label, item.kind, 16));
          btn.setAttribute("title", defaultTitle);
        }, 2800);
      }
    });
    return btn;
  }

  function applyResolvedFileCards(blockHost, preEl, resolvedItems, chatPath, rawText) {
    if (!blockHost?.parentElement) return;
    const prevSibling = blockHost.previousSibling;
    const hasCards =
      prevSibling &&
      prevSibling.nodeType === 1 &&
      prevSibling.getAttribute?.("data-gb-file-cards") === "1" &&
      prevSibling.getAttribute?.("data-gb-chat-path") === chatPath;
    if (!hasCards) {
      const cardsEl = document.createElement("div");
      cardsEl.className = "gb-file-cards";
      cardsEl.setAttribute("data-gb-file-cards", "1");
      cardsEl.setAttribute("data-gb-chat-path", chatPath);
      for (const item of resolvedItems) {
        cardsEl.append(createFileCardButton(item, chatPath));
      }
      blockHost.parentElement.insertBefore(cardsEl, blockHost);
    }
    blockHost.setAttribute("data-gb-file-cards-hidden", "1");
    fileCardBlockState.set(preEl, { chatPath, rawText, status: "done" });
  }

  function scanFileCardBlocks({ cacheOnly = false } = {}) {
    if (!canUseFileCards()) return;
    const chatPath = location.pathname || "/";
    const pres = document.querySelectorAll("pre");
    for (const preEl of pres) {
      if (!preEl || !preEl.parentElement) continue;
      if (topHost.contains(preEl) || bottomHost.contains(preEl)) continue;
      if (!isCodeInModelReply(preEl)) continue;
      if (
        preEl.closest?.(
          'textarea, input, [contenteditable="true"], [contenteditable=""], [data-gb-hijacked], remy-confirmation-card, remy-confirmation-card-v2, [data-preview-consent-card]'
        )
      ) {
        continue;
      }
      if (isReplyStillGenerating(preEl)) continue;

      const codeEl = preEl.querySelector?.("code") || null;
      const rawText = codeEl ? codeEl.textContent || "" : preEl.textContent || "";
      const cb = preEl.closest?.("code-block");
      const blockHost = cb && cb.querySelectorAll?.("pre")?.length === 1 ? cb : preEl;
      if (!blockHost?.parentElement) continue;

      const cacheKey = `${chatPath}\0${rawText}`;
      const cachedItems = resolvedFileCardsCache.get(cacheKey);
      if (cachedItems) {
        applyResolvedFileCards(blockHost, preEl, cachedItems, chatPath, rawText);
        continue;
      }
      if (cacheOnly) continue;
      if (failedFileCardsCache.has(cacheKey)) {
        fileCardBlockState.set(preEl, { chatPath, rawText, status: "failed" });
        continue;
      }

      const prev = fileCardBlockState.get(preEl);
      if (prev && prev.chatPath === chatPath && prev.rawText === rawText) {
        if (prev.status !== "transient_failed" || prev.epoch === fileCardRetryEpoch) {
          continue;
        }
      }

      const parsed = parseFileCardsBlock(rawText);
      if (parsed === null) continue;
      if (!parsed.valid) {
        addBoundedSet(failedFileCardsCache, cacheKey);
        fileCardBlockState.set(preEl, { chatPath, rawText, status: "failed" });
        continue;
      }

      const startEpoch = fileCardRetryEpoch;
      fileCardBlockState.set(preEl, { chatPath, rawText, status: "pending", epoch: startEpoch });
      (async () => {
        const resolvedItems = [];
        for (const item of parsed.files) {
          if (destroyed || (location.pathname || "/") !== chatPath || !preEl.isConnected || !blockHost.isConnected) {
            fileCardBlockState.delete(preEl);
            return;
          }
          let res;
          try {
            res = await transport.resolveFileCard(item.fileRef, chatPath);
          } catch (err) {
            if (isTerminalFileCardError(err)) {
              addBoundedSet(failedFileCardsCache, cacheKey);
              fileCardBlockState.set(preEl, { chatPath, rawText, status: "failed" });
            } else {
              fileCardBlockState.set(preEl, { chatPath, rawText, status: "transient_failed", epoch: startEpoch });
            }
            return;
          }
          if (!res || typeof res.path !== "string" || !res.path) {
            addBoundedSet(failedFileCardsCache, cacheKey);
            fileCardBlockState.set(preEl, { chatPath, rawText, status: "failed" });
            return;
          }
          resolvedItems.push({
            label: item.label,
            fileRef: item.fileRef,
            path: res.path,
            kind: res.kind === "directory" ? "directory" : "file",
          });
        }
        if (
          destroyed ||
          !canUseFileCards() ||
          (location.pathname || "/") !== chatPath ||
          !preEl.isConnected ||
          !blockHost.isConnected ||
          !blockHost.parentElement
        ) {
          fileCardBlockState.delete(preEl);
          return;
        }
        setBoundedMap(resolvedFileCardsCache, cacheKey, resolvedItems);
        applyResolvedFileCards(blockHost, preEl, resolvedItems, chatPath, rawText);
      })();
    }
  }

  const revealScanCache = new WeakMap();

  function scanRevealablePaths() {
    if (!canRevealPath()) {
      clearRevealablePathButtons();
      return;
    }
    const projects = state.dashboard?.projects ?? [];
    const hasWorkspace = projects.length > 0;
    const projectsKey = projects.map((p) => `${p?.id || ""}:${p?.path || ""}`).join("|");
    const blockParentDirs = new Map();
    const codes = document.querySelectorAll("code");
    for (const codeEl of codes) {
      if (!codeEl || !codeEl.parentElement) continue;
      if (topHost.contains(codeEl) || bottomHost.contains(codeEl)) continue;
      const existingNext = codeEl.nextSibling;
      const hasBtn =
        existingNext &&
        existingNext.nodeType === 1 &&
        existingNext.getAttribute?.("data-gb-path-reveal") === "1";
      const rawText = codeEl.textContent || "";

      const cached = revealScanCache.get(codeEl);
      if (cached && cached.projectsKey === projectsKey && cached.rawText === rawText && cached.hasBtn === hasBtn) {
        if (cached.insideExcluded) continue;
        const curParentDir = cached.blockEl ? blockParentDirs.get(cached.blockEl) || "" : "";
        if (cached.parentDir === curParentDir) {
          if (cached.blockEl && cached.nextDir) blockParentDirs.set(cached.blockEl, cached.nextDir);
          continue;
        }
      }

      const insideModelReply = isCodeInModelReply(codeEl);
      const insideExcluded =
        !insideModelReply ||
        Boolean(
          codeEl.closest?.(
            'pre, a, button, textarea, input, [contenteditable="true"], [contenteditable=""], [data-gb-hijacked], remy-confirmation-card, remy-confirmation-card-v2, [data-preview-consent-card]'
          )
        );
      const blockEl = insideExcluded
        ? null
        : codeEl.closest?.("li, p, td, th, blockquote, h1, h2, h3, h4, h5, h6") || codeEl.parentElement;
      const parentDir = blockEl ? blockParentDirs.get(blockEl) || "" : "";
      const resolvedPath = insideExcluded
        ? null
        : extractRevealableLocalPath(rawText, { projects, hasWorkspace, parentDir });

      if (!resolvedPath) {
        if (hasBtn) existingNext.remove();
        revealScanCache.set(codeEl, {
          projectsKey,
          rawText,
          insideExcluded,
          blockEl,
          parentDir,
          nextDir: "",
          hasBtn: false,
        });
        continue;
      }
      const nextDir = blockEl ? extractRevealParentDir(resolvedPath) || "" : "";
      if (blockEl && nextDir) {
        blockParentDirs.set(blockEl, nextDir);
      }
      if (hasBtn) {
        if (existingNext.getAttribute("data-gb-path") !== resolvedPath) {
          existingNext.setAttribute("data-gb-path", resolvedPath);
          existingNext.setAttribute("title", tr("overlay.revealPathTitle", { path: resolvedPath }));
          existingNext.setAttribute("aria-label", tr("overlay.revealPathTitle", { path: resolvedPath }));
        }
        revealScanCache.set(codeEl, {
          projectsKey,
          rawText,
          insideExcluded: false,
          blockEl,
          parentDir,
          nextDir,
          hasBtn: true,
        });
        continue;
      }
      const btn = createPathRevealButton(resolvedPath);
      codeEl.parentElement.insertBefore(btn, codeEl.nextSibling);
      revealScanCache.set(codeEl, {
        projectsKey,
        rawText,
        insideExcluded: false,
        blockEl,
        parentDir,
        nextDir,
        hasBtn: true,
      });
    }
  }

  function ensureRunningPoll() {
    const hasRunning = Boolean(getLegacyRunningApproval());
    if (hasRunning && !pollTimer) {
      pollTimer = setInterval(async () => {
        await refreshAll(false, true);
        if (!getLegacyRunningApproval()) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      }, 1200);
    } else if (!hasRunning && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  let refreshSeq = 0;
  let queuedRefresh = null;
  let queuedRefreshPromise = null;
  let queuedRefreshResolve = null;

  async function refreshAll(resetDraft = false, silent = false) {
    if (destroyed) return;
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
    const prevHadError = Boolean(state.transportError);
    const prevServiceState = state.dashboard?.service?.state || "";
    const prevSessionRev = currentChatSession(state.dashboard)?.revision ?? null;
    state.loading = true;
    try {
      let dash, chatPath, projectWriteVersion;
      do {
        chatPath = location.pathname || "/";
        projectWriteVersion = state.sessionProjectWriteVersion;
        dash = await transport.getDashboard(desktop || isHomeUrlPath(chatPath) ? undefined : chatPath);
        if (destroyed || seq !== refreshSeq) return;
      } while (chatPath !== (location.pathname || "/") || projectWriteVersion !== state.sessionProjectWriteVersion);
      state.dashboard = dash;
      if (toolbarOnly && dash.service?.state === "ready" && dash.connections?.length) readDesktopConnector();
      // 等待审批、活动列表时工具栏可能已可点击；先同步连接，避免激活途中从空 ID 切到默认连接。
      syncPolicySelection(resetDraft);
      maybeAutoSyncSessionTitle(dash);
      if (dash.driveRootsLocked || dash.driveRootsAllowed) {
        state.driveRootsConfirm = false;
        if (state.workspaceAddForm?.drivePrompt) {
          state.workspaceAddForm.drivePrompt = false;
          if (!dash.driveRootsAllowed) state.workspaceAddForm.error = tr("overlay.driveRootsLocked");
        }
      }
      if (dash?.uiLanguage) syncLangFromDashboard(dash.uiLanguage);
      state.transportError = null;
      const nextServiceState = dash?.service?.state || "";
      const nextSessionRev = currentChatSession(dash)?.revision ?? null;
      if (
        (prevHadError && nextServiceState === "ready") ||
        (prevServiceState !== "ready" && nextServiceState === "ready") ||
        (prevSessionRev === null && nextSessionRev !== null)
      ) {
        fileCardRetryEpoch += 1;
      }

      const hasDashSummary =
        Object.prototype.hasOwnProperty.call(dash ?? {}, "lastToolCall") ||
        Array.isArray(dash?.activeCalls);
      const needApprovals =
        !silent ||
        transport.reviewOnly ||
        (dash?.pendingCount ?? 0) > 0 ||
        state.approvals.some((a) => a.status === "pending" || a.status === "running");
      const hasLiveTurn = Boolean(
        !toolbarOnly &&
          (turnProgressTracker.activeTurn ||
            isGeminiGenerating(document) ||
            (Array.isArray(dash?.activeCalls) && dash.activeCalls.length > 0))
      );
      const needActivity =
        !transport.reviewOnly &&
        (!silent || state.drawerTab === "records" || !hasDashSummary || hasLiveTurn);

      const [appRes, actRes] = await Promise.all([
        needApprovals ? transport.listApprovals().catch(() => null) : Promise.resolve(null),
        needActivity ? transport.listActivity(null).catch(() => ({ items: [], nextCursor: null })) : Promise.resolve(null),
      ]);
      if (destroyed || seq !== refreshSeq) return;
      if (transport.reviewOnly && !Array.isArray(appRes?.items)) {
        state.transportError = tr("overlay.errOpFailed");
      }
      const previous = activeApprovals();
      const pendingIds = new Set(previous.filter(a => a.status === "pending").map(a => a.id));
      if (transport.reviewOnly && Array.isArray(appRes?.items)) {
        // The backend returns newest first. Keep the current page stable and append arrivals.
        const currentId = previous[state.approvalIndex]?.id;
        const incoming = new Map(appRes.items.filter(a => a.status === "pending").map(a => [a.id, a]));
        const retained = previous.map(a => incoming.get(a.id)).filter(Boolean);
        const arrivals = [...incoming.values()].filter(a => !pendingIds.has(a.id)).reverse();
        state.approvals = retained.concat(arrivals);
        const selected = state.approvals.findIndex(a => a.id === currentId);
        if (selected >= 0) state.approvalIndex = selected;
      } else if (appRes) {
        state.approvals = appRes.items ?? [];
      } else if (!needApprovals && (dash?.pendingCount ?? 0) === 0) {
        state.approvals = [];
      }
      const active = activeApprovals();
      if (active.length > previous.length || active.some(a => a.status === "pending" && !pendingIds.has(a.id))) {
        state.cardMinimized = false;
      }
      if (state.lastDecisionId && appRes) {
        const next = active.findIndex(a => a.status === "pending");
        if (next !== -1) state.approvalIndex = next;
        else if (active.some(a => a.id === state.lastDecisionId)) state.cardMinimized = true;
        state.lastDecisionId = null;
      }
      // The list is read after the dashboard. Its pending rows take precedence
      // over an older count, even if the notification was resolved before opening.
      if (transport.reviewOnly && Array.isArray(appRes?.items) && !active.length &&
          dash.service?.state === "ready" && !state.reviewClosing) {
        state.reviewClosing = true;
        transport.closeDrawer();
      }

      if (hasDashSummary) {
        const lt = isCurrentSessionItem(dash?.lastToolCall) ? dash?.lastToolCall : null;
        if (!state.lastToolCallSeeded) {
          if (lt?.id) state.seenToolCallIds.add(lt.id);
          state.lastToolCallSeeded = true;
        } else if (lt?.id && !state.seenToolCallIds.has(lt.id)) {
          state.seenToolCallIds.add(lt.id);
          if (lt.action !== "policy.save" && lt.action !== "policy_save") {
            const ageMs = lt.createdAt ? Date.now() - Date.parse(lt.createdAt) : 0;
            if (!Number.isFinite(ageMs) || ageMs < 20000) {
              const callRisk =
                lt.status === "denied" || lt.status === "failed" || isHighRiskItem(lt)
                  ? "high"
                  : "normal";
              triggerRecentMcpGlow(lt.action, callRisk, 5600, lt.summary || "", lt.sessionPath);
            }
          }
        }
      }

      if (actRes) {
        const freshActs = actRes.items ?? [];
        if (!state.activitySeeded) {
          for (const x of freshActs) state.seenActivityIds.add(x.id);
          state.activitySeeded = true;
        } else {
          let newestFresh = null;
          for (const x of freshActs) {
            if (!state.seenActivityIds.has(x.id)) {
              state.seenActivityIds.add(x.id);
              if (!newestFresh && isCurrentSessionItem(x)) newestFresh = x;
            }
          }
          // 若后端尚未提供 lastToolCall，则用 activity 增量兜底点亮光晕
          if (!hasDashSummary && newestFresh && newestFresh.action !== "policy.save" && newestFresh.action !== "policy_save") {
            const ageMs = newestFresh.createdAt ? Date.now() - Date.parse(newestFresh.createdAt) : 0;
            if (!Number.isFinite(ageMs) || ageMs < 20000) {
              const callRisk =
                newestFresh.status === "denied" || newestFresh.status === "failed" || isHighRiskItem(newestFresh)
                  ? "high"
                  : "normal";
              triggerRecentMcpGlow(newestFresh.action, callRisk, 5600, newestFresh.summary || "", newestFresh.sessionPath);
            }
          }
        }
        if (silent && state.activities.length > freshActs.length && state.drawerTab === "records") {
          const seen = new Set(freshActs.map((x) => x.id));
          state.activities = [...freshActs, ...state.activities.filter((x) => !seen.has(x.id))];
        } else {
          state.activities = freshActs;
          state.activityNextCursor = actRes.nextCursor ?? null;
        }
      }
      if (destroyed || seq !== refreshSeq) return;
      ensureRunningPoll();
    } catch (error) {
      if (destroyed || seq !== refreshSeq) return;
      state.transportError = error?.message || tr("overlay.errNotConnected");
      state.dashboard = null;
      state.approvals = [];
      state.activities = [];
      state.activityNextCursor = null;
    } finally {
      if (seq === refreshSeq) {
        state.loading = false;
      }
      if (destroyed) {
        const resolve = queuedRefreshResolve;
        queuedRefresh = null;
        queuedRefreshPromise = null;
        queuedRefreshResolve = null;
        resolve?.();
        return;
      }
      if (seq === refreshSeq) {
        const curSessForSig = currentChatSession(state.dashboard);
        const caps = state.dashboard?.capabilities ?? {};
        const nextSig = JSON.stringify({
          path: currentChatPath(),
          lang: getLang(),
          err: state.transportError,
          st: state.dashboard?.service?.state,
          origin: state.dashboard?.service?.origin ?? "",
          enf: state.dashboard?.enforcement,
          proj: state.selectedProjectId,
          driveRoots: [state.dashboard?.driveRootsAllowed, state.dashboard?.driveRootsLocked],
          projs: (state.dashboard?.projects ?? []).map((p) => `${p.id}:${p.isDefault ? 1 : 0}`),
          sess: curSessForSig
            ? [
                curSessForSig.cid,
                curSessForSig.path,
                curSessForSig.name,
                curSessForSig.mode,
                curSessForSig.project ?? null,
                curSessForSig.revision ?? 0,
              ]
            : null,
          caps: {
            command: Boolean(caps.command),
            workspaceAdd: Boolean(caps.workspaceAdd),
            workspacePick: Boolean(caps.workspacePick),
            workspaceRemove: Boolean(caps.workspaceRemove),
            pathReveal: Boolean(caps.pathReveal),
            fileCards: Boolean(caps.fileCards),
            sessionTickets: Boolean(caps.sessionTickets),
            sessionModes: Boolean(caps.sessionModes),
            sessionProjects: Boolean(caps.sessionProjects),
            ownerNoteScopes: Boolean(caps.ownerNoteScopes),
          },
          rev: state.policyRevision,
          conns: (state.dashboard?.connections ?? []).map(c => [c.id, c.label]),
          activeCalls: (state.dashboard?.activeCalls ?? []).map((c) => [c?.id || c?.action || c?.tool, c?.sessionPath]),
          lastTool: state.dashboard?.lastToolCall
            ? [state.dashboard.lastToolCall.id, state.dashboard.lastToolCall.status, state.dashboard.lastToolCall.sessionPath]
            : null,
          apps: state.approvals.map((a) => [a.id, a.status, a.source]),
          notes: (state.dashboard?.ownerNotes ?? []).map((n) => [n.id, n.status, n.from]),
          media: (state.dashboard?.mediaAttachments ?? []).map((m) => [m.id, m.status]),
          mediaAuto: state.autoAttachMedia,
          progress: (state.dashboard?.progressUpdates ?? []).slice(0, 6).map((p) => [p.id, p.stage, p.needAttention]),
          acts: state.activities.slice(0, 8).map((a) => `${a.id}:${a.status}`),
        });
        if (!silent || nextSig !== lastSilentSig) {
          lastSilentSig = nextSig;
          if (silent && state.workspaceAddForm) {
            renderBottom();
          } else if (
            silent &&
            isTypingInNoteInput() &&
            activeApprovals().length === 0 &&
            state.detectedConsentCards.length === 0
          ) {
            renderBottom();
            renderTop();
          } else {
            renderAll();
          }
        }
        scanRevealablePaths();
        scanFileCardBlocks();
        syncInlineProgressCard();
        updateBackgroundCompletionTracker();
        scheduleAutoAttachMedia();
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

  function readComposerEditorText(editor) {
    if (!editor) return "";
    const tag = String(editor.tagName || "").toUpperCase();
    if (tag === "TEXTAREA" || tag === "INPUT") {
      return String(editor.value ?? "").trim();
    }
    return String(editor.innerText ?? editor.textContent ?? "").trim();
  }

  function clearComposerEditorText(editor) {
    if (!editor) return;
    const tag = String(editor.tagName || "").toUpperCase();
    if (tag === "TEXTAREA" || tag === "INPUT") {
      editor.value = "";
    } else if (typeof editor.replaceChildren === "function") {
      editor.replaceChildren();
    } else {
      editor.textContent = "";
    }
    try {
      const ev = typeof InputEvent === "function"
        ? new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward", data: null })
        : typeof Event === "function"
          ? new Event("input", { bubbles: true })
          : { type: "input" };
      editor.dispatchEvent?.(ev);
    } catch {}
  }

  const onKeyDown = (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      const path = event.composedPath?.() ?? [event.target];
      const inOverlay = path.some((n) => n === topHost || n === bottomHost);
      const editor = !inOverlay ? findComposerEditor(document, cachedFound?.pill) : null;
      const inComposer = Boolean(editor && (path.includes(editor) || editor.contains?.(event.target)));
      if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        if (inComposer && !desktop && !toolbarOnly && !transport.reviewOnly && typeof transport.enqueueNote === "function") {
          const quickText = readComposerEditorText(editor);
          if (quickText) {
            event.preventDefault?.();
            event.stopPropagation?.();
            event.stopImmediatePropagation?.();
            submitEnqueueNote(quickText).then((sent) => {
              if (sent && !destroyed) clearComposerEditorText(editor);
            });
            return;
          }
        }
        return;
      }
      if (!inOverlay && !event.altKey) {
        commitPendingDraftActivation();
        if (inComposer) {
          turnProgressTracker.markPendingSend();
          if (state.completionNotificationsEnabled) {
            markBgTurnPendingStart();
          }
        }
      }
      // 发送首条消息启动会话时，跟随输入框下滑动画贴身过渡
      scheduleTrack(620, true);
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const path = event.composedPath?.() ?? [event.target];
    if (path.some(isEditableElement)) return;
    if (event.key === "Escape") {
      if (state.driveRootsConfirm || state.workspaceAddForm?.drivePrompt) {
        state.driveRootsConfirm = false;
        if (state.workspaceAddForm) state.workspaceAddForm.drivePrompt = false;
        renderTop();
      } else if (state.allowMenuItemId) {
        state.allowMenuItemId = null;
        renderTop();
      } else if (state.projectMenuOpen) {
        state.projectMenuOpen = false;
        renderTop();
      } else if (state.workspaceAddForm) {
        if (!state.workspaceAddForm.submitting && !state.workspaceAddForm.picking) {
          state.workspaceAddForm = null;
          renderAll();
        }
      } else if (state.riskConfirm) {
        state.riskConfirm = null;
        renderTop();
      } else if (state.connectorPicker) {
        state.connectorPicker = null;
        renderAll();
      } else if (state.drawerTab) {
        closeDrawerWithSmoothIsland();
      } else if (state.islandExpanded) {
        clearTimeout(islandHoverTimer);
        setIslandExpanded(false);
      }
    }
  };
  document.addEventListener("keydown", onKeyDown, true);

  const onResize = () => {
    realignAllInlineProgressCards();
    if (!desktop) return scheduleTrack(200, true);
    if (toolbarOnly) syncAnchors(false);
  };
  const onPopState = () => {
    scheduleTrack(640, true);
    syncInlineProgressCard();
  };
  const onPageShow = () => scheduleTrack(640, true);
  const onPageHide = () => {
    const rect = shuttleState.active
      ? { left: shuttleState.cx - shuttleState.w / 2, top: shuttleState.y, width: shuttleState.w }
      : lastStableRect || snapshotBottomRect();
    persistDockState(rect, lastIsHomeMode, true);
  };
  const onTransitionEnd = () => syncAnchors(false);
  const onPageClick = (event) => {
    const target = event.target;
    if (
      target === topHost ||
      target === bottomHost ||
      topHost.contains(target) ||
      bottomHost.contains(target)
    ) {
      return;
    }
    const clickedBtn = target?.closest?.("button");
    if (clickedBtn) {
      const btnHint = `${clickedBtn.getAttribute?.("aria-label") || ""} ${clickedBtn.textContent || ""}`.toLowerCase();
      if (btnHint.includes("send") || btnHint.includes("发送") || clickedBtn.className?.includes?.("send")) {
        if (state.connectorDraftActive) commitPendingDraftActivation();
        turnProgressTracker.markPendingSend();
        markBgTurnPendingStart();
      }
    }
    // 提前刷新停泊坐标接力（防止点击 <a> 发起新对话触发跨文档重载时丢掉起飞位置）
    onPageHide();
    if (event.isTrusted && !state.workspaceAddForm?.picking) {
      const approval = activeApprovals().length && !state.cardMinimized;
      const consent = state.detectedConsentCards.length && !state.webCardMinimized;
      state.allowMenuItemId = null;
      if (approval) state.cardMinimized = true;
      if (consent) state.webCardMinimized = true;
      if (state.drawerTab || state.connectorPicker) closeDrawerWithSmoothIsland();
      else if (approval || consent) renderAll();
    } else if (state.allowMenuItemId || state.projectMenuOpen) {
      state.allowMenuItemId = null;
      state.projectMenuOpen = false;
      renderTop();
    }
    if (state.islandExpanded && !state.drawerTab) {
      clearTimeout(islandHoverTimer);
      setIslandExpanded(false);
    }
    scheduleTrack(620, true);
  };
  const onFocusChange = () => updateBackgroundCompletionTracker();
  window.addEventListener("resize", onResize, { passive: true });
  window.addEventListener("focus", onFocusChange);
  window.addEventListener("blur", onFocusChange);
  window.addEventListener("popstate", onPopState);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("beforeunload", onPageHide);
  document.addEventListener("transitionend", onTransitionEnd, true);
  if (!desktop) document.addEventListener("click", onPageClick, true);

  let pendingVisibleRescan = false;
  let mutateTimer = null;

  const onVisibilityChange = () => {
    if (desktop) {
      if (!document.hidden && !destroyed) refreshAll(false, true);
      return;
    }
    if (destroyed) return;
    if (document.hidden) {
      if (trackRaf) {
        cancelAnimationFrame(trackRaf);
        trackRaf = 0;
      }
      clearTimeout(mutateTimer);
      updateBackgroundCompletionTracker();
      return;
    }
    const hadPending = pendingVisibleRescan;
    pendingVisibleRescan = false;
    syncAnchors(true);
    if (hadPending || (location.pathname || "/") !== lastPathname) {
      scheduleTrack(320, false);
    }
    scanWebConsent();
    scanRevealablePaths();
    scanFileCardBlocks();
    scanDomMcpActivity();
    syncConnectorActiveState(true);
    if (transport.mode === "extension" && !state.loading) {
      refreshAll(false, true);
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  if (!desktop) routeWatchTimer = setInterval(() => {
    if (destroyed || document.hidden) return;
    if ((location.pathname || "/") !== lastPathname) {
      scheduleTrack(620, true);
      syncInlineProgressCard();
    }
  }, 220);

  const CONSENT_CARD_SELECTOR = "remy-confirmation-card-v2, remy-confirmation-card, [data-preview-consent-card]";
  const MAX_INSTANT_CONSENT_CHECKS = 24;
  const observer = new MutationObserver((records) => {
    if (document.hidden) {
      pendingVisibleRescan = true;
      return;
    }
    let external = false;
    let instantConsent = false;
    let checkedAdded = 0;
    for (const rec of records) {
      const t = rec.target;
      if (!t) continue;
      if (t === topHost || t === bottomHost || topHost.contains(t) || bottomHost.contains(t)) continue;
      if (
        t instanceof Element &&
        (t.hasAttribute("data-gb-bridge-mode-btn") ||
          t.hasAttribute("data-gb-path-reveal") ||
          t.hasAttribute("data-gb-path-toast") ||
          t.hasAttribute("data-gb-file-cards") ||
          t.hasAttribute("data-gb-file-card") ||
          t.hasAttribute("data-gb-inline-progress") ||
          Boolean(t.closest?.('[data-gb-inline-progress="1"]')))
      ) {
        continue;
      }
      const addedNodes = rec.addedNodes;
      if (addedNodes && addedNodes.length > 0) {
        let allBridgeNodes = true;
        for (let i = 0; i < addedNodes.length; i++) {
          const n = addedNodes[i];
          if (
            !(n instanceof Element) ||
            (!n.hasAttribute("data-gb-path-reveal") &&
              !n.hasAttribute("data-gb-path-toast") &&
              !n.hasAttribute("data-gb-file-cards") &&
              !n.hasAttribute("data-gb-file-card") &&
              !n.hasAttribute("data-gb-inline-progress"))
          ) {
            allBridgeNodes = false;
            break;
          }
        }
        if (allBridgeNodes) continue;
      }
      external = true;
      if (!instantConsent && addedNodes && addedNodes.length > 0 && checkedAdded < MAX_INSTANT_CONSENT_CHECKS) {
        for (let i = 0; i < addedNodes.length && checkedAdded < MAX_INSTANT_CONSENT_CHECKS; i++) {
          const added = addedNodes[i];
          if (!(added instanceof Element)) continue;
          checkedAdded += 1;
          const tag = added.tagName;
          if (
            tag === "REMY-CONFIRMATION-CARD-V2" ||
            tag === "REMY-CONFIRMATION-CARD" ||
            added.hasAttribute?.("data-preview-consent-card") ||
            added.matches?.(CONSENT_CARD_SELECTOR)
          ) {
            instantConsent = true;
            break;
          }
          // 仅对浅层/小型新增子树做即时探测，切会话挂载大段历史 DOM 时交给防抖后的统一扫描，避免阻塞主线程
          if (added.childElementCount > 0 && added.childElementCount <= 12) {
            if (added.querySelector?.(CONSENT_CARD_SELECTOR)) {
              instantConsent = true;
              break;
            }
          }
        }
      }
    }
    if (!external) return;
    // 路由切换（新对话 <-> 旧对话）0ms 立即启动穿梭跟踪，不被流式打字防抖推迟
    if ((location.pathname || "/") !== lastPathname) {
      scheduleTrack(560, true);
    }
    // 发现网页确认卡刚挂载时 0ms 同步隐藏接管，彻底消除首帧闪烁
    if (instantConsent) {
      scanWebConsent();
    }
    // 已校验过的文件卡片若被框架重挂，0ms 同步恢复隐藏并重插卡片，避免发送新消息时闪回原文
    if (resolvedFileCardsCache.size > 0 && canUseFileCards()) {
      scanFileCardBlocks({ cacheOnly: true });
    }
    clearTimeout(mutateTimer);
    // 流式输出文字等高频 DOM 变化时仅做防抖单次轻量检查，不再每帧触发 rAF 扫描
    mutateTimer = setTimeout(() => {
      if (destroyed || document.hidden) {
        if (document.hidden) pendingVisibleRescan = true;
        return;
      }
      syncAnchors(true);
      scanWebConsent();
      scanRevealablePaths();
      scanFileCardBlocks();
      scanDomMcpActivity();
      syncConnectorActiveState(true);
    }, 260);
  });
  if (!desktop) observer.observe(document.body, { childList: true, subtree: true });

  countdownTimer = setInterval(() => {
    if (destroyed || document.hidden) return;
    for (const node of topShadow.querySelectorAll("[data-countdown-for]")) {
      const exp = node.getAttribute("data-expires-at");
      if (exp) node.textContent = formatRemaining(exp);
    }
    tickLiveInlineProgressElapsed();
  }, 1000);

  if (desktop) {
    liveTimer = setInterval(() => {
      if (!document.hidden && !state.loading && !state.decidingIds.size && state.policySaveState !== "saving") {
        refreshAll(false, true);
      }
    }, 1200);
  } else if (transport.mode === "extension") {
    const scheduleLivePoll = () => {
      if (destroyed || isExtensionContextInvalidated(state.transportError)) return;
      const busy =
        !document.hidden &&
        (scanDomMcpActivity() ||
          state.dashboard?.activeCalls?.some((call) => call && isCurrentSessionItem(call)) ||
          getLegacyRunningApproval());
      const delay = document.hidden ? (bgTurn ? 1500 : 6000) : busy ? 850 : 3000;
      liveTimer = setTimeout(async () => {
        if (destroyed) return;
        if ((!document.hidden || bgTurn) && !state.loading && state.decidingIds.size === 0 && state.policySaveState !== "saving") {
          await refreshAll(false, true);
        }
        scheduleLivePoll();
      }, delay);
    };
    scheduleLivePoll();
  }

  renderBottom();
  syncAnchors();
  if (!desktop) scheduleTrack(600);
  refreshAll(true, false);
  if (!desktop) scanWebConsent();
  if (typeof transport.checkUpdate === "function" || transport.mode === "extension") {
    const initialDelay = typeof transport.checkUpdate === "function" && transport.mode !== "extension" ? 0 : 2400;
    updateCheckTimer = setTimeout(() => {
      if (!destroyed) checkForRepoUpdate({ force: false, quiet: true });
    }, initialDelay);
  }

  function destroyOverlay() {
    if (boundsFrame) cancelAnimationFrame(boundsFrame);
    toolbarFlight?.cancel();
    if (destroyed) return;
    destroyed = true;
    document.removeEventListener?.("gemini-bridge:overlay-replace", onOverlayReplace);
    unsubLangChange?.();
    unsubSkipStorage?.();
    unsubReplaceNativeSteps?.();
    unsubAutoAttachMedia?.();
    unsubCompletionStorage?.();
    unsubConnectorStorage?.();
    bottomRoot.removeEventListener("mouseenter", onIslandMouseEnter);
    bottomRoot.removeEventListener("mouseleave", onIslandMouseLeave);
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("resize", onResize);
    window.removeEventListener?.("focus", onFocusChange);
    window.removeEventListener?.("blur", onFocusChange);
    window.removeEventListener("popstate", onPopState);
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("beforeunload", onPageHide);
    document.removeEventListener("transitionend", onTransitionEnd, true);
    document.removeEventListener("click", onPageClick, true);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    observer.disconnect();
    pillResizeObserver?.disconnect();
    topResizeObserver?.disconnect();
    if (trackRaf) cancelAnimationFrame(trackRaf);
    cancelShuttle();
    restorePaddedContainer();
    restoreChatClearance();
    for (const elNode of document.querySelectorAll("[data-gb-hijacked]")) {
      elNode.removeAttribute("data-gb-hijacked");
    }
    for (const cardsEl of document.querySelectorAll('[data-gb-file-cards="1"]')) {
      cardsEl.remove();
    }
    turnProgressTracker.destroy();
    clearInlineProgressCards();
    for (const hiddenEl of document.querySelectorAll("[data-gb-file-cards-hidden]")) {
      hiddenEl.removeAttribute("data-gb-file-cards-hidden");
    }
    clearRevealablePathButtons();
    document.documentElement?.removeAttribute?.("data-gb-activating-mention");
    document.documentElement?.removeAttribute?.("data-gb-theme");
    hijackStyle?.remove();
    clearTimeout(toastTimer);
    clearTimeout(mutateTimer);
    clearInterval(pollTimer);
    clearInterval(routeWatchTimer);
    if (desktop) clearInterval(liveTimer);
    else clearTimeout(liveTimer);
    clearTimeout(recentCallTimer);
    clearTimeout(recentCallFadeTimer);
    clearTimeout(glowFadeTimer);
    clearTimeout(activateMorphTimer);
    clearTimeout(noteDecrementTimer);
    clearTimeout(dotAbsorbTimer);
    clearTimeout(updateCheckTimer);
    clearTimeout(islandHoverTimer);
    clearTimeout(state.mediaAutoTimer);
    clearInterval(countdownTimer);
    resetBgCompletionTracker();
    const pendingResolve = queuedRefreshResolve;
    queuedRefresh = null;
    queuedRefreshPromise = null;
    queuedRefreshResolve = null;
    pendingResolve?.();
    topHost.remove();
    bottomHost.remove();
  }

  const onOverlayReplace = (ev) => {
    if (ev?.detail?.instanceId === overlayInstanceId) return;
    destroyOverlay();
  };
  document.addEventListener?.("gemini-bridge:overlay-replace", onOverlayReplace);

  return {
    refresh: (reset = false) => refreshAll(reset, false),
    setTheme,
    setToolbarLayout,
    openDrawer: (tab, approvalId = null) => {
      state.confirmDesktopAuth = null;
      if (desktop) {
        state.cardMinimized = false;
        state.reviewClosing = false;
        state.noticeApprovalId = approvalId;
        if (approvalId) refreshAll(false, true);
      }
      state.drawerTab = tab;
      state.moreSettingsOpen = false;
      state.riskConfirm = null;
      renderAll();
    },
    rescanConsent: () => scanWebConsent(),
    rescanPaths: () => {
      scanRevealablePaths();
      scanFileCardBlocks();
    },
    activateConnector: (overrideName = "") => triggerActivateConnector(overrideName),
    deactivateConnector: () => triggerDeactivateConnector(),
    destroy: destroyOverlay,
  };
}
