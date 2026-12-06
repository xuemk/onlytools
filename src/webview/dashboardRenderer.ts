import {
  DashboardAccountQuotaSummary,
  DashboardModelRow,
  DashboardSummary,
  DashboardTimeRange,
  QuotaGroupSummary
} from "../types";
import { CURRENCY_META, DEFAULT_FX_RATES, formatCurrencyAmount } from "../modules/dashboard/pricing";

export type DashTab = "overview" | "session" | "requests" | "errors" | "quota" | "pricing";
export type MetricKind = "tokens" | "requests" | "costUsd";
export type ErrorFilterKind = "all" | "error" | "retry" | "cacheDrop";

const MODEL_PALETTE = [
  "#3b6ef6",
  "#b86b35",
  "#2f8f5b",
  "#8b5cf6",
  "#0ea5e9",
  "#ec4899",
  "#f59e0b",
  "#14b8a6"
];

const SVG_NS = "http://www.w3.org/2000/svg";

export interface DashboardRendererState {
  activeTab: DashTab;
  heatmapMetric: MetricKind;
  projectMetric: MetricKind;
  showAllProjects: boolean;
  requestQuery: string;
  requestModelFilter: string | null;
  requestProjectFilter: string | null;
  requestAnomalyOnly: boolean;
  errorFilter: ErrorFilterKind;
  copiedRowId: string | null;
}

export interface DashboardLoadProgress {
  scanned: number;
  total: number;
  done: boolean;
  fromCache?: boolean;
}

export interface DashboardRendererHost {
  embedded: boolean;
  locale: "zh-CN" | "en";
  summary: DashboardSummary | null;
  progress?: DashboardLoadProgress | null;
  state: DashboardRendererState;
  onRerender: () => void;
  onRefresh: () => void;
  onSetFilter: (filter: { range?: DashboardTimeRange; currency?: string }) => void;
  onForkSession: (conversationId: string) => void;
  onExportSession: (conversationId: string) => void;
  onRefreshQuotas: () => void;
  refreshingQuotas?: boolean;
  refreshProgress?: { completed: number; total: number } | null;
  onCopyText: (text: string) => void;
  onOpenStandalone?: () => void;
  renderLiveSession?: (container: HTMLElement) => void;
}

export function createDefaultDashboardState(): DashboardRendererState {
  return {
    activeTab: "overview",
    heatmapMetric: "tokens",
    projectMetric: "tokens",
    showAllProjects: false,
    requestQuery: "",
    requestModelFilter: null,
    requestProjectFilter: null,
    requestAnomalyOnly: false,
    errorFilter: "all",
    copiedRowId: null
  };
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: { className?: string; text?: string; title?: string },
  children?: Node[]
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

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
  }
  return node;
}

function fmtNum(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) {
    const val = n / 1_000_000;
    return val >= 100 && Math.abs(val - Math.round(val)) < 0.05
      ? `${val.toFixed(2)}M`
      : `${Number(val.toFixed(2))}M`;
  }
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function fmtDonutCenterNum(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 100_000_000) return `${Math.round(n / 1_000_000)}M`;
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(1))}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(Math.round(n));
}

function formatMoney(usd: number | null | undefined, s: DashboardSummary): string {
  return formatCurrencyAmount(usd, s.currency, s.fxRates || DEFAULT_FX_RATES);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function fmtDateTime(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtShortDateTime(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtTtft(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 100) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtResetRemaining(resetIso: string | undefined): string {
  if (!resetIso) return "—";
  const target = Date.parse(resetIso);
  if (!Number.isFinite(target)) return "—";
  const diff = Math.max(0, target - Date.now());
  if (diff <= 0) return "0m";
  const mins = Math.floor(diff / 60_000);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const remMins = mins % 60;
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${remMins}m`;
  return `${remMins}m`;
}

function metricValueOf(
  item: { tokens: number; requests: number; costUsd: number },
  metric: MetricKind
): number {
  return metric === "tokens" ? item.tokens : metric === "requests" ? item.requests : item.costUsd;
}

function formatMetricValue(val: number, metric: MetricKind, s: DashboardSummary): string {
  if (metric === "tokens") return fmtNum(val);
  if (metric === "requests") return `${Math.round(val)}`;
  return formatMoney(val, s);
}

// --- Pure SVG Icons & Charts ---

function createSlidersIcon(): SVGSVGElement {
  const svg = svgEl("svg", { width: 17, height: 17, viewBox: "0 0 24 24", fill: "none" });
  for (const d of ["M4 6h16M4 12h16M4 18h16", "M8 4v4M16 10v4M10 16v4"]) {
    svg.appendChild(
      svgEl("path", {
        d,
        stroke: "currentColor",
        "stroke-width": 2,
        "stroke-linecap": "round"
      })
    );
  }
  return svg;
}

function createRefreshIcon(): SVGSVGElement {
  const svg = svgEl("svg", { width: 14, height: 14, viewBox: "0 0 24 24", fill: "none" });
  svg.appendChild(
    svgEl("path", {
      d: "M21 12a9 9 0 1 1-2.64-6.36M21 4v5h-5",
      stroke: "currentColor",
      "stroke-width": 2,
      "stroke-linecap": "round",
      "stroke-linejoin": "round"
    })
  );
  return svg;
}

function createDrillIcon(): SVGSVGElement {
  const svg = svgEl("svg", { width: 13, height: 13, viewBox: "0 0 24 24", fill: "none" });
  svg.appendChild(
    svgEl("path", {
      d: "M14 5h5v5M19 5l-9 9M10 6H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4",
      stroke: "currentColor",
      "stroke-width": 1.8,
      "stroke-linecap": "round",
      "stroke-linejoin": "round"
    })
  );
  return svg;
}

function createKpiBadgeIcon(kind: "req" | "tok" | "cost"): SVGSVGElement {
  const svg = svgEl("svg", { width: 15, height: 15, viewBox: "0 0 24 24", fill: "none" });
  if (kind === "req") {
    svg.appendChild(
      svgEl("path", {
        d: "M4 9h6l-2-2m2 2-2 2M20 15h-6l2 2m-2-2 2-2",
        stroke: "currentColor",
        "stroke-width": 1.9,
        "stroke-linecap": "round",
        "stroke-linejoin": "round"
      })
    );
  } else if (kind === "tok") {
    svg.appendChild(
      svgEl("path", {
        d: "M12 4 4 8l8 4 8-4-8-4ZM4 12l8 4 8-4M4 16l8 4 8-4",
        stroke: "currentColor",
        "stroke-width": 1.8,
        "stroke-linecap": "round",
        "stroke-linejoin": "round"
      })
    );
  } else {
    svg.appendChild(
      svgEl("path", {
        d: "M7 4h10a1 1 0 0 1 1 1v15l-3-1.8L12 20l-3-1.8L6 20V5a1 1 0 0 1 1-1Zm2.5 5h5M9.5 13h5",
        stroke: "currentColor",
        "stroke-width": 1.8,
        "stroke-linecap": "round",
        "stroke-linejoin": "round"
      })
    );
  }
  return svg;
}

function createSparklineSvg(values: number[], gradId: string): SVGSVGElement {
  const w = 240;
  const h = 34;
  const svg = svgEl("svg", {
    class: "kpi-spark-svg",
    viewBox: `0 0 ${w} ${h}`,
    preserveAspectRatio: "none"
  });

  const defs = svgEl("defs");
  const grad = svgEl("linearGradient", { id: gradId, x1: "0", y1: "0", x2: "0", y2: "1" });
  grad.appendChild(
    svgEl("stop", { offset: "0%", "stop-color": "#3b82f6", "stop-opacity": "0.24" })
  );
  grad.appendChild(
    svgEl("stop", { offset: "100%", "stop-color": "#3b82f6", "stop-opacity": "0.02" })
  );
  defs.appendChild(grad);
  svg.appendChild(defs);

  const ptsData = values.length >= 2 ? values : [0, 0];
  const maxVal = Math.max(0, ...ptsData);
  const stepX = w / (ptsData.length - 1);
  const topPad = 4;
  const bottomY = h - 2;

  const coords = ptsData.map((v, i) => {
    const x = Number((i * stepX).toFixed(2));
    const y =
      maxVal > 0
        ? Number((bottomY - (v / maxVal) * (bottomY - topPad)).toFixed(2))
        : bottomY;
    return [x, y] as const;
  });

  const lineD = coords.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x} ${y}`).join(" ");
  const areaD = `${lineD} L${w} ${h} L0 ${h} Z`;

  svg.appendChild(svgEl("path", { d: areaD, fill: `url(#${gradId})` }));
  svg.appendChild(
    svgEl("path", {
      d: lineD,
      fill: "none",
      stroke: "#2563eb",
      "stroke-width": 1.75,
      "stroke-linejoin": "round",
      "stroke-linecap": "round"
    })
  );
  return svg;
}

interface DonutSlice {
  label: string;
  value: number;
  color: string;
}

function createDonutSvg(slices: DonutSlice[]): SVGSVGElement {
  const size = 136;
  const cx = size / 2;
  const cy = size / 2;
  const radius = 53;
  const strokeWidth = 14;
  const circumference = 2 * Math.PI * radius;

  const svg = svgEl("svg", {
    class: "donut-svg",
    viewBox: `0 0 ${size} ${size}`
  });

  svg.appendChild(
    svgEl("circle", {
      cx,
      cy,
      r: radius,
      fill: "none",
      stroke: "var(--d-hm-0)",
      "stroke-width": strokeWidth
    })
  );

  const nonZero = slices.filter((s) => s.value > 0);
  const total = nonZero.reduce((acc, s) => acc + s.value, 0);
  if (total <= 0 || nonZero.length === 0) {
    return svg;
  }

  if (nonZero.length === 1) {
    svg.appendChild(
      svgEl("circle", {
        cx,
        cy,
        r: radius,
        fill: "none",
        stroke: nonZero[0].color,
        "stroke-width": strokeWidth
      })
    );
    return svg;
  }

  const gapPx = 2.4;
  let offset = 0;
  for (const s of nonZero) {
    const rawLen = (s.value / total) * circumference;
    const drawLen = Math.max(1.5, rawLen - gapPx);
    const circle = svgEl("circle", {
      cx,
      cy,
      r: radius,
      fill: "none",
      stroke: s.color,
      "stroke-width": strokeWidth,
      "stroke-dasharray": `${drawLen.toFixed(2)} ${(circumference - drawLen).toFixed(2)}`,
      "stroke-dashoffset": (-offset).toFixed(2),
      transform: `rotate(-90 ${cx} ${cy})`
    });
    const pct = ((s.value / total) * 100).toFixed(1);
    const titleNode = svgEl("title");
    titleNode.textContent = `${s.label}: ${pct}%`;
    circle.appendChild(titleNode);
    svg.appendChild(circle);
    offset += rawLen;
  }

  return svg;
}

function buildSegPills(
  activeMetric: MetricKind,
  isZh: boolean,
  onSelect: (m: MetricKind) => void
): HTMLElement {
  const wrap = el("div", { className: "seg-pills" });
  const options: Array<[MetricKind, string]> = [
    ["tokens", "Token"],
    ["requests", isZh ? "请求" : "Requests"],
    ["costUsd", isZh ? "费用" : "Cost"]
  ];
  for (const [key, label] of options) {
    const btn = el("button", {
      className: `seg-pill${activeMetric === key ? " active" : ""}`,
      text: label
    });
    btn.type = "button";
    btn.addEventListener("click", () => onSelect(key));
    wrap.appendChild(btn);
  }
  return wrap;
}

function getMetricLevel(val: number, maxVal: number): 0 | 1 | 2 | 3 | 4 {
  if (val <= 0 || maxVal <= 0) return 0;
  const ratio = val / maxVal;
  if (ratio > 0.72) return 4;
  if (ratio > 0.45) return 3;
  if (ratio > 0.2) return 2;
  return 1;
}

function buildDonutSection(params: {
  slices: DonutSlice[];
  centerValue: string;
  centerLabel: string;
  rows: Array<{ label: string; valueText: string; valueNum: number; color: string }>;
  totalNum: number;
  emptyText: string;
  onClickLabel: (label: string) => void;
}): HTMLElement {
  if (params.rows.length === 0) {
    return el("div", { className: "empty-state", text: params.emptyText });
  }
  const body = el("div", { className: "donut-body" });
  const svgWrap = el("div", { className: "donut-svg-wrap" });
  svgWrap.appendChild(createDonutSvg(params.slices));
  svgWrap.appendChild(
    el("div", { className: "donut-center" }, [
      el("div", { className: "donut-center-val", text: params.centerValue }),
      el("div", { className: "donut-center-lbl", text: params.centerLabel })
    ])
  );

  const legend = el("div", { className: "donut-legend" });
  for (const r of params.rows) {
    const share = params.totalNum > 0 ? ((r.valueNum / params.totalNum) * 100).toFixed(1) : "0.0";
    const row = el("div", { className: "legend-row", title: r.label });
    const dot = el("span", { className: "legend-dot" });
    dot.style.background = r.color;
    row.append(
      dot,
      el("span", { className: "legend-name", text: r.label }),
      el("span", { className: "legend-val", text: r.valueText }),
      el("span", { className: "legend-pct", text: `${share}%` })
    );
    row.addEventListener("click", () => params.onClickLabel(r.label));
    legend.appendChild(row);
  }

  body.append(svgWrap, legend);
  return body;
}

function renderOverview(
  root: HTMLElement,
  s: DashboardSummary,
  isZh: boolean,
  host: DashboardRendererHost,
  modelColors: Map<string, string>
): void {
  const { state } = host;
  const totalPromptIn = s.totalInputTokens + s.totalCacheReadTokens;
  const totalTok = totalPromptIn + s.totalOutputTokens;
  const idSuffix = host.embedded ? "emb" : "tab";

  // 1. 3-Col Hero KPI Grid
  const kpiGrid = el("div", { className: "kpi-grid" });

  // Requests Card
  const reqCard = el("div", { className: "kpi-card" });
  const reqHead = el("div", { className: "kpi-head" }, [
    el("span", { className: "kpi-title", text: isZh ? "请求次数" : "Requests" }),
    el("span", { className: "kpi-icon-badge" }, [createKpiBadgeIcon("req")])
  ]);
  const reqVal = el("div", {
    className: "kpi-value",
    text: s.totalRequests.toLocaleString("en-US")
  });
  const okSpan = el("span", { className: "kpi-dot-ok" }, [
    el("span", { className: "dot-circle" }),
    el("span", { text: `${s.successRequests} ${isZh ? "成功" : "ok"}` })
  ]);
  const errSpan = el("span", { className: "kpi-dot-err" }, [
    el("span", { className: "dot-circle" }),
    el("span", { text: `${s.errorRequests} ${isZh ? "错误" : "err"}` })
  ]);
  const retryText =
    s.cacheDropCount > 0
      ? isZh
        ? `${s.retryErrors} 重试错误 · 缓存断崖 ${s.cacheDropCount} 次`
        : `${s.retryErrors} retries · ${s.cacheDropCount} cache drops`
      : isZh
        ? `${s.retryErrors} 重试错误`
        : `${s.retryErrors} retries`;
  const reqMeta = el("div", { className: "kpi-meta" }, [
    el("div", { className: "kpi-status-row" }, [okSpan, errSpan]),
    el("div", { text: retryText })
  ]);
  const reqSpark = el("div", { className: "kpi-spark-wrap" }, [
    createSparklineSvg((s.kpiSeries || []).map((b) => b.requests), `kpi-spark-req-${idSuffix}`)
  ]);
  reqCard.append(reqHead, reqVal, reqMeta, reqSpark);

  // Tokens Card
  const tokCard = el("div", { className: "kpi-card" });
  const tokHead = el("div", { className: "kpi-head" }, [
    el("span", { className: "kpi-title", text: isZh ? "累计 Token" : "Total Tokens" }),
    el("span", { className: "kpi-icon-badge" }, [createKpiBadgeIcon("tok")])
  ]);
  const tokVal = el("div", { className: "kpi-value", text: fmtNum(totalTok) });
  const cacheLine = el("div");
  cacheLine.append(
    el("span", { text: isZh ? "缓存命中 " : "Cache Hit " }),
    el("span", {
      className: s.cacheHitPercent >= 75 ? "tone-ok-text" : "tone-warn-text",
      text: `${s.cacheHitPercent.toFixed(1)}%`
    }),
    el("span", { text: ` (${fmtNum(s.totalCacheReadTokens)})` })
  );
  const tokMeta = el("div", { className: "kpi-meta" }, [
    el("div", {
      text: isZh
        ? `${fmtNum(totalPromptIn)} 输入 / ${fmtNum(s.totalOutputTokens)} 输出`
        : `${fmtNum(totalPromptIn)} in / ${fmtNum(s.totalOutputTokens)} out`
    }),
    cacheLine
  ]);
  const tokSpark = el("div", { className: "kpi-spark-wrap" }, [
    createSparklineSvg((s.kpiSeries || []).map((b) => b.tokens), `kpi-spark-tok-${idSuffix}`)
  ]);
  tokCard.append(tokHead, tokVal, tokMeta, tokSpark);

  // Cost Card
  const costCard = el("div", { className: "kpi-card" });
  const costHead = el("div", { className: "kpi-head" }, [
    el("span", { className: "kpi-title", text: isZh ? "费用" : "Cost" }),
    el("span", { className: "kpi-icon-badge" }, [createKpiBadgeIcon("cost")])
  ]);
  const costVal = el("div", { className: "kpi-value", text: formatMoney(s.totalCostUsd, s) });
  const avgCost = s.totalRequests > 0 ? s.totalCostUsd / s.totalRequests : 0;
  const costMeta = el("div", { className: "kpi-meta" }, [
    el("div", {
      text: isZh ? `单次均价 ${formatMoney(avgCost, s)}` : `Avg ${formatMoney(avgCost, s)} / req`
    }),
    el("div", {
      text: isZh
        ? `缓存节省 ${formatMoney(s.totalCacheSavingsUsd, s)}`
        : `Cache saved ${formatMoney(s.totalCacheSavingsUsd, s)}`
    })
  ]);
  const costSpark = el("div", { className: "kpi-spark-wrap" }, [
    createSparklineSvg((s.kpiSeries || []).map((b) => b.costUsd), `kpi-spark-cost-${idSuffix}`)
  ]);
  costCard.append(costHead, costVal, costMeta, costSpark);

  kpiGrid.append(reqCard, tokCard, costCard);
  root.appendChild(kpiGrid);

  // 2. Interactive Usage Heatmap
  const hmCard = el("section", { className: "dash-card" });
  hmCard.appendChild(
    el("div", { className: "dash-card-head" }, [
      el("h2", { className: "dash-card-title", text: isZh ? "用量热力图" : "Usage Heatmap" }),
      buildSegPills(state.heatmapMetric, isZh, (m) => {
        state.heatmapMetric = m;
        host.onRerender();
      })
    ])
  );

  const hmWrap = el("div", { className: "hm-wrap" });
  const hmGrid = el("div", { className: "hm-grid" });
  const cells = s.rangeHeatmap?.cells || [];
  const maxHmVal = Math.max(0, ...cells.map((c) => metricValueOf(c, state.heatmapMetric)));
  for (const c of cells) {
    const val = metricValueOf(c, state.heatmapMetric);
    const lvl = getMetricLevel(val, maxHmVal);
    const tip = `${c.label}\nToken: ${fmtNum(c.tokens)} · ${isZh ? "请求" : "Req"}: ${c.requests} · ${isZh ? "费用" : "Cost"}: ${formatMoney(c.costUsd, s)}`;
    hmGrid.appendChild(el("div", { className: `hm-cell hm-${lvl}`, title: tip }));
  }
  const hmAxis = el("div", { className: "hm-axis" });
  for (const tick of s.rangeHeatmap?.axisLabels || []) {
    hmAxis.appendChild(el("span", { text: tick.text }));
  }
  hmWrap.append(hmGrid, hmAxis);
  hmCard.appendChild(hmWrap);
  root.appendChild(hmCard);

  // 3. Model Health Timeline
  const healthCard = el("section", { className: "dash-card" });
  healthCard.appendChild(
    el("div", { className: "dash-card-head" }, [
      el("h2", {
        className: "dash-card-title",
        text: isZh ? "模型健康时间线" : "Model Health Timeline"
      }),
      el("span", {
        className: "dash-card-sub",
        text: isZh ? `${s.overallSuccessPercent}% 成功` : `${s.overallSuccessPercent}% ok`
      })
    ])
  );
  if ((s.modelHealth || []).length === 0) {
    healthCard.appendChild(
      el("div", {
        className: "empty-state",
        text: isZh ? "当前时间范围内暂无 IDE 请求记录。" : "No IDE requests in this range."
      })
    );
  } else {
    const healthList = el("div", { className: "health-list" });
    for (const mh of s.modelHealth) {
      const row = el("div", { className: "health-row" });
      row.appendChild(el("div", { className: "health-model", text: mh.model, title: mh.model }));
      const rail = el("div", { className: "health-rail" });
      for (const slot of mh.slots) {
        const slotTip =
          slot.total === 0
            ? `${fmtShortDateTime(slot.startMs)} ~ ${fmtShortDateTime(slot.endMs)}: ${isZh ? "无请求" : "Idle"}`
            : `${fmtShortDateTime(slot.startMs)} ~ ${fmtShortDateTime(slot.endMs)}\n${isZh ? "请求" : "Req"}: ${slot.total} · ${isZh ? "错误" : "Err"}: ${slot.errors} · ${isZh ? "重试" : "Retry"}: ${slot.retries}`;
        rail.appendChild(el("div", { className: `health-slot slot-${slot.state}`, title: slotTip }));
      }
      row.append(rail, el("div", { className: "health-pct", text: `${mh.successPercent}%` }));
      healthList.appendChild(row);
    }
    healthCard.appendChild(healthList);
  }
  root.appendChild(healthCard);

  // 4. Two-Column Donuts
  const donutGrid = el("div", { className: "donut-grid" });

  const tokDistCard = el("section", { className: "dash-card" });
  tokDistCard.appendChild(
    el("div", { className: "dash-card-head" }, [
      el("h2", { className: "dash-card-title", text: isZh ? "Token 分布" : "Token Breakdown" })
    ])
  );
  const tokRows = [...s.byModel].sort((a, b) => b.totalTokens - a.totalTokens);
  tokDistCard.appendChild(
    buildDonutSection({
      slices: tokRows.map((m) => ({
        label: m.model,
        value: m.totalTokens,
        color: modelColors.get(m.model) || MODEL_PALETTE[0]
      })),
      centerValue: fmtDonutCenterNum(totalTok),
      centerLabel: "Token",
      rows: tokRows.map((m) => ({
        label: m.model,
        valueText: fmtNum(m.totalTokens),
        valueNum: m.totalTokens,
        color: modelColors.get(m.model) || MODEL_PALETTE[0]
      })),
      totalNum: totalTok,
      emptyText: isZh ? "暂无数据" : "No data",
      onClickLabel: (modelName) => {
        state.requestModelFilter = modelName;
        state.activeTab = "requests";
        host.onRerender();
      }
    })
  );

  const costDistCard = el("section", { className: "dash-card" });
  costDistCard.appendChild(
    el("div", { className: "dash-card-head" }, [
      el("h2", { className: "dash-card-title", text: isZh ? "费用分布" : "Cost Breakdown" })
    ])
  );
  const costRows = [...s.byModel].sort((a, b) => b.costUsd - a.costUsd);
  costDistCard.appendChild(
    buildDonutSection({
      slices: costRows.map((m) => ({
        label: m.model,
        value: m.costUsd,
        color: modelColors.get(m.model) || MODEL_PALETTE[0]
      })),
      centerValue: formatMoney(s.totalCostUsd, s),
      centerLabel: isZh ? `费用 (${s.currency})` : `Cost (${s.currency})`,
      rows: costRows.map((m) => ({
        label: m.model,
        valueText: formatMoney(m.costUsd, s),
        valueNum: m.costUsd,
        color: modelColors.get(m.model) || MODEL_PALETTE[0]
      })),
      totalNum: s.totalCostUsd,
      emptyText: isZh ? "暂无数据" : "No data",
      onClickLabel: (modelName) => {
        state.requestModelFilter = modelName;
        state.activeTab = "requests";
        host.onRerender();
      }
    })
  );

  donutGrid.append(tokDistCard, costDistCard);
  root.appendChild(donutGrid);

  // 5. Project Usage Breakdown
  const projCard = el("section", { className: "dash-card" });
  projCard.appendChild(
    el("div", { className: "dash-card-head" }, [
      el("h2", {
        className: "dash-card-title",
        text: isZh ? "项目用量统计" : "Project Usage Breakdown"
      }),
      buildSegPills(state.projectMetric, isZh, (m) => {
        state.projectMetric = m;
        host.onRerender();
      })
    ])
  );

  const projects = [...(s.byProject || [])].sort(
    (a, b) => metricValueOf(b, state.projectMetric) - metricValueOf(a, state.projectMetric)
  );
  if (projects.length === 0) {
    projCard.appendChild(
      el("div", {
        className: "empty-state",
        text: isZh ? "当前时间范围内暂无项目统计。" : "No project usage data."
      })
    );
  } else {
    const projTotal = projects.reduce((acc, p) => acc + metricValueOf(p, state.projectMetric), 0);
    const projLayout = el("div", { className: "project-layout" });

    const projDonutWrap = el("div", { className: "donut-svg-wrap" });
    projDonutWrap.appendChild(
      createDonutSvg(
        projects.map((p, idx) => ({
          label: p.projectName,
          value: metricValueOf(p, state.projectMetric),
          color: MODEL_PALETTE[idx % MODEL_PALETTE.length]
        }))
      )
    );
    const centerValText =
      state.projectMetric === "tokens"
        ? fmtDonutCenterNum(projTotal)
        : state.projectMetric === "requests"
          ? String(Math.round(projTotal))
          : formatMoney(projTotal, s);
    const centerLblText =
      state.projectMetric === "tokens"
        ? "Token"
        : state.projectMetric === "requests"
          ? isZh
            ? "请求"
            : "Req"
          : s.currency;
    projDonutWrap.appendChild(
      el("div", { className: "donut-center" }, [
        el("div", { className: "donut-center-val", text: centerValText }),
        el("div", { className: "donut-center-lbl", text: centerLblText })
      ])
    );

    const visibleLimit = 6;
    const visibleProjects = state.showAllProjects ? projects : projects.slice(0, visibleLimit);
    let maxBucket = 0;
    for (const p of visibleProjects) {
      for (const b of p.buckets) {
        maxBucket = Math.max(maxBucket, metricValueOf(b, state.projectMetric));
      }
    }

    const projListCol = el("div", { className: "project-list-col" });
    visibleProjects.forEach((p, idx) => {
      const color = MODEL_PALETTE[idx % MODEL_PALETTE.length];
      const val = metricValueOf(p, state.projectMetric);
      const sharePct = projTotal > 0 ? ((val / projTotal) * 100).toFixed(1) : "0.0";
      const item = el("div", {
        className: "project-item",
        title: isZh ? `点击查看 ${p.projectName} 的请求明细` : `Filter requests by ${p.projectName}`
      });
      item.addEventListener("click", () => {
        state.requestProjectFilter = p.projectName;
        state.activeTab = "requests";
        host.onRerender();
      });

      const dot = el("span", { className: "legend-dot" });
      dot.style.background = color;
      const topRow = el("div", { className: "project-item-top" }, [
        el("div", { className: "project-item-left" }, [
          dot,
          el("span", { className: "project-item-name", text: p.projectName }),
          el("span", { className: "project-item-share", text: `${sharePct}%` })
        ]),
        el("div", { className: "project-item-right" }, [
          el("span", {
            className: "project-item-primary",
            text: formatMetricValue(val, state.projectMetric, s)
          }),
          el("span", {
            className: "project-item-reqs",
            text: isZh ? `${p.requests} 次` : `${p.requests}x`
          }),
          el("span", { className: "drill-icon" }, [createDrillIcon()])
        ])
      ]);

      const strip = el("div", { className: "project-strip" });
      for (const b of p.buckets) {
        const bVal = metricValueOf(b, state.projectMetric);
        const lvl = getMetricLevel(bVal, maxBucket);
        const tip = `${fmtShortDateTime(b.startMs)} ~ ${fmtShortDateTime(b.endMs)}\nToken: ${fmtNum(b.tokens)} · ${isZh ? "请求" : "Req"}: ${b.requests} · ${isZh ? "费用" : "Cost"}: ${formatMoney(b.costUsd, s)}`;
        strip.appendChild(el("div", { className: `proj-slot hm-${lvl}`, title: tip }));
      }
      item.append(topRow, strip);
      projListCol.appendChild(item);
    });

    if (projects.length > visibleLimit) {
      const moreBtn = el("button", {
        className: "chip-btn",
        text: state.showAllProjects
          ? isZh
            ? "收起部分项目"
            : "Show Fewer"
          : isZh
            ? `展开全部 ${projects.length} 个项目`
            : `Show All ${projects.length} Projects`
      });
      moreBtn.style.alignSelf = "flex-start";
      moreBtn.addEventListener("click", () => {
        state.showAllProjects = !state.showAllProjects;
        host.onRerender();
      });
      projListCol.appendChild(moreBtn);
    }

    const axisRow = el("div", { className: "project-axis" });
    for (const lbl of s.projectAxisLabels || []) {
      axisRow.appendChild(el("span", { text: lbl }));
    }
    projListCol.appendChild(axisRow);

    projLayout.append(projDonutWrap, projListCol);
    projCard.appendChild(projLayout);
  }
  root.appendChild(projCard);

  // 6. Model Metrics Table
  const modelCard = el("section", { className: "dash-card" });
  modelCard.appendChild(
    el("div", { className: "dash-card-head" }, [
      el("h2", { className: "dash-card-title", text: isZh ? "模型数据" : "Model Metrics" })
    ])
  );
  if (s.byModel.length === 0) {
    modelCard.appendChild(
      el("div", { className: "empty-state", text: isZh ? "暂无模型调用记录。" : "No model usage records." })
    );
  } else {
    const tblWrap = el("div", { className: "table-wrap" });
    const table = el("table", { className: "dash-table" });
    const thead = el("thead");
    const headRow = el("tr");
    const cols: Array<[string, boolean]> = [
      [isZh ? "模型" : "Model", false],
      [isZh ? "请求次数" : "Requests", true],
      ["Token", true],
      [isZh ? "缓存命中" : "Cache Hit", true],
      [isZh ? "费用" : "Cost", true],
      [isZh ? "平均首字" : "Avg TTFT", true],
      [isZh ? "平均速度" : "Avg Speed", true],
      [isZh ? "峰值速度" : "Peak Speed", true]
    ];
    for (const [label, isNum] of cols) {
      headRow.appendChild(el("th", { className: isNum ? "num" : "", text: label }));
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = el("tbody");
    for (const m of s.byModel) {
      const tr = el("tr");
      const dot = el("span", { className: "legend-dot" });
      dot.style.background = modelColors.get(m.model) || MODEL_PALETTE[0];
      const drillBtn = el("button", {
        className: "drill-btn",
        title: isZh ? `查看 ${m.model} 的请求明细` : `Filter requests by ${m.model}`
      });
      drillBtn.appendChild(el("span", { className: "drill-icon" }, [createDrillIcon()]));
      drillBtn.addEventListener("click", () => {
        state.requestModelFilter = m.model;
        state.activeTab = "requests";
        host.onRerender();
      });

      const modelTd = el("td", {}, [
        el("div", { className: "model-cell" }, [dot, el("span", { text: m.model }), drillBtn])
      ]);

      const hitCls =
        m.cacheHitPercent >= 80
          ? "tone-ok-text"
          : m.cacheHitPercent >= 50
            ? "tone-warn-text"
            : "tone-err-text";

      tr.append(
        modelTd,
        el("td", { className: "num", text: m.requests.toLocaleString("en-US") }),
        el("td", { className: "num", text: fmtNum(m.totalTokens) }),
        el("td", { className: `num ${hitCls}`, text: `${m.cacheHitPercent.toFixed(1)}%` }),
        el("td", { className: "num", text: formatMoney(m.costUsd, s) }),
        el("td", { className: "num", text: fmtTtft(m.avgTtftMs) }),
        el("td", { className: "num", text: m.avgTps != null ? `${m.avgTps.toFixed(1)} tok/s` : "—" }),
        el("td", { className: "num", text: m.peakTps != null ? `${m.peakTps.toFixed(1)} tok/s` : "—" })
      );
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    tblWrap.appendChild(table);
    modelCard.appendChild(tblWrap);
  }
  root.appendChild(modelCard);
}

function renderRequestsTab(
  root: HTMLElement,
  s: DashboardSummary,
  isZh: boolean,
  host: DashboardRendererHost,
  modelColors: Map<string, string>
): void {
  const { state } = host;
  const card = el("section", { className: "dash-card" });

  const toolbar = el("div", { className: "subtab-toolbar" });
  const search = el("input", { className: "search-input" });
  search.id = "dash-req-search";
  search.type = "search";
  search.placeholder = isZh ? "搜索项目、模型或错误信息…" : "Filter by project, model or error...";
  search.value = state.requestQuery;
  search.addEventListener("input", () => {
    state.requestQuery = search.value;
    host.onRerender();
  });
  toolbar.appendChild(search);

  if (state.requestModelFilter) {
    const chip = el("button", {
      className: "filter-chip",
      text: `${isZh ? "模型" : "Model"}: ${state.requestModelFilter} ×`
    });
    chip.addEventListener("click", () => {
      state.requestModelFilter = null;
      host.onRerender();
    });
    toolbar.appendChild(chip);
  }

  if (state.requestProjectFilter) {
    const chip = el("button", {
      className: "filter-chip",
      text: `${isZh ? "项目" : "Project"}: ${state.requestProjectFilter} ×`
    });
    chip.addEventListener("click", () => {
      state.requestProjectFilter = null;
      host.onRerender();
    });
    toolbar.appendChild(chip);
  }

  const anomBtn = el("button", {
    className: `chip-btn${state.requestAnomalyOnly ? " active" : ""}`,
    text: isZh ? "仅异常 / 缓存断崖" : "Anomalies Only"
  });
  anomBtn.addEventListener("click", () => {
    state.requestAnomalyOnly = !state.requestAnomalyOnly;
    host.onRerender();
  });
  toolbar.appendChild(anomBtn);

  if (
    state.requestQuery ||
    state.requestModelFilter ||
    state.requestProjectFilter ||
    state.requestAnomalyOnly
  ) {
    const clearBtn = el("button", {
      className: "chip-btn",
      text: isZh ? "清除筛选" : "Clear"
    });
    clearBtn.addEventListener("click", () => {
      state.requestQuery = "";
      state.requestModelFilter = null;
      state.requestProjectFilter = null;
      state.requestAnomalyOnly = false;
      host.onRerender();
    });
    toolbar.appendChild(clearBtn);
  }

  const q = state.requestQuery.trim().toLowerCase();
  const filtered = s.recentRequests.filter((r) => {
    if (state.requestModelFilter && r.model !== state.requestModelFilter) return false;
    if (state.requestProjectFilter && r.projectName !== state.requestProjectFilter) return false;
    if (
      state.requestAnomalyOnly &&
      !r.isCacheDropAnomaly &&
      r.status !== "error" &&
      r.retries <= 0
    ) {
      return false;
    }
    if (q) {
      const hay = `${r.projectName} ${r.model} ${r.error} ${r.role}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  card.appendChild(
    el("div", { className: "dash-card-head" }, [
      el("h2", { className: "dash-card-title", text: isZh ? "请求事件明细" : "Request Events" }),
      el("span", {
        className: "dash-card-sub",
        text: isZh ? `显示 ${filtered.length} 条记录` : `${filtered.length} event(s)`
      })
    ])
  );
  card.appendChild(toolbar);

  if (filtered.length === 0) {
    card.appendChild(
      el("div", { className: "empty-state", text: isZh ? "没有匹配的请求事件。" : "No matching requests." })
    );
  } else {
    const wrap = el("div", { className: "table-wrap table-scroll" });
    const table = el("table", { className: "dash-table" });
    const thead = el("thead");
    const hr = el("tr");
    const headers: Array<[string, boolean]> = [
      [isZh ? "时间" : "Time", false],
      [isZh ? "项目" : "Project", false],
      [isZh ? "模型" : "Model", false],
      [isZh ? "新入 / 缓存 / 输出" : "In / Cache / Out", true],
      [isZh ? "缓存命中" : "Cache %", true],
      [isZh ? "首字" : "TTFT", true],
      [isZh ? "速度" : "Speed", true],
      [isZh ? "费用" : "Cost", true],
      [isZh ? "状态" : "Status", false],
      [isZh ? "操作" : "Actions", false]
    ];
    for (const [txt, isNum] of headers) {
      hr.appendChild(el("th", { className: isNum ? "num" : "", text: txt }));
    }
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = el("tbody");
    for (const r of filtered) {
      const tr = el("tr", {
        className: r.isCacheDropAnomaly || r.status === "error" ? "tr-anomaly" : ""
      });
      const dot = el("span", { className: "legend-dot" });
      dot.style.background = modelColors.get(r.model) || MODEL_PALETTE[0];

      const statusChildren: HTMLElement[] = [];
      if (r.status === "error") {
        statusChildren.push(
          el("span", { className: "badge err", text: isZh ? "失败" : "Error", title: r.error })
        );
      } else {
        statusChildren.push(el("span", { className: "badge ok", text: isZh ? "成功" : "OK" }));
      }
      if (r.retries > 0) {
        statusChildren.push(
          el("span", {
            className: "badge warn",
            text: isZh ? `重试×${r.retries}` : `Retry×${r.retries}`
          })
        );
      }
      if (r.isCacheDropAnomaly) {
        statusChildren.push(
          el("span", {
            className: "badge err",
            text: isZh ? "断崖" : "Drop",
            title: r.cacheDropDeltaHint || ""
          })
        );
      }

      const forkBtn = el("button", { className: "row-btn", text: "Fork" });
      forkBtn.addEventListener("click", () => host.onForkSession(r.conversationId));
      const mdBtn = el("button", { className: "row-btn", text: "MD" });
      mdBtn.addEventListener("click", () => host.onExportSession(r.conversationId));

      tr.append(
        el("td", { text: fmtShortDateTime(r.timestampMs) }),
        el("td", { text: r.projectName, title: r.projectName }),
        el("td", {}, [el("div", { className: "model-cell" }, [dot, el("span", { text: r.model })])]),
        el("td", {
          className: "num",
          text: `${fmtNum(r.inputTokens)} / ${fmtNum(r.cacheReadTokens)} / ${fmtNum(r.outputTokens)}`
        }),
        el("td", {
          className: `num${r.isCacheDropAnomaly ? " tone-err-text" : ""}`,
          text: r.cacheHitPercent != null ? `${r.cacheHitPercent}%` : "—"
        }),
        el("td", { className: "num", text: fmtTtft(r.ttftMs) }),
        el("td", { className: "num", text: r.tps != null ? `${r.tps} tok/s` : "—" }),
        el("td", { className: "num", text: formatMoney(r.costUsd, s) }),
        el("td", {}, [el("div", { className: "row-actions" }, statusChildren)]),
        el("td", {}, [el("div", { className: "row-actions" }, [forkBtn, mdBtn])])
      );
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    card.appendChild(wrap);
  }

  root.appendChild(card);
}

function renderErrorsTab(
  root: HTMLElement,
  s: DashboardSummary,
  isZh: boolean,
  host: DashboardRendererHost,
  modelColors: Map<string, string>
): void {
  const { state } = host;
  const card = el("section", { className: "dash-card" });
  const rows = s.errorRows || [];

  const toolbar = el("div", { className: "subtab-toolbar" });
  const filters: Array<[ErrorFilterKind, string]> = [
    ["all", isZh ? `全部 (${rows.length})` : `All (${rows.length})`],
    ["error", isZh ? "请求失败" : "Failed"],
    ["retry", isZh ? "含重试" : "Retries"],
    ["cacheDrop", isZh ? "缓存断崖" : "Cache Drops"]
  ];
  for (const [k, label] of filters) {
    const btn = el("button", {
      className: `chip-btn${state.errorFilter === k ? " active" : ""}`,
      text: label
    });
    btn.addEventListener("click", () => {
      state.errorFilter = k;
      host.onRerender();
    });
    toolbar.appendChild(btn);
  }

  const filtered = rows.filter((r) => {
    if (state.errorFilter === "error") return r.status === "error";
    if (state.errorFilter === "retry") return r.retries > 0;
    if (state.errorFilter === "cacheDrop") return r.isCacheDropAnomaly;
    return true;
  });

  card.appendChild(
    el("div", { className: "dash-card-head" }, [
      el("h2", { className: "dash-card-title", text: isZh ? "错误与异常事件" : "Errors & Anomalies" }),
      el("span", {
        className: "dash-card-sub",
        text: isZh ? `共 ${filtered.length} 条记录` : `${filtered.length} item(s)`
      })
    ])
  );
  card.appendChild(toolbar);

  if (filtered.length === 0) {
    card.appendChild(
      el("div", {
        className: "empty-state",
        text: isZh ? "太棒了，当前时间范围内没有错误或异常事件。" : "No errors or anomalies in this range."
      })
    );
  } else {
    const wrap = el("div", { className: "table-wrap table-scroll" });
    const table = el("table", { className: "dash-table" });
    const thead = el("thead");
    const hr = el("tr");
    for (const h of [
      isZh ? "时间" : "Time",
      isZh ? "项目" : "Project",
      isZh ? "模型" : "Model",
      isZh ? "类型" : "Type",
      isZh ? "详情" : "Detail",
      isZh ? "操作" : "Action"
    ]) {
      hr.appendChild(el("th", { text: h }));
    }
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = el("tbody");
    for (const r of filtered) {
      const tr = el("tr");
      const dot = el("span", { className: "legend-dot" });
      dot.style.background = modelColors.get(r.model) || MODEL_PALETTE[0];

      const badges: HTMLElement[] = [];
      if (r.status === "error") badges.push(el("span", { className: "badge err", text: isZh ? "失败" : "Error" }));
      if (r.retries > 0) badges.push(el("span", { className: "badge warn", text: isZh ? `重试×${r.retries}` : `Retry×${r.retries}` }));
      if (r.isCacheDropAnomaly) badges.push(el("span", { className: "badge warn", text: isZh ? "缓存断崖" : "Cache Drop" }));

      const detailText =
        r.error ||
        r.cacheDropDeltaHint ||
        (r.retries > 0
          ? isZh
            ? `请求期间发生 ${r.retries} 次自动重试`
            : `${r.retries} automatic retry attempt(s)`
          : "—");

      const copyBtn = el("button", {
        className: "row-btn",
        text: state.copiedRowId === r.id ? (isZh ? "已复制" : "Copied") : isZh ? "复制" : "Copy"
      });
      copyBtn.addEventListener("click", () => {
        host.onCopyText(detailText);
        state.copiedRowId = r.id;
        host.onRerender();
        setTimeout(() => {
          if (state.copiedRowId === r.id) {
            state.copiedRowId = null;
            host.onRerender();
          }
        }, 1600);
      });

      tr.append(
        el("td", { text: fmtShortDateTime(r.timestampMs) }),
        el("td", { text: r.projectName }),
        el("td", {}, [el("div", { className: "model-cell" }, [dot, el("span", { text: r.model })])]),
        el("td", {}, [el("div", { className: "row-actions" }, badges)]),
        el("td", { className: "err-detail-cell", text: detailText }),
        el("td", {}, [copyBtn])
      );
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    card.appendChild(wrap);
  }

  root.appendChild(card);
}

function getPctColor(pct: number): string {
  if (pct >= 50) return "#16a34a";
  if (pct >= 20) return "#d97706";
  return "#dc2626";
}

function renderQuotaPill(
  label: string,
  pct: number | undefined,
  resetIso: string | undefined
): HTMLElement {
  const pill = el("div", { className: "q-pill" });
  const validPct =
    pct != null && Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : null;
  const pctEl = el("span", {
    className: "q-pill-pct",
    text: validPct != null ? `${validPct}%` : "—"
  });
  if (validPct != null) {
    pctEl.style.color = getPctColor(validPct);
  }

  pill.appendChild(
    el("div", { className: "q-pill-top" }, [
      el("span", { className: "q-pill-label", text: label }),
      el("span", { className: "q-pill-meta" }, [
        el("span", { className: "q-pill-reset", text: fmtResetRemaining(resetIso) }),
        pctEl
      ])
    ])
  );

  const bar = el("div", { className: "q-pill-bar" });
  const fill = el("div", { className: "q-pill-fill" });
  fill.style.width = `${validPct ?? 0}%`;
  fill.style.background = validPct != null ? getPctColor(validPct) : "transparent";
  bar.appendChild(fill);
  pill.appendChild(bar);
  return pill;
}

function renderQuotaTab(
  root: HTMLElement,
  s: DashboardSummary,
  isZh: boolean,
  host: DashboardRendererHost
): void {
  const card = el("section", { className: "dash-card" });
  const accounts: DashboardAccountQuotaSummary[] = s.accounts || [];

  const isRefreshing = Boolean(host.refreshingQuotas);
  const prog = host.refreshProgress;
  const refreshText = isRefreshing
    ? prog && prog.total > 0
      ? isZh
        ? `刷新中 (${prog.completed}/${prog.total})`
        : `Refreshing (${prog.completed}/${prog.total})`
      : isZh
        ? "刷新中…"
        : "Refreshing..."
    : isZh
      ? "刷新全部额度"
      : "Refresh All Quotas";

  const refreshIco = svgEl("svg", {
    width: 13,
    height: 13,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 2.2,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    class: "dash-refresh-ico",
    "aria-hidden": "true"
  });
  refreshIco.appendChild(svgEl("path", { d: "M21 12a9 9 0 1 1-2.64-6.36" }));
  refreshIco.appendChild(svgEl("polyline", { points: "21 3 21 9 15 9" }));

  const refreshBtn = el("button", {
    className: isRefreshing ? "primary-btn is-refreshing" : "primary-btn"
  });
  refreshBtn.type = "button";
  refreshBtn.disabled = isRefreshing;
  refreshBtn.append(refreshIco, el("span", { text: refreshText }));
  refreshBtn.addEventListener("click", () => {
    if (!isRefreshing) host.onRefreshQuotas();
  });

  card.appendChild(
    el("div", { className: "dash-card-head" }, [
      el("h2", {
        className: "dash-card-title",
        text: isZh ? `账号额度总览 (${accounts.length})` : `Account Quotas (${accounts.length})`
      }),
      refreshBtn
    ])
  );

  if (accounts.length === 0) {
    card.appendChild(
      el("div", {
        className: "empty-state",
        text: isZh ? "暂无已保存账号，请在「账号」页添加或导入账号。" : "No saved accounts yet."
      })
    );
  } else {
    const grid = el("div", { className: "quota-cards-grid" });
    for (const acc of accounts) {
      const cls = `quota-acc-card${acc.isCurrent ? " current" : ""}${acc.isDisabled ? " disabled" : ""}`;
      const accCard = el("div", { className: cls });

      const badges: HTMLElement[] = [];
      if (acc.tier) badges.push(el("span", { className: "badge ide", text: acc.tier }));
      if (acc.isCurrent) badges.push(el("span", { className: "badge ok", text: isZh ? "当前" : "ACTIVE" }));
      if (acc.isDisabled) badges.push(el("span", { className: "badge err", text: isZh ? "已禁用" : "DISABLED" }));

      accCard.appendChild(
        el("div", { className: "quota-acc-head" }, [
          el("span", {
            className: "quota-acc-email",
            text: acc.customLabel ? `${acc.customLabel} (${acc.email})` : acc.email,
            title: acc.email
          }),
          el("div", { className: "quota-acc-badges" }, badges)
        ])
      );

      if (acc.quotaError) {
        accCard.appendChild(el("div", { className: "tone-err-text", text: acc.quotaError }));
      } else {
        const gGroup: QuotaGroupSummary | undefined = acc.quotaGroups.find((g) => g.key === "gemini");
        const cGroup: QuotaGroupSummary | undefined = acc.quotaGroups.find((g) => g.key === "claude");
        const pillGrid = el("div", { className: "quota-pill-grid" }, [
          renderQuotaPill("G 5H", gGroup?.fiveHourPercent, gGroup?.fiveHourResetTime),
          renderQuotaPill("C 5H", cGroup?.fiveHourPercent, cGroup?.fiveHourResetTime),
          renderQuotaPill(isZh ? "G 周" : "G Wk", gGroup?.weeklyPercent, gGroup?.weeklyResetTime),
          renderQuotaPill(isZh ? "C 周" : "C Wk", cGroup?.weeklyPercent, cGroup?.weeklyResetTime)
        ]);
        accCard.appendChild(pillGrid);
      }

      grid.appendChild(accCard);
    }
    card.appendChild(grid);
  }

  root.appendChild(card);
}

function renderPricingTab(root: HTMLElement, s: DashboardSummary, isZh: boolean): void {
  const card = el("section", { className: "dash-card" });
  const rates = s.pricingRates || [];
  const meta = CURRENCY_META[s.currency] ?? CURRENCY_META.USD;
  const fx = (s.fxRates || DEFAULT_FX_RATES)[meta.code] ?? meta.fallback;

  const subText =
    meta.code === "USD"
      ? isZh
        ? "单位：每百万 Token (USD)"
        : "Per 1M tokens (USD)"
      : isZh
        ? `当前币种：${meta.code}（估算汇率 1 USD ≈ ${fx.toFixed(2)} ${meta.code}，每百万 Token）`
        : `Currency: ${meta.code} (1 USD ≈ ${fx.toFixed(2)} ${meta.code}, per 1M tokens)`;

  card.appendChild(
    el("div", { className: "dash-card-head" }, [
      el("h2", { className: "dash-card-title", text: isZh ? "模型参考价格表" : "Model Pricing Reference" }),
      el("span", { className: "dash-card-sub", text: subText })
    ])
  );

  const wrap = el("div", { className: "table-wrap" });
  const table = el("table", { className: "dash-table" });
  const thead = el("thead");
  const hr = el("tr");
  for (const [txt, isNum] of [
    [isZh ? "模型名称" : "Model", false],
    [isZh ? "新输入 / 1M" : "Input / 1M", true],
    [isZh ? "缓存读取 / 1M" : "Cache Read / 1M", true],
    [isZh ? "输出 / 1M" : "Output / 1M", true]
  ] as Array<[string, boolean]>) {
    hr.appendChild(el("th", { className: isNum ? "num" : "", text: txt }));
  }
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = el("tbody");
  for (const r of rates) {
    const tr = el("tr");
    tr.append(
      el("td", { text: r.model }),
      el("td", { className: "num", text: formatMoney(r.inputPerM, s) }),
      el("td", { className: "num tone-ok-text", text: formatMoney(r.cachePerM, s) }),
      el("td", { className: "num", text: formatMoney(r.outputPerM, s) })
    );
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  card.appendChild(wrap);
  root.appendChild(card);
}

export function renderDashboardView(root: HTMLElement, host: DashboardRendererHost): void {
  const isZh = host.locale === "zh-CN";
  const s = host.summary;
  const { state } = host;

  const shell = el("div", {
    className: `dash-shell${host.embedded ? " embedded" : ""}`
  });

  // Top Header Bar
  const topbar = el("header", {
    className: `dash-topbar${host.embedded ? " embedded" : ""}`
  });

  if (!host.embedded) {
    topbar.appendChild(
      el("div", { className: "dash-brand" }, [
        el("span", { className: "dash-brand-icon" }, [createSlidersIcon()]),
        el("span", { text: "OnlyTools" })
      ])
    );
  }

  const tabsNav = el("nav", { className: "dash-tabs" });
  const errorCount = (s?.errorRows || []).length;
  const tabDefs: Array<{ key: DashTab; label: string; count?: number }> = [
    { key: "overview", label: isZh ? "概览" : "Overview" },
    ...(host.embedded && host.renderLiveSession
      ? [{ key: "session" as DashTab, label: isZh ? "实时会话" : "Live Session" }]
      : []),
    { key: "requests", label: isZh ? "请求事件" : "Requests" },
    { key: "errors", label: isZh ? "错误事件" : "Errors", count: errorCount },
    { key: "quota", label: isZh ? "额度" : "Quota" },
    { key: "pricing", label: isZh ? "价格" : "Pricing" }
  ];

  for (const t of tabDefs) {
    const btn = el("button", {
      className: `dash-tab${state.activeTab === t.key ? " active" : ""}`
    });
    btn.type = "button";
    btn.appendChild(el("span", { text: t.label }));
    if (t.count && t.count > 0) {
      btn.appendChild(el("span", { className: "dash-tab-count", text: String(t.count) }));
    }
    btn.addEventListener("click", () => {
      state.activeTab = t.key;
      host.onRerender();
    });
    tabsNav.appendChild(btn);
  }

  const topActions = el("div", { className: "dash-topbar-actions" });
  if (host.embedded && host.onOpenStandalone) {
    const popBtn = el("button", {
      className: "icon-action-btn",
      title: isZh ? "在独立标签页放大查看大看板" : "Open in Editor Tab"
    });
    popBtn.type = "button";
    popBtn.appendChild(createDrillIcon());
    popBtn.addEventListener("click", () => host.onOpenStandalone?.());
    topActions.appendChild(popBtn);
  }

  const refreshBtn = el("button", {
    className: "icon-action-btn",
    title: isZh ? "刷新 IDE 用量统计" : "Refresh IDE Usage Dashboard"
  });
  refreshBtn.type = "button";
  refreshBtn.appendChild(createRefreshIcon());
  refreshBtn.addEventListener("click", () => host.onRefresh());
  topActions.appendChild(refreshBtn);

  topbar.append(tabsNav, topActions);
  shell.appendChild(topbar);

  // Live Session Sub-Tab (Sidebar Embedded)
  if (host.embedded && state.activeTab === "session" && host.renderLiveSession) {
    const sessionHost = el("div", { className: "dash-live-session-wrap" });
    host.renderLiveSession(sessionHost);
    shell.appendChild(sessionHost);
    root.appendChild(shell);
    return;
  }

  // Progressive async progress bar when scanning in background
  if (host.progress && !host.progress.done) {
    const { scanned, total, fromCache } = host.progress;
    const pct = total > 0 ? Math.min(100, Math.max(6, Math.round((scanned / total) * 100))) : 0;
    const msgText =
      total > 0
        ? s
          ? isZh
            ? `正在增量同步 IDE 会话数据 (${scanned} / ${total})…`
            : `Syncing IDE sessions (${scanned} / ${total})...`
          : isZh
            ? `正在异步扫描 IDE 会话 (${scanned} / ${total})…`
            : `Scanning IDE sessions (${scanned} / ${total})...`
        : fromCache
          ? isZh
            ? "已先展示上次缓存，正在后台增量校验最新 IDE 会话…"
            : "Showing cached snapshot while refreshing IDE sessions..."
          : isZh
            ? "正在异步准备 IDE 会话索引…"
            : "Preparing IDE session scan...";
    const track = el("div", { className: "dash-progress-track" });
    const fill = el("div", {
      className: `dash-progress-fill${total === 0 ? " indeterminate" : ""}`
    });
    if (total > 0) {
      fill.style.width = `${pct}%`;
    }
    track.appendChild(fill);
    shell.appendChild(
      el("div", { className: "dash-progress-strip" }, [
        el("span", { className: "dash-progress-text", text: msgText }),
        track
      ])
    );
  }

  if (!s) {
    const skel = el("div", { className: "dash-skeleton" }, [
      el("div", { className: "kpi-grid" }, [
        el("div", { className: "kpi-card dash-skel-card" }, [
          el("div", { className: "dash-skel-line short" }),
          el("div", { className: "dash-skel-line big" }),
          el("div", { className: "dash-skel-line mid" })
        ]),
        el("div", { className: "kpi-card dash-skel-card" }, [
          el("div", { className: "dash-skel-line short" }),
          el("div", { className: "dash-skel-line big" }),
          el("div", { className: "dash-skel-line mid" })
        ]),
        el("div", { className: "kpi-card dash-skel-card" }, [
          el("div", { className: "dash-skel-line short" }),
          el("div", { className: "dash-skel-line big" }),
          el("div", { className: "dash-skel-line mid" })
        ])
      ]),
      el("div", { className: "dash-card dash-skel-block" }),
      el("div", { className: "dash-card dash-skel-block sm" })
    ]);
    shell.appendChild(skel);
    root.appendChild(shell);
    return;
  }

  const modelColors = new Map<string, string>();
  s.byModel.forEach((m: DashboardModelRow, idx: number) => {
    modelColors.set(m.model, MODEL_PALETTE[idx % MODEL_PALETTE.length]);
  });

  // Filter Bar (IDE-only indicator replacing 2.0 Hub toggle)
  if (state.activeTab !== "quota") {
    const filterBar = el("div", { className: "dash-filterbar" });

    if (state.activeTab !== "pricing") {
      const rangeSelect = el("select", { className: "pill-select" });
      const ranges: Array<[DashboardTimeRange, string]> = [
        ...(s.hasCycleWindow
          ? ([[
              "cycle",
              isZh ? "本轮周限额内用量" : "Current Weekly Cycle"
            ]] as Array<[DashboardTimeRange, string]>)
          : []),
        ["24h", isZh ? "最近 24 小时" : "Last 24 Hours"],
        ["7d", isZh ? "最近 7 天" : "Last 7 Days"],
        ["30d", isZh ? "最近 30 天" : "Last 30 Days"],
        ["all", isZh ? "全部历史" : "All History"]
      ];
      for (const [val, label] of ranges) {
        const opt = el("option", { text: label });
        opt.value = val;
        if (s.range === val) opt.selected = true;
        rangeSelect.appendChild(opt);
      }
      rangeSelect.addEventListener("change", () => {
        host.onSetFilter({ range: rangeSelect.value as DashboardTimeRange });
      });

      const curSelect = el("select", { className: "pill-select" });
      for (const code of Object.keys(CURRENCY_META)) {
        const opt = el("option", { text: code });
        opt.value = code;
        if (s.currency === code) opt.selected = true;
        curSelect.appendChild(opt);
      }
      curSelect.addEventListener("change", () => {
        host.onSetFilter({ currency: curSelect.value });
      });

      const idePill = el("span", {
        className: "ide-only-pill",
        title: isZh
          ? "仅读取 Antigravity IDE 本地会话数据，不与 Antigravity 2.0 混合统计"
          : "Strictly IDE-only data (isolated from Antigravity 2.0)"
      }, [
        el("span", { className: "ide-only-dot" }),
        el("span", { text: isZh ? "仅 IDE 数据" : "IDE Only" })
      ]);

      const resetSuffix =
        s.range === "cycle" && s.cycleResetAtMs
          ? isZh
            ? ` (${fmtShortDateTime(s.cycleResetAtMs)} 重置)`
            : ` (Resets ${fmtShortDateTime(s.cycleResetAtMs)})`
          : "";
      const stampText = `${fmtDateTime(s.rangeStartMs)} - ${isZh ? "现在" : "Now"}${resetSuffix}`;

      filterBar.append(
        rangeSelect,
        curSelect,
        idePill,
        el("span", { className: "range-stamp", text: stampText })
      );
    } else {
      const curSelect = el("select", { className: "pill-select" });
      for (const code of Object.keys(CURRENCY_META)) {
        const opt = el("option", { text: code });
        opt.value = code;
        if (s.currency === code) opt.selected = true;
        curSelect.appendChild(opt);
      }
      curSelect.addEventListener("change", () => {
        host.onSetFilter({ currency: curSelect.value });
      });
      filterBar.appendChild(curSelect);
    }

    shell.appendChild(filterBar);
  }

  if (state.activeTab === "overview") {
    renderOverview(shell, s, isZh, host, modelColors);
  } else if (state.activeTab === "requests") {
    renderRequestsTab(shell, s, isZh, host, modelColors);
  } else if (state.activeTab === "errors") {
    renderErrorsTab(shell, s, isZh, host, modelColors);
  } else if (state.activeTab === "quota") {
    renderQuotaTab(shell, s, isZh, host);
  } else {
    renderPricingTab(shell, s, isZh);
  }

  root.appendChild(shell);
}
