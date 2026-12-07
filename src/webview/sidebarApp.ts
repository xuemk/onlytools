import {
  AutoSwitchQuotaGroup,
  ContextCategoryItem,
  ConversationMetricsSnapshot,
  DashboardSummary,
  DashboardTimeRange,
  QuotaGroupSummary,
  SessionDetailView,
  SidebarViewState,
  SpeedSparkPoint,
  StoredAccountRecord,
  WorkbenchPatchConfig
} from "../types";
import {
  createDefaultDashboardState,
  DashboardLoadProgress,
  DashboardRendererState,
  renderDashboardView
} from "./dashboardRenderer";

declare function acquireVsCodeApi(): {
  postMessage(msg: unknown): void;
};

const vscodeApi = acquireVsCodeApi();

type TabKey = "accounts" | "telemetry" | "sessions" | "enhance";
type TierFilterKey = "all" | "pro" | "ultra" | "free" | "error";
type NormalizedTier = "ULTRA" | "PRO" | "PRO_TRIAL" | "FREE";
type AccountSortKey = "default" | "claude" | "gemini";
type SessionScopeKey = "workspace" | "ide" | "all";

let activeTab: TabKey = "accounts";
let activeTierFilter: TierFilterKey = "all";
let accountSort: AccountSortKey = "default";
let sessionScope: SessionScopeKey | null = null;
let legacyPatchExpanded = false;
let settingsDrawerOpen = false;
const expandedContextKeys = new Set<string>();
let moreStatsExpanded = false;
let modelsBreakdownExpanded = false;
let searchAccountQuery = "";
let searchSessionQuery = "";
let viewState: SidebarViewState | null = null;
let lastCurrentAccountId: string | null | undefined = undefined;
let highlightCurrentUntil = 0;
let draggingAccountId: string | null = null;
let activeDropTarget: { targetId: string; position: "before" | "after" } | null = null;
let pendingRenderAfterDrag = false;
let sessionSearchResults: Array<{
  conversationId: string;
  title: string;
  source: "ide" | "hub";
  snippet: string;
}> | null = null;
let selectedSessionId: string | null = null;
let selectedSessionDetail: SessionDetailView | null = null;
let selectedSessionLoading = false;
let selectedSessionError: string | null = null;
let sessionDetailShowProcess = false;

let inlineDashboardSummary: DashboardSummary | null = null;
let inlineDashboardProgress: DashboardLoadProgress | null = null;
let inlineDashboardFetchedAt = 0;
let lastTelemetryConvKey = "";
const inlineDashboardState: DashboardRendererState = createDefaultDashboardState();

let pendingRefreshAll = false;
const pendingRefreshAccountIds = new Set<string>();
const selectedWarmupIds = new Set<string>();
let wasRefreshingAll = false;
let justRefreshedAllUntil = 0;
let refreshFeedbackTimer: number | undefined;
const lastQuotaUpdatedByAcc = new Map<string, number>();
const justRefreshedAccUntil = new Map<string, number>();

function scheduleFeedbackRerender(delayMs: number): void {
  if (refreshFeedbackTimer !== undefined) {
    window.clearTimeout(refreshFeedbackTimer);
  }
  refreshFeedbackTimer = window.setTimeout(() => {
    refreshFeedbackTimer = undefined;
    render();
  }, delayMs);
}

function requestInlineDashboard(opts?: { range?: DashboardTimeRange; currency?: string }): void {
  inlineDashboardProgress = { scanned: 0, total: 0, done: false };
  vscodeApi.postMessage({
    type: "load-dashboard-summary",
    range: opts?.range,
    currency: opts?.currency
  });
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: { className?: string; text?: string; title?: string },
  children?: HTMLElement[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props?.className) node.className = props.className;
  if (props?.text !== undefined) node.textContent = props.text;
  if (props?.title) node.title = props.title;
  if (children) {
    for (const c of children) node.appendChild(c);
  }
  return node;
}

function createToggleSwitch(
  checked: boolean,
  onChange: (checked: boolean) => void,
  ariaLabel?: string
): { root: HTMLLabelElement; input: HTMLInputElement } {
  const root = el("label", { className: "ui-switch" });
  const input = el("input", { className: "ui-switch-input" });
  input.type = "checkbox";
  input.checked = checked;
  if (ariaLabel) input.setAttribute("aria-label", ariaLabel);
  input.addEventListener("change", () => onChange(input.checked));
  const track = el("span", { className: "ui-switch-track" });
  root.append(input, track);
  return { root, input };
}

function createSettingTile(
  title: string,
  description: string,
  checked: boolean,
  onChange: (checked: boolean) => void
): HTMLElement {
  const tile = el("div", { className: "setting-tile" });
  const info = el("div", { className: "setting-tile-info" }, [
    el("div", { className: "setting-tile-title", text: title }),
    el("div", { className: "setting-tile-desc", text: description })
  ]);
  const sw = createToggleSwitch(checked, onChange, title);
  tile.append(info, sw.root);
  return tile;
}

function fmtCompactTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtDurationHuman(ms: number | null | undefined, isZh: boolean): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}${isZh ? "秒" : "s"}`;
  const totalSec = Math.round(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return isZh ? `${hours}小时${mins}分${secs}秒` : `${hours}h ${mins}m ${secs}s`;
  }
  return isZh ? `${mins}分${secs}秒` : `${mins}m ${secs}s`;
}

function fmtLatencyHuman(ms: number | null | undefined, isZh: boolean): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}${isZh ? "秒" : "s"}`;
  return fmtDurationHuman(ms, isZh);
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: "$",
  CNY: "¥",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
  HKD: "HK$",
  TWD: "NT$"
};

function fmtMoney(
  usd: number | null | undefined,
  currency: string,
  fxRates: Record<string, number>
): string {
  if (usd == null || !Number.isFinite(usd)) return "—";
  const rate = fxRates?.[currency] || 1;
  const sym = CURRENCY_SYMBOLS[currency] || "$";
  const val = usd * rate;
  if (currency === "JPY") return `${sym}${Math.round(val).toLocaleString("en-US")}`;
  return `${sym}${val.toFixed(2)}`;
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>,
  children?: SVGElement[]
): SVGElementTagNameMap[K] {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
  }
  if (children) {
    for (const c of children) node.appendChild(c);
  }
  return node;
}

function createChevronSvg(className = "mon-chevron"): SVGSVGElement {
  return svgEl(
    "svg",
    {
      width: 10,
      height: 10,
      viewBox: "0 0 12 12",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 1.75,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      class: className,
      "aria-hidden": "true"
    },
    [svgEl("path", { d: "M4.25 2.5L7.75 6L4.25 9.5" })]
  );
}

function createBotSvg(): SVGSVGElement {
  return svgEl(
    "svg",
    {
      width: 13,
      height: 13,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 1.9,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true"
    },
    [
      svgEl("path", { d: "M12 8V4H8" }),
      svgEl("rect", { width: 16, height: 12, x: 4, y: 8, rx: 2 }),
      svgEl("path", { d: "M2 14h2" }),
      svgEl("path", { d: "M20 14h2" }),
      svgEl("path", { d: "M15 13v2" }),
      svgEl("path", { d: "M9 13v2" })
    ]
  );
}

function createGeminiSparkleSvg(): SVGSVGElement {
  return svgEl(
    "svg",
    {
      width: 12,
      height: 12,
      viewBox: "0 0 16 16",
      fill: "none",
      class: "q-ico q-ico-gemini",
      "aria-hidden": "true"
    },
    [
      svgEl("path", { d: "M1 8 Q7.4 7.4 8 1 L8 8 Z", fill: "#EA4335" }),
      svgEl("path", { d: "M8 1 Q8.6 7.4 15 8 L8 8 Z", fill: "#4285F4" }),
      svgEl("path", { d: "M15 8 Q8.6 8.6 8 15 L8 8 Z", fill: "#34A853" }),
      svgEl("path", { d: "M8 15 Q7.4 8.6 1 8 L8 8 Z", fill: "#FBBC05" })
    ]
  );
}

function createClaudeSparkleSvg(): SVGSVGElement {
  return svgEl(
    "svg",
    {
      width: 12,
      height: 12,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 2,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      class: "q-ico q-ico-claude",
      "aria-hidden": "true"
    },
    [
      svgEl("path", {
        d: "M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"
      }),
      svgEl("path", { d: "M20 3v4" }),
      svgEl("path", { d: "M22 5h-4" }),
      svgEl("path", { d: "M4 17v2" }),
      svgEl("path", { d: "M5 18H3" })
    ]
  );
}

function createClockSvg(): SVGSVGElement {
  return svgEl(
    "svg",
    {
      width: 11,
      height: 11,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 2,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      class: "q-clock-ico",
      "aria-hidden": "true"
    },
    [
      svgEl("circle", { cx: 12, cy: 12, r: 10 }),
      svgEl("polyline", { points: "12 6 12 12 16 14" })
    ]
  );
}

function createRefreshSvg(className = "refresh-ico"): SVGSVGElement {
  return svgEl(
    "svg",
    {
      width: 12,
      height: 12,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 2.2,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      class: className,
      "aria-hidden": "true"
    },
    [
      svgEl("path", { d: "M21 12a9 9 0 1 1-2.64-6.36" }),
      svgEl("polyline", { points: "21 3 21 9 15 9" })
    ]
  );
}

function createBoltSvg(className = "bolt-ico"): SVGSVGElement {
  return svgEl(
    "svg",
    {
      width: 12,
      height: 12,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 2.1,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      class: className,
      "aria-hidden": "true"
    },
    [svgEl("polygon", { points: "13 2 3 14 12 14 11 22 21 10 12 10 13 2" })]
  );
}

const FIVE_HOUR_LOCKED_MAX_REMAINING_MS = (5 * 3600 - 900) * 1000;

function isClientTimerStarted(
  grp: QuotaGroupSummary | undefined,
  refUpdatedAtMs: number | undefined,
  nowMs: number
): boolean {
  if (!grp) return false;
  const bucket5h = grp.buckets?.find((b) => b.window === "5h");
  const frac = bucket5h?.remainingFraction;
  const pct = grp.fiveHourPercent;
  const iso = bucket5h?.resetTime ?? grp.fiveHourResetTime;
  const resetMs = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return false;
  if (typeof frac === "number" && Number.isFinite(frac) && frac < 1) return true;
  if (typeof pct === "number" && Number.isFinite(pct) && pct < 100) return true;
  const baselineMs =
    refUpdatedAtMs && Number.isFinite(refUpdatedAtMs) && refUpdatedAtMs > 0
      ? Math.min(nowMs, refUpdatedAtMs)
      : nowMs;
  return resetMs - baselineMs <= FIVE_HOUR_LOCKED_MAX_REMAINING_MS;
}

const CLIENT_RESTRICTED_TEXT_RE =
  /validation_required|verify your account|not eligible for antigravity|violation of terms of service|service has been disabled|submit an appeal|tos_violation|403\s*forbidden|403\s*tos|permission_denied|permissiondenied|http\s*403|账号已被停用|安全验证|账号无权限|账号受限|违反服务条款/i;

function isClientAccountRestricted(acc: StoredAccountRecord): boolean {
  return (
    Boolean(acc.isForbidden) ||
    CLIENT_RESTRICTED_TEXT_RE.test(acc.forbiddenReason || "") ||
    CLIENT_RESTRICTED_TEXT_RE.test(acc.quotaError || "")
  );
}

function clientAccountNeedsWarmup(acc: StoredAccountRecord): boolean {
  if (acc.isDisabled || isClientAccountRestricted(acc)) return false;
  const nowMs = Date.now();
  const tier = resolveDisplayTier(acc);
  const gGrp = acc.quotaGroups.find((g) => g.key === "gemini");
  if (!isClientTimerStarted(gGrp, acc.quotaUpdatedAt, nowMs)) return true;
  const claudeSupported =
    tier !== "FREE" &&
    tier !== "PRO_TRIAL" &&
    (acc.quotaGroups.some((g) => g.key === "claude") ||
      acc.models.some((m) => m.groupKey === "claude") ||
      tier === "PRO" ||
      tier === "ULTRA");
  if (!claudeSupported) return false;
  const cGrp = acc.quotaGroups.find((g) => g.key === "claude");
  return !isClientTimerStarted(cGrp, acc.quotaUpdatedAt, nowMs);
}

function formatRelativeUpdated(tsMs: number | undefined, isZh: boolean): string {
  if (!tsMs || tsMs <= 0) {
    return isZh ? "未刷新" : "Never";
  }
  const diffMs = Math.max(0, Date.now() - tsMs);
  if (diffMs < 60_000) {
    return isZh ? "刚刚" : "just now";
  }
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) {
    return isZh ? `${mins}分钟前` : `${mins}m ago`;
  }
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    return isZh ? `${hours}小时前` : `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  return isZh ? `${days}天前` : `${days}d ago`;
}

function barTone(pct: number): "high" | "med" | "low" {
  if (pct >= 50) return "high";
  if (pct >= 15) return "med";
  return "low";
}

function formatResetShort(iso: string | undefined, isZh: boolean): string {
  if (!iso) return "";
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return isZh ? "即将" : "due";
  const mins = Math.floor(ms / 60_000);
  if (mins >= 1440) return `${Math.floor(mins / 1440)}d${Math.floor((mins % 1440) / 60)}h`;
  if (mins >= 60) return `${Math.floor(mins / 60)}h${mins % 60}m`;
  return `${Math.max(1, mins)}m`;
}

function resolveDisplayTier(acc: StoredAccountRecord): NormalizedTier {
  const raw = (acc.tier || "").trim().toLowerCase();
  const hasClaude =
    acc.quotaGroups.some((g) => g.key === "claude") ||
    acc.models.some((m) => m.groupKey === "claude");

  if (raw.includes("ultra")) return "ULTRA";
  if (raw.includes("pro") && (raw.includes("trial") || raw.includes("试用"))) {
    return "PRO_TRIAL";
  }
  if (
    raw.includes("free") ||
    raw.includes("starter") ||
    raw.includes("standard") ||
    raw.includes("legacy")
  ) {
    return "FREE";
  }
  if (raw.includes("trial")) return "PRO_TRIAL";
  if (raw.includes("pro")) return "PRO";
  if (raw === "antigravity" && hasClaude) return "PRO";
  return "FREE";
}

function tierMatchesFilter(tier: NormalizedTier, filter: TierFilterKey): boolean {
  if (filter === "pro") return tier === "PRO" || tier === "PRO_TRIAL";
  if (filter === "ultra") return tier === "ULTRA";
  if (filter === "free") return tier === "FREE";
  return true;
}

function getGroupSortScore(acc: StoredAccountRecord, groupKey: "claude" | "gemini"): number {
  const grp = acc.quotaGroups.find((g) => g.key === groupKey);
  if (!grp) return -1;
  return grp.fiveHourPercent ?? grp.weeklyPercent ?? -1;
}

function normalizeClientPath(rawPath: string): string {
  let clean = (rawPath || "").trim();
  if (!clean) return "";
  if (/^file:\/\//i.test(clean)) {
    clean = clean.replace(/^file:\/\//i, "");
  }
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // keep raw
  }
  clean = clean.replace(/\\/g, "/");
  if (/^\/[a-zA-Z]:(?:\/|$)/.test(clean)) {
    clean = clean.slice(1);
  }
  if (clean.length > 1) {
    clean = clean.replace(/\/+$/, "");
  }
  return clean.toLowerCase();
}

function isClientSessionInWorkspaces(
  sess: { workspacePath?: string; workspaceName?: string },
  workspacePaths: string[]
): boolean {
  if (!workspacePaths || workspacePaths.length === 0) return false;
  const normWs = workspacePaths.map((p) => normalizeClientPath(p)).filter(Boolean);
  if (normWs.length === 0) return false;
  const sp = normalizeClientPath(sess.workspacePath || "");
  if (sp) {
    return normWs.some((wp) => sp === wp || sp.startsWith(`${wp}/`) || wp.startsWith(`${sp}/`));
  }
  const sName = (sess.workspaceName || "").trim().toLowerCase();
  if (!sName) return false;
  return normWs.some((wp) => wp.split("/").filter(Boolean).pop() === sName);
}

function clearDragIndicators(): void {
  document.querySelectorAll(".acc-card").forEach((node) => {
    node.classList.remove("drag-over-top", "drag-over-bottom", "dragging");
  });
}

function clearDropTargetHighlight(root: ParentNode = document): void {
  root.querySelectorAll(".acc-card").forEach((node) => {
    node.classList.remove("drag-over-top", "drag-over-bottom");
  });
}

function resolveAccountDropPlacement(
  visibleAccounts: StoredAccountRecord[],
  draggedId: string,
  hoverTargetId: string,
  pointerY: number,
  targetRect: { top: number; height: number }
): { targetId: string; position: "before" | "after" } | null {
  const srcIdx = visibleAccounts.findIndex((a) => a.id === draggedId);
  const tgtIdx = visibleAccounts.findIndex((a) => a.id === hoverTargetId);
  if (srcIdx < 0 || tgtIdx < 0) return null;

  const draggedAcc = visibleAccounts[srcIdx];
  const hoverAcc = visibleAccounts[tgtIdx];
  if (draggedAcc.isCurrent) return null;

  if (!draggedAcc.isDisabled) {
    if (hoverAcc.isCurrent) {
      return srcIdx === 1 ? null : { targetId: hoverAcc.id, position: "after" };
    }
    if (hoverAcc.isDisabled) {
      let lastEnabled: StoredAccountRecord | undefined;
      for (let i = visibleAccounts.length - 1; i >= 0; i--) {
        const candidate = visibleAccounts[i];
        if (!candidate.isCurrent && !candidate.isDisabled) {
          lastEnabled = candidate;
          break;
        }
      }
      if (!lastEnabled || lastEnabled.id === draggedId) return null;
      return { targetId: lastEnabled.id, position: "after" };
    }
  } else {
    if (!hoverAcc.isDisabled || hoverAcc.isCurrent) {
      const firstDisabled = visibleAccounts.find((a) => a.isDisabled && !a.isCurrent);
      if (!firstDisabled || firstDisabled.id === draggedId) return null;
      return { targetId: firstDisabled.id, position: "before" };
    }
  }

  if (draggedId === hoverAcc.id) return null;

  if (tgtIdx === srcIdx + 1) {
    return { targetId: hoverAcc.id, position: "after" };
  }
  if (tgtIdx === srcIdx - 1) {
    return { targetId: hoverAcc.id, position: "before" };
  }

  const ratio =
    srcIdx < tgtIdx ? 0.25 : 0.75;
  const placeBefore =
    srcIdx < tgtIdx
      ? pointerY < targetRect.top + targetRect.height * ratio
      : pointerY <= targetRect.top + targetRect.height * ratio;
  return { targetId: hoverAcc.id, position: placeBefore ? "before" : "after" };
}

function renderSettingsDrawer(s: SidebarViewState, isZh: boolean): HTMLElement {
  const drawer = el("div", { className: "settings-drawer" });

  if (s.ideIsolation?.isIde290) {
    const iso = s.ideIsolation;
    const isoSection = el("div", { className: "drawer-section" });
    const row = el("div", { className: "field-row" });
    const statusLabel = isZh
      ? iso.mode === "isolated-active"
        ? "IDE 2.9.0 独立账号隔离：已激活"
        : iso.mode === "isolated-pending-reload"
          ? "IDE 2.9.0 独立账号隔离：待重载生效"
          : "IDE 2.9.0 独立账号隔离：未开启"
      : iso.mode === "isolated-active"
        ? "IDE 2.9.0 Isolation: Active"
        : iso.mode === "isolated-pending-reload"
          ? "IDE 2.9.0 Isolation: Reload Needed"
          : "IDE 2.9.0 Isolation: Off";

    row.appendChild(el("span", { text: statusLabel }));
    const toggleBtn = el("button", {
      className: `btn btn-sm${iso.configEnabled ? "" : " primary"}`,
      text: iso.configEnabled ? (isZh ? "关闭隔离" : "Disable") : isZh ? "开启隔离" : "Enable"
    });
    toggleBtn.addEventListener("click", () =>
      vscodeApi.postMessage({
        type: iso.configEnabled ? "disable-ide-isolation" : "enable-ide-isolation",
        confirm: iso.configEnabled
      })
    );
    row.appendChild(toggleBtn);
    isoSection.appendChild(row);

    const subText = iso.isolatedEmail
      ? isZh
        ? `独立目录 antigravity-ide · 当前隔离邮箱: ${iso.isolatedEmail}`
        : `App dir antigravity-ide · Email: ${iso.isolatedEmail}`
      : isZh
        ? "启用后仅在 IDE 进程内独立运行，与 Antigravity 2.0 互不影响。"
        : "Isolates IDE tokens & app_data_dir from Antigravity 2.0.";
    isoSection.appendChild(el("div", { className: "muted", text: subText }));

    drawer.appendChild(isoSection);
    drawer.appendChild(el("div", { className: "drawer-divider" }));
  }

  const refreshEnabled = s.backgroundRefreshEnabled ?? true;
  const refreshIntervalMin = Math.max(1, Math.round(s.backgroundRefreshIntervalMinutes ?? 15));
  const warmupCooldownSec = Math.max(0, Math.min(120, Math.round(s.warmupCooldownSeconds ?? 5)));
  const restrictedCount = s.accounts.filter(
    (a) => !a.isDisabled && isClientAccountRestricted(a)
  ).length;

  const bgSection = el("div", { className: "drawer-section" });
  const bgHead = el("div", { className: "field-row" });
  bgHead.appendChild(
    el("span", { text: isZh ? "后台自动刷新额度" : "Background Quota Refresh" })
  );
  const bgSwitch = createToggleSwitch(
    refreshEnabled,
    (enabled) => {
      vscodeApi.postMessage({
        type: "update-refresh-settings",
        enabled,
        intervalMinutes: refreshIntervalMin
      });
    },
    isZh ? "后台自动刷新额度" : "Background Quota Refresh"
  );
  bgHead.appendChild(bgSwitch.root);
  bgSection.appendChild(bgHead);

  const bgRow = el("div", { className: "field-row" });
  bgRow.appendChild(
    el("span", {
      className: "muted",
      text: isZh ? "聚焦刷新间隔（切窗不重置）" : "Focused interval"
    })
  );
  const intSelect = el("select", { className: "ui-select" });
  const presetMinutes = Array.from(new Set([5, 10, 15, 30, 60, refreshIntervalMin])).sort(
    (a, b) => a - b
  );
  for (const mins of presetMinutes) {
    const opt = el("option", {
      text: isZh ? `${mins} 分钟` : `${mins} min`
    });
    opt.value = String(mins);
    if (mins === refreshIntervalMin) opt.selected = true;
    intSelect.appendChild(opt);
  }
  intSelect.disabled = !refreshEnabled;
  intSelect.addEventListener("change", () => {
    vscodeApi.postMessage({
      type: "update-refresh-settings",
      enabled: refreshEnabled,
      intervalMinutes: Number(intSelect.value)
    });
  });
  bgRow.appendChild(intSelect);
  bgSection.appendChild(bgRow);

  const coolRow = el("div", { className: "field-row" });
  coolRow.appendChild(
    el("span", {
      className: "muted",
      text: isZh ? "批量唤醒账号间冷却" : "Warmup account cooldown"
    })
  );
  const coolSelect = el("select", { className: "ui-select" });
  const presetCooldowns = Array.from(new Set([0, 3, 5, 10, 15, 30, warmupCooldownSec])).sort(
    (a, b) => a - b
  );
  for (const sec of presetCooldowns) {
    const opt = el("option", {
      text: sec === 0 ? (isZh ? "关闭 (0秒)" : "Off (0s)") : isZh ? `${sec} 秒` : `${sec}s`
    });
    opt.value = String(sec);
    if (sec === warmupCooldownSec) opt.selected = true;
    coolSelect.appendChild(opt);
  }
  coolSelect.addEventListener("change", () => {
    vscodeApi.postMessage({
      type: "update-refresh-settings",
      warmupCooldownSeconds: Number(coolSelect.value)
    });
  });
  coolRow.appendChild(coolSelect);
  bgSection.appendChild(coolRow);

  bgSection.appendChild(
    el("div", {
      className: "muted",
      text: isZh
        ? `低并发平滑刷新 · 自动跳过受限账号${restrictedCount > 0 ? `（当前跳过 ${restrictedCount} 个）` : ""}`
        : `Low-concurrency refresh · Auto-skips restricted accounts${restrictedCount > 0 ? ` (${restrictedCount} skipped)` : ""}`
    })
  );

  drawer.appendChild(bgSection);
  drawer.appendChild(el("div", { className: "drawer-divider" }));

  const autoSection = el("div", { className: "drawer-section" });
  const autoHead = el("div", { className: "field-row" });
  autoHead.appendChild(
    el("span", { text: isZh ? "额度耗尽自动无感热切" : "Auto Switch on Low Quota" })
  );
  const autoSwitch = createToggleSwitch(
    s.autoSwitchEnabled,
    (enabled) => {
      vscodeApi.postMessage({
        type: "update-autoswitch",
        enabled,
        thresholdPercent: s.autoSwitchThresholdPercent,
        group: s.autoSwitchQuotaGroup
      });
    },
    isZh ? "额度耗尽自动无感热切" : "Auto Switch on Low Quota"
  );
  autoHead.appendChild(autoSwitch.root);
  autoSection.appendChild(autoHead);

  const autoControls = el("div", { className: "btn-row" });
  autoControls.style.marginBottom = "0";
  const grpSelect = el("select", { className: "ui-select" });
  grpSelect.style.flex = "1";
  const groups: Array<[AutoSwitchQuotaGroup, string]> = [
    ["any", isZh ? "分组: 任意低额" : "Group: Any"],
    ["gemini", "Gemini (G)"],
    ["claude", "Claude (C)"]
  ];
  const effectiveGroup: AutoSwitchQuotaGroup =
    s.autoSwitchQuotaGroup === "argon" ? "gemini" : s.autoSwitchQuotaGroup;
  for (const [val, txt] of groups) {
    const opt = el("option", { text: txt });
    opt.value = val;
    if (effectiveGroup === val) opt.selected = true;
    grpSelect.appendChild(opt);
  }
  grpSelect.addEventListener("change", () => {
    vscodeApi.postMessage({
      type: "update-autoswitch",
      enabled: s.autoSwitchEnabled,
      thresholdPercent: s.autoSwitchThresholdPercent,
      group: grpSelect.value
    });
  });

  const thrSelect = el("select", { className: "ui-select" });
  for (const pct of [0, 5, 10, 15, 20]) {
    const opt = el("option", { text: `<= ${pct}%` });
    opt.value = String(pct);
    if (s.autoSwitchThresholdPercent === pct) opt.selected = true;
    thrSelect.appendChild(opt);
  }
  thrSelect.addEventListener("change", () => {
    vscodeApi.postMessage({
      type: "update-autoswitch",
      enabled: s.autoSwitchEnabled,
      thresholdPercent: Number(thrSelect.value),
      group: s.autoSwitchQuotaGroup
    });
  });
  autoControls.append(grpSelect, thrSelect);
  autoSection.appendChild(autoControls);
  drawer.appendChild(autoSection);

  const removableErrors = s.accounts.filter(
    (a) => !a.isCurrent && Boolean(a.quotaError || isClientAccountRestricted(a))
  );
  if (removableErrors.length > 0) {
    drawer.appendChild(el("div", { className: "drawer-divider" }));
    const cleanSection = el("div", { className: "drawer-section" });
    const cleanRow = el("div", { className: "field-row" });
    cleanRow.appendChild(
      el("span", {
        text: isZh
          ? `异常/失效非当前账号 (${removableErrors.length})`
          : `Error Accounts (${removableErrors.length})`
      })
    );
    const cleanBtn = el("button", {
      className: "btn btn-sm danger",
      text: isZh
        ? `清理失效号 (${removableErrors.length})`
        : `Clean (${removableErrors.length})`
    });
    cleanBtn.addEventListener("click", () =>
      vscodeApi.postMessage({ type: "cleanup-error-accounts" })
    );
    cleanRow.appendChild(cleanBtn);
    cleanSection.appendChild(cleanRow);
    drawer.appendChild(cleanSection);
  }

  return drawer;
}

type QuotaPillBrand = "gemini" | "claude" | "other";

function renderQuotaPill(
  brand: QuotaPillBrand,
  fullLabel: string,
  shortLabel: string,
  percentage: number,
  resetTime: string | undefined,
  isZh: boolean
): HTMLElement {
  const clamped = Math.max(0, Math.min(100, Math.round(percentage)));
  const tone = barTone(clamped);
  const pill = el("div", { className: `q-pill ${tone}`, title: fullLabel });

  const track = el("div", { className: "q-track" });
  const bar = el("div", { className: "q-bar" });
  bar.style.width = `${clamped}%`;

  const content = el("div", { className: "q-content" });
  if (brand === "gemini") {
    content.appendChild(createGeminiSparkleSvg());
  } else if (brand === "claude") {
    content.appendChild(createClaudeSparkleSvg());
  }

  const labelWrap = el("span", { className: "q-label" }, [
    el("span", { className: "q-label-full", text: fullLabel }),
    el("span", { className: "q-label-short", text: shortLabel })
  ]);

  const resetShort = formatResetShort(resetTime, isZh);
  let timeEl: HTMLElement;
  if (resetShort) {
    timeEl = el("span", { className: "q-time has-reset" });
    timeEl.append(createClockSvg(), el("span", { text: resetShort }));
  } else {
    timeEl = el("span", { className: "q-time is-na", text: "N/A" });
  }

  content.append(labelWrap, timeEl, el("span", { className: "q-pct", text: `${clamped}%` }));

  pill.append(track, bar, content);
  return pill;
}

function renderQuotaColumn(
  grp: QuotaGroupSummary | undefined,
  brand: "gemini" | "claude",
  emptyLabel: string,
  isZh: boolean
): HTMLElement {
  const col = el("div", { className: "quota-col" });
  const makeEmptyPill = (): HTMLElement => {
    const emptyPill = el("div", { className: "q-pill q-empty" });
    emptyPill.append(
      brand === "gemini" ? createGeminiSparkleSvg() : createClaudeSparkleSvg(),
      el("span", { className: "q-empty-text", text: emptyLabel })
    );
    return emptyPill;
  };

  if (!grp) {
    col.appendChild(makeEmptyPill());
    return col;
  }

  let added = false;
  if (grp.fiveHourPercent !== undefined) {
    const full = brand === "gemini" ? "Gemini 5H" : "Claude 5H";
    const short = brand === "gemini" ? "G 5H" : "C 5H";
    col.appendChild(renderQuotaPill(brand, full, short, grp.fiveHourPercent, grp.fiveHourResetTime, isZh));
    added = true;
  }
  if (grp.weeklyPercent !== undefined) {
    const full =
      brand === "gemini"
        ? isZh
          ? "Gemini 周配额"
          : "Gemini Weekly"
        : isZh
          ? "Claude 周配额"
          : "Claude Weekly";
    const short =
      brand === "gemini" ? (isZh ? "G 周" : "G Wk") : isZh ? "C 周" : "C Wk";
    col.appendChild(renderQuotaPill(brand, full, short, grp.weeklyPercent, grp.weeklyResetTime, isZh));
    added = true;
  }
  if (!added) {
    col.appendChild(makeEmptyPill());
  }
  return col;
}

function renderAccountsTab(container: HTMLElement, s: SidebarViewState, isZh: boolean): void {
  // Slim strip only when IDE 2.9.0 isolation needs activation / reload
  if (s.ideIsolation?.isIde290 && s.ideIsolation.mode !== "isolated-active") {
    const iso = s.ideIsolation;
    const strip = el("div", { className: "iso-strip" });
    const stripMsg =
      iso.mode === "shared"
        ? isZh
          ? "当前与 2.0 共享账号，建议开启独立隔离"
          : "Sharing auth with 2.0; isolation recommended"
        : isZh
          ? "隔离配置已写入，请重载一次窗口生效"
          : "Isolation staged; reload window to apply";
    strip.appendChild(el("span", { className: "iso-strip-text", text: stripMsg, title: stripMsg }));

    const stripActions = el("div", { className: "iso-strip-actions" });
    const actBtn = el("button", {
      className: "btn btn-sm primary",
      text:
        iso.mode === "shared"
          ? isZh
            ? "开启隔离"
            : "Isolate"
          : isZh
            ? "生效/重载"
            : "Reload"
    });
    actBtn.addEventListener("click", () =>
      vscodeApi.postMessage({ type: "enable-ide-isolation" })
    );
    stripActions.appendChild(actBtn);
    strip.appendChild(stripActions);
    container.appendChild(strip);
  } else if (
    s.ideIsolation?.isIde290 &&
    s.ideIsolation.mode === "isolated-active" &&
    s.ideIsolation.authRestricted
  ) {
    const iso = s.ideIsolation;
    const strip = el("div", { className: "iso-strip" });
    const stripMsg = isZh
      ? "当前账号需完成 Google 安全验证后才能登录 IDE"
      : "Active account requires Google verification to sign in";
    strip.appendChild(el("span", { className: "iso-strip-text", text: stripMsg, title: stripMsg }));

    const stripActions = el("div", { className: "iso-strip-actions" });
    if (iso.verificationUrl) {
      const verifyBtn = el("button", {
        className: "btn btn-sm",
        text: isZh ? "去验证" : "Verify"
      });
      verifyBtn.type = "button";
      verifyBtn.addEventListener("click", () =>
        vscodeApi.postMessage({ type: "open-external-url", url: iso.verificationUrl })
      );
      stripActions.appendChild(verifyBtn);
    }
    const switchBtn = el("button", {
      className: "btn btn-sm primary",
      text: isZh ? "切换可用账号" : "Switch Account"
    });
    switchBtn.type = "button";
    switchBtn.addEventListener("click", () =>
      vscodeApi.postMessage({ type: "resync-isolated-auth" })
    );
    stripActions.appendChild(switchBtn);
    strip.appendChild(stripActions);
    container.appendChild(strip);
  } else if (
    s.ideIsolation?.isIde290 &&
    s.ideIsolation.mode === "isolated-active" &&
    s.ideIsolation.authMissing
  ) {
    const strip = el("div", { className: "iso-strip" });
    const stripMsg = isZh
      ? "IDE 隔离凭证缺失或未生效（可能被 2.0 切号清理）"
      : "IDE isolated token missing or unauthenticated";
    strip.appendChild(el("span", { className: "iso-strip-text", text: stripMsg, title: stripMsg }));

    const stripActions = el("div", { className: "iso-strip-actions" });
    const restoreBtn = el("button", {
      className: "btn btn-sm primary",
      text: isZh ? "立即恢复登录" : "Restore Auth"
    });
    restoreBtn.addEventListener("click", () =>
      vscodeApi.postMessage({ type: "resync-isolated-auth" })
    );
    stripActions.appendChild(restoreBtn);
    strip.appendChild(stripActions);
    container.appendChild(strip);
  }

  // Prune stale selections against enabled non-restricted accounts
  const validWarmupIds = new Set(
    s.accounts.filter((a) => !a.isDisabled && !isClientAccountRestricted(a)).map((a) => a.id)
  );
  for (const id of Array.from(selectedWarmupIds)) {
    if (!validWarmupIds.has(id)) {
      selectedWarmupIds.delete(id);
    }
  }

  const warmup = s.warmupProgress;
  const isWarmupRunning = Boolean(warmup?.running);
  if (warmup?.running) {
    const progCard = el("div", { className: "warmup-progress-card" });
    const head = el("div", { className: "warmup-progress-head" });
    const left = el("div", { className: "warmup-progress-left" }, [
      createRefreshSvg("refresh-ico") as unknown as HTMLElement,
      el("span", {
        className: "warmup-step-text",
        text: warmup.stepLabel,
        title: warmup.stepLabel
      })
    ]);
    const stopBtn = el("button", {
      className: "btn btn-sm danger",
      text: warmup.cancelling
        ? isZh
          ? "停止中…"
          : "Stopping..."
        : isZh
          ? "停止"
          : "Stop"
    });
    stopBtn.type = "button";
    stopBtn.disabled = Boolean(warmup.cancelling);
    stopBtn.addEventListener("click", () =>
      vscodeApi.postMessage({ type: "cancel-batch-warmup" })
    );
    head.append(left, stopBtn);

    const rail = el("div", { className: "warmup-rail" });
    const fill = el("div", { className: "warmup-fill" });
    const pct =
      warmup.total > 0
        ? Math.max(4, Math.min(100, Math.round((warmup.completed / warmup.total) * 100)))
        : 8;
    fill.style.width = `${pct}%`;
    rail.appendChild(fill);

    progCard.append(head, rail);
    container.appendChild(progCard);
  }

  // Toolbar
  const toolbar = el("div", { className: "toolbar" });
  const topRow = el("div", { className: "toolbar-top" });

  const searchWrap = el("div", { className: "search-wrap" });
  searchWrap.appendChild(el("span", { className: "search-icon", text: "⌕" }));
  const searchInput = el("input", { className: "search-input" });
  searchInput.id = "acc-search-input";
  searchInput.placeholder = isZh ? "搜索邮箱或等级…" : "Search email or tier...";
  searchInput.value = searchAccountQuery;
  searchInput.addEventListener("input", () => {
    searchAccountQuery = searchInput.value;
    render();
  });
  searchWrap.appendChild(searchInput);
  if (searchAccountQuery) {
    const clearBtn = el("button", { className: "search-clear", text: "×", title: isZh ? "清空" : "Clear" });
    clearBtn.addEventListener("click", () => {
      searchAccountQuery = "";
      render();
    });
    searchWrap.appendChild(clearBtn);
  }

  const addBtn = el("button", {
    className: "btn",
    text: "+",
    title: isZh ? "添加账号 (OAuth / Refresh Token / 捕获)" : "Add Account"
  });
  addBtn.addEventListener("click", () => vscodeApi.postMessage({ type: "add-account" }));

  const importBtn = el("button", {
    className: "btn",
    text: isZh ? "导入" : "Import",
    title: isZh
      ? "仅从 ~/.antigravity_tools 只读导入，绝不回写桌面端"
      : "One-way read-only import from desktop manager"
  });
  importBtn.addEventListener("click", () => vscodeApi.postMessage({ type: "import-desktop" }));

  const isRefreshingAll = Boolean(s.refreshingAllQuotas || pendingRefreshAll);
  const isJustDoneAll = !isRefreshingAll && Date.now() < justRefreshedAllUntil;
  const prog = s.refreshProgress;
  const refreshLabel = isRefreshingAll
    ? prog && prog.total > 0
      ? isZh
        ? `刷新中 ${prog.completed}/${prog.total}`
        : `Refreshing ${prog.completed}/${prog.total}`
      : isZh
        ? "刷新中…"
        : "Refreshing..."
    : isJustDoneAll
      ? isZh
        ? "✓ 已刷新"
        : "✓ Updated"
      : isZh
        ? "刷新"
        : "Refresh";

  const refreshAllBtn = el("button", {
    className: isRefreshingAll
      ? "btn primary is-refreshing"
      : isJustDoneAll
        ? "btn primary is-success"
        : "btn primary",
    title: isZh ? "刷新全部账号额度与 PRO/ULTRA/FREE 等级" : "Refresh all quotas and tiers"
  });
  refreshAllBtn.type = "button";
  refreshAllBtn.disabled = isRefreshingAll;
  if (!isJustDoneAll) {
    refreshAllBtn.appendChild(createRefreshSvg("refresh-ico"));
  }
  refreshAllBtn.appendChild(el("span", { text: refreshLabel }));
  refreshAllBtn.addEventListener("click", () => {
    if (isRefreshingAll) return;
    pendingRefreshAll = true;
    justRefreshedAllUntil = 0;
    render();
    vscodeApi.postMessage({ type: "refresh-all-quotas" });
  });

  const selCount = selectedWarmupIds.size;
  const warmupBtn = el("button", {
    className: isWarmupRunning
      ? "btn danger"
      : selCount > 0
        ? "btn primary-soft"
        : "btn",
    title: isWarmupRunning
      ? isZh
        ? "停止批量唤醒并切回原账号"
        : "Stop batch warmup"
      : selCount > 0
        ? isZh
          ? `立即对已勾选的 ${selCount} 个账号执行 G+C 原生唤醒计时（完成后自动切回原账号）`
          : `Warm up ${selCount} selected account(s) via native client`
        : isZh
          ? "选择账号逐个发一句原生对话唤醒 G+C 配额计时（也可先勾选下方卡片后直发）"
          : "Pick accounts to start G+C 5H timers via native client"
  });
  warmupBtn.type = "button";
  if (isWarmupRunning) {
    warmupBtn.disabled = Boolean(warmup?.cancelling);
    warmupBtn.appendChild(
      el("span", {
        text: warmup?.cancelling
          ? isZh
            ? "停止中…"
            : "Stopping..."
          : isZh
            ? "停止"
            : "Stop"
      })
    );
    warmupBtn.addEventListener("click", () =>
      vscodeApi.postMessage({ type: "cancel-batch-warmup" })
    );
  } else {
    warmupBtn.append(
      createBoltSvg("bolt-ico") as unknown as HTMLElement,
      el("span", {
        text:
          selCount > 0
            ? isZh
              ? `唤醒 (${selCount})`
              : `Warm (${selCount})`
            : isZh
              ? "唤醒"
              : "Warmup"
      })
    );
    warmupBtn.addEventListener("click", () => {
      if (selectedWarmupIds.size > 0) {
        vscodeApi.postMessage({
          type: "start-batch-warmup",
          accountIds: Array.from(selectedWarmupIds),
          mode: "gc"
        });
      } else {
        vscodeApi.postMessage({ type: "prompt-batch-warmup", mode: "gc" });
      }
    });
  }

  topRow.append(searchWrap, addBtn, importBtn, warmupBtn, refreshAllBtn);
  toolbar.appendChild(topRow);

  // Search filter applied before counting tier filter pills
  const q = searchAccountQuery.trim().toLowerCase();
  const searched = s.accounts.filter((a) => {
    if (!q) return true;
    const tierCode = resolveDisplayTier(a);
    const tierSearch =
      tierCode === "PRO_TRIAL" ? "pro trial 试用" : tierCode.toLowerCase();
    return (
      a.email.toLowerCase().includes(q) ||
      tierSearch.includes(q) ||
      (a.tier || "").toLowerCase().includes(q) ||
      (a.name || "").toLowerCase().includes(q) ||
      (a.customLabel || "").toLowerCase().includes(q)
    );
  });

  const tierCounts = {
    all: searched.length,
    pro: searched.filter((a) => tierMatchesFilter(resolveDisplayTier(a), "pro")).length,
    ultra: searched.filter((a) => resolveDisplayTier(a) === "ULTRA").length,
    free: searched.filter((a) => resolveDisplayTier(a) === "FREE").length,
    error: searched.filter((a) => Boolean(a.quotaError || isClientAccountRestricted(a))).length
  };

  if (activeTierFilter === "error" && tierCounts.error === 0) {
    activeTierFilter = "all";
  }

  const bottomRow = el("div", { className: "toolbar-bottom" });
  const filterBar = el("div", { className: "filter-bar" });
  const filterDefs: Array<[TierFilterKey, string, number]> = [
    ["all", isZh ? "全部" : "All", tierCounts.all],
    ["pro", "PRO", tierCounts.pro],
    ["ultra", "ULTRA", tierCounts.ultra],
    ["free", "FREE", tierCounts.free]
  ];
  if (tierCounts.error > 0) {
    filterDefs.push(["error", isZh ? "异常" : "Err", tierCounts.error]);
  }

  for (const [key, label, cnt] of filterDefs) {
    const pillBtn = el("button", {
      className: `filter-pill${key === "error" ? " err-pill" : ""}${activeTierFilter === key ? " active" : ""}`
    });
    pillBtn.append(
      el("span", { text: label }),
      el("span", { className: "filter-count", text: String(cnt) })
    );
    pillBtn.addEventListener("click", () => {
      activeTierFilter = key;
      render();
    });
    filterBar.appendChild(pillBtn);
  }

  const toolsRight = el("div", { className: "toolbar-tools" });
  const sortLabel =
    accountSort === "default"
      ? isZh
        ? "默认"
        : "Order"
      : accountSort === "claude"
        ? "C↓"
        : "G↓";
  const sortTitle =
    accountSort === "default"
      ? isZh
        ? "当前为自定义排序（支持拖动排序）；点击按 Claude 额度优先排序"
        : "Custom order (drag to reorder); click to sort by Claude quota"
      : accountSort === "claude"
        ? isZh
          ? "按 Claude 额度降序（当前置顶）；点击切换 Gemini 优先"
          : "Sorted by Claude quota; click for Gemini first"
        : isZh
          ? "按 Gemini 额度降序（当前置顶）；点击恢复自定义排序"
          : "Sorted by Gemini quota; click to restore custom order";
  const sortBtn = el("button", {
    className: `sort-btn${accountSort !== "default" ? " active" : ""}`,
    text: sortLabel,
    title: sortTitle
  });
  sortBtn.addEventListener("click", () => {
    accountSort =
      accountSort === "default" ? "claude" : accountSort === "claude" ? "gemini" : "default";
    render();
  });

  const settingsBtn = el("button", {
    className: `settings-btn${settingsDrawerOpen ? " open" : ""}`,
    text: "⚙",
    title: isZh ? "隔离与自动切号设置" : "Isolation & Auto-Switch Settings"
  });
  if (s.autoSwitchEnabled) {
    settingsBtn.appendChild(el("span", { className: "auto-dot" }));
  }
  settingsBtn.addEventListener("click", () => {
    settingsDrawerOpen = !settingsDrawerOpen;
    render();
  });

  toolsRight.append(sortBtn, settingsBtn);
  bottomRow.append(filterBar, toolsRight);
  toolbar.appendChild(bottomRow);
  container.appendChild(toolbar);

  if (settingsDrawerOpen) {
    container.appendChild(renderSettingsDrawer(s, isZh));
  }

  const filtered = searched.filter((a) => {
    if (activeTierFilter === "all") return true;
    if (activeTierFilter === "error") return Boolean(a.quotaError || isClientAccountRestricted(a));
    return tierMatchesFilter(resolveDisplayTier(a), activeTierFilter);
  });

  const sorted = [...filtered].sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) {
      return a.isCurrent ? -1 : 1;
    }
    if (a.isDisabled !== b.isDisabled) {
      return a.isDisabled ? 1 : -1;
    }
    if (accountSort === "claude" || accountSort === "gemini") {
      return getGroupSortScore(b, accountSort) - getGroupSortScore(a, accountSort);
    }
    return 0;
  });

  if (sorted.length === 0) {
    container.appendChild(
      el("div", {
        className: "card muted",
        text: isZh
          ? s.accounts.length === 0
            ? "暂无已保存账号，点击上方「+」添加或「导入」。"
            : "当前筛选条件下无匹配账号。"
          : s.accounts.length === 0
            ? "No accounts yet. Click '+' or 'Import'."
            : "No matching accounts."
      })
    );
    return;
  }

  if (selectedWarmupIds.size > 0 && !isWarmupRunning) {
    const selStrip = el("div", { className: "sel-strip" });
    selStrip.appendChild(
      el("span", {
        className: "sel-strip-text",
        text: isZh
          ? `已勾选 ${selectedWarmupIds.size} 个 · 点「唤醒」直接发起 G+C 原生计时`
          : `${selectedWarmupIds.size} selected · Click Warm to start G+C timers`
      })
    );
    const selActs = el("div", { className: "sel-strip-actions" });
    const pickIdleBtn = el("button", {
      className: "btn btn-sm",
      text: isZh ? "全选未计时" : "Select Idle"
    });
    pickIdleBtn.type = "button";
    pickIdleBtn.addEventListener("click", () => {
      for (const acc of sorted) {
        if (clientAccountNeedsWarmup(acc)) {
          selectedWarmupIds.add(acc.id);
        }
      }
      render();
    });
    const clearSelBtn = el("button", {
      className: "btn btn-sm",
      text: isZh ? "清空" : "Clear"
    });
    clearSelBtn.type = "button";
    clearSelBtn.addEventListener("click", () => {
      selectedWarmupIds.clear();
      render();
    });
    selActs.append(pickIdleBtn, clearSelBtn);
    selStrip.appendChild(selActs);
    container.appendChild(selStrip);
  }

  const dragEnabled = accountSort === "default" && s.accounts.length > 1;
  const authRestricted = Boolean(
    s.ideIsolation?.isIde290 &&
      s.ideIsolation.mode === "isolated-active" &&
      s.ideIsolation.authRestricted
  );
  const authDesynced = Boolean(
    s.ideIsolation?.isIde290 &&
      s.ideIsolation.mode === "isolated-active" &&
      (s.ideIsolation.authMissing || s.ideIsolation.authRestricted)
  );
  const refreshingSet = new Set<string>([
    ...(s.refreshingAccountIds || []),
    ...pendingRefreshAccountIds
  ]);
  const accList = el("div", { className: "acc-list" });
  for (const acc of sorted) {
    accList.appendChild(
      renderAccountCard(
        acc,
        s.switchingAccountId ?? null,
        isZh,
        dragEnabled,
        authDesynced,
        refreshingSet,
        isWarmupRunning,
        authRestricted
      )
    );
  }

  if (dragEnabled) {
    const findHoverCardAtY = (
      clientY: number,
      eventTarget: EventTarget | null
    ): HTMLElement | null => {
      const baseEl =
        eventTarget instanceof Element
          ? eventTarget
          : (eventTarget as Node | null)?.parentElement ?? null;
      const direct = baseEl?.closest<HTMLElement>(".acc-card[data-acc-id]");
      if (direct && accList.contains(direct)) {
        return direct;
      }
      const cards = Array.from(
        accList.querySelectorAll<HTMLElement>(".acc-card[data-acc-id]")
      );
      if (cards.length === 0) return null;
      const firstRect = cards[0].getBoundingClientRect();
      if (clientY < firstRect.top) return cards[0];
      const lastCard = cards[cards.length - 1];
      if (clientY > lastCard.getBoundingClientRect().bottom) return lastCard;

      let closest = cards[0];
      let minDist = Number.POSITIVE_INFINITY;
      for (const c of cards) {
        const r = c.getBoundingClientRect();
        const dist = Math.abs(clientY - (r.top + r.height / 2));
        if (dist < minDist) {
          minDist = dist;
          closest = c;
        }
      }
      return closest;
    };

    container.addEventListener("dragover", (e) => {
      if (!draggingAccountId) return;
      const hoverCard = findHoverCardAtY(e.clientY, e.target);
      const hoverId = hoverCard?.dataset.accId;
      if (!hoverCard || !hoverId) {
        activeDropTarget = null;
        clearDropTargetHighlight(accList);
        return;
      }
      const placement = resolveAccountDropPlacement(
        sorted,
        draggingAccountId,
        hoverId,
        e.clientY,
        hoverCard.getBoundingClientRect()
      );
      clearDropTargetHighlight(accList);
      if (!placement) {
        activeDropTarget = null;
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = "move";
      }
      activeDropTarget = placement;
      const targetCard = Array.from(
        accList.querySelectorAll<HTMLElement>(".acc-card")
      ).find((node) => node.dataset.accId === placement.targetId);
      if (targetCard) {
        targetCard.classList.add(
          placement.position === "before" ? "drag-over-top" : "drag-over-bottom"
        );
      }
    });

    container.addEventListener("drop", (e) => {
      e.preventDefault();
      const srcId = draggingAccountId || e.dataTransfer?.getData("text/plain") || "";
      let placement = activeDropTarget;
      if (!placement && srcId) {
        const hoverCard = findHoverCardAtY(e.clientY, e.target);
        const hoverId = hoverCard?.dataset.accId;
        if (hoverCard && hoverId) {
          placement = resolveAccountDropPlacement(
            sorted,
            srcId,
            hoverId,
            e.clientY,
            hoverCard.getBoundingClientRect()
          );
        }
      }

      draggingAccountId = null;
      activeDropTarget = null;
      pendingRenderAfterDrag = false;
      clearDragIndicators();

      if (!srcId || !placement || !viewState || srcId === placement.targetId) {
        render();
        return;
      }

      const draggedAcc = viewState.accounts.find((a) => a.id === srcId);
      if (draggedAcc) {
        const rest = viewState.accounts.filter((a) => a.id !== srcId);
        const tgtIdx = rest.findIndex((a) => a.id === placement.targetId);
        if (tgtIdx >= 0) {
          rest.splice(placement.position === "before" ? tgtIdx : tgtIdx + 1, 0, draggedAcc);
          viewState = { ...viewState, accounts: rest };
        }
      }
      render();

      vscodeApi.postMessage({
        type: "move-account-order",
        draggedId: srcId,
        targetId: placement.targetId,
        position: placement.position
      });
    });
  }

  container.appendChild(accList);
}

function renderAccountCard(
  acc: StoredAccountRecord,
  switchingAccountId: string | null,
  isZh: boolean,
  dragEnabled: boolean,
  authDesynced = false,
  refreshingIds: ReadonlySet<string> = new Set(),
  warmupRunning = false,
  authRestricted = false
): HTMLElement {
  const isJustSwitched = acc.isCurrent && Date.now() < highlightCurrentUntil;
  const isJustRefreshed = Date.now() < (justRefreshedAccUntil.get(acc.id) ?? 0);
  const card = el("div", {
    className: `acc-card${acc.isCurrent ? " current" : ""}${isJustSwitched ? " just-switched" : ""}${isJustRefreshed ? " just-refreshed" : ""}${acc.isDisabled ? " disabled" : ""}`
  });
  card.dataset.accId = acc.id;

  const displayTier = resolveDisplayTier(acc);
  let tierBadge: HTMLElement;
  if (displayTier === "PRO_TRIAL") {
    tierBadge = el("span", {
      className: "tier-badge pro-trial",
      text: isZh ? "PRO · 试用" : "PRO · Trial",
      title: isZh
        ? "非付费 Pro（仅可用 Gemini 4 Hydrogen）"
        : "Non-paid Pro Trial (Gemini 4 Hydrogen only)"
    });
  } else {
    tierBadge = el("span", {
      className: `tier-badge ${displayTier.toLowerCase()}`,
      text: displayTier,
      title: acc.tier ? `raw: ${acc.tier}` : displayTier
    });
  }

  const topBadges = el("div", { className: "acc-badges-top" }, [tierBadge]);
  if (acc.customLabel) {
    const labelBtn = el("button", {
      className: "label-badge",
      text: acc.customLabel,
      title: isZh ? "点击编辑备注标签" : "Click to edit label"
    });
    labelBtn.type = "button";
    labelBtn.addEventListener("click", () =>
      vscodeApi.postMessage({ type: "edit-account-label", accountId: acc.id })
    );
    topBadges.appendChild(labelBtn);
  }
  if (acc.aiCredits?.formattedLabel) {
    topBadges.appendChild(
      el("span", { className: "credits-badge", text: acc.aiCredits.formattedLabel })
    );
  }

  const titleRow = el("div", { className: "acc-title-row" }, [
    el("span", { className: "acc-email", text: acc.email, title: acc.email })
  ]);

  const identity = el("div", { className: "acc-identity" }, [topBadges, titleRow]);

  const leftWrap = el("div", { className: "acc-left" });
  if (dragEnabled) {
    if (acc.isCurrent) {
      leftWrap.appendChild(
        el("span", {
          className: "drag-handle pinned",
          text: "⋮⋮",
          title: isZh
            ? "当前使用账号默认置顶，切换其他账号后自动恢复原位置"
            : "Active account is pinned to top and returns to its original position after switching"
        })
      );
    } else {
      leftWrap.appendChild(
        el("span", {
          className: "drag-handle",
          text: "⋮⋮",
          title: isZh ? "拖动自定义排序" : "Drag to reorder"
        })
      );
    }
  }
  leftWrap.appendChild(identity);
  if (!acc.isDisabled && !isClientAccountRestricted(acc)) {
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.className = "acc-select-chk";
    chk.checked = selectedWarmupIds.has(acc.id);
    chk.disabled = warmupRunning;
    chk.title = isZh
      ? "勾选后点击上方「唤醒」直接发起 G+C 原生计时"
      : "Select account for native G+C batch warmup";
    chk.addEventListener("pointerdown", (e) => e.stopPropagation());
    chk.addEventListener("click", (e) => e.stopPropagation());
    chk.addEventListener("change", () => {
      if (chk.checked) selectedWarmupIds.add(acc.id);
      else selectedWarmupIds.delete(acc.id);
      render();
    });
    leftWrap.insertBefore(chk, identity);
  }

  const actions = el("div", { className: "acc-actions" });
  const isSwitchingThis = switchingAccountId === acc.id;
  const anySwitching = Boolean(switchingAccountId) || warmupRunning;

  if (acc.isCurrent) {
    if (authDesynced) {
      const resyncBtn = el("button", {
        className: "action-status-pill warn",
        text: isSwitchingThis
          ? isZh
            ? "同步中"
            : "..."
          : authRestricted
            ? isZh
              ? "需验证"
              : "Verify"
            : isZh
              ? "重同步"
              : "Sync",
        title: authRestricted
          ? isZh
            ? "当前账号触发 Google 安全验证，点击切换可用账号或完成验证"
            : "Account requires Google verification; click to switch or verify"
          : isZh
            ? "IDE 后端当前未登录，点击立即恢复此账号凭证"
            : "IDE backend unauthenticated; click to resync token"
      });
      resyncBtn.type = "button";
      resyncBtn.disabled = anySwitching;
      resyncBtn.addEventListener("click", () =>
        vscodeApi.postMessage({ type: "resync-isolated-auth" })
      );
      actions.appendChild(resyncBtn);
    } else {
      actions.appendChild(
        el("span", {
          className: "action-status-pill active",
          text: isZh ? "当前" : "ACTIVE",
          title: isZh ? "当前正在使用的账号" : "Currently active account"
        })
      );
    }
  } else if (acc.isDisabled) {
    actions.appendChild(
      el("span", {
        className: "action-status-pill disabled",
        text: isZh ? "已禁用" : "OFF",
        title: isZh ? "账号已禁用，点击右侧绿色 ✓ 启用" : "Disabled (click ✓ to enable)"
      })
    );
  } else {
    const swBtn = el("button", {
      className: "btn-switch",
      text: isSwitchingThis ? (isZh ? "切号中" : "...") : isZh ? "切换" : "Switch",
      title: isZh ? "切换到此账号" : "Switch to this account"
    });
    swBtn.disabled = anySwitching;
    swBtn.addEventListener("click", () =>
      vscodeApi.postMessage({ type: "switch-account", accountId: acc.id })
    );
    actions.appendChild(swBtn);
  }

  const editLabelBtn = el("button", {
    className: "icon-btn",
    text: "✎",
    title: isZh ? "设置备注标签" : "Edit Label"
  });
  editLabelBtn.addEventListener("click", () =>
    vscodeApi.postMessage({ type: "edit-account-label", accountId: acc.id })
  );

  const isAccRefreshing = refreshingIds.has(acc.id);
  const relUpdated = formatRelativeUpdated(acc.quotaUpdatedAt, isZh);
  const accRestricted = isClientAccountRestricted(acc);
  const refBtn = el("button", {
    className: isAccRefreshing ? "icon-btn refresh-acc-btn is-spinning" : "icon-btn refresh-acc-btn",
    title: accRestricted
      ? isZh
        ? `该账号已受限（批量/后台刷新会自动跳过）；点击仅手动复检此账号（上次：${relUpdated}）`
        : `Restricted account (auto-skipped in batch/background refresh); click to manually recheck this account (last: ${relUpdated})`
      : isZh
        ? `刷新额度与等级（上次：${relUpdated}）`
        : `Refresh quota & tier (last: ${relUpdated})`
  });
  refBtn.type = "button";
  refBtn.disabled = isAccRefreshing;
  refBtn.appendChild(createRefreshSvg("refresh-ico"));
  refBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (isAccRefreshing) return;
    pendingRefreshAccountIds.add(acc.id);
    justRefreshedAccUntil.delete(acc.id);
    render();
    vscodeApi.postMessage({ type: "refresh-quota", accountId: acc.id });
  });

  const disBtn = el("button", {
    className: acc.isDisabled ? "icon-btn tone-enable" : "icon-btn tone-disable",
    text: acc.isDisabled ? "✓" : "⊘",
    title: acc.isDisabled ? (isZh ? "启用账号" : "Enable") : isZh ? "禁用账号" : "Disable"
  });
  disBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const nextDisabled = !acc.isDisabled;
    if (viewState) {
      viewState = {
        ...viewState,
        accounts: viewState.accounts.map((item) =>
          item.id === acc.id ? { ...item, isDisabled: nextDisabled } : item
        )
      };
      render();
    }
    vscodeApi.postMessage({
      type: "toggle-disabled",
      accountId: acc.id,
      disabled: nextDisabled
    });
  });

  const delBtn = el("button", {
    className: "icon-btn danger",
    text: "✕",
    title: isZh ? "删除账号" : "Delete"
  });
  delBtn.addEventListener("click", () =>
    vscodeApi.postMessage({ type: "delete-account", accountId: acc.id })
  );

  actions.append(editLabelBtn, refBtn, disBtn, delBtn);

  card.appendChild(leftWrap);

  if (dragEnabled && !acc.isCurrent) {
    let dragBlockedByControl = false;
    card.draggable = true;
    card.addEventListener("pointerdown", (e) => {
      const targetEl = e.target as HTMLElement | null;
      dragBlockedByControl = Boolean(targetEl?.closest("button, input, select, a"));
    });
    card.addEventListener("pointerup", () => {
      dragBlockedByControl = false;
    });
    card.addEventListener("dragstart", (e) => {
      if (dragBlockedByControl) {
        e.preventDefault();
        return;
      }
      draggingAccountId = acc.id;
      activeDropTarget = null;
      pendingRenderAfterDrag = false;
      card.classList.add("dragging");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", acc.id);
      }
    });
    card.addEventListener("dragend", () => {
      draggingAccountId = null;
      activeDropTarget = null;
      dragBlockedByControl = false;
      clearDragIndicators();
      if (pendingRenderAfterDrag) {
        pendingRenderAfterDrag = false;
        render();
      }
    });
  }

  const geminiGrp = acc.quotaGroups.find((g) => g.key === "gemini");
  const claudeGrp = acc.quotaGroups.find((g) => g.key === "claude");
  const extraGrps = acc.quotaGroups.filter(
    (g) => g.key !== "gemini" && g.key !== "claude" && g.key !== "argon" && !/argon/i.test(g.displayName || "")
  );

  if ((geminiGrp || claudeGrp || extraGrps.length > 0) && !accRestricted) {
    const qGrid = el("div", { className: "quota-grid" }, [
      renderQuotaColumn(geminiGrp, "gemini", isZh ? "G 暂无" : "G N/A", isZh),
      renderQuotaColumn(claudeGrp, "claude", isZh ? "C 不可用" : "C N/A", isZh)
    ]);

    for (const extra of extraGrps) {
      const pct = extra.fiveHourPercent ?? extra.weeklyPercent ?? 0;
      const rst = extra.fiveHourPercent !== undefined ? extra.fiveHourResetTime : extra.weeklyResetTime;
      const pill = renderQuotaPill("other", extra.displayName, extra.displayName, pct, rst, isZh);
      pill.classList.add("q-span-full");
      qGrid.appendChild(pill);
    }

    card.appendChild(qGrid);
  }

  card.appendChild(actions);

  if (acc.quotaError || accRestricted) {
    const errMsg =
      acc.forbiddenReason ||
      acc.quotaError ||
      (isZh ? "账号受限（已自动跳过）" : "Account restricted (auto-skipped)");
    const errRow = el("div", { className: "acc-error-row" }, [
      el("span", {
        className: "acc-error-text",
        text: `⚠ ${errMsg}`,
        title: errMsg
      })
    ]);
    if (accRestricted && !acc.isDisabled) {
      const retestBtn = el("button", {
        className: "btn-reauth",
        text: isZh ? "复测" : "Retest",
        title: isZh
          ? "通过原生客户端切换并发送一句短对话验证该受限号是否已恢复（自动清理临时会话并切回原账号）"
          : "Verify recovery via one native client test turn (auto-cleans temp chat and restores active account)"
      });
      retestBtn.type = "button";
      retestBtn.disabled = anySwitching;
      retestBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        vscodeApi.postMessage({ type: "retest-restricted-account", accountId: acc.id });
      });
      errRow.appendChild(retestBtn);
    }
    const reauthBtn = el("button", {
      className: "btn-reauth",
      text: isZh ? "重登" : "Re-Auth",
      title: isZh ? "通过 Google OAuth 重新授权登录" : "Re-authorize via Google OAuth"
    });
    reauthBtn.type = "button";
    reauthBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      vscodeApi.postMessage({ type: "reauth-account", accountId: acc.id });
    });
    errRow.appendChild(reauthBtn);
    card.appendChild(errRow);
  }

  return card;
}

const CONTEXT_PALETTE: Record<string, string> = {
  "Chat Messages": "#2563eb",
  "System Prompt": "#ea580c",
  Tools: "#0d9488",
  "MCP Tools": "#64748b",
  "MCP tools": "#64748b",
  "Mcp Tools": "#64748b",
  Skills: "#78716c",
  Subagents: "#6366f1",
  Plugins: "#8b5cf6",
  Rules: "#94a3b8",
  Memories: "#a1a1aa",
  "Memory files": "#a1a1aa",
  Unspecified: "#9ca3af",
  输入上下文: "#2563eb"
};
const CONTEXT_PALETTE_LOWER: Record<string, string> = Object.fromEntries(
  Object.entries(CONTEXT_PALETTE).map(([k, v]) => [k.trim().toLowerCase(), v])
);
const CONTEXT_FALLBACK_COLORS = ["#64748b", "#78716c", "#94a3b8", "#a1a1aa"];

function contextCategoryDisplayName(raw: string, isZh: boolean): string {
  const clean = String(raw || "").trim();
  const lower = clean.toLowerCase();
  const enMap: Record<string, string> = {
    "chat messages": "Messages",
    "system prompt": "System prompt",
    tools: "System tools",
    "mcp tools": "MCP tools",
    skills: "Skills",
    subagents: "Subagents",
    plugins: "Plugins",
    rules: "Rules",
    memories: "Memory files",
    "memory files": "Memory files",
    unspecified: "Other",
    输入上下文: "Input context",
    剩余空间: "Free space"
  };
  const zhMap: Record<string, string> = {
    "chat messages": "消息",
    "system prompt": "系统提示",
    tools: "系统工具",
    "mcp tools": "MCP 工具",
    skills: "技能",
    subagents: "子智能体",
    plugins: "插件",
    rules: "规则",
    memories: "记忆文件",
    "memory files": "记忆文件",
    unspecified: "其他开销",
    输入上下文: "输入上下文",
    剩余空间: "剩余空间"
  };
  return (isZh ? zhMap[lower] : enMap[lower]) || clean;
}

function contextChildDisplayName(raw: string, isZh: boolean): string {
  const clean = String(raw || "").trim();
  const norm = clean.toLowerCase().replace(/[\s-]+/g, "_");
  const aliases: Record<string, string> = {
    chat_messages: "Chat Messages",
    messages: "Chat Messages",
    system_prompt: "System Prompt",
    tools: "Tools",
    system_tools: "Tools",
    mcp_tools: "MCP Tools",
    skills: "Skills",
    subagents: "Subagents",
    plugins: "Plugins",
    rules: "Rules",
    memories: "Memories",
    memory_files: "Memory files",
    unspecified: "Unspecified"
  };
  if (aliases[norm]) return contextCategoryDisplayName(aliases[norm], isZh);
  if (norm === "tool_calls") return isZh ? "工具调用" : "Tool calls";

  if (isZh) {
    const zhChildMap: Record<string, string> = {
      guidelines: "行为准则 (guidelines)",
      artifacts: "产出物规范 (artifacts)",
      slash_commands: "斜杠命令 (slash_commands)",
      communication_style: "回复风格 (communication_style)",
      messaging: "消息通信 (messaging)",
      user_information: "用户信息 (user_information)",
      conversation_transcript: "对话记录 (transcript)",
      identity: "角色身份 (identity)",
      user_rules: "用户规则 (user_rules)",
      featured_plugins: "推荐插件 (featured_plugins)",
      mcp_servers: "MCP 服务器 (mcp_servers)"
    };
    if (zhChildMap[norm]) return zhChildMap[norm];

    const stepMatch = clean.match(/^(\d+):\s*(PLANNER_RESPONSE|USER_INPUT|GENERIC|ERROR_MESSAGE)$/i);
    if (stepMatch) {
      const kindMap: Record<string, string> = {
        PLANNER_RESPONSE: "助手回复",
        USER_INPUT: "用户消息",
        GENERIC: "工具返回",
        ERROR_MESSAGE: "异常信息"
      };
      return `第 ${stepMatch[1]} 步 · ${kindMap[stepMatch[2].toUpperCase()] || stepMatch[2]}`;
    }
  }
  return clean;
}

function categorySortRank(label: string): number {
  const lower = String(label || "").trim().toLowerCase();
  if (lower === "chat messages" || lower === "输入上下文") return 0;
  if (lower === "system prompt") return 1;
  if (lower === "tools") return 2;
  if (lower === "rules") return 3;
  if (lower === "skills") return 4;
  if (lower === "subagents") return 5;
  if (lower === "plugins") return 6;
  if (lower === "mcp tools") return 7;
  if (lower === "memories" || lower === "memory files") return 8;
  if (lower === "unspecified") return 9;
  if (lower === "剩余空间") return 99;
  return 10;
}

function mkMonStatRow(label: string, value: string, options?: { indent?: boolean; title?: string }): HTMLElement {
  const row = el("div", {
    className: `mon-stat-row${options?.indent ? " indent" : ""}`,
    title: options?.title
  });
  row.append(
    el("span", { className: "mon-stat-k", text: label }),
    el("span", { className: "mon-stat-v", text: value })
  );
  return row;
}

function renderContextWindowCard(c: ConversationMetricsSnapshot, s: SidebarViewState, isZh: boolean): HTMLElement {
  const card = el("div", { className: "mon-card" });
  const cw = c.latestContext;

  const header = el("div", { className: "mon-header" }, [
    el("span", { className: "mon-header-left", text: isZh ? "上下文窗口" : "Context Window" })
  ]);
  if (cw?.compactedPending) {
    header.appendChild(
      el("span", {
        className: "mon-badge-pill accent",
        text: isZh ? "刚完成压缩（估）" : "Compacted (est.)",
        title:
          cw.preCompactPercent != null && cw.usagePercent != null
            ? isZh
              ? `压缩前 ${cw.preCompactPercent}% -> 约 ${cw.usagePercent}%`
              : `Before ${cw.preCompactPercent}% -> ~${cw.usagePercent}%`
            : undefined
      })
    );
  } else if (c.compactionCount > 0) {
    header.appendChild(
      el("span", {
        className: "mon-badge-pill",
        text: isZh ? `已压缩 ${c.compactionCount} 次` : `Compacted ${c.compactionCount}x`
      })
    );
  }
  card.appendChild(header);

  if (cw) {
    const pctText =
      cw.usagePercent == null
        ? isZh
          ? `${cw.compactedPending ? "约已使用 " : "已使用 "}${fmtCompactTokens(cw.usedTokens)}`
          : `${cw.compactedPending ? "~" : ""}${fmtCompactTokens(cw.usedTokens)} used`
        : isZh
          ? `${cw.compactedPending ? "约已使用 " : "已使用 "}${cw.usagePercent}%`
          : `${cw.compactedPending ? "~" : ""}${cw.usagePercent}% used`;
    const capText =
      cw.maxTokens != null
        ? `${cw.compactedPending ? "≈" : ""}${fmtCompactTokens(cw.usedTokens)} / ${fmtCompactTokens(cw.maxTokens)}`
        : isZh
          ? "上限未上报"
          : "Limit unreported";
    const capTitle =
      cw.maxTokens == null
        ? isZh
          ? "该会话模型未在历史记录中上报窗口上限（例如部分旧会话），以下按已用上下文占比展示各分类；新会话将自动显示精确窗口上限。"
          : "Model capacity was not reported by backend in this session record; bars reflect share of used context."
        : undefined;
    card.appendChild(
      el("div", { className: "mon-headline" }, [
        el("span", { className: "mon-headline-pct", text: pctText }),
        el("span", { className: "mon-headline-cap", text: capText, title: capTitle })
      ])
    );

    const categories: ContextCategoryItem[] = [...(cw.categories || [])].sort((a, b) => {
      const ra = categorySortRank(a.label);
      const rb = categorySortRank(b.label);
      if (ra !== rb) return ra - rb;
      return (b.tokens || 0) - (a.tokens || 0);
    });
    const nonFree = categories.filter((cat) => cat.key !== "free" && cat.tone !== "free");
    const nonFreeSum = nonFree.reduce((sum, cat) => sum + Math.max(0, cat.tokens || 0), 0);
    const segPct = (cat: ContextCategoryItem) => {
      if (cat.percent != null && Number.isFinite(cat.percent)) return cat.percent;
      if (nonFreeSum > 0 && cat.tokens > 0) return (cat.tokens / nonFreeSum) * 100;
      return 0;
    };
    const colorFor = (cat: ContextCategoryItem, idx: number) =>
      cat.key === "free" || cat.tone === "free"
        ? "var(--ui-muted)"
        : CONTEXT_PALETTE[cat.label] ||
          CONTEXT_PALETTE_LOWER[String(cat.label || "").trim().toLowerCase()] ||
          CONTEXT_FALLBACK_COLORS[idx % CONTEXT_FALLBACK_COLORS.length];

    const segEls: HTMLElement[] = [];
    const rowEls: HTMLElement[] = [];
    const setHoveredKey = (activeKey: string | null) => {
      for (const seg of segEls) {
        const k = seg.dataset.ctxSeg || "";
        if (!activeKey) {
          seg.removeAttribute("data-active");
          seg.removeAttribute("data-dimmed");
        } else if (k === activeKey) {
          seg.setAttribute("data-active", "true");
          seg.removeAttribute("data-dimmed");
        } else {
          seg.removeAttribute("data-active");
          seg.setAttribute("data-dimmed", "true");
        }
      }
      for (const rEl of rowEls) {
        const k = rEl.dataset.ctxRow || "";
        if (!activeKey) {
          rEl.removeAttribute("data-active");
          rEl.removeAttribute("data-dimmed");
        } else if (k === activeKey) {
          rEl.setAttribute("data-active", "true");
          rEl.removeAttribute("data-dimmed");
        } else {
          rEl.removeAttribute("data-active");
          rEl.setAttribute("data-dimmed", "true");
        }
      }
    };

    const bar = el("div", { className: "mon-ctx-bar" });
    nonFree.forEach((cat, idx) => {
      const w = segPct(cat);
      if (!(w > 0)) return;
      const segKey = cat.key || cat.label;
      const seg = el("span", { className: "mon-ctx-seg" });
      seg.dataset.ctxSeg = segKey;
      seg.style.width = `${Math.max(0.5, w)}%`;
      seg.style.background = colorFor(cat, idx);
      seg.addEventListener("mouseenter", () => setHoveredKey(segKey));
      seg.addEventListener("mouseleave", () => setHoveredKey(null));
      segEls.push(seg);
      bar.appendChild(seg);
    });
    card.appendChild(bar);

    const listEl = el("div", { className: "mon-ctx-list" });
    categories.forEach((cat, idx) => {
      const rowKey = cat.key || cat.label;
      const isFree = cat.key === "free" || cat.tone === "free";
      const children = !isFree && Array.isArray(cat.children) ? cat.children.filter((ch) => ch.tokens > 0) : [];
      const expandable = children.length > 0;
      const isExpanded = expandable && expandedContextKeys.has(rowKey);

      const rowNode = el(expandable ? "button" : "div", {
        className: `mon-ctx-row${expandable ? " expandable" : ""}`
      });
      if (expandable) {
        (rowNode as HTMLButtonElement).type = "button";
        rowNode.setAttribute("aria-expanded", String(isExpanded));
        rowNode.addEventListener("click", () => {
          if (expandedContextKeys.has(rowKey)) expandedContextKeys.delete(rowKey);
          else expandedContextKeys.add(rowKey);
          render();
        });
      }
      rowNode.dataset.ctxRow = rowKey;
      rowNode.addEventListener("mouseenter", () => setHoveredKey(rowKey));
      rowNode.addEventListener("mouseleave", () => setHoveredKey(null));

      const swatch = el("span", { className: `mon-ctx-swatch${isFree ? " free" : ""}` });
      swatch.style.background = colorFor(cat, idx);

      const nameWrap = el("span", { className: "mon-ctx-name-wrap" }, [
        el("span", { className: "mon-ctx-name", text: contextCategoryDisplayName(cat.label, isZh) })
      ]);
      if (expandable) {
        nameWrap.appendChild(createChevronSvg("mon-chevron") as unknown as HTMLElement);
      }

      const displayRowPct =
        cat.percent != null
          ? `${Number(cat.percent).toFixed(1)}%`
          : !isFree && nonFreeSum > 0 && cat.tokens > 0
            ? `${((cat.tokens / nonFreeSum) * 100).toFixed(1)}%`
            : "—";
      rowNode.append(
        swatch,
        nameWrap,
        el("span", { className: "mon-ctx-tok", text: fmtCompactTokens(cat.tokens) }),
        el("span", {
          className: "mon-ctx-pct",
          text: displayRowPct
        })
      );
      rowEls.push(rowNode);
      listEl.appendChild(rowNode);

      if (isExpanded) {
        const subWrap = el("div", { className: "mon-ctx-children" });
        for (const ch of children) {
          const displayChildPct =
            ch.percent != null
              ? `${Number(ch.percent).toFixed(1)}%`
              : nonFreeSum > 0 && ch.tokens > 0
                ? `${((ch.tokens / nonFreeSum) * 100).toFixed(1)}%`
                : "—";
          subWrap.appendChild(
            el("div", { className: "mon-ctx-child-row" }, [
              el("span", {
                className: "mon-ctx-child-name",
                text: contextChildDisplayName(ch.label, isZh),
                title: ch.label
              }),
              el("span", { className: "mon-ctx-tok", text: fmtCompactTokens(ch.tokens) }),
              el("span", {
                className: "mon-ctx-pct",
                text: displayChildPct
              })
            ])
          );
        }
        listEl.appendChild(subWrap);
      }
    });
    card.appendChild(listEl);

    const stepCache = cw.cacheReadTokens ?? 0;
    const stepNew = cw.inputTokens ?? 0;
    const stepTotalIn = stepCache + stepNew;
    if (!cw.compactedPending && stepTotalIn > 0) {
      const cachePct = Math.min(100, Math.max(0, (stepCache / stepTotalIn) * 100));
      const newPct = Math.max(0, 100 - cachePct);
      const cacheSec = el("div", { className: "mon-cache-section" });
      const cacheBar = el("div", { className: "mon-cache-bar" });
      if (cachePct > 0) {
        const cSeg = el("span");
        cSeg.style.width = `${cachePct.toFixed(2)}%`;
        cSeg.style.background = "#2563eb";
        cSeg.style.height = "100%";
        cacheBar.appendChild(cSeg);
      }
      if (newPct > 0) {
        const nSeg = el("span");
        nSeg.style.width = `${newPct.toFixed(2)}%`;
        nSeg.style.background = "#d97706";
        nSeg.style.height = "100%";
        cacheBar.appendChild(nSeg);
      }
      cacheSec.appendChild(cacheBar);

      const mkCacheLegend = (dotColor: string, label: string, tok: number, pctVal: number) => {
        const r = el("div", { className: "mon-cache-row" });
        const dot = el("span", { className: "mon-cache-dot" });
        dot.style.background = dotColor;
        r.append(
          dot,
          el("span", { className: "mon-ctx-name", text: label }),
          el("span", { className: "mon-ctx-tok", text: fmtCompactTokens(tok) }),
          el("span", { className: "mon-ctx-pct", text: `${pctVal.toFixed(1)}%` })
        );
        return r;
      };
      cacheSec.append(
        mkCacheLegend("#2563eb", isZh ? "缓存复用上下文" : "Cached context", stepCache, cachePct),
        mkCacheLegend("#d97706", isZh ? "本步新增输入" : "New input", stepNew, newPct)
      );
      card.appendChild(cacheSec);
    }
  }

  // Orchestrator multi-model context lanes
  if (c.modelContexts.length > 1 || (c.hasOrchestrator && c.modelContexts.length > 0)) {
    card.appendChild(el("div", { className: "mon-divider" }));
    card.appendChild(
      el("div", {
        className: "mon-section-title",
        text: c.hasOrchestrator
          ? isZh
            ? "Orchestrator 上下文"
            : "Orchestrator context"
          : isZh
            ? "多模型上下文"
            : "Model contexts"
      })
    );
    const lanesWrap = el("div", { className: "mon-lanes" });
    for (const lane of c.modelContexts) {
      const laneEl = el("div", { className: "mon-lane", title: lane.fullName });
      const top = el("div", { className: "mon-lane-top" });
      const left = el("div", { className: "mon-lane-left" });
      left.appendChild(el("span", { className: `mon-lane-dot${lane.isCurrent ? " active" : ""}` }));
      if (lane.role) {
        left.appendChild(
          el("span", {
            className: "mon-lane-tag",
            text: lane.role === "execution" ? (isZh ? "执行" : "Exec") : isZh ? "规划" : "Plan"
          })
        );
      }
      left.appendChild(
        el("span", {
          className: `mon-lane-name${lane.isCurrent ? " active" : ""}`,
          text: lane.shortName
        })
      );
      if (lane.isCurrent) {
        left.appendChild(el("span", { className: "mon-lane-tag current", text: isZh ? "当前" : "Active" }));
      }
      if (lane.compactions > 0) {
        left.appendChild(
          el("span", {
            className: "mon-lane-compact",
            text: String(lane.compactions),
            title: isZh ? `已压缩 ${lane.compactions} 次` : `Compacted ${lane.compactions}x`
          })
        );
      }
      top.append(
        left,
        el("span", {
          className: "mon-lane-pct",
          text: lane.usedPercent != null ? `${lane.usedPercent.toFixed(1)}%` : "—"
        })
      );
      laneEl.appendChild(top);

      const bottom = el("div", { className: "mon-lane-bottom" });
      const track = el("div", { className: "mon-lane-track" });
      const pct = Math.min(100, Math.max(0, lane.usedPercent ?? 0));
      const fillTone =
        pct >= 95 ? " danger" : pct >= 80 ? " warn" : !lane.isCurrent ? " muted" : "";
      const fill = el("div", { className: `mon-lane-fill${fillTone}` });
      fill.style.width = `${pct}%`;
      track.appendChild(fill);
      bottom.append(
        track,
        el("span", {
          className: "mon-lane-cap",
          text: lane.maxTokens
            ? `${fmtCompactTokens(lane.usedTokens)} / ${fmtCompactTokens(lane.maxTokens)}`
            : fmtCompactTokens(lane.usedTokens)
        })
      );
      laneEl.appendChild(bottom);
      lanesWrap.appendChild(laneEl);
    }
    card.appendChild(lanesWrap);
  }

  // Subagents context list
  if (c.subagents.length > 0) {
    card.appendChild(el("div", { className: "mon-divider" }));
    const subHdr = el("div", { className: "mon-section-title" }, [
      createBotSvg() as unknown as HTMLElement,
      el("span", { text: isZh ? "子智能体上下文" : "Subagent Contexts" }),
      el("span", { className: "mon-badge-pill", text: String(c.subagents.length) })
    ]);
    card.appendChild(subHdr);

    const subList = el("div", { className: "mon-sub-list" });
    for (const sub of c.subagents) {
      const btn = el("button", {
        className: "mon-sub-btn",
        title: isZh ? `点击查看子智能体详细监控 (${sub.modelName || sub.title})` : `Inspect subagent (${sub.title})`
      });
      btn.type = "button";
      btn.addEventListener("click", () =>
        vscodeApi.postMessage({ type: "select-monitor-conversation", conversationId: sub.conversationId })
      );

      const top = el("div", { className: "mon-lane-top" });
      const left = el("div", { className: "mon-lane-left" });
      left.append(
        el("span", { className: "mon-lane-dot active" }),
        el("span", { className: "mon-lane-name active", text: sub.title })
      );
      if (sub.shortModel) {
        left.appendChild(el("span", { className: "mon-lane-tag", text: sub.shortModel }));
      }
      if (sub.compactions > 0) {
        left.appendChild(el("span", { className: "mon-lane-compact", text: String(sub.compactions) }));
      }
      top.append(
        left,
        el("span", {
          className: "mon-lane-pct",
          text: sub.usedPercent != null ? `${sub.usedPercent.toFixed(1)}%` : "—"
        })
      );

      const barRow = el("div", { className: "mon-lane-bottom" });
      const track = el("div", { className: "mon-lane-track" });
      const pct = Math.min(100, Math.max(0, sub.usedPercent ?? 0));
      const fill = el("div", {
        className: `mon-lane-fill${pct >= 95 ? " danger" : pct >= 80 ? " warn" : ""}`
      });
      fill.style.width = `${pct}%`;
      track.appendChild(fill);
      barRow.append(
        track,
        el("span", {
          className: "mon-lane-cap",
          text: sub.maxTokens
            ? `${fmtCompactTokens(sub.usedTokens)} / ${fmtCompactTokens(sub.maxTokens)}`
            : fmtCompactTokens(sub.usedTokens)
        })
      );

      const metaParts = [
        sub.totalTokens > 0 ? `${isZh ? "总" : "Total"} ${fmtCompactTokens(sub.totalTokens)}` : "",
        sub.cacheHitPercent != null ? `${isZh ? "缓存" : "Cache"} ${sub.cacheHitPercent}%` : "",
        sub.tps != null ? `${sub.tps} tok/s` : "",
        sub.costUsd && sub.costUsd > 0 ? fmtMoney(sub.costUsd, s.currency, s.fxRates) : ""
      ].filter(Boolean);

      btn.append(top, barRow);
      if (metaParts.length > 0) {
        btn.appendChild(el("div", { className: "mon-sub-meta", text: metaParts.join(" · ") }));
      }
      subList.appendChild(btn);
    }
    card.appendChild(subList);
  }

  return card;
}

function renderThroughputSparkline(c: ConversationMetricsSnapshot, isZh: boolean): HTMLElement | null {
  const series = c.speedSeries;
  if (!series || series.length < 2) return null;

  const avgTps = c.avgTps;
  const cwW = 244;
  const cwH = 52;
  const padX = 5;
  const padTop = 7;
  const padBot = 5;

  const vals = series.map((pt) => pt.tps);
  const maxVal = Math.max(...vals, avgTps ?? 0, 1) * 1.08;
  const minVal = Math.max(0, Math.min(...vals, avgTps ?? vals[0]) * 0.72);
  const span = Math.max(maxVal - minVal, 1);
  const toY = (v: number) => cwH - padBot - ((v - minVal) / span) * (cwH - padTop - padBot);

  const coords = series.map((pt, i) => ({
    x: padX + (i / Math.max(series.length - 1, 1)) * (cwW - padX * 2),
    y: toY(pt.tps),
    pt
  }));

  let linePath = `M${coords[0].x.toFixed(1)},${coords[0].y.toFixed(1)}`;
  for (let i = 0; i < coords.length - 1; i++) {
    const p0 = coords[i];
    const p1 = coords[i + 1];
    const cx = (p0.x + p1.x) / 2;
    linePath += ` C${cx.toFixed(1)},${p0.y.toFixed(1)} ${cx.toFixed(1)},${p1.y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
  }
  const areaPath = `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${cwH - 2} L${coords[0].x.toFixed(1)},${cwH - 2} Z`;

  const card = el("div", { className: "mon-spark-card" });
  const defaultLeft = isZh ? "近期吞吐趋势" : "Recent throughput";
  const defaultRight =
    avgTps != null
      ? isZh
        ? `近 ${series.length} 次 均值 ${avgTps} tok/s`
        : `Last ${series.length} avg ${avgTps} tok/s`
      : isZh
        ? `近 ${series.length} 次`
        : `Last ${series.length}`;

  const headLeft = el("span", { className: "mon-spark-head-left", text: defaultLeft });
  const headRight = el("span", { className: "mon-spark-head-right", text: defaultRight });
  card.appendChild(el("div", { className: "mon-spark-head" }, [headLeft, headRight]));

  const gradId = `ot-spark-${c.conversationId.slice(0, 8)}`;
  const svg = svgEl("svg", {
    viewBox: `0 0 ${cwW} ${cwH}`,
    role: "img",
    "aria-label": isZh ? "近期请求吞吐曲线" : "Recent request throughput",
    style: "width:100%;height:52px;display:block;overflow:visible;cursor:crosshair"
  });

  svg.appendChild(
    svgEl("defs", undefined, [
      svgEl("linearGradient", { id: gradId, x1: 0, y1: 0, x2: 0, y2: 1 }, [
        svgEl("stop", { offset: "0%", "stop-color": "#2563eb", "stop-opacity": "0.24" }),
        svgEl("stop", { offset: "100%", "stop-color": "#2563eb", "stop-opacity": "0" })
      ])
    ])
  );

  if (avgTps != null) {
    const avgY = toY(avgTps).toFixed(1);
    svg.appendChild(
      svgEl("line", {
        x1: padX,
        y1: avgY,
        x2: cwW - padX,
        y2: avgY,
        stroke: "var(--ui-fg-muted)",
        "stroke-width": 1,
        "stroke-dasharray": "3 3",
        opacity: 0.55
      })
    );
  }

  svg.appendChild(svgEl("path", { d: areaPath, fill: `url(#${gradId})` }));
  svg.appendChild(
    svgEl("path", {
      d: linePath,
      fill: "none",
      stroke: "#2563eb",
      "stroke-width": 1.8,
      "stroke-linecap": "round",
      "stroke-linejoin": "round"
    })
  );

  const last = coords[coords.length - 1];
  const latestGroup = svgEl("g", undefined, [
    svgEl("circle", {
      cx: last.x.toFixed(1),
      cy: last.y.toFixed(1),
      r: 4.5,
      fill: "#2563eb",
      opacity: 0.22
    }),
    svgEl("circle", {
      cx: last.x.toFixed(1),
      cy: last.y.toFixed(1),
      r: 2.5,
      fill: "#2563eb"
    })
  ]);
  svg.appendChild(latestGroup);

  const crosshair = svgEl("line", {
    x1: 0,
    y1: 2,
    x2: 0,
    y2: cwH - 2,
    stroke: "var(--ui-fg)",
    "stroke-width": 1,
    "stroke-dasharray": "2 2",
    opacity: 0.35,
    style: "display:none"
  });
  const hoverDot = svgEl("circle", {
    cx: 0,
    cy: 0,
    r: 3.5,
    fill: "var(--ui-card)",
    stroke: "#2563eb",
    "stroke-width": 2,
    style: "display:none"
  });
  svg.append(crosshair, hoverDot);
  card.appendChild(svg);

  const detailRow = el("div", { className: "mon-spark-detail" });
  const detailLeft = el("div", { className: "mon-spark-detail-left" });
  const detailRight = el("div", { className: "mon-spark-detail-right" });
  detailRow.append(detailLeft, detailRight);
  card.appendChild(detailRow);

  const updateDetailFooter = (pt: SpeedSparkPoint, isHovered: boolean) => {
    detailRow.className = `mon-spark-detail${isHovered ? " active" : ""}`;
    detailLeft.replaceChildren();
    detailRight.replaceChildren();
    if (pt.outputTokens > 0) {
      detailLeft.appendChild(
        el("span", { text: `${isZh ? "输出" : "Out"} ${fmtCompactTokens(pt.outputTokens)}` })
      );
    }
    if (pt.ttftMs != null && pt.ttftMs > 0) {
      detailLeft.appendChild(el("span", { text: `TTFT ${fmtLatencyHuman(pt.ttftMs, isZh)}` }));
    }
    if (pt.retries > 0) {
      detailRight.appendChild(
        el("span", {
          className: "mon-spark-tag warn",
          text: `${isZh ? "重试" : "Retry"} ${pt.retries}`
        })
      );
    }
    if (pt.tpsMode === "stream" || pt.tpsMode === "whole") {
      detailRight.appendChild(
        el("span", {
          className: "mon-spark-tag",
          text:
            pt.tpsMode === "stream"
              ? isZh
                ? "流式"
                : "Stream"
              : isZh
                ? "整包"
                : "Whole"
        })
      );
    }
  };

  updateDetailFooter(last.pt, false);

  svg.addEventListener("mousemove", (ev) => {
    const rect = svg.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : cwW;
    const height = rect.height > 0 ? rect.height : cwH;
    const scale = Math.min(width / cwW, height / cwH);
    const renderedW = cwW * scale;
    const offsetX = (width - renderedW) / 2;
    const relX = renderedW > 0 ? ((ev.clientX - rect.left - offsetX) / renderedW) * cwW : 0;

    let best = coords[0];
    let bestDist = Infinity;
    for (const cPt of coords) {
      const dist = Math.abs(cPt.x - relX);
      if (dist < bestDist) {
        bestDist = dist;
        best = cPt;
      }
    }

    headLeft.className = "mon-spark-head-left active";
    headLeft.textContent = `#${best.pt.idx} ${best.pt.tps} tok/s`;
    let timeStr = "";
    if (best.pt.timestampMs != null) {
      try {
        timeStr = new Date(best.pt.timestampMs).toLocaleTimeString(isZh ? "zh-CN" : "en-US", {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false
        });
      } catch {
        timeStr = "";
      }
    }
    headRight.textContent =
      [best.pt.model, timeStr].filter(Boolean).join(" ") ||
      (isZh ? "单次请求" : "Single request");

    latestGroup.setAttribute("style", "display:none");
    crosshair.setAttribute("x1", best.x.toFixed(1));
    crosshair.setAttribute("x2", best.x.toFixed(1));
    crosshair.setAttribute("style", "display:block");
    hoverDot.setAttribute("cx", best.x.toFixed(1));
    hoverDot.setAttribute("cy", best.y.toFixed(1));
    hoverDot.setAttribute("style", "display:block");
    updateDetailFooter(best.pt, true);
  });

  svg.addEventListener("mouseleave", () => {
    headLeft.className = "mon-spark-head-left";
    headLeft.textContent = defaultLeft;
    headRight.textContent = defaultRight;
    latestGroup.removeAttribute("style");
    crosshair.setAttribute("style", "display:none");
    hoverDot.setAttribute("style", "display:none");
    updateDetailFooter(last.pt, false);
  });

  return card;
}

function renderSessionStatsCard(
  c: ConversationMetricsSnapshot,
  s: SidebarViewState,
  isZh: boolean
): HTMLElement {
  const card = el("div", { className: "mon-card" });
  card.appendChild(
    el("div", { className: "mon-header" }, [
      el("span", { className: "mon-header-left", text: isZh ? "会话统计" : "Session Stats" })
    ])
  );

  const savingsTip =
    c.estimatedCacheSavingsUsd > 0
      ? `${isZh ? "缓存预估节省" : "Est. cache savings"}: ${fmtMoney(c.estimatedCacheSavingsUsd, s.currency, s.fxRates)}`
      : undefined;

  card.append(
    mkMonStatRow(isZh ? "轮次 / 步数" : "Turns / Steps", `${c.turnCount} / ${c.stepCount}`),
    mkMonStatRow(isZh ? "累计 Token" : "Total Tokens", fmtCompactTokens(c.totalTokens)),
    mkMonStatRow(
      isZh ? "API 参考费用" : "API Est. Cost",
      fmtMoney(c.estimatedCostUsd, s.currency, s.fxRates),
      { title: savingsTip }
    ),
    mkMonStatRow(isZh ? "平均速度" : "Avg Speed", c.avgTps != null ? `${c.avgTps} tok/s` : "—"),
    mkMonStatRow(isZh ? "峰值速度" : "Peak Speed", c.peakTps != null ? `${c.peakTps} tok/s` : "—", {
      title: isZh ? "峰值为单次持续流式请求的最高平均速度" : "Highest sustained single-request TPS"
    }),
    mkMonStatRow(isZh ? "最近速度" : "Latest Speed", c.latestTps != null ? `${c.latestTps} tok/s` : "—")
  );

  const sparkCard = renderThroughputSparkline(c, isZh);
  if (sparkCard) {
    card.appendChild(sparkCard);
  }

  card.appendChild(
    mkMonStatRow(
      isZh ? "缓存命中" : "Cache Hit",
      c.avgCacheHitPercent != null ? `${c.avgCacheHitPercent}%` : "—",
      { title: savingsTip }
    )
  );

  // Collapsible "更多统计"
  const moreBtn = el("button", { className: "mon-collapse-btn" });
  moreBtn.type = "button";
  moreBtn.setAttribute("aria-expanded", String(moreStatsExpanded));
  moreBtn.appendChild(
    el("span", { className: "mon-collapse-left" }, [
      el("span", { text: isZh ? "更多统计" : "More statistics" }),
      createChevronSvg("mon-chevron") as unknown as HTMLElement
    ])
  );
  moreBtn.addEventListener("click", () => {
    moreStatsExpanded = !moreStatsExpanded;
    render();
  });
  card.appendChild(moreBtn);

  if (moreStatsExpanded) {
    const thinkVal =
      c.totalOutputTokens > 0 && c.totalThinkingTokens > 0
        ? `${fmtCompactTokens(c.totalThinkingTokens)} (${Math.min(100, Math.round((c.totalThinkingTokens / c.totalOutputTokens) * 100))}%)`
        : fmtCompactTokens(c.totalThinkingTokens);
    card.append(
      mkMonStatRow(isZh ? "输入" : "Input", fmtCompactTokens(c.totalInputTokens)),
      mkMonStatRow(isZh ? "缓存读取" : "Cache Read", fmtCompactTokens(c.totalCacheReadTokens)),
      mkMonStatRow(isZh ? "输出" : "Output", fmtCompactTokens(c.totalOutputTokens)),
      mkMonStatRow(isZh ? "思考 Token" : "Thinking Tokens", thinkVal, {
        indent: true,
        title: isZh
          ? "思考 Token 已计入上方输出总量，不会重复累加"
          : "Thinking tokens are already included in Output above"
      }),
      mkMonStatRow(isZh ? "请求次数" : "Requests", String(c.generations.length)),
      mkMonStatRow(isZh ? "错误次数" : "Errors", String(c.errorCount))
    );
    if (c.retryCount > 0) {
      card.appendChild(mkMonStatRow(isZh ? "自动重试" : "Auto Retries", String(c.retryCount)));
    }
    card.appendChild(mkMonStatRow(isZh ? "工具调用" : "Tool Calls", String(c.toolCount)));

    if (c.modelBreakdown.length > 1) {
      const mbBtn = el("button", { className: "mon-collapse-btn" });
      mbBtn.type = "button";
      mbBtn.setAttribute("aria-expanded", String(modelsBreakdownExpanded));
      mbBtn.append(
        el("span", { className: "mon-collapse-left" }, [
          createChevronSvg("mon-chevron") as unknown as HTMLElement,
          el("span", { text: isZh ? "按模型分布" : "By model" })
        ]),
        el("span", { className: "mon-ctx-tok", text: String(c.modelBreakdown.length) })
      );
      mbBtn.addEventListener("click", () => {
        modelsBreakdownExpanded = !modelsBreakdownExpanded;
        render();
      });
      card.appendChild(mbBtn);

      if (modelsBreakdownExpanded) {
        for (const mb of c.modelBreakdown) {
          const tip = [
            mb.modelName,
            `${mb.requestCount} ${isZh ? "次请求" : "reqs"}`,
            `${fmtCompactTokens(mb.totalTokens)} Token`,
            mb.avgTps != null ? `${mb.avgTps} tok/s` : "",
            mb.costUsd != null ? fmtMoney(mb.costUsd, s.currency, s.fxRates) : ""
          ]
            .filter(Boolean)
            .join(" | ");
          card.appendChild(
            el("div", { className: "mon-model-row", title: tip }, [
              el("span", { className: "mon-ctx-name", text: mb.shortName }),
              el("span", {
                className: "mon-stat-v",
                text:
                  mb.costUsd != null
                    ? fmtMoney(mb.costUsd, s.currency, s.fxRates)
                    : fmtCompactTokens(mb.totalTokens)
              })
            ])
          );
        }
      }
    }
  }

  // Timing breakdown
  card.appendChild(el("div", { className: "mon-divider" }));
  const ttftTip = c.ttftStats
    ? [
        c.ttftStats.lastMs != null ? `${isZh ? "最近" : "Last"} ${fmtLatencyHuman(c.ttftStats.lastMs, isZh)}` : "",
        c.ttftStats.p50Ms != null ? `P50 ${fmtLatencyHuman(c.ttftStats.p50Ms, isZh)}` : "",
        c.ttftStats.p90Ms != null ? `P90 ${fmtLatencyHuman(c.ttftStats.p90Ms, isZh)}` : "",
        c.ttftStats.avgMs != null ? `${isZh ? "均值" : "Avg"} ${fmtLatencyHuman(c.ttftStats.avgMs, isZh)}` : ""
      ]
        .filter(Boolean)
        .join(" | ")
    : undefined;
  card.append(
    mkMonStatRow(isZh ? "模型用时" : "Model Time", fmtDurationHuman(c.modelTimeMs, isZh)),
    mkMonStatRow(isZh ? "工具用时" : "Tool Time", fmtDurationHuman(c.toolTimeMs, isZh)),
    mkMonStatRow(
      isZh ? "首 Token 延迟" : "First Token Latency",
      fmtLatencyHuman(c.avgTtftMs, isZh),
      { title: ttftTip || undefined }
    )
  );

  // Subagent aggregate totals
  const subTot = c.subagentTotals;
  if (subTot && subTot.count > 0) {
    card.appendChild(el("div", { className: "mon-divider" }));
    card.appendChild(
      el("div", { className: "mon-section-title" }, [
        createBotSvg() as unknown as HTMLElement,
        el("span", { text: isZh ? "子智能体汇总" : "Subagents" }),
        el("span", { className: "mon-badge-pill", text: String(subTot.count) })
      ])
    );
    card.append(
      mkMonStatRow(isZh ? "子智能体 Token" : "Subagent Tokens", fmtCompactTokens(subTot.totalTokens)),
      mkMonStatRow(
        isZh ? "含子智能体总计" : "Combined Total",
        fmtCompactTokens(c.totalTokens + subTot.totalTokens)
      ),
      mkMonStatRow(
        isZh ? "请求 / 工具调用" : "Requests / Tools",
        `${subTot.requestCount} / ${subTot.toolCount}`
      )
    );
    if (subTot.cacheHitPercent != null) {
      card.appendChild(
        mkMonStatRow(isZh ? "子智能体缓存命中" : "Subagent Cache Hit", `${subTot.cacheHitPercent}%`)
      );
    }
    if (subTot.costUsd != null) {
      card.append(
        mkMonStatRow(
          isZh ? "子智能体参考费用" : "Subagent Est. Cost",
          fmtMoney(subTot.costUsd, s.currency, s.fxRates)
        ),
        mkMonStatRow(
          isZh ? "含子智能体总费用" : "Combined Est. Cost",
          fmtMoney(c.estimatedCostUsd + subTot.costUsd, s.currency, s.fxRates)
        )
      );
    }
  }

  return card;
}

function renderLiveSessionView(container: HTMLElement, s: SidebarViewState, isZh: boolean): void {
  const toolbar = el("div", { className: "mon-toolbar" });
  const convSelect = el("select", { className: "mon-conv-select ui-select" });
  const autoOpt = el("option", {
    text: isZh ? "⚡ 自动跟踪当前 IDE 活跃会话" : "⚡ Auto (Active IDE Session)"
  });
  autoOpt.value = "";
  convSelect.appendChild(autoOpt);
  const ideSessions = s.recentSessions.filter((sess) => sess.source === "ide");
  for (const sess of ideSessions.slice(0, 20)) {
    const opt = el("option", {
      text: `[IDE] ${sess.title}`
    });
    opt.value = sess.conversationId;
    if (s.inspectedConversationId === sess.conversationId) {
      opt.selected = true;
    }
    convSelect.appendChild(opt);
  }
  if (
    s.inspectedConversationId &&
    s.activeConversation &&
    !ideSessions.slice(0, 20).some((r) => r.conversationId === s.inspectedConversationId)
  ) {
    const subOpt = el("option", {
      text: `🤖 ${s.activeConversation.title}`
    });
    subOpt.value = s.activeConversation.conversationId;
    subOpt.selected = true;
    convSelect.appendChild(subOpt);
  }
  convSelect.addEventListener("change", () =>
    vscodeApi.postMessage({
      type: "select-monitor-conversation",
      conversationId: convSelect.value || null
    })
  );

  toolbar.append(convSelect);
  container.appendChild(toolbar);

  const cb = s.composerBridge;
  if (cb && cb.enabled) {
    const cdpStrip = el("div", { className: "mon-cdp-strip" });
    const left = el("span", { className: "mon-cdp-left" });
    left.appendChild(el("span", { className: `mon-cdp-dot ${cb.connected ? "ok" : "idle"}` }));
    left.appendChild(
      el("span", {
        text: cb.connected
          ? isZh
            ? `输入框内嵌监控已挂载 · 端口 ${cb.debugPort ?? "-"} (${cb.attachedTargets})`
            : `Composer overlay active · Port ${cb.debugPort ?? "-"} (${cb.attachedTargets})`
          : isZh
            ? "输入框监控待激活（需带调试端口启动，状态栏与侧边栏已正常监控）"
            : "Composer overlay idle (status bar & sidebar active)"
      })
    );
    cdpStrip.appendChild(left);

    if (cb.connected) {
      const reconnBtn = el("button", {
        className: "btn btn-sm",
        text: "↻",
        title: isZh ? "重新连接输入框监控" : "Reconnect composer overlay"
      });
      reconnBtn.addEventListener("click", () =>
        vscodeApi.postMessage({ type: "reconnect-composer-overlay" })
      );
      cdpStrip.appendChild(reconnBtn);
    } else {
      const copyParamBtn = el("button", {
        className: "btn btn-sm",
        text: isZh ? "复制参数" : "Copy Flag"
      });
      copyParamBtn.title = isZh
        ? "复制 --remote-debugging-port=0 添加到 Antigravity IDE 快捷方式“目标”末尾"
        : "Copy --remote-debugging-port=0 for IDE shortcut Target";
      copyParamBtn.addEventListener("click", () =>
        vscodeApi.postMessage({ type: "copy-debug-port-flag" })
      );
      cdpStrip.appendChild(copyParamBtn);
    }
    container.appendChild(cdpStrip);
  }

  const c = s.activeConversation;
  if (!c) {
    container.appendChild(
      el("div", {
        className: "card muted",
        text: isZh
          ? "暂无活跃会话记录。发送任意消息后将实时展示上下文与多维度性能指标。"
          : "No active conversation metrics yet."
      })
    );
    return;
  }

  const metaParts = [c.title, c.workspaceName || "", c.modelName || ""].filter(Boolean);
  container.appendChild(
    el("div", {
      className: "mon-conv-meta",
      text: metaParts.join(" · "),
      title: metaParts.join(" · ")
    })
  );

  const monGrid = el("div", { className: "mon-grid" }, [
    renderContextWindowCard(c, s, isZh),
    renderSessionStatsCard(c, s, isZh)
  ]);
  container.appendChild(monGrid);
}

function renderTelemetryTab(container: HTMLElement, s: SidebarViewState, isZh: boolean): void {
  renderDashboardView(container, {
    embedded: true,
    locale: s.locale,
    summary: inlineDashboardSummary,
    progress: inlineDashboardProgress,
    state: inlineDashboardState,
    onRerender: () => {
      if (inlineDashboardState.activeTab === "session") {
        vscodeApi.postMessage({ type: "refresh-telemetry" });
      }
      render();
    },
    onRefresh: () => {
      if (inlineDashboardState.activeTab === "session") {
        vscodeApi.postMessage({ type: "refresh-telemetry" });
      } else {
        requestInlineDashboard();
      }
      render();
    },
    onSetFilter: (filter) => {
      requestInlineDashboard(filter);
      render();
    },
    onForkSession: (conversationId) =>
      vscodeApi.postMessage({ type: "fork-session", conversationId }),
    onExportSession: (conversationId) =>
      vscodeApi.postMessage({ type: "export-session", conversationId }),
    onRefreshQuotas: () => {
      if (s.refreshingAllQuotas || pendingRefreshAll) return;
      pendingRefreshAll = true;
      justRefreshedAllUntil = 0;
      render();
      vscodeApi.postMessage({ type: "refresh-all-quotas" });
    },
    refreshingQuotas: Boolean(s.refreshingAllQuotas || pendingRefreshAll),
    refreshProgress: s.refreshProgress ?? null,
    onCopyText: (text) => vscodeApi.postMessage({ type: "copy-text", text }),
    onOpenStandalone: () => vscodeApi.postMessage({ type: "open-dashboard" }),
    renderLiveSession: (sessionHost) => renderLiveSessionView(sessionHost, s, isZh)
  });
}

function openSessionDetail(conversationId: string): void {
  selectedSessionId = conversationId;
  selectedSessionDetail = null;
  selectedSessionLoading = true;
  selectedSessionError = null;
  render();
  vscodeApi.postMessage({ type: "load-session-detail", conversationId });
}

function appendFormattedProse(container: HTMLElement, rawProse: string): void {
  const lines = rawProse.replace(/\r\n/g, "\n").split("\n");
  let paraBuf: string[] = [];
  const flushPara = () => {
    const joined = paraBuf.join("\n").trim();
    paraBuf = [];
    if (joined) {
      container.appendChild(el("p", { className: "chat-md-p", text: joined }));
    }
  };

  for (const line of lines) {
    const headingMatch = line.match(/^\s*(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      flushPara();
      container.appendChild(el("div", { className: "chat-md-h", text: headingMatch[2].trim() }));
      continue;
    }
    if (/^\s*---+\s*$/.test(line)) {
      flushPara();
      container.appendChild(el("div", { className: "chat-md-hr" }));
      continue;
    }
    const listMatch = line.match(/^\s*(?:[-*+]|(\d+\.))\s+(.+)$/);
    if (listMatch) {
      flushPara();
      const bulletPrefix = listMatch[1] ? `${listMatch[1]} ` : "• ";
      container.appendChild(
        el("div", { className: "chat-md-li", text: `${bulletPrefix}${listMatch[2]}` })
      );
      continue;
    }
    if (!line.trim()) {
      flushPara();
      continue;
    }
    paraBuf.push(line);
  }
  flushPara();
}

function renderFormattedMessageBody(text: string): HTMLElement {
  const body = el("div", { className: "chat-msg-body" });
  const normalized = (text || "").replace(/\r\n/g, "\n");
  const fenceRe = /```([^\n`]*)\n([\s\S]*?)```/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRe.exec(normalized)) !== null) {
    if (match.index > lastIdx) {
      appendFormattedProse(body, normalized.slice(lastIdx, match.index));
    }
    const lang = (match[1] || "").trim();
    const codeText = (match[2] || "").replace(/\n$/, "");
    const codeWrap = el("div", { className: "chat-code-wrap" });
    if (lang) {
      codeWrap.appendChild(el("div", { className: "chat-code-lang", text: lang }));
    }
    const pre = el("pre", { className: "chat-code" });
    pre.appendChild(el("code", { text: codeText }));
    codeWrap.appendChild(pre);
    body.appendChild(codeWrap);
    lastIdx = fenceRe.lastIndex;
  }

  if (lastIdx < normalized.length) {
    appendFormattedProse(body, normalized.slice(lastIdx));
  }
  return body;
}

function renderSessionDetailPane(container: HTMLElement, isZh: boolean): void {
  const headBar = el("div", { className: "session-detail-head" });
  const backBtn = el("button", {
    className: "btn",
    text: isZh ? "← 返回列表" : "← Back"
  });
  backBtn.addEventListener("click", () => {
    selectedSessionId = null;
    selectedSessionDetail = null;
    selectedSessionLoading = false;
    selectedSessionError = null;
    render();
  });
  headBar.appendChild(backBtn);

  const detail = selectedSessionDetail;
  if (detail) {
    const rightActs = el("div", { className: "btn-row" });
    rightActs.style.marginBottom = "0";

    const fBtn = el("button", {
      className: "btn btn-sm",
      text: "Fork",
      title: detail.canFork
        ? isZh
          ? "从最新已完成轮次创建分支会话"
          : "Fork from latest completed turn"
        : detail.source !== "ide"
          ? isZh
            ? "Antigravity 2.0 会话暂不支持从 IDE 内分支"
            : "2.0 Hub sessions cannot be forked from IDE"
          : isZh
            ? "当前会话尚无已完成轮次或正在运行中，暂不可分支"
            : "Session has no completed turn or is running"
    });
    fBtn.disabled = !detail.canFork;
    fBtn.addEventListener("click", () =>
      vscodeApi.postMessage({ type: "fork-session", conversationId: detail.conversationId })
    );

    const mBtn = el("button", {
      className: "btn btn-sm",
      text: isZh ? "导出 MD" : "Export MD"
    });
    mBtn.addEventListener("click", () =>
      vscodeApi.postMessage({ type: "export-session", conversationId: detail.conversationId })
    );

    const dBtn = el("button", {
      className: "btn btn-sm danger",
      text: isZh ? "删除" : "Delete",
      title: detail.canDelete
        ? isZh
          ? "永久删除此 IDE 会话"
          : "Delete this IDE session"
        : isZh
          ? "为保护 Antigravity 2.0 数据，仅支持删除 IDE 会话"
          : "Only IDE sessions can be deleted"
    });
    dBtn.disabled = !detail.canDelete;
    dBtn.addEventListener("click", () =>
      vscodeApi.postMessage({
        type: "delete-session",
        conversationId: detail.conversationId,
        title: detail.title
      })
    );

    rightActs.append(fBtn, mBtn, dBtn);
    headBar.appendChild(rightActs);
  }
  container.appendChild(headBar);

  if (selectedSessionLoading) {
    container.appendChild(
      el("div", {
        className: "card muted",
        text: isZh ? "正在读取会话内容…" : "Loading conversation content..."
      })
    );
    return;
  }

  if (selectedSessionError) {
    const errCard = el("div", { className: "card" });
    errCard.appendChild(
      el("div", {
        className: "meta",
        text: isZh ? `读取失败：${selectedSessionError}` : `Failed to load: ${selectedSessionError}`
      })
    );
    const retryBtn = el("button", {
      className: "btn btn-sm",
      text: isZh ? "重试" : "Retry"
    });
    retryBtn.style.marginTop = "6px";
    retryBtn.addEventListener("click", () => {
      if (selectedSessionId) openSessionDetail(selectedSessionId);
    });
    errCard.appendChild(retryBtn);
    container.appendChild(errCard);
    return;
  }

  if (!detail) {
    return;
  }

  const metaCard = el("div", { className: "card session-detail-meta" });
  metaCard.appendChild(el("div", { className: "email", text: detail.title }));
  const cacheStr =
    detail.avgCacheHitPercent !== null ? `${detail.avgCacheHitPercent.toFixed(1)}%` : "—";
  metaCard.appendChild(
    el("div", {
      className: "meta",
      text: `[${detail.source === "ide" ? "IDE" : "2.0"}] ${detail.workspaceName || "-"} · ${detail.modelName || "-"} · ${detail.turns.length || detail.turnCount} ${isZh ? "轮" : "turns"} · ${detail.stepCount} ${isZh ? "步" : "steps"}`
    })
  );
  metaCard.appendChild(
    el("div", {
      className: "meta",
      text: isZh
        ? `输入 ${fmtCompactTokens(detail.totalInputTokens)} · 缓存 ${cacheStr} · 输出 ${fmtCompactTokens(detail.totalOutputTokens)} · $${detail.estimatedCostUsd.toFixed(2)}`
        : `In ${fmtCompactTokens(detail.totalInputTokens)} · Cache ${cacheStr} · Out ${fmtCompactTokens(detail.totalOutputTokens)} · $${detail.estimatedCostUsd.toFixed(2)}`
    })
  );

  const toggleRow = el("div", { className: "session-proc-toggle" });
  const procSwitch = createToggleSwitch(
    sessionDetailShowProcess,
    (checked) => {
      sessionDetailShowProcess = checked;
      render();
    },
    isZh ? "默认展开思考与工具细节" : "Expand thinking & tool calls"
  );
  toggleRow.append(
    el("span", { text: isZh ? "默认展开思考与工具细节" : "Expand thinking & tool calls" }),
    procSwitch.root
  );
  metaCard.appendChild(toggleRow);
  container.appendChild(metaCard);

  if (detail.turns.length === 0) {
    container.appendChild(
      el("div", {
        className: "card muted",
        text: isZh
          ? "该会话暂无可显示的对话正文（可能是新建空白会话或本地无文本记录）。"
          : "No conversation messages available for this session."
      })
    );
    return;
  }

  const stream = el("div", { className: "chat-stream" });
  for (const turn of detail.turns) {
    stream.appendChild(
      el("div", {
        className: "chat-turn-sep",
        text: isZh ? `第 ${turn.turnIndex} 轮` : `Turn ${turn.turnIndex}`
      })
    );

    if (turn.userText) {
      const userBubble = el("div", { className: "chat-msg user" });
      userBubble.appendChild(
        el("div", { className: "chat-msg-role", text: isZh ? "👤 用户" : "👤 User" })
      );
      userBubble.appendChild(renderFormattedMessageBody(turn.userText));
      stream.appendChild(userBubble);
    }

    if (
      turn.assistantText ||
      turn.thinkingBlocks.length > 0 ||
      turn.toolEvents.length > 0
    ) {
      const asstBubble = el("div", { className: "chat-msg assistant" });
      asstBubble.appendChild(
        el("div", { className: "chat-msg-role", text: isZh ? "🤖 助手" : "🤖 Assistant" })
      );
      if (turn.assistantText) {
        asstBubble.appendChild(renderFormattedMessageBody(turn.assistantText));
      }

      if (turn.thinkingBlocks.length > 0 || turn.toolEvents.length > 0) {
        const details = el("details", { className: "chat-details" });
        details.open = sessionDetailShowProcess;
        const parts: string[] = [];
        if (turn.thinkingBlocks.length > 0) {
          parts.push(
            isZh ? `思考 ${turn.thinkingBlocks.length} 段` : `${turn.thinkingBlocks.length} thinking`
          );
        }
        if (turn.toolEvents.length > 0) {
          parts.push(
            isZh ? `操作 ${turn.toolEvents.length} 项` : `${turn.toolEvents.length} actions`
          );
        }
        details.appendChild(
          el("summary", {
            className: "chat-details-sum",
            text: `⚙ ${parts.join(" · ")}`
          })
        );
        for (const tb of turn.thinkingBlocks) {
          details.appendChild(el("div", { className: "chat-thinking-box", text: tb }));
        }
        for (const ev of turn.toolEvents) {
          const toolRow = el("div", { className: "chat-tool-row" }, [
            el("span", { className: "chat-tool-name", text: ev.name })
          ]);
          if (ev.detail) {
            toolRow.appendChild(
              el("span", { className: "chat-tool-detail", text: ev.detail, title: ev.detail })
            );
          }
          details.appendChild(toolRow);
        }
        asstBubble.appendChild(details);
      }

      stream.appendChild(asstBubble);
    }
  }
  container.appendChild(stream);
}

function renderSessionsTab(container: HTMLElement, s: SidebarViewState, isZh: boolean): void {
  if (selectedSessionId !== null) {
    renderSessionDetailPane(container, isZh);
    return;
  }

  const hasWorkspace = s.currentWorkspacePaths.length > 0;
  let effectiveScope: SessionScopeKey = sessionScope ?? (hasWorkspace ? "workspace" : "ide");
  if (!hasWorkspace && effectiveScope === "workspace") {
    effectiveScope = "ide";
  }

  const workspaceSessions = hasWorkspace
    ? s.recentSessions.filter((sess) => isClientSessionInWorkspaces(sess, s.currentWorkspacePaths))
    : [];
  const ideSessions = s.recentSessions.filter((sess) => sess.source === "ide");
  const allSessions = s.recentSessions;

  const sessionsToolbar = el("div", { className: "sessions-toolbar" });
  const scopeBar = el("div", { className: "filter-bar" });
  const scopeDefs: Array<[SessionScopeKey, string, number]> = [];
  if (hasWorkspace) {
    scopeDefs.push([
      "workspace",
      isZh ? "当前项目" : "Project",
      workspaceSessions.length
    ]);
  }
  scopeDefs.push(["ide", isZh ? "仅 IDE" : "IDE Only", ideSessions.length]);
  if (s.dashboardIncludeHubData || allSessions.length > ideSessions.length) {
    scopeDefs.push(["all", isZh ? "全量" : "All", allSessions.length]);
  }

  for (const [key, label, cnt] of scopeDefs) {
    const pillBtn = el("button", {
      className: `filter-pill${effectiveScope === key ? " active" : ""}`
    });
    pillBtn.append(
      el("span", { text: label }),
      el("span", { className: "filter-count", text: String(cnt) })
    );
    pillBtn.addEventListener("click", () => {
      sessionScope = key;
      sessionSearchResults = null;
      if (searchSessionQuery.trim()) {
        vscodeApi.postMessage({
          type: "search-sessions",
          query: searchSessionQuery,
          scope: key
        });
      } else {
        render();
      }
    });
    scopeBar.appendChild(pillBtn);
  }

  const topBtns = el("div", { className: "btn-row" });
  topBtns.style.marginBottom = "0";
  const active = s.activeConversation;
  const activeCanFork = Boolean(active && active.source === "ide" && active.stepCount >= 2);
  const activeForkTitle = !active
    ? isZh
      ? "当前无活跃会话"
      : "No active session"
    : active.source !== "ide"
      ? isZh
        ? "Antigravity 2.0 桌面端会话不支持从 IDE 内分支"
        : "2.0 Hub sessions cannot be forked from IDE"
      : active.stepCount < 2
        ? isZh
          ? "当前会话尚无已完成回复轮次（需先有一轮完整问答），暂不可分支"
          : "Current session has no completed reply turn yet"
        : isZh
          ? "从当前会话最新已完成轮次创建分支"
          : "Fork from latest completed turn";

  const forkBtn = el("button", {
    className: "btn primary",
    text: isZh ? "分支当前会话 (Fork)" : "Fork Active",
    title: activeForkTitle
  });
  forkBtn.disabled = !activeCanFork;
  forkBtn.addEventListener("click", () => {
    if (active && activeCanFork) {
      vscodeApi.postMessage({ type: "fork-session", conversationId: active.conversationId });
    }
  });

  const viewActiveBtn = el("button", {
    className: "btn",
    text: isZh ? "查看当前" : "View Active"
  });
  viewActiveBtn.disabled = !active;
  viewActiveBtn.addEventListener("click", () => {
    if (active) {
      openSessionDetail(active.conversationId);
    }
  });

  const exportBtn = el("button", {
    className: "btn",
    text: isZh ? "导出当前 MD" : "Export MD"
  });
  exportBtn.disabled = !active;
  exportBtn.addEventListener("click", () => {
    if (active) {
      vscodeApi.postMessage({ type: "export-session", conversationId: active.conversationId });
    }
  });
  topBtns.append(forkBtn, viewActiveBtn, exportBtn);
  sessionsToolbar.append(scopeBar, topBtns);
  container.appendChild(sessionsToolbar);

  const searchBar = el("div", { className: "toolbar-top" });
  searchBar.style.marginBottom = "8px";
  const searchWrap = el("div", { className: "search-wrap" });
  searchWrap.appendChild(el("span", { className: "search-icon", text: "⌕" }));
  const input = el("input", { className: "search-input" });
  input.id = "session-search-input";
  input.placeholder = isZh ? "全文检索历史会话内容…" : "Full-text search conversations...";
  input.value = searchSessionQuery;
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      searchSessionQuery = input.value;
      vscodeApi.postMessage({
        type: "search-sessions",
        query: searchSessionQuery,
        scope: effectiveScope
      });
    }
  });
  searchWrap.appendChild(input);
  if (searchSessionQuery) {
    const clearBtn = el("button", {
      className: "search-clear",
      text: "×",
      title: isZh ? "清空搜索" : "Clear"
    });
    clearBtn.addEventListener("click", () => {
      searchSessionQuery = "";
      sessionSearchResults = null;
      render();
    });
    searchWrap.appendChild(clearBtn);
  }
  const goBtn = el("button", { className: "btn", text: isZh ? "搜索" : "Search" });
  goBtn.addEventListener("click", () => {
    searchSessionQuery = input.value;
    vscodeApi.postMessage({
      type: "search-sessions",
      query: searchSessionQuery,
      scope: effectiveScope
    });
  });
  searchBar.append(searchWrap, goBtn);
  container.appendChild(searchBar);

  if (sessionSearchResults) {
    container.appendChild(
      el("div", {
        className: "section-label",
        text: `${isZh ? "检索结果" : "Search Results"} (${sessionSearchResults.length})`
      })
    );
    const hitList = el("div", { className: "session-list" });
    for (const hit of sessionSearchResults) {
      const matchedSummary = s.recentSessions.find((x) => x.conversationId === hit.conversationId);
      const canForkHit =
        hit.source === "ide" && (!matchedSummary || matchedSummary.stepCount >= 2);
      const canDeleteHit = hit.source === "ide";

      const row = el("div", {
        className: `session-row${matchedSummary?.isActive ? " current" : ""}`
      });
      const main = el(
        "div",
        {
          className: "session-row-main",
          title: isZh ? "点击查看对话内容" : "Click to view conversation"
        },
        [
          el("div", { className: "session-row-title-line" }, [
            el("span", { className: "session-row-title", text: hit.title }),
            el("span", {
              className: `source-pill ${hit.source}`,
              text: hit.source === "ide" ? "IDE" : "2.0"
            })
          ]),
          el("div", { className: "session-snippet", text: hit.snippet })
        ]
      );
      main.addEventListener("click", () => openSessionDetail(hit.conversationId));

      const act = el("div", { className: "session-row-actions" });
      const vBtn = el("button", {
        className: "btn btn-sm primary-soft",
        text: isZh ? "查看" : "View"
      });
      vBtn.addEventListener("click", () => openSessionDetail(hit.conversationId));

      const fBtn = el("button", {
        className: "btn btn-sm",
        text: "Fork",
        title: canForkHit
          ? isZh
            ? "创建分支会话"
            : "Fork session"
          : isZh
            ? "仅已完成至少一轮的 IDE 会话支持分支"
            : "Requires a completed IDE session"
      });
      fBtn.disabled = !canForkHit;
      fBtn.addEventListener("click", () =>
        vscodeApi.postMessage({ type: "fork-session", conversationId: hit.conversationId })
      );

      const mBtn = el("button", { className: "btn btn-sm", text: isZh ? "导出 MD" : "Export MD" });
      mBtn.addEventListener("click", () =>
        vscodeApi.postMessage({ type: "export-session", conversationId: hit.conversationId })
      );

      const dBtn = el("button", {
        className: "btn btn-sm danger",
        text: isZh ? "删除" : "Delete",
        title: canDeleteHit
          ? isZh
            ? "删除此 IDE 会话"
            : "Delete IDE session"
          : isZh
            ? "为保护 Antigravity 2.0 数据，仅支持删除 IDE 会话"
            : "Only IDE sessions can be deleted"
      });
      dBtn.disabled = !canDeleteHit;
      dBtn.addEventListener("click", () =>
        vscodeApi.postMessage({
          type: "delete-session",
          conversationId: hit.conversationId,
          title: hit.title
        })
      );

      act.append(vBtn, fBtn, mBtn, dBtn);
      row.append(main, act);
      hitList.appendChild(row);
    }
    container.appendChild(hitList);
  }

  const scopedSessions =
    effectiveScope === "workspace"
      ? workspaceSessions
      : effectiveScope === "ide"
        ? ideSessions
        : allSessions;

  const listHeaderText =
    effectiveScope === "workspace" && s.currentWorkspaceName
      ? isZh
        ? `当前项目会话 · ${s.currentWorkspaceName}`
        : `Project Sessions · ${s.currentWorkspaceName}`
      : isZh
        ? "近期会话"
        : "Recent Conversations";
  container.appendChild(el("div", { className: "section-label", text: listHeaderText }));

  if (scopedSessions.length === 0) {
    container.appendChild(
      el("div", {
        className: "card muted",
        text:
          effectiveScope === "workspace"
            ? isZh
              ? "当前打开项目暂无历史会话，可切换「仅 IDE」或「全量」查看其他项目会话。"
              : "No sessions found for current workspace. Switch to 'IDE Only' or 'All'."
            : isZh
              ? "暂无近期会话记录。"
              : "No recent conversations found."
      })
    );
    return;
  }

  const sessList = el("div", { className: "session-list" });
  for (const sess of scopedSessions.slice(0, 25)) {
    const canForkSess = sess.source === "ide" && sess.stepCount >= 2;
    const canDeleteSess = sess.source === "ide";

    const row = el("div", {
      className: `session-row${sess.isActive ? " current" : ""}`
    });
    const titleLine = el("div", { className: "session-row-title-line" }, [
      el("span", { className: "session-row-title", text: sess.title }),
      el("span", {
        className: `source-pill ${sess.source}`,
        text: sess.source === "ide" ? "IDE" : "2.0"
      })
    ]);
    if (sess.isActive) {
      titleLine.appendChild(el("span", { className: "active-badge", text: isZh ? "当前" : "ACTIVE" }));
    }

    const main = el(
      "div",
      {
        className: "session-row-main",
        title: isZh ? "点击查看对话内容" : "Click to view conversation"
      },
      [
        titleLine,
        el("div", {
          className: "session-row-meta",
          text: `${sess.workspaceName || "-"} · ${sess.stepCount} ${isZh ? "步" : "steps"}${sess.requestCount > 0 ? ` · ${sess.requestCount} ${isZh ? "次请求" : "reqs"}` : ""}`
        })
      ]
    );
    main.addEventListener("click", () => openSessionDetail(sess.conversationId));

    const act = el("div", { className: "session-row-actions" });
    const vBtn = el("button", {
      className: "btn btn-sm primary-soft",
      text: isZh ? "查看" : "View"
    });
    vBtn.addEventListener("click", () => openSessionDetail(sess.conversationId));

    const fBtn = el("button", {
      className: "btn btn-sm",
      text: "Fork",
      title: canForkSess
        ? isZh
          ? "从最新已完成轮次创建分支"
          : "Fork session"
        : sess.source !== "ide"
          ? isZh
            ? "Antigravity 2.0 会话不支持从 IDE 内分支"
            : "2.0 Hub sessions cannot be forked"
          : isZh
            ? "该会话暂无已完成对话轮次（0/1 步），无法分支"
            : "Session has no completed turn yet"
    });
    fBtn.disabled = !canForkSess;
    fBtn.addEventListener("click", () =>
      vscodeApi.postMessage({ type: "fork-session", conversationId: sess.conversationId })
    );

    const mBtn = el("button", { className: "btn btn-sm", text: isZh ? "导出 MD" : "Export MD" });
    mBtn.addEventListener("click", () =>
      vscodeApi.postMessage({ type: "export-session", conversationId: sess.conversationId })
    );

    const dBtn = el("button", {
      className: "btn btn-sm danger",
      text: isZh ? "删除" : "Delete",
      title: canDeleteSess
        ? isZh
          ? "删除此 IDE 会话"
          : "Delete IDE session"
        : isZh
          ? "为保护 Antigravity 2.0 数据，仅支持删除 IDE 会话"
          : "Only IDE sessions can be deleted"
    });
    dBtn.disabled = !canDeleteSess;
    dBtn.addEventListener("click", () =>
      vscodeApi.postMessage({
        type: "delete-session",
        conversationId: sess.conversationId,
        title: sess.title
      })
    );

    act.append(vBtn, fBtn, mBtn, dBtn);
    row.append(main, act);
    sessList.appendChild(row);
  }
  container.appendChild(sessList);
}

function renderEnhanceTab(container: HTMLElement, s: SidebarViewState, isZh: boolean): void {
  const stack = el("div", { className: "settings-stack" });

  // Card 0: IDE 2.9.0 Account Isolation Switch
  if (s.ideIsolation?.isIde290) {
    const iso = s.ideIsolation;
    const isIsolatedRestricted = iso.mode === "isolated-active" && Boolean(iso.authRestricted);
    const isIsolatedDesync =
      iso.mode === "isolated-active" && Boolean(iso.authMissing || iso.authRestricted);
    const isoBadgeClass =
      iso.mode === "isolated-active" && !isIsolatedDesync
        ? "status-dot-pill ok"
        : "status-dot-pill warn";
    const isoBadgeText = isZh
      ? iso.mode === "isolated-active"
        ? isIsolatedRestricted
          ? "需安全验证"
          : isIsolatedDesync
            ? "凭证待同步"
            : "已隔离"
        : iso.mode === "isolated-pending-reload"
          ? "待重载生效"
          : iso.needsReload
            ? "待重载恢复共享"
            : "共享模式"
      : iso.mode === "isolated-active"
        ? isIsolatedRestricted
          ? "Verify Needed"
          : isIsolatedDesync
            ? "Token Missing"
            : "Isolated"
        : iso.mode === "isolated-pending-reload"
          ? "Reload Needed"
          : "Shared";

    const isoDesc =
      iso.mode === "isolated-active"
        ? isIsolatedRestricted
          ? isZh
            ? "当前隔离账号触发了 Google 安全验证（VALIDATION_REQUIRED），无法直接登录 IDE；请先完成验证或切换到其他正常账号。"
            : "Active isolated account requires Google verification (VALIDATION_REQUIRED). Verify it or switch to another account."
          : isIsolatedDesync
            ? isZh
              ? "隔离模式已开启，但 IDE 后端当前凭证缺失（可能被 Antigravity 2.0 切号清理），点击下方按钮可一键恢复登录。"
              : "Isolation is enabled, but the IDE backend token is missing (possibly cleaned by Antigravity 2.0). Click below to restore."
            : isZh
              ? `已启用独立目录 antigravity-ide${iso.isolatedEmail ? ` · 当前隔离账号: ${iso.isolatedEmail}` : ""}，与 Antigravity 2.0 互不影响。`
              : `Isolated in antigravity-ide${iso.isolatedEmail ? ` (${iso.isolatedEmail})` : ""}; Antigravity 2.0 stays untouched.`
        : iso.mode === "isolated-pending-reload"
          ? isZh
            ? "隔离配置已开启，请重载一次 IDE 窗口使进程参数与隔离变量生效。"
            : "Isolation staged; reload IDE window once to activate."
          : isZh
            ? iso.needsReload
              ? "已关闭独立账号隔离配置，重载一次 IDE 窗口后恢复与 Antigravity 2.0 共享模式。"
              : "当前未开启隔离，与 Antigravity 2.0 共用系统凭据（切号会互相影响）。"
            : iso.needsReload
              ? "Isolation disabled; reload window to return to shared mode."
              : "Sharing system OAuth credentials with Antigravity 2.0.";

    const isoCard = el("div", { className: "settings-card" }, [
      el("div", { className: "settings-card-head" }, [
        el("span", {
          className: "settings-card-title",
          text: isZh ? "IDE 2.9.0 独立账号隔离" : "IDE 2.9.0 Account Isolation"
        }),
        el("span", { className: isoBadgeClass }, [
          el("span", { className: "dot" }),
          el("span", { text: isoBadgeText })
        ])
      ]),
      createSettingTile(
        isZh
          ? "与 Antigravity 2.0 隔离登录凭证与数据目录"
          : "Isolate OAuth token & app_data_dir from Antigravity 2.0",
        isoDesc,
        iso.configEnabled,
        (v) =>
          vscodeApi.postMessage({
            type: v ? "enable-ide-isolation" : "disable-ide-isolation",
            confirm: !v
          })
      )
    ]);

    if (iso.needsReload || isIsolatedDesync) {
      const isoBtns = el("div", { className: "card-actions" });
      isoBtns.style.marginTop = "0";
      if (isIsolatedRestricted && iso.verificationUrl) {
        const verifyBtn = el("button", {
          className: "btn btn-sm",
          text: isZh ? "去验证" : "Verify"
        });
        verifyBtn.type = "button";
        verifyBtn.addEventListener("click", () =>
          vscodeApi.postMessage({ type: "open-external-url", url: iso.verificationUrl })
        );
        isoBtns.appendChild(verifyBtn);
      }
      if (isIsolatedDesync) {
        const restoreBtn = el("button", {
          className: "btn btn-sm primary",
          text: isIsolatedRestricted
            ? isZh
              ? "切换可用账号"
              : "Switch Account"
            : isZh
              ? "立即恢复登录"
              : "Restore Auth Now"
        });
        restoreBtn.addEventListener("click", () =>
          vscodeApi.postMessage({ type: "resync-isolated-auth" })
        );
        isoBtns.appendChild(restoreBtn);
      }
      if (iso.needsReload) {
        const reloadBtn = el("button", {
          className: "btn btn-sm primary",
          text: isZh ? "立即重载窗口生效" : "Reload Window Now"
        });
        reloadBtn.addEventListener("click", () =>
          vscodeApi.postMessage({ type: "reload-window" })
        );
        isoBtns.appendChild(reloadBtn);
      }
      isoCard.appendChild(isoBtns);
    }

    stack.appendChild(isoCard);
  }

  // Card 1: Electron CDP Composer Overlay
  const cdpCard = el("div", { className: "settings-card" });
  const cbState = s.composerBridge;
  const cdpBadgeClass = !cbState?.enabled
    ? "status-dot-pill"
    : cbState.connected
      ? "status-dot-pill ok"
      : "status-dot-pill warn";
  const cdpBadgeText = !cbState?.enabled
    ? isZh
      ? "已关闭"
      : "Disabled"
    : cbState.connected
      ? isZh
        ? `已挂载 · 端口 ${cbState.debugPort ?? "-"}`
        : `Attached · :${cbState.debugPort ?? "-"}`
      : isZh
        ? "未连接调试端口"
        : "Port Not Detected";

  cdpCard.appendChild(
    el("div", { className: "settings-card-head" }, [
      el("span", {
        className: "settings-card-title",
        text: isZh ? "输入框内嵌监控" : "Composer Footer Overlay"
      }),
      el("span", { className: cdpBadgeClass }, [
        el("span", { className: "dot" }),
        el("span", { text: cdpBadgeText })
      ])
    ])
  );

  const cdpDesc = !cbState?.enabled
    ? isZh
      ? "已关闭注入；状态栏与侧边栏监控仍继续正常工作。"
      : "Overlay injection disabled; status bar & sidebar monitoring remain active."
    : cbState.connected
      ? isZh
        ? `当前已连接 ${cbState.attachedTargets} 个窗口 (${cbState.mountModes.join(",") || "mounted"})，不影响 Antigravity 2.0。`
        : `Connected to ${cbState.attachedTargets} target(s).`
      : cbState.lastError
        ? isZh
          ? `未连接 (${cbState.lastError})。右键 IDE 快捷方式“目标”末尾添加 --remote-debugging-port=0 后重开即可。`
          : `Not connected (${cbState.lastError}). Append --remote-debugging-port=0 to IDE shortcut.`
        : isZh
          ? "右键 Antigravity IDE 快捷方式 → 属性 → 在“目标”末尾加空格粘贴 --remote-debugging-port=0 后重开 IDE 即可永久生效。"
          : "Append --remote-debugging-port=0 to your Antigravity IDE shortcut Target and reopen IDE.";

  cdpCard.appendChild(
    createSettingTile(
      isZh ? "挂载上下文环 / 速率缓存 / G·C 额度到对话输入框" : "Inject context ring, speed & G/C quota in composer",
      cdpDesc,
      cbState?.enabled ?? true,
      (v) => vscodeApi.postMessage({ type: "toggle-composer-overlay", enabled: v })
    )
  );

  const cdpBtns = el("div", { className: "card-actions" });
  cdpBtns.style.marginTop = "0";
  const copyFlagBtn = el("button", {
    className: `btn btn-sm${cbState?.enabled && !cbState?.connected ? " primary" : ""}`,
    text: isZh ? "复制启动参数" : "Copy Launch Flag"
  });
  copyFlagBtn.title = "--remote-debugging-port=0";
  copyFlagBtn.addEventListener("click", () =>
    vscodeApi.postMessage({ type: "copy-debug-port-flag" })
  );

  const reconnCdpBtn = el("button", {
    className: "btn btn-sm",
    text: isZh ? "重新检测" : "Reconnect"
  });
  reconnCdpBtn.addEventListener("click", () =>
    vscodeApi.postMessage({ type: "reconnect-composer-overlay" })
  );

  cdpBtns.append(copyFlagBtn, reconnCdpBtn);
  cdpCard.appendChild(cdpBtns);
  stack.appendChild(cdpCard);

  // Card 2: Codex Behavior Rules
  const rulesCard = el("div", { className: "settings-card" }, [
    el("div", { className: "settings-card-head" }, [
      el("span", {
        className: "settings-card-title",
        text: isZh ? "类 Codex 行为规则开关" : "Codex-Style Behavior Rules"
      }),
      el("span", { className: "source-pill hub", text: "GEMINI.md" })
    ]),
    createSettingTile(
      isZh ? "阶段汇报（关键节点简短同步进展）" : "Stage Updates",
      isZh
        ? "无损写入 GEMINI.md 受管区块，引导模型在长任务推进中汇报关键进展。"
        : "Instructs the agent to share concise progress updates at milestones.",
      s.rulesState.stageUpdates,
      (v) =>
        vscodeApi.postMessage({
          type: "update-rules",
          stageUpdates: v,
          efficientIo: s.rulesState.efficientIo
        })
    ),
    createSettingTile(
      isZh ? "并行检索与读取（同轮合并独立只读工具）" : "Efficient Parallel I/O",
      isZh
        ? "鼓励同轮并行调用只读工具，减少往返等待与重复阅读。"
        : "Batches independent read-only lookups in parallel turns.",
      s.rulesState.efficientIo,
      (v) =>
        vscodeApi.postMessage({
          type: "update-rules",
          stageUpdates: s.rulesState.stageUpdates,
          efficientIo: v
        })
    )
  ]);
  stack.appendChild(rulesCard);

  // Card 3: Quick Tools
  const toolsCard = el("div", { className: "settings-card" }, [
    el("div", { className: "settings-card-head" }, [
      el("span", {
        className: "settings-card-title",
        text: isZh ? "IDE 2.9.0 快捷工具" : "IDE 2.9.0 Quick Tools"
      })
    ])
  ]);
  const toolsGrid = el("div", { className: "quick-tools-grid" });

  const openRulesBtn = el("button", {
    className: "btn btn-sm",
    text: isZh ? "打开 GEMINI.md" : "Open GEMINI.md"
  });
  openRulesBtn.addEventListener("click", () =>
    vscodeApi.postMessage({ type: "open-gemini-rules" })
  );

  const openMcpBtn = el("button", {
    className: "btn btn-sm",
    text: isZh ? "打开 MCP 配置" : "Open MCP Config"
  });
  openMcpBtn.addEventListener("click", () =>
    vscodeApi.postMessage({ type: "open-mcp-config" })
  );

  const cleanLogsBtn = el("button", {
    className: "btn btn-sm",
    text: isZh ? "清理旧日志" : "Clean Old Logs"
  });
  cleanLogsBtn.addEventListener("click", () =>
    vscodeApi.postMessage({ type: "clean-ide-logs" })
  );

  toolsGrid.append(openRulesBtn, openMcpBtn, cleanLogsBtn);
  toolsCard.appendChild(toolsGrid);
  stack.appendChild(toolsCard);

  // Card 4: Legacy 2.5.5 Cascade Patch
  const patchCard = el("div", { className: "settings-card" }, [
    el("div", { className: "settings-card-head" }, [
      el("span", {
        className: "settings-card-title",
        text: isZh ? "Cascade 界面增强补丁（旧版 2.5.5 DOM）" : "Legacy 2.5.5 Cascade Patch"
      }),
      el("span", {
        className: `status-dot-pill ${s.patchStatus.patched ? "ok" : ""}`,
        text: s.patchStatus.patched ? (isZh ? "已应用" : "Patched") : isZh ? "纯净未改" : "Clean"
      })
    ])
  ]);

  if (s.ideIsolation?.isIde290 && !s.patchStatus.patched && !legacyPatchExpanded) {
    patchCard.appendChild(
      el("div", {
        className: "meta",
        text: isZh
          ? "当前为 IDE 2.9.0，对话面板已原生使用中文 Webview，仅旧版 2.5.5 DOM 需要此补丁。"
          : "IDE 2.9.0 uses native localized Webview chat; this patch only applies to legacy 2.5.5 DOM."
      })
    );
    const expandRow = el("div", { className: "card-actions" });
    expandRow.style.marginTop = "0";
    const expandBtn = el("button", {
      className: "btn btn-sm",
      text: isZh ? "展开旧版补丁选项" : "Show Legacy Patch Options"
    });
    expandBtn.addEventListener("click", () => {
      legacyPatchExpanded = true;
      render();
    });
    expandRow.appendChild(expandBtn);
    patchCard.appendChild(expandRow);
    stack.appendChild(patchCard);
    container.appendChild(stack);
    return;
  }

  const cfg: WorkbenchPatchConfig = { ...s.patchConfig };

  const langSel = el("select", { className: "ui-select" });
  for (const [val, txt] of [
    ["zh-CN", "简体中文"],
    ["zh-TW", "繁體中文"],
    ["off", isZh ? "关闭汉化" : "Off"]
  ]) {
    const opt = el("option", { text: txt });
    opt.value = val;
    if (cfg.language === val) opt.selected = true;
    langSel.appendChild(opt);
  }
  patchCard.appendChild(
    el("div", { className: "settings-field" }, [
      el("span", { className: "settings-field-label", text: isZh ? "Cascade 界面汉化" : "Cascade Localization" }),
      langSel
    ])
  );

  let compactChecked = cfg.compactLayout;
  patchCard.appendChild(
    createSettingTile(
      isZh ? "类 Codex 紧凑排版 (行高 1.42)" : "Codex Compact Layout",
      isZh ? "收紧旧版 Cascade 消息间距并提升阅读密度。" : "Tightens message spacing in legacy 2.5.5 DOM.",
      cfg.compactLayout,
      (v) => {
        compactChecked = v;
      }
    )
  );

  const tintSel = el("select", { className: "ui-select" });
  for (const [val, txt] of [
    ["off", isZh ? "关闭" : "Off"],
    ["subtle", isZh ? "柔和细边" : "Subtle"],
    ["accent", isZh ? "主题强调" : "Accent"]
  ]) {
    const opt = el("option", { text: txt });
    opt.value = val;
    if (cfg.bubbleTint === val) opt.selected = true;
    tintSel.appendChild(opt);
  }
  patchCard.appendChild(
    el("div", { className: "settings-field" }, [
      el("span", { className: "settings-field-label", text: isZh ? "用户气泡着色" : "User Bubble Tint" }),
      tintSel
    ])
  );

  const cssArea = el("textarea", { className: "input" });
  cssArea.rows = 3;
  cssArea.value = cfg.customCss || "";
  patchCard.appendChild(
    el("div", { className: "settings-field" }, [
      el("span", { className: "settings-field-label", text: isZh ? "自定义 CSS（可选）" : "Custom CSS (optional)" }),
      cssArea
    ])
  );

  const pBtns = el("div", { className: "card-actions" });
  pBtns.style.marginTop = "0";
  const applyBtn = el("button", {
    className: "btn primary",
    text: s.patchStatus.patched
      ? isZh
        ? "更新补丁配置"
        : "Update Patch"
      : isZh
        ? "应用补丁并生效"
        : "Apply Patch"
  });
  applyBtn.addEventListener("click", () => {
    vscodeApi.postMessage({
      type: "apply-patch",
      config: {
        enabled: true,
        language: langSel.value,
        compactLayout: compactChecked,
        compactLineHeight: 1.42,
        bubbleTint: tintSel.value,
        customCss: cssArea.value
      }
    });
  });

  const restoreBtn = el("button", {
    className: "btn danger",
    text: isZh ? "一键还原纯净" : "Restore Clean"
  });
  restoreBtn.disabled = !s.patchStatus.patched;
  restoreBtn.addEventListener("click", () => vscodeApi.postMessage({ type: "restore-patch" }));

  pBtns.append(applyBtn, restoreBtn);
  patchCard.appendChild(pBtns);
  stack.appendChild(patchCard);
  container.appendChild(stack);
}

function render(): void {
  if (draggingAccountId !== null) {
    pendingRenderAfterDrag = true;
    return;
  }
  const root = document.getElementById("sidebar-root");
  if (!root) return;
  const activeEl = document.activeElement as HTMLInputElement | null;
  const restoreSearchId =
    activeEl?.id === "acc-search-input" || activeEl?.id === "dash-req-search"
      ? activeEl.id
      : null;
  const searchCaretPos = restoreSearchId ? activeEl?.selectionStart ?? null : null;
  root.replaceChildren();

  const s = viewState;
  if (!s) {
    root.appendChild(el("div", { className: "muted", text: "加载中…" }));
    return;
  }

  const isZh = s.locale === "zh-CN";

  // Compact header: segmented capsule tabs + single status badge + locale button
  const headerBar = el("div", { className: "header-bar" });
  const tabs = el("div", { className: "tabs" });
  const tabDefs: Array<[TabKey, string]> = [
    ["accounts", isZh ? "账号" : "Accounts"],
    ["telemetry", isZh ? "监控" : "Monitor"],
    ["sessions", isZh ? "会话" : "Sessions"],
    ["enhance", isZh ? "增强" : "Enhance"]
  ];
  for (const [key, label] of tabDefs) {
    const btn = el("button", {
      className: `tab-btn${activeTab === key ? " active" : ""}`,
      text: label
    });
    btn.addEventListener("click", () => {
      activeTab = key;
      if (key === "telemetry") {
        const stale =
          !inlineDashboardSummary || Date.now() - inlineDashboardFetchedAt > 15_000;
        if (stale) {
          requestInlineDashboard();
        }
        if (inlineDashboardState.activeTab === "session") {
          vscodeApi.postMessage({ type: "refresh-telemetry" });
        }
      }
      render();
    });
    tabs.appendChild(btn);
  }

  const headerRight = el("div", { className: "header-right" });
  if (s.ideIsolation?.isIde290) {
    const iso = s.ideIsolation;
    const isIsolatedRestricted = iso.mode === "isolated-active" && Boolean(iso.authRestricted);
    const isIsolatedDesync =
      iso.mode === "isolated-active" && Boolean(iso.authMissing || iso.authRestricted);
    const statusText = isZh
      ? iso.mode === "isolated-active"
        ? isIsolatedRestricted
          ? "待验证"
          : isIsolatedDesync
            ? "待同步"
            : "已隔离"
        : iso.mode === "isolated-pending-reload"
          ? "待重载"
          : iso.needsReload
            ? "待重载"
            : "共享"
      : iso.mode === "isolated-active"
        ? isIsolatedRestricted
          ? "Verify"
          : isIsolatedDesync
            ? "Sync"
            : "Isolated"
        : iso.mode === "isolated-pending-reload" || iso.needsReload
          ? "Reload"
          : "Shared";
    const actionHint =
      iso.mode === "isolated-active"
        ? isIsolatedRestricted
          ? isZh
            ? "当前账号需完成 Google 安全验证 · 点击切换可用账号或去验证"
            : "Active account requires Google verification · Click to switch or verify"
          : isIsolatedDesync
            ? isZh
              ? "隔离已开启，但 IDE 凭证缺失（可能被 2.0 清理）· 点击立即恢复登录"
              : "Isolation active, token missing · Click to restore auth"
            : isZh
              ? "IDE 2.9.0 独立账号隔离已生效（与 2.0 互不影响）· 点击可关闭隔离"
              : "IDE 2.9.0 isolation active · Click to disable"
        : iso.mode === "isolated-pending-reload"
          ? isZh
            ? "隔离配置已开启 · 点击立即重载窗口生效（或管理隔离）"
            : "Isolation enabled · Click to reload window"
          : iso.needsReload
            ? isZh
              ? "已关闭隔离配置 · 点击立即重载窗口恢复共享"
              : "Isolation disabled · Click to reload window"
            : isZh
              ? "当前与 Antigravity 2.0 共享账号 · 点击开启独立隔离"
              : "Sharing auth with 2.0 · Click to enable isolation";
    const statusTitle = [
      actionHint,
      iso.isolatedEmail ? `email=${iso.isolatedEmail}` : ""
    ]
      .filter(Boolean)
      .join(" | ");
    const pillBtn = el(
      "button",
      {
        className: `status-dot-pill interactive ${iso.mode === "isolated-active" && !isIsolatedDesync ? "ok" : "warn"}`,
        title: statusTitle
      },
      [el("span", { className: "dot" }), el("span", { text: statusText })]
    );
    pillBtn.type = "button";
    pillBtn.addEventListener("click", () =>
      vscodeApi.postMessage({ type: "click-isolation-pill" })
    );
    headerRight.appendChild(pillBtn);
  } else {
    headerRight.appendChild(
      el(
        "span",
        {
          className: `status-dot-pill ${s.lsConnected ? "ok" : "warn"}`,
          title: s.lsEndpointSummary
        },
        [el("span", { className: "dot" }), el("span", { text: s.lsConnected ? "LS" : "LS ✕" })]
      )
    );
  }

  const langBtn = el("button", { className: "lang-btn", text: isZh ? "EN" : "中" });
  langBtn.addEventListener("click", () => vscodeApi.postMessage({ type: "toggle-locale" }));
  headerRight.appendChild(langBtn);

  headerBar.append(tabs, headerRight);
  root.appendChild(headerBar);

  if (s.statusBanner) {
    root.appendChild(
      el("div", {
        className: `banner ${s.statusBanner.tone}`,
        text: s.statusBanner.text
      })
    );
  }

  const content = el("div", { className: "sidebar-content" });
  if (activeTab === "accounts") renderAccountsTab(content, s, isZh);
  else if (activeTab === "telemetry") renderTelemetryTab(content, s, isZh);
  else if (activeTab === "sessions") renderSessionsTab(content, s, isZh);
  else renderEnhanceTab(content, s, isZh);

  root.appendChild(content);

  if (restoreSearchId) {
    const nextSearch = document.getElementById(restoreSearchId) as HTMLInputElement | null;
    if (nextSearch) {
      nextSearch.focus();
      if (searchCaretPos !== null) {
        nextSearch.setSelectionRange(searchCaretPos, searchCaretPos);
      }
    }
  }
}

function applyAccountRefreshTracking(
  accounts: StoredAccountRecord[],
  srvRefreshingAll: boolean | undefined,
  srvRefreshingIds: string[] | undefined,
  hasBanner: boolean
): void {
  const srvSet = new Set(srvRefreshingIds || []);
  let bumpFeedbackTimer = false;
  for (const acc of accounts) {
    const prevTs = lastQuotaUpdatedByAcc.get(acc.id);
    const nextTs = acc.quotaUpdatedAt ?? 0;
    if (prevTs !== undefined && nextTs > prevTs) {
      justRefreshedAccUntil.set(acc.id, Date.now() + 1200);
      pendingRefreshAccountIds.delete(acc.id);
      bumpFeedbackTimer = true;
    }
    if (srvSet.has(acc.id)) {
      pendingRefreshAccountIds.delete(acc.id);
    } else if (hasBanner && !srvRefreshingAll && srvSet.size === 0) {
      pendingRefreshAccountIds.delete(acc.id);
    }
    lastQuotaUpdatedByAcc.set(acc.id, nextTs);
  }
  if (srvRefreshingAll === true) {
    pendingRefreshAll = false;
  } else if (srvRefreshingAll === false) {
    pendingRefreshAll = false;
  }
  const nowRefreshingAll = Boolean(srvRefreshingAll);
  if (wasRefreshingAll && !nowRefreshingAll) {
    justRefreshedAllUntil = Date.now() + 2200;
    bumpFeedbackTimer = true;
  }
  wasRefreshingAll = nowRefreshingAll;
  if (bumpFeedbackTimer) {
    scheduleFeedbackRerender(2300);
  }
}

window.addEventListener("message", (event) => {
  const msg = event.data as {
    type?: string;
    state?: SidebarViewState;
    accounts?: SidebarViewState["accounts"];
    currentAccountId?: string | null;
    refreshingAllQuotas?: boolean;
    refreshProgress?: SidebarViewState["refreshProgress"];
    refreshingAccountIds?: string[];
    warmupProgress?: SidebarViewState["warmupProgress"];
    statusBanner?: SidebarViewState["statusBanner"];
    summary?: DashboardSummary;
    progress?: DashboardLoadProgress;
    results?: typeof sessionSearchResults;
    detail?: SessionDetailView;
    conversationId?: string;
    error?: string;
  };
  if (msg?.type === "state" && msg.state) {
    applyAccountRefreshTracking(
      msg.state.accounts,
      msg.state.refreshingAllQuotas,
      msg.state.refreshingAccountIds,
      Boolean(msg.state.statusBanner)
    );
    const nextCurrentId =
      msg.state.currentAccountId ?? msg.state.accounts.find((a) => a.isCurrent)?.id ?? null;
    const switchedJustNow =
      lastCurrentAccountId !== undefined &&
      nextCurrentId !== null &&
      nextCurrentId !== lastCurrentAccountId;
    lastCurrentAccountId = nextCurrentId;

    if (switchedJustNow) {
      highlightCurrentUntil = Date.now() + 2600;
      const currentAcc = msg.state.accounts.find((a) => a.id === nextCurrentId);
      if (currentAcc) {
        const curTier = resolveDisplayTier(currentAcc);
        const keepFilter =
          activeTierFilter === "all" ||
          tierMatchesFilter(curTier, activeTierFilter) ||
          (activeTierFilter === "error" &&
            Boolean(currentAcc.quotaError || isClientAccountRestricted(currentAcc)));
        if (!keepFilter) {
          activeTierFilter = "all";
        }
        const q = searchAccountQuery.trim().toLowerCase();
        const tierSearch =
          curTier === "PRO_TRIAL" ? "pro trial 试用" : curTier.toLowerCase();
        if (
          q &&
          !currentAcc.email.toLowerCase().includes(q) &&
          !tierSearch.includes(q) &&
          !(currentAcc.tier || "").toLowerCase().includes(q) &&
          !(currentAcc.name || "").toLowerCase().includes(q) &&
          !(currentAcc.customLabel || "").toLowerCase().includes(q)
        ) {
          searchAccountQuery = "";
        }
      }
    }

    viewState = msg.state;
    const ac = msg.state.activeConversation;
    const nextConvKey = ac ? `${ac.conversationId}:${ac.stepCount}:${ac.totalTokens}` : "";
    const convUpdated = nextConvKey !== lastTelemetryConvKey;
    lastTelemetryConvKey = nextConvKey;
    if (
      convUpdated &&
      activeTab === "telemetry" &&
      inlineDashboardState.activeTab !== "session" &&
      Date.now() - inlineDashboardFetchedAt > 4_000
    ) {
      requestInlineDashboard();
    }
    render();
    if (switchedJustNow && activeTab === "accounts") {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  } else if (msg?.type === "accounts-patch" && Array.isArray(msg.accounts) && viewState) {
    applyAccountRefreshTracking(
      msg.accounts,
      msg.refreshingAllQuotas,
      msg.refreshingAccountIds,
      Boolean(msg.statusBanner)
    );
    viewState = {
      ...viewState,
      accounts: msg.accounts,
      currentAccountId:
        msg.currentAccountId !== undefined ? msg.currentAccountId : viewState.currentAccountId,
      refreshingAllQuotas:
        msg.refreshingAllQuotas !== undefined
          ? msg.refreshingAllQuotas
          : viewState.refreshingAllQuotas,
      refreshProgress:
        msg.refreshProgress !== undefined ? msg.refreshProgress : viewState.refreshProgress,
      refreshingAccountIds:
        msg.refreshingAccountIds !== undefined
          ? msg.refreshingAccountIds
          : viewState.refreshingAccountIds,
      warmupProgress:
        msg.warmupProgress !== undefined ? msg.warmupProgress : viewState.warmupProgress,
      statusBanner:
        msg.statusBanner !== undefined ? msg.statusBanner : viewState.statusBanner
    };
    if (inlineDashboardSummary) {
      inlineDashboardSummary = {
        ...inlineDashboardSummary,
        accounts: msg.accounts.map((a) => ({
          id: a.id,
          email: a.email,
          customLabel: a.customLabel,
          tier: a.tier,
          isCurrent: a.isCurrent,
          isDisabled: a.isDisabled,
          quotaUpdatedAt: a.quotaUpdatedAt,
          quotaError: a.quotaError,
          quotaGroups: a.quotaGroups
        }))
      };
    }
    render();
  } else if (msg?.type === "warmup-finished") {
    selectedWarmupIds.clear();
    render();
  } else if (msg?.type === "dashboard-loading") {
    inlineDashboardProgress = msg.progress || { scanned: 0, total: 0, done: false };
    if (activeTab === "telemetry") {
      render();
    }
  } else if (msg?.type === "dashboard-summary" && msg.summary) {
    inlineDashboardSummary = msg.summary;
    inlineDashboardProgress = msg.progress || { scanned: 0, total: 0, done: true };
    inlineDashboardFetchedAt = Date.now();
    if (activeTab === "telemetry") {
      render();
    }
  } else if (msg?.type === "session-search-results") {
    sessionSearchResults = msg.results || [];
    render();
  } else if (msg?.type === "session-detail" && msg.detail) {
    if (msg.detail.conversationId === selectedSessionId) {
      selectedSessionDetail = msg.detail;
      selectedSessionLoading = false;
      selectedSessionError = null;
      render();
    }
  } else if (msg?.type === "session-detail-error") {
    if (msg.conversationId === selectedSessionId) {
      selectedSessionLoading = false;
      selectedSessionError = msg.error || "Failed to load conversation";
      render();
    }
  } else if (msg?.type === "session-deleted" && msg.conversationId) {
    if (selectedSessionId === msg.conversationId) {
      selectedSessionId = null;
      selectedSessionDetail = null;
      selectedSessionLoading = false;
      selectedSessionError = null;
    }
    if (sessionSearchResults) {
      sessionSearchResults = sessionSearchResults.filter(
        (r) => r.conversationId !== msg.conversationId
      );
    }
    render();
  }
});

vscodeApi.postMessage({ type: "ready" });
