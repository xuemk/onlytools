import * as https from "node:https";
import * as path from "node:path";
import { OnlyToolsPaths, readJsonSafe, writeJsonAtomicUtf8 } from "../../core/paths";
import { listConversationDbFiles, readConversationMetrics } from "../../core/trajectoryDb";
import {
  DashboardAccountQuotaSummary,
  DashboardHeatmapCell,
  DashboardHeatmapDay,
  DashboardHealthSlot,
  DashboardModelHealthRow,
  DashboardModelRow,
  DashboardProjectBucket,
  DashboardProjectRow,
  DashboardRequestRow,
  DashboardSparkBucket,
  DashboardSummary,
  DashboardTimeRange
} from "../../types";
import {
  CURRENCY_META,
  DEFAULT_FX_RATES,
  estimateRequestCostUsd,
  getDisplayModelPricingRates
} from "./pricing";

interface FxCacheFile {
  updatedAt: number;
  rates: Record<string, number>;
}

interface DiskDashboardCacheFile {
  entries: Record<string, { updatedAt: number; summary: DashboardSummary }>;
}

export interface DashboardLoadProgress {
  scanned: number;
  total: number;
  done: boolean;
  fromCache?: boolean;
}

const FX_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const KPI_SPARK_BUCKETS = 24;
const HEATMAP_ROWS = 7;
const HEATMAP_COLS = 52;
const HEALTH_SLOTS = 32;
const PROJECT_SLOTS = 28;
const MAX_CACHED_KEYS = 8;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatAxisTick(ms: number, spanMs: number): string {
  const d = new Date(ms);
  if (spanMs <= 48 * 3600_000) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
}

function formatTooltipRange(startMs: number, endMs: number, spanMs: number): string {
  const ds = new Date(startMs);
  const de = new Date(endMs);
  const startPrefix = `${pad2(ds.getMonth() + 1)}/${pad2(ds.getDate())} ${pad2(ds.getHours())}:${pad2(ds.getMinutes())}`;
  if (spanMs <= 48 * 3600_000) {
    return `${startPrefix} ~ ${pad2(de.getHours())}:${pad2(de.getMinutes())}`;
  }
  return `${ds.getFullYear()}/${startPrefix} ~ ${pad2(de.getMonth() + 1)}/${pad2(de.getDate())} ${pad2(de.getHours())}:${pad2(de.getMinutes())}`;
}

function clampBucketIndex(ts: number, spanStart: number, spanMs: number, count: number): number {
  const ratio = (ts - spanStart) / spanMs;
  const idx = Math.floor(ratio * count);
  return Math.max(0, Math.min(count - 1, idx));
}

export class DashboardService {
  private readonly summaryCache = new Map<
    string,
    { updatedAt: number; summary: DashboardSummary }
  >();
  private diskCacheLoaded = false;

  constructor(private readonly paths: OnlyToolsPaths) {}

  private cachePath(): string {
    return path.join(this.paths.dataRoot, "dashboard-cache.json");
  }

  private cacheKey(range: DashboardTimeRange, includeHub: boolean, currency: string): string {
    return `${range}|${includeHub ? "all" : "ide"}|${currency}`;
  }

  private ensureDiskCacheLoaded(): void {
    if (this.diskCacheLoaded) return;
    this.diskCacheLoaded = true;
    try {
      const parsed = readJsonSafe<DiskDashboardCacheFile>(this.cachePath());
      if (parsed?.entries && typeof parsed.entries === "object") {
        for (const [k, v] of Object.entries(parsed.entries)) {
          if (v?.summary && typeof v.updatedAt === "number") {
            this.summaryCache.set(k, v);
          }
        }
      }
    } catch {
      // ignore cache load failure
    }
  }

  private persistSummaryCache(
    key: string,
    summary: DashboardSummary
  ): void {
    this.ensureDiskCacheLoaded();
    // Strip accounts & keep heatmapDays compact when persisting disk cache
    const stripped: DashboardSummary = { ...summary, accounts: undefined };
    this.summaryCache.set(key, { updatedAt: Date.now(), summary: stripped });
    if (this.summaryCache.size > MAX_CACHED_KEYS) {
      const oldestKey = this.summaryCache.keys().next().value;
      if (oldestKey) this.summaryCache.delete(oldestKey);
    }
    try {
      const entries: Record<string, { updatedAt: number; summary: DashboardSummary }> = {};
      for (const [k, v] of this.summaryCache.entries()) {
        entries[k] = v;
      }
      writeJsonAtomicUtf8(this.cachePath(), { entries });
    } catch {
      // non-fatal
    }
  }

  public getCachedSummary(options: {
    range: DashboardTimeRange;
    includeHub: boolean;
    currency: string;
    accounts?: DashboardAccountQuotaSummary[];
  }): DashboardSummary | null {
    this.ensureDiskCacheLoaded();
    const key = this.cacheKey(options.range, options.includeHub, options.currency);
    const hit = this.summaryCache.get(key);
    if (!hit) return null;
    return {
      ...hit.summary,
      fxRates: this.getFxRates(),
      accounts: options.accounts
    };
  }

  public getFxRates(): Record<string, number> {
    const cached = readJsonSafe<FxCacheFile>(this.paths.fxCachePath);
    if (cached?.rates && typeof cached.rates === "object") {
      return { ...DEFAULT_FX_RATES, ...cached.rates };
    }
    return { ...DEFAULT_FX_RATES };
  }

  public async refreshFxRatesIfStale(): Promise<Record<string, number>> {
    const cached = readJsonSafe<FxCacheFile>(this.paths.fxCachePath);
    if (cached && Date.now() - cached.updatedAt < FX_CACHE_TTL_MS && cached.rates) {
      return { ...DEFAULT_FX_RATES, ...cached.rates };
    }
    try {
      const json = await fetchJson("https://open.er-api.com/v6/latest/USD", 5000);
      const rawRates = json?.rates as Record<string, unknown> | undefined;
      if (rawRates && typeof rawRates === "object") {
        const nextRates: Record<string, number> = { ...DEFAULT_FX_RATES };
        for (const [code, meta] of Object.entries(CURRENCY_META)) {
          if (code === "USD") {
            nextRates.USD = 1;
            continue;
          }
          const val = Number(rawRates[code]);
          if (Number.isFinite(val) && val >= meta.min && val <= meta.max) {
            nextRates[code] = val;
          }
        }
        writeJsonAtomicUtf8(this.paths.fxCachePath, {
          updatedAt: Date.now(),
          rates: nextRates
        });
        return nextRates;
      }
    } catch {
      // ignore FX lookup errors and preserve fallback rates
    }
    return this.getFxRates();
  }

  private resolveWindowConfig(options: {
    range: DashboardTimeRange;
    cycleStartMs?: number | null;
    cycleResetAtMs?: number | null;
  }) {
    const now = Date.now();
    const cycleResetAtMs =
      options.cycleResetAtMs && Number.isFinite(options.cycleResetAtMs)
        ? options.cycleResetAtMs
        : null;
    const cycleStartMs =
      options.cycleStartMs && Number.isFinite(options.cycleStartMs)
        ? options.cycleStartMs
        : null;
    const hasCycleWindow = Boolean(
      cycleStartMs !== null && cycleResetAtMs !== null && cycleResetAtMs > cycleStartMs
    );

    const effectiveRange: DashboardTimeRange =
      options.range === "cycle" && !hasCycleWindow ? "7d" : options.range;

    const cutoffMs =
      effectiveRange === "cycle" && cycleStartMs !== null
        ? cycleStartMs
        : effectiveRange === "24h"
          ? now - 24 * 3600_000
          : effectiveRange === "7d"
            ? now - 7 * 86400_000
            : effectiveRange === "30d"
              ? now - 30 * 86400_000
              : 0;

    return { now, cycleResetAtMs, cycleStartMs, hasCycleWindow, effectiveRange, cutoffMs };
  }

  private appendConversationSnap(params: {
    dbPath: string;
    conversationId: string;
    source: "ide" | "hub";
    overrideTitle?: string;
    cutoffMs: number;
    matchedConversations: Set<string>;
    allRows: DashboardRequestRow[];
    heatmapByDay: Map<string, { requests: number; tokens: number; costUsd: number }>;
  }): void {
    const snap = readConversationMetrics(
      params.dbPath,
      params.conversationId,
      params.source,
      params.overrideTitle
    );
    if (!snap) return;

    for (const g of snap.generations) {
      const ts = g.timestampMs ?? snap.updatedAtMs;
      const { costUsd, cacheSavingsUsd } = estimateRequestCostUsd({
        modelName: g.modelName,
        role: g.role,
        timestampMs: ts,
        inputTokens: g.inputTokens,
        cacheReadTokens: g.cacheReadTokens,
        outputTokens: g.outputTokens
      });

      if (ts && Number.isFinite(ts)) {
        const dayKey = new Date(ts).toISOString().slice(0, 10);
        const dayAgg = params.heatmapByDay.get(dayKey) || { requests: 0, tokens: 0, costUsd: 0 };
        dayAgg.requests += 1;
        dayAgg.tokens += g.inputTokens + g.cacheReadTokens + g.outputTokens;
        dayAgg.costUsd += costUsd ?? 0;
        params.heatmapByDay.set(dayKey, dayAgg);
      }

      if (params.cutoffMs > 0 && ts < params.cutoffMs) {
        continue;
      }

      params.matchedConversations.add(snap.conversationId);
      params.allRows.push({
        id: g.requestId || `${snap.conversationId}:${g.index}`,
        conversationId: snap.conversationId,
        source: snap.source,
        projectName: snap.workspaceName || snap.title || "Workspace",
        timestampMs: ts,
        model: g.modelName || "Unknown",
        role: g.role || "-",
        inputTokens: g.inputTokens,
        cacheReadTokens: g.cacheReadTokens,
        outputTokens: g.outputTokens,
        thinkingTokens: g.thinkingTokens,
        cacheHitPercent: g.cacheHitPercent,
        isCacheDropAnomaly: Boolean(g.isCacheDropAnomaly),
        cacheDropDeltaHint: g.cacheDropDeltaHint,
        ttftMs: g.ttftMs,
        tps: g.tps,
        durationMs: g.durationMs,
        costUsd,
        cacheSavingsUsd,
        status: g.status,
        error: g.error,
        retries: g.retries
      });
    }
  }

  private finalizeSummary(params: {
    now: number;
    requestedRange: DashboardTimeRange;
    cutoffMs: number;
    hasCycleWindow: boolean;
    cycleResetAtMs: number | null;
    includeHub: boolean;
    currency: string;
    fxRates: Record<string, number>;
    matchedConversations: Set<string>;
    allRows: DashboardRequestRow[];
    heatmapByDay: Map<string, { requests: number; tokens: number; costUsd: number }>;
    accounts?: DashboardAccountQuotaSummary[];
  }): DashboardSummary {
    const sortedRows = [...params.allRows].sort(
      (a, b) => (b.timestampMs ?? 0) - (a.timestampMs ?? 0)
    );

    const rangeEndMs = params.now;
    const validTimestamps = sortedRows
      .map((r) => r.timestampMs)
      .filter((t): t is number => t != null && Number.isFinite(t) && t > 0);
    const minRowTs = validTimestamps.length > 0 ? Math.min(...validTimestamps) : null;
    const rangeStartMs =
      params.cutoffMs > 0
        ? Math.min(params.cutoffMs, rangeEndMs - 60_000)
        : minRowTs !== null
          ? Math.min(minRowTs, rangeEndMs - 3600_000)
          : rangeEndMs - 7 * 86400_000;
    const spanMs = Math.max(60_000, rangeEndMs - rangeStartMs);

    let errorRequests = 0;
    let retryErrors = 0;
    let totalInputTokens = 0;
    let totalCacheReadTokens = 0;
    let totalOutputTokens = 0;
    let totalThinkingTokens = 0;
    let cacheDropCount = 0;
    let totalCostUsd = 0;
    let totalCacheSavingsUsd = 0;
    const ttftAll: number[] = [];
    const tpsAll: number[] = [];

    const modelAgg = new Map<
      string,
      {
        requests: number;
        errors: number;
        retries: number;
        inputTokens: number;
        cacheReadTokens: number;
        outputTokens: number;
        ttfts: number[];
        tpss: number[];
        costUsd: number;
        healthSlots: DashboardHealthSlot[];
      }
    >();

    const projectAgg = new Map<
      string,
      {
        requests: number;
        tokens: number;
        costUsd: number;
        buckets: DashboardProjectBucket[];
      }
    >();

    const makeHealthSlots = (): DashboardHealthSlot[] =>
      Array.from({ length: HEALTH_SLOTS }, (_, i) => ({
        startMs: rangeStartMs + (spanMs * i) / HEALTH_SLOTS,
        endMs: rangeStartMs + (spanMs * (i + 1)) / HEALTH_SLOTS,
        total: 0,
        errors: 0,
        retries: 0,
        state: "empty" as const
      }));

    const makeProjectBuckets = (): DashboardProjectBucket[] =>
      Array.from({ length: PROJECT_SLOTS }, (_, i) => ({
        startMs: rangeStartMs + (spanMs * i) / PROJECT_SLOTS,
        endMs: rangeStartMs + (spanMs * (i + 1)) / PROJECT_SLOTS,
        requests: 0,
        tokens: 0,
        costUsd: 0
      }));

    const kpiSeries: DashboardSparkBucket[] = Array.from({ length: KPI_SPARK_BUCKETS }, (_, i) => ({
      startMs: rangeStartMs + (spanMs * i) / KPI_SPARK_BUCKETS,
      endMs: rangeStartMs + (spanMs * (i + 1)) / KPI_SPARK_BUCKETS,
      requests: 0,
      tokens: 0,
      costUsd: 0
    }));

    const totalHeatSlots = HEATMAP_ROWS * HEATMAP_COLS;
    const heatCells: DashboardHeatmapCell[] = Array.from({ length: totalHeatSlots }, (_, idx) => {
      const col = Math.floor(idx / HEATMAP_ROWS);
      const row = idx % HEATMAP_ROWS;
      const startMs = rangeStartMs + (spanMs * idx) / totalHeatSlots;
      const endMs = rangeStartMs + (spanMs * (idx + 1)) / totalHeatSlots;
      return {
        col,
        row,
        startMs,
        endMs,
        label: formatTooltipRange(startMs, endMs, spanMs),
        requests: 0,
        tokens: 0,
        costUsd: 0
      };
    });

    for (const r of sortedRows) {
      const rowTokens = r.inputTokens + r.cacheReadTokens + r.outputTokens;
      const rowCost = r.costUsd ?? 0;
      const isErr = r.status === "error";
      const retries = Math.max(0, r.retries || 0);

      if (isErr) errorRequests++;
      retryErrors += retries;
      if (r.isCacheDropAnomaly) cacheDropCount++;

      totalInputTokens += r.inputTokens;
      totalCacheReadTokens += r.cacheReadTokens;
      totalOutputTokens += r.outputTokens;
      totalThinkingTokens += r.thinkingTokens;
      totalCostUsd += rowCost;
      totalCacheSavingsUsd += r.cacheSavingsUsd;
      if (r.ttftMs != null && r.ttftMs > 0) ttftAll.push(r.ttftMs);
      if (r.tps != null && r.tps > 0) tpsAll.push(r.tps);

      let m = modelAgg.get(r.model);
      if (!m) {
        m = {
          requests: 0,
          errors: 0,
          retries: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          ttfts: [],
          tpss: [],
          costUsd: 0,
          healthSlots: makeHealthSlots()
        };
        modelAgg.set(r.model, m);
      }
      m.requests += 1;
      if (isErr) m.errors += 1;
      m.retries += retries;
      m.inputTokens += r.inputTokens;
      m.cacheReadTokens += r.cacheReadTokens;
      m.outputTokens += r.outputTokens;
      m.costUsd += rowCost;
      if (r.ttftMs != null && r.ttftMs > 0) m.ttfts.push(r.ttftMs);
      if (r.tps != null && r.tps > 0) m.tpss.push(r.tps);

      const projKey = r.projectName || "Workspace";
      let p = projectAgg.get(projKey);
      if (!p) {
        p = {
          requests: 0,
          tokens: 0,
          costUsd: 0,
          buckets: makeProjectBuckets()
        };
        projectAgg.set(projKey, p);
      }
      p.requests += 1;
      p.tokens += rowTokens;
      p.costUsd += rowCost;

      if (r.timestampMs != null && Number.isFinite(r.timestampMs)) {
        const sparkIdx = clampBucketIndex(r.timestampMs, rangeStartMs, spanMs, KPI_SPARK_BUCKETS);
        kpiSeries[sparkIdx].requests += 1;
        kpiSeries[sparkIdx].tokens += rowTokens;
        kpiSeries[sparkIdx].costUsd += rowCost;

        const heatIdx = clampBucketIndex(r.timestampMs, rangeStartMs, spanMs, totalHeatSlots);
        heatCells[heatIdx].requests += 1;
        heatCells[heatIdx].tokens += rowTokens;
        heatCells[heatIdx].costUsd += rowCost;

        const hIdx = clampBucketIndex(r.timestampMs, rangeStartMs, spanMs, HEALTH_SLOTS);
        const slot = m.healthSlots[hIdx];
        slot.total += 1;
        if (isErr) slot.errors += 1;
        slot.retries += retries;

        const pIdx = clampBucketIndex(r.timestampMs, rangeStartMs, spanMs, PROJECT_SLOTS);
        p.buckets[pIdx].requests += 1;
        p.buckets[pIdx].tokens += rowTokens;
        p.buckets[pIdx].costUsd += rowCost;
      }
    }

    const totalIn = totalInputTokens + totalCacheReadTokens;
    const cacheHitPercent =
      totalIn > 0 ? Number(((totalCacheReadTokens / totalIn) * 100).toFixed(1)) : 0;

    const byModel: DashboardModelRow[] = Array.from(modelAgg.entries())
      .map(([model, m]) => {
        const mIn = m.inputTokens + m.cacheReadTokens;
        return {
          model,
          requests: m.requests,
          errors: m.errors,
          retries: m.retries,
          inputTokens: m.inputTokens,
          cacheReadTokens: m.cacheReadTokens,
          outputTokens: m.outputTokens,
          totalTokens: m.inputTokens + m.cacheReadTokens + m.outputTokens,
          cacheHitPercent: mIn > 0 ? Number(((m.cacheReadTokens / mIn) * 100).toFixed(1)) : 0,
          avgTtftMs:
            m.ttfts.length > 0
              ? Math.round(m.ttfts.reduce((a, b) => a + b, 0) / m.ttfts.length)
              : null,
          avgTps:
            m.tpss.length > 0
              ? Number((m.tpss.reduce((a, b) => a + b, 0) / m.tpss.length).toFixed(1))
              : null,
          peakTps: m.tpss.length > 0 ? Number(Math.max(...m.tpss).toFixed(1)) : null,
          costUsd: m.costUsd
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);

    const modelHealth: DashboardModelHealthRow[] = byModel.map((row) => {
      const m = modelAgg.get(row.model)!;
      const slots: DashboardHealthSlot[] = m.healthSlots.map((slot) => ({
        ...slot,
        state:
          slot.total === 0
            ? "empty"
            : slot.errors > 0
              ? "error"
              : slot.retries > 0
                ? "warn"
                : "ok"
      }));
      const success = Math.max(0, m.requests - m.errors);
      return {
        model: row.model,
        total: m.requests,
        success,
        errors: m.errors,
        retries: m.retries,
        successPercent:
          m.requests > 0 ? Number(((success / m.requests) * 100).toFixed(1)) : 100,
        slots
      };
    });

    const byProject: DashboardProjectRow[] = Array.from(projectAgg.entries())
      .map(([projectName, p]) => ({
        projectName,
        requests: p.requests,
        tokens: p.tokens,
        costUsd: p.costUsd,
        buckets: p.buckets
      }))
      .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests);

    const axisCols = [0, 13, 26, 39, HEATMAP_COLS - 1];
    const axisLabels = axisCols.map((col) => {
      const cell = heatCells[col * HEATMAP_ROWS];
      return {
        col,
        text: formatAxisTick(cell ? cell.startMs : rangeStartMs, spanMs)
      };
    });

    const projectAxisLabels = [
      formatAxisTick(rangeStartMs, spanMs),
      formatAxisTick(rangeStartMs + spanMs / 2, spanMs),
      formatAxisTick(rangeEndMs, spanMs)
    ];

    const successRequests = Math.max(0, sortedRows.length - errorRequests);
    const overallSuccessPercent =
      sortedRows.length > 0 ? Number(((successRequests / sortedRows.length) * 100).toFixed(1)) : 100;

    const errorRows = sortedRows
      .filter((r) => r.status === "error" || r.retries > 0 || r.isCacheDropAnomaly)
      .slice(0, 200);

    const heatmapDays: DashboardHeatmapDay[] = [];
    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);
    const totalDays = 53 * 7;
    const maxTokensDay = Math.max(
      1,
      ...Array.from(params.heatmapByDay.values()).map((d) => d.tokens)
    );

    for (let i = totalDays - 1; i >= 0; i--) {
      const d = new Date(todayUtc.getTime() - i * 86400_000);
      const key = d.toISOString().slice(0, 10);
      const entry = params.heatmapByDay.get(key);
      if (!entry || entry.requests === 0) {
        heatmapDays.push({ date: key, requests: 0, tokens: 0, costUsd: 0, level: 0 });
      } else {
        const ratio = entry.tokens / maxTokensDay;
        const level: 1 | 2 | 3 | 4 =
          ratio > 0.7 ? 4 : ratio > 0.4 ? 3 : ratio > 0.15 ? 2 : 1;
        heatmapDays.push({
          date: key,
          requests: entry.requests,
          tokens: entry.tokens,
          costUsd: entry.costUsd,
          level
        });
      }
    }

    return {
      range: params.requestedRange,
      rangeStartMs,
      rangeEndMs,
      cycleResetAtMs: params.hasCycleWindow ? params.cycleResetAtMs : null,
      hasCycleWindow: params.hasCycleWindow,
      includeHub: params.includeHub,
      currency: params.currency,
      fxRates: params.fxRates,
      conversationCount: params.matchedConversations.size,
      totalRequests: sortedRows.length,
      successRequests,
      errorRequests,
      retryErrors,
      totalInputTokens,
      totalCacheReadTokens,
      totalOutputTokens,
      totalThinkingTokens,
      cacheHitPercent,
      cacheDropCount,
      avgTtftMs:
        ttftAll.length > 0 ? Math.round(ttftAll.reduce((a, b) => a + b, 0) / ttftAll.length) : null,
      avgTps:
        tpsAll.length > 0
          ? Number((tpsAll.reduce((a, b) => a + b, 0) / tpsAll.length).toFixed(1))
          : null,
      totalCostUsd,
      totalCacheSavingsUsd,
      kpiSeries,
      rangeHeatmap: {
        cols: HEATMAP_COLS,
        rows: HEATMAP_ROWS,
        cells: heatCells,
        axisLabels
      },
      overallSuccessPercent,
      modelHealth,
      byModel,
      byProject,
      projectAxisLabels,
      heatmapDays,
      recentRequests: sortedRows.slice(0, 400),
      errorRows,
      pricingRates: getDisplayModelPricingRates(params.now),
      accounts: params.accounts
    };
  }

  public buildSummary(options: {
    range: DashboardTimeRange;
    includeHub: boolean;
    currency: string;
    titleMap?: Map<string, string>;
    cycleStartMs?: number | null;
    cycleResetAtMs?: number | null;
    accounts?: DashboardAccountQuotaSummary[];
  }): DashboardSummary {
    const win = this.resolveWindowConfig(options);
    const files = listConversationDbFiles(this.paths, options.includeHub);
    const fxRates = this.getFxRates();

    const matchedConversations = new Set<string>();
    const allRows: DashboardRequestRow[] = [];
    const heatmapByDay = new Map<string, { requests: number; tokens: number; costUsd: number }>();

    for (const ref of files) {
      this.appendConversationSnap({
        dbPath: ref.dbPath,
        conversationId: ref.conversationId,
        source: ref.source,
        overrideTitle: options.titleMap?.get(ref.conversationId),
        cutoffMs: win.cutoffMs,
        matchedConversations,
        allRows,
        heatmapByDay
      });
    }

    const summary = this.finalizeSummary({
      now: win.now,
      requestedRange: options.range,
      cutoffMs: win.cutoffMs,
      hasCycleWindow: win.hasCycleWindow,
      cycleResetAtMs: win.cycleResetAtMs,
      includeHub: options.includeHub,
      currency: options.currency,
      fxRates,
      matchedConversations,
      allRows,
      heatmapByDay,
      accounts: options.accounts
    });

    this.persistSummaryCache(
      this.cacheKey(options.range, options.includeHub, options.currency),
      summary
    );
    return summary;
  }

  public async buildSummaryProgressive(
    options: {
      range: DashboardTimeRange;
      includeHub: boolean;
      currency: string;
      titleMap?: Map<string, string>;
      cycleStartMs?: number | null;
      cycleResetAtMs?: number | null;
      accounts?: DashboardAccountQuotaSummary[];
      batchSize?: number;
      isCancelled?: () => boolean;
    },
    onPartial: (
      summary: DashboardSummary,
      progress: DashboardLoadProgress
    ) => void | Promise<void>
  ): Promise<DashboardSummary | null> {
    const win = this.resolveWindowConfig(options);
    const allFiles = listConversationDbFiles(this.paths, options.includeHub);
    // Prune ancient conversation DBs that were not updated within the active time window
    const targetFiles =
      win.cutoffMs > 0
        ? allFiles.filter((f) => f.updatedAtMs >= win.cutoffMs)
        : allFiles;
    const fxRates = this.getFxRates();

    const matchedConversations = new Set<string>();
    const allRows: DashboardRequestRow[] = [];
    const heatmapByDay = new Map<string, { requests: number; tokens: number; costUsd: number }>();

    const total = targetFiles.length;
    if (total === 0) {
      if (options.isCancelled?.()) return null;
      const emptySummary = this.finalizeSummary({
        now: win.now,
        requestedRange: options.range,
        cutoffMs: win.cutoffMs,
        hasCycleWindow: win.hasCycleWindow,
        cycleResetAtMs: win.cycleResetAtMs,
        includeHub: options.includeHub,
        currency: options.currency,
        fxRates,
        matchedConversations,
        allRows,
        heatmapByDay,
        accounts: options.accounts
      });
      this.persistSummaryCache(
        this.cacheKey(options.range, options.includeHub, options.currency),
        emptySummary
      );
      await onPartial(emptySummary, { scanned: 0, total: 0, done: true });
      return emptySummary;
    }

    const batchSize = Math.max(1, options.batchSize ?? 3);
    let scanned = 0;
    let lastEmitAt = 0;
    let emittedFirst = false;

    for (let i = 0; i < total; i += batchSize) {
      if (options.isCancelled?.()) {
        return null;
      }
      const chunk = targetFiles.slice(i, i + batchSize);
      for (const ref of chunk) {
        if (options.isCancelled?.()) {
          return null;
        }
        this.appendConversationSnap({
          dbPath: ref.dbPath,
          conversationId: ref.conversationId,
          source: ref.source,
          overrideTitle: options.titleMap?.get(ref.conversationId),
          cutoffMs: win.cutoffMs,
          matchedConversations,
          allRows,
          heatmapByDay
        });
        scanned++;
      }

      const isLast = scanned >= total;
      const nowTick = Date.now();
      if (!emittedFirst || isLast || nowTick - lastEmitAt >= 90) {
        emittedFirst = true;
        lastEmitAt = nowTick;
        const partial = this.finalizeSummary({
          now: win.now,
          requestedRange: options.range,
          cutoffMs: win.cutoffMs,
          hasCycleWindow: win.hasCycleWindow,
          cycleResetAtMs: win.cycleResetAtMs,
          includeHub: options.includeHub,
          currency: options.currency,
          fxRates,
          matchedConversations,
          allRows,
          heatmapByDay,
          accounts: options.accounts
        });
        if (isLast) {
          this.persistSummaryCache(
            this.cacheKey(options.range, options.includeHub, options.currency),
            partial
          );
        }
        await onPartial(partial, { scanned, total, done: isLast });
        if (isLast) {
          return partial;
        }
      }

      if (!isLast) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }

    return null;
  }
}

function fetchJson(urlStr: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
  return new Promise((resolve, reject) => {
    const req = https.get(urlStr, { timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("fx_timeout")));
    req.on("error", reject);
  });
}
