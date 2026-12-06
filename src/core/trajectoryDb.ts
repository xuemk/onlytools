import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { OnlyToolsPaths } from "./paths";
import {
  firstNumber,
  firstString,
  nestedFields,
  parseProtoFields,
  ProtoFieldMap,
  protoMilliseconds
} from "./protobuf";
import { estimateRequestCostUsd } from "../modules/dashboard/pricing";
import {
  ContextCategoryItem,
  ConversationMetricsSnapshot,
  GenerationTelemetry,
  ModelContextLane,
  SessionModelBreakdownRow,
  SpeedSparkPoint,
  SubagentAggregateTotals,
  SubagentMetricsSummary,
  TtftSummaryStats
} from "../types";

interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type DatabaseSyncConstructor = new (
  location: string,
  options?: { open?: boolean; readOnly?: boolean }
) => SqliteDatabase;

let cachedDbSyncCtor: DatabaseSyncConstructor | null | undefined;

export function getDatabaseSyncConstructor(): DatabaseSyncConstructor | null {
  if (cachedDbSyncCtor !== undefined) {
    return cachedDbSyncCtor;
  }
  try {
    const proc = process as unknown as {
      getBuiltinModule?: (id: string) => { DatabaseSync?: DatabaseSyncConstructor } | undefined;
    };
    const mod = proc.getBuiltinModule?.("node:sqlite");
    if (mod?.DatabaseSync) {
      cachedDbSyncCtor = mod.DatabaseSync;
      return cachedDbSyncCtor;
    }
  } catch {
    // Fallback to createRequire
  }
  try {
    const req = createRequire(typeof __filename === "string" ? __filename : process.cwd());
    const mod = req("node:sqlite") as { DatabaseSync?: DatabaseSyncConstructor };
    cachedDbSyncCtor = mod?.DatabaseSync ?? null;
    return cachedDbSyncCtor;
  } catch {
    cachedDbSyncCtor = null;
    return null;
  }
}

export const KNOWN_MODEL_ENUMS = new Map<number, string>([
  [342, "GPT-OSS 120B (Medium)"],
  [1016, "Gemini 3.1 Pro (High)"],
  [1026, "Claude Opus 4.6 (Thinking)"],
  [1035, "Claude Sonnet 4.6 (Thinking)"],
  [1071, "Gemini 3.6 Flash (High)"],
  [1132, "Gemini 3.5 Flash (High)"],
  [1264, "Gemini 3.6 Flash (High)"],
  [1298, "Gemini 3.7 Flash"],
  [1318, "Gemini 3.8 Flash"],
  [1319, "Gemini 3.8 Flash (Medium)"],
  [1320, "Gemini 3.8 Flash"],
  [1400, "Claude Opus 5.5 (Low)"],
  [1401, "Claude Opus 5.5 (Medium)"],
  [1402, "Claude Opus 5.5 (High)"],
  [1403, "Claude Sonnet 5.5 (Low)"],
  [1404, "Claude Sonnet 5.5 (Medium)"],
  [1405, "Claude Sonnet 5.5 (High)"],
  [1417, "Gemini 4 Argon (High)"],
  [1418, "Gemini 4 Argon (Medium)"],
  [1419, "Gemini 4 Argon (Low)"],
  [1427, "Gemini 4 Carbon (High)"],
  [1437, "Gemini 4 Carbon (Medium)"],
  [1438, "Gemini 4 Carbon (Low)"],
  [1525, "Gemini 4 Hydrogen (High)"],
  [1526, "Gemini 4 Hydrogen (Medium)"],
  [1527, "Gemini 4 Hydrogen (Low)"],
  [1528, "Gemini 4 Hydrogen (XHigh)"],
  [1530, "Gemini 4 Hydrogen (High)"],
  [1532, "Gemini 4 Neon (High)"],
  [1533, "Gemini 4 Neon (Medium)"],
  [1534, "Gemini 4 Neon (Low)"],
  [1535, "Gemini 4 Neon (XHigh)"],
  [1537, "Orchestrator (Neon)"],
  [1668, "Orchestrator (Argon)"],
  [1669, "Gemini 4 Hydrogen (Orchestrator)"]
]);

interface SubagentRef {
  id: string;
  title: string;
}

interface CachedSnapshotEntry {
  stamp: string;
  snapshot: ConversationMetricsSnapshot;
  subagentRefs: SubagentRef[];
}

const DB_CACHE_LIMIT = 128;
const CACHE_DROP_WINDOW_MS = 5 * 60_000;
const snapshotCache = new Map<string, CachedSnapshotEntry>();

export interface ConversationFileRef {
  conversationId: string;
  source: "ide" | "hub";
  dbPath: string;
  updatedAtMs: number;
}

export function listConversationDbFiles(
  paths: OnlyToolsPaths,
  includeHub = true
): ConversationFileRef[] {
  const seen = new Map<string, ConversationFileRef>();
  const scanDir = (dir: string, source: "ide" | "hub") => {
    if (!fs.existsSync(dir)) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".db")) {
        continue;
      }
      const conversationId = ent.name.slice(0, -3);
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(conversationId)) {
        continue;
      }
      const dbPath = path.join(dir, ent.name);
      try {
        const stat = fs.statSync(dbPath);
        const walStat = getWalStamp(`${dbPath}-wal`);
        const updatedAtMs = Math.max(stat.mtimeMs, walStat?.mtimeMs ?? 0);
        const existing = seen.get(conversationId);
        // Prefer IDE entry on collision unless Hub file is newer
        if (!existing || (source === "ide" && existing.source === "hub") || updatedAtMs > existing.updatedAtMs) {
          seen.set(conversationId, { conversationId, source, dbPath, updatedAtMs });
        }
      } catch {
        // skip inaccessible file
      }
    }
  };

  scanDir(paths.ideConversationsDir, "ide");
  if (includeHub) {
    scanDir(paths.hubConversationsDir, "hub");
  }

  return Array.from(seen.values()).sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

function getWalStamp(walPath: string): { stamp: string; mtimeMs: number } | null {
  try {
    const stat = fs.statSync(walPath);
    if (stat.size <= 0) {
      return { stamp: "", mtimeMs: 0 };
    }
    return { stamp: `${stat.mtimeMs}:${stat.size}`, mtimeMs: stat.mtimeMs };
  } catch {
    return { stamp: "", mtimeMs: 0 };
  }
}

function parseStepIndices(genMap: ProtoFieldMap): number[] {
  const rawList = genMap.get(2) || [];
  const indices: number[] = [];
  for (const val of rawList) {
    if (typeof val === "number") {
      indices.push(val);
    } else if (Buffer.isBuffer(val)) {
      let idx = 0;
      let shift = 0;
      for (const byte of val) {
        idx |= (byte & 0x7f) << shift;
        if (byte & 0x80) {
          shift += 7;
        } else {
          indices.push(idx);
          idx = 0;
          shift = 0;
        }
      }
    }
  }
  return indices;
}

function computeSpeed(
  outputTokens: number,
  ttftMs: number | null,
  streamingMs: number | null,
  durationMs: number | null
): { tps: number | null; wholeTps: number | null; tpsMode: "stream" | "whole" | "none" } {
  if (!(outputTokens > 0)) {
    return { tps: null, wholeTps: null, tpsMode: "none" };
  }
  const bufferedTailFlush =
    streamingMs != null &&
    streamingMs > 0 &&
    streamingMs < 50 &&
    ttftMs != null &&
    ttftMs > 500;

  const wholeTps =
    durationMs != null && durationMs > 0
      ? Number((outputTokens / (durationMs / 1000)).toFixed(1))
      : null;

  if (streamingMs != null && streamingMs > 0 && !bufferedTailFlush) {
    const streamTps = Number((outputTokens / (streamingMs / 1000)).toFixed(1));
    return { tps: streamTps, wholeTps, tpsMode: "stream" };
  }

  if (wholeTps != null) {
    return { tps: wholeTps, wholeTps, tpsMode: "whole" };
  }

  return { tps: null, wholeTps: null, tpsMode: "none" };
}

function parseWorkspaceUri(uri: string): { name: string; path: string } | null {
  let clean = uri.trim();
  if (!clean) {
    return null;
  }
  if (/^file:\/\//i.test(clean)) {
    clean = clean.replace(/^file:\/\//i, "");
    if (/^localhost\//i.test(clean)) {
      clean = clean.slice("localhost".length);
    }
  } else if (/^vscode-remote:\/\//i.test(clean)) {
    clean = clean.replace(/^vscode-remote:\/\/[^/]*/i, "");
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
  if (!clean) {
    return null;
  }
  const segs = clean.split("/").filter(Boolean);
  return { name: segs[segs.length - 1] || clean, path: clean };
}

export function decodeGenerationRow(idx: number, rawBytes: Uint8Array | Buffer): Omit<GenerationTelemetry, "timestampMs" | "durationMs" | "tps" | "wholeTps" | "tpsMode" | "stepIndex" | "cacheHitPercent"> {
  const gen = parseProtoFields(rawBytes);
  const chat = nestedFields(gen, 1);
  const planner = nestedFields(gen, 3);
  const planExec = nestedFields(planner, 60);
  const usage = nestedFields(chat, 4);
  const start = nestedFields(chat, 9);
  const ctx = nestedFields(start, 10);
  const breakdown = nestedFields(ctx, 3);

  const modelEnum = firstNumber(chat, 3, 0) || null;
  const executionModelEnum = firstNumber(planExec, 1, 0) || null;
  const modelName =
    firstString(chat, 21) ||
    firstString(chat, 19) ||
    (modelEnum ? KNOWN_MODEL_ENUMS.get(modelEnum) : "") ||
    (modelEnum ? `Model-${modelEnum}` : "");

  let requestId = "";
  for (const entryBuf of chat.get(20) || []) {
    if (!Buffer.isBuffer(entryBuf)) continue;
    const entry = parseProtoFields(entryBuf);
    if (firstString(entry, 1) === "request_id") {
      requestId = firstString(entry, 2);
      break;
    }
  }

  const retryErrors: string[] = [];
  for (const errBuf of chat.get(17) || []) {
    if (!Buffer.isBuffer(errBuf)) continue;
    const msg = firstString(parseProtoFields(errBuf), 3);
    if (msg) {
      retryErrors.push(msg);
    }
  }

  const usedCtx = firstNumber(ctx, 1, 0);
  const maxCtx = firstNumber(ctx, 4, 0);
  const rawBreakdownGroups = breakdown.get(1) || [];
  let context: GenerationTelemetry["context"] = null;
  if (maxCtx > 0 || usedCtx > 0 || rawBreakdownGroups.length > 0) {
    const categories: ContextCategoryItem[] = [];
    for (const grpBuf of rawBreakdownGroups) {
      if (!Buffer.isBuffer(grpBuf)) continue;
      const grp = parseProtoFields(grpBuf);
      const children: Array<{ label: string; tokens: number }> = [];
      for (const childBuf of grp.get(5) || []) {
        if (!Buffer.isBuffer(childBuf)) continue;
        const ch = parseProtoFields(childBuf);
        children.push({ label: firstString(ch, 1), tokens: firstNumber(ch, 3, 0) });
      }
      const rawLabel = firstString(grp, 1) || "Other";
      const normalizedLabel = /^mcp\s+tools$/i.test(rawLabel.trim()) ? "MCP Tools" : rawLabel;
      categories.push({
        label: normalizedLabel,
        tokens: firstNumber(grp, 4, 0),
        children: children.length > 0 ? children : undefined
      });
    }
    context = {
      usedTokens: usedCtx,
      maxTokens: maxCtx,
      categories
    };
  }

  const error = firstString(gen, 5);
  const outputTokens = firstNumber(usage, 3, 0);
  return {
    index: idx,
    executionId: firstString(gen, 4),
    requestId,
    stepIndices: parseStepIndices(gen),
    modelName,
    modelEnum,
    executionModelEnum,
    role: executionModelEnum ? (modelEnum === executionModelEnum ? "execution" : "planner") : "",
    inputTokens: firstNumber(usage, 2, 0),
    cacheReadTokens: firstNumber(usage, 5, 0),
    outputTokens,
    thinkingTokens: firstNumber(usage, 9, 0),
    responseTokens: firstNumber(usage, 10, 0),
    ttftMs: protoMilliseconds(chat.get(11)?.[0]),
    streamingMs: protoMilliseconds(chat.get(12)?.[0]),
    retries: firstNumber(chat, 14, 0),
    retryErrors,
    error,
    status: error ? "error" : outputTokens > 0 ? "success" : "recorded",
    context
  };
}

function estimateTextTokens(text = ""): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 1.15 + other / 3.8);
}

function estimateCheckpointSummaryTokens(stepPayload: Uint8Array | Buffer | null | undefined): number {
  if (!stepPayload || stepPayload.length === 0) return 0;
  try {
    const payload = parseProtoFields(stepPayload);
    const cp = nestedFields(payload, 30);
    if (!cp || cp.size === 0) return 0;
    let tokens = estimateTextTokens(firstString(cp, 5));
    for (const reqBuf of cp.get(30) || []) {
      if (!Buffer.isBuffer(reqBuf)) continue;
      tokens += estimateTextTokens(firstString(parseProtoFields(reqBuf), 1));
    }
    const artifactCount = (cp.get(14) || []).length;
    tokens += Math.min(artifactCount, 200) * 35;
    return tokens > 0 ? Math.max(500, tokens) : 0;
  } catch {
    return 0;
  }
}

export function apportionCounts(weights: number[], targetTotal: number): number[] {
  const totalWeight = weights.reduce((sum, w) => sum + Math.max(0, w), 0);
  if (!(totalWeight > 0) || !(targetTotal > 0)) {
    return weights.map(() => 0);
  }
  const exact = weights.map((w) => (targetTotal * Math.max(0, w)) / totalWeight);
  const counts = exact.map((v) => Math.floor(v));
  const order = exact
    .map((value, index) => ({ index, remainder: value - counts[index] }))
    .sort((a, b) => b.remainder - a.remainder);
  const remaining = Math.round(targetTotal) - counts.reduce((sum, count) => sum + count, 0);
  for (let i = 0; i < remaining; i++) {
    counts[order[i % order.length].index]++;
  }
  return counts;
}

export function shortModelDisplayName(name: string): string {
  const clean = String(name || "")
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "Unknown";
  if (/orchestrator/i.test(clean)) {
    return clean.replace(/^gemini[-\s]*pro[-\s]*/i, "").trim() || "Orchestrator";
  }
  const g4 = clean.match(/^gemini[\s-]+4[\s-]+([a-z0-9]+)/i);
  if (g4) {
    return g4[1].charAt(0).toUpperCase() + g4[1].slice(1).toLowerCase();
  }
  const gVer = clean.match(/^gemini[\s-]+(\d+(?:\.\d+)?)[\s-]+(pro|flash)/i);
  if (gVer) {
    return `${gVer[1]} ${gVer[2].charAt(0).toUpperCase()}${gVer[2].slice(1).toLowerCase()}`;
  }
  const claude = clean.match(/claude[\s-]+(opus|sonnet|haiku)(?:[\s-]+([\d.]+))?/i);
  if (claude) {
    const fam = claude[1].charAt(0).toUpperCase() + claude[1].slice(1).toLowerCase();
    return claude[2] ? `${fam} ${claude[2]}` : fam;
  }
  return clean.replace(/-(?:high|xhigh|medium|low|trial|n)$/i, "");
}

function priorContextCapacity(
  generation: GenerationTelemetry,
  generations: GenerationTelemetry[]
): number | null {
  if (!generation.modelName || (generation.context?.maxTokens ?? 0) > 0) return null;
  const capacities = new Set<number>();
  for (const earlier of generations) {
    if (earlier === generation) break;
    if (
      earlier.modelName === generation.modelName &&
      earlier.role === generation.role &&
      earlier.modelEnum === generation.modelEnum &&
      (earlier.context?.maxTokens ?? 0) > 0
    ) {
      capacities.add(earlier.context!.maxTokens);
    }
  }
  return capacities.size === 1 ? (capacities.values().next().value ?? null) : null;
}

export function buildContextWindowSnapshot(params: {
  latestGen?: GenerationTelemetry | null;
  generations: GenerationTelemetry[];
  latestCheckpoint?: { stepIndex: number; summaryTokens: number } | null;
}): ConversationMetricsSnapshot["latestContext"] {
  const { latestGen, generations, latestCheckpoint } = params;
  if (!latestGen) return null;

  const metadata = latestGen.context;
  const providerInput = latestGen.inputTokens + latestGen.cacheReadTokens;
  const hasActual = providerInput > 0;
  const estimatedUsed = metadata?.usedTokens ?? 0;
  if (!hasActual && !(estimatedUsed > 0) && !(metadata?.maxTokens && metadata.maxTokens > 0)) {
    return null;
  }

  const reportedMaxTokens =
    metadata?.maxTokens && metadata.maxTokens > 0
      ? metadata.maxTokens
      : priorContextCapacity(latestGen, generations);

  const rawGroups = (metadata?.categories || [])
    .flatMap((group) => {
      const skillChildren =
        group.label === "System Prompt" && Array.isArray(group.children)
          ? group.children.filter(
              (child) =>
                child?.label === "skills" && Number.isFinite(child?.tokens) && child.tokens > 0
            )
          : [];
      if (skillChildren.length === 0) return [group];
      const skillTokens = skillChildren.reduce((sum, ch) => sum + ch.tokens, 0);
      const remainingChildren = (group.children || []).filter((ch) => ch?.label !== "skills");
      return [
        { ...group, children: remainingChildren, tokens: Math.max(0, group.tokens - skillTokens) },
        { key: "skills", label: "Skills", tokens: skillTokens, tone: "active" as const }
      ];
    })
    .filter((g) => Number.isFinite(g.tokens) && g.tokens > 0);

  let usedTokens = hasActual ? providerInput : estimatedUsed;
  let groups: ContextCategoryItem[] = rawGroups;
  let compactedPending = false;
  let preCompactPercent: number | null = null;

  const genMaxStep =
    latestGen.stepIndices.length > 0 ? Math.max(...latestGen.stepIndices) : -1;
  if (
    latestCheckpoint &&
    Number.isFinite(latestCheckpoint.stepIndex) &&
    latestCheckpoint.stepIndex > genMaxStep &&
    genMaxStep >= 0 &&
    usedTokens > 0
  ) {
    const summaryEst =
      latestCheckpoint.summaryTokens > 0
        ? latestCheckpoint.summaryTokens
        : Math.min(Math.round(usedTokens * 0.12), 12_000);
    const nonMessages = rawGroups.filter(
      (g) => !/^(?:chat\s+)?messages$/i.test(String(g.label || ""))
    );
    const fixedTokens =
      nonMessages.length > 0
        ? nonMessages.reduce((sum, g) => sum + Math.max(0, g.tokens), 0)
        : Math.min(Math.round(usedTokens * 0.12), 18_000);
    const estTotal = fixedTokens + summaryEst;
    if (estTotal < usedTokens) {
      compactedPending = true;
      if (reportedMaxTokens != null && usedTokens <= reportedMaxTokens) {
        preCompactPercent = Number(((usedTokens / reportedMaxTokens) * 100).toFixed(1));
      }
      usedTokens = estTotal;
      groups =
        nonMessages.length > 0
          ? [
              ...nonMessages,
              { key: "messages-compacted", label: "Chat Messages", tokens: summaryEst, tone: "active" }
            ]
          : [];
    }
  }

  const maxTokens =
    reportedMaxTokens != null && usedTokens <= reportedMaxTokens ? reportedMaxTokens : null;
  const pct = (tok: number): number | null =>
    maxTokens ? Number(((tok / maxTokens) * 100).toFixed(1)) : null;

  const rawTotal = groups.reduce((sum, g) => sum + Math.max(0, g.tokens), 0);
  const counts =
    rawTotal > 0 ? apportionCounts(groups.map((g) => g.tokens), usedTokens) : groups.map(() => 0);

  const categories: ContextCategoryItem[] = groups.map((group, idx) => {
    const tokens = rawTotal > 0 ? counts[idx] : group.tokens;
    const parentNorm = String(group.label || "").trim().toLowerCase();
    const validChildren = (group.children || [])
      .map((ch) => ({ label: String(ch?.label || "").trim(), tokens: Number(ch?.tokens) }))
      .filter((ch) => ch.label && Number.isFinite(ch.tokens) && ch.tokens > 0);
    const effectiveChildren =
      validChildren.length === 1 && validChildren[0].label.toLowerCase() === parentNorm
        ? []
        : validChildren;

    let children: Array<{ label: string; tokens: number; percent?: number | null }> = [];
    if (effectiveChildren.length > 0 && tokens > 0) {
      const childCounts = apportionCounts(
        effectiveChildren.map((ch) => ch.tokens),
        tokens
      );
      children = effectiveChildren
        .map((ch, cIdx) => ({
          label: ch.label,
          tokens: childCounts[cIdx],
          percent: pct(childCounts[cIdx])
        }))
        .filter((ch) => ch.tokens > 0)
        .sort((a, b) => b.tokens - a.tokens);
      if (children.length === 1 && children[0].label.toLowerCase() === parentNorm) {
        children = [];
      }
    }

    return {
      key:
        group.key ||
        group.label
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") ||
        `group-${idx}`,
      label: group.label,
      tokens,
      percent: pct(tokens),
      tone: "active",
      ...(children.length > 0 ? { children } : {})
    };
  });

  if (categories.length === 0 && usedTokens > 0) {
    categories.push({
      key: "input",
      label: "输入上下文",
      tokens: usedTokens,
      percent: pct(usedTokens),
      tone: "active"
    });
  }

  const freeTokens = maxTokens != null ? Math.max(0, maxTokens - usedTokens) : null;
  if (freeTokens != null) {
    categories.push({
      key: "free",
      label: "剩余空间",
      tokens: freeTokens,
      percent: pct(freeTokens),
      tone: "free"
    });
  }

  return {
    usedTokens,
    maxTokens,
    usagePercent: pct(usedTokens),
    inputTokens: latestGen.inputTokens,
    cacheReadTokens: latestGen.cacheReadTokens,
    compactedPending,
    preCompactPercent,
    categories
  };
}

export function buildModelContextLanes(
  generations: GenerationTelemetry[],
  compactionStepCount: number,
  postCompactSnapshot?: ConversationMetricsSnapshot["latestContext"]
): { models: ModelContextLane[]; hasOrchestrator: boolean; compactions: number } {
  const hasProviderUsage = (g: GenerationTelemetry) =>
    g.inputTokens + g.cacheReadTokens > 0;
  const hasModelUsage = (g: GenerationTelemetry) =>
    Boolean(g.modelName && (hasProviderUsage(g) || (g.context?.usedTokens ?? 0) > 0));

  const roleEvidence = generations.filter(hasModelUsage);
  const knownExecutionEnum =
    roleEvidence.find((g) => g.executionModelEnum)?.executionModelEnum ?? null;
  const hasOrchestrator =
    Boolean(knownExecutionEnum) ||
    roleEvidence.some(
      (g) =>
        g.role === "execution" ||
        g.role === "planner" ||
        /orchestrator/i.test(g.modelName)
    );

  const landed = generations.filter(
    (g) => hasProviderUsage(g) || Boolean(g.context && g.stepIndices.length > 0)
  );
  const valid = (landed.length > 0 ? landed : generations.filter((g) => Boolean(g.context))).filter(
    hasModelUsage
  );

  const map = new Map<string, ModelContextLane>();
  let lastKey = "";
  for (const g of valid) {
    const used = hasProviderUsage(g) ? g.inputTokens + g.cacheReadTokens : (g.context?.usedTokens ?? 0);
    const rawMax = (g.context?.maxTokens ?? 0) > 0 ? g.context!.maxTokens : null;
    const maxTokens = rawMax != null && used <= rawMax ? rawMax : null;
    const inferredRole: "" | "planner" | "execution" =
      g.role === "planner" || g.role === "execution"
        ? g.role
        : knownExecutionEnum && g.modelEnum
          ? g.modelEnum === knownExecutionEnum
            ? "execution"
            : "planner"
          : "";
    const role: "" | "planner" | "execution" = hasOrchestrator ? inferredRole || "planner" : "";
    const shortName = shortModelDisplayName(g.modelName);
    const key = `${role}:${shortName.toLowerCase()}`;
    const prev = map.get(key);
    let laneCompactions = prev?.compactions ?? 0;
    const isLanded = hasProviderUsage(g) || Boolean(g.context && g.stepIndices.length > 0);
    if (
      isLanded &&
      prev &&
      prev.usedTokens > 0 &&
      used < prev.usedTokens * 0.72 &&
      prev.usedTokens - used > 30_000
    ) {
      laneCompactions++;
    }
    const inheritedMax =
      rawMax == null && prev?.fullName === g.modelName ? prev.maxTokens : null;
    const resolvedMax =
      maxTokens ?? (inheritedMax != null && inheritedMax >= used ? inheritedMax : null);
    const usedPercent = resolvedMax ? Number(((used / resolvedMax) * 100).toFixed(1)) : null;

    map.set(key, {
      key,
      role,
      shortName,
      fullName: g.modelName,
      usedTokens: used,
      maxTokens: resolvedMax,
      usedPercent,
      compactions: laneCompactions,
      isCurrent: false
    });
    lastKey = key;
  }

  const models = Array.from(map.values()).map((entry) => {
    const isCurrent = entry.key === lastKey;
    if (
      isCurrent &&
      postCompactSnapshot?.compactedPending &&
      postCompactSnapshot.usedTokens > 0
    ) {
      const resolvedMax = postCompactSnapshot.maxTokens ?? entry.maxTokens;
      return {
        ...entry,
        isCurrent,
        usedTokens: postCompactSnapshot.usedTokens,
        maxTokens: resolvedMax,
        usedPercent: resolvedMax
          ? Number(((postCompactSnapshot.usedTokens / resolvedMax) * 100).toFixed(1))
          : entry.usedPercent
      };
    }
    return { ...entry, isCurrent };
  });

  const detectedCompactions = models.reduce((sum, m) => sum + m.compactions, 0);
  const totalCompactions = Math.max(compactionStepCount, detectedCompactions);
  if (models.length === 1 && totalCompactions > models[0].compactions) {
    models[0].compactions = totalCompactions;
  }
  return { models, hasOrchestrator, compactions: totalCompactions };
}

export function computeRobustPeakTps(generations: GenerationTelemetry[]): number | null {
  const byModel = new Map<string, GenerationTelemetry[]>();
  for (const g of generations) {
    if (g.role === "compaction" || g.role === "checkpoint") continue;
    if (!(g.outputTokens > 0) || g.tps == null || !(g.tps > 0)) continue;
    const id = g.modelName
      .toLowerCase()
      .replace(/\s*\([^)]*\)\s*/g, " ")
      .replace(/\s+/g, " ")
      .trim() || "__unknown__";
    const list = byModel.get(id) ?? [];
    list.push(g);
    byModel.set(id, list);
  }

  let overallPeak: number | null = null;
  for (const list of byModel.values()) {
    const sustained = list.filter(
      (g) =>
        g.tpsMode === "stream" &&
        (g.streamingMs ?? 0) >= 3_000 &&
        g.outputTokens >= 100
    );
    const pool = sustained.length > 0 ? sustained : list;
    const vals = pool.map((g) => g.tps!).sort((a, b) => a - b);
    let modelPeak = vals[vals.length - 1];
    if (vals.length >= 5) {
      const q1 = vals[Math.floor((vals.length - 1) * 0.25)];
      const q3 = vals[Math.floor((vals.length - 1) * 0.75)];
      const fence = q3 + 1.5 * Math.max(0, q3 - q1);
      const inFence = vals.filter((v) => v <= fence);
      if (inFence.length > 0) {
        modelPeak = inFence[inFence.length - 1];
      }
    }
    if (overallPeak == null || modelPeak > overallPeak) {
      overallPeak = Number(modelPeak.toFixed(1));
    }
  }
  return overallPeak;
}

export function summarizeTtft(values: number[]): TtftSummaryStats {
  const valid = values.filter((v) => Number.isFinite(v) && v > 0);
  if (valid.length === 0) {
    return { lastMs: null, p50Ms: null, p90Ms: null, avgMs: null };
  }
  const lastMs = Math.round(valid[valid.length - 1]);
  const sum = valid.reduce((acc, v) => acc + v, 0);
  const avgMs = Math.round(sum / valid.length);
  const sorted = [...valid].sort((a, b) => a - b);
  const p50Ms = Math.round(sorted[Math.floor((sorted.length - 1) * 0.5)]);
  const p90Ms = Math.round(sorted[Math.floor((sorted.length - 1) * 0.9)]);
  return { lastMs, p50Ms, p90Ms, avgMs };
}

function mergeDurationIntervals(intervals: Array<[number, number]>): number | null {
  if (intervals.length === 0) return null;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = sorted[0][0];
  let curEnd = sorted[0][1];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s > curEnd) {
      total += Math.max(0, curEnd - curStart);
      curStart = s;
      curEnd = e;
    } else if (e > curEnd) {
      curEnd = e;
    }
  }
  total += Math.max(0, curEnd - curStart);
  return total > 0 ? total : null;
}

interface TranscriptEnrichment {
  hasTranscript: boolean;
  turnCount: number;
  toolCount: number;
  toolTimeMs: number | null;
  errorCount: number;
  subagentRefs: SubagentRef[];
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const MAX_TRANSCRIPT_BYTES = 24 * 1024 * 1024;

function readTranscriptEnrichment(
  dbPath: string,
  conversationId: string,
  stepTimes: Map<
    number,
    {
      createdMs: number | null;
      viewableMs: number | null;
      finishedMs: number | null;
      completedMs: number | null;
      startedMs: number | null;
    }
  >
): TranscriptEnrichment {
  const empty: TranscriptEnrichment = {
    hasTranscript: false,
    turnCount: 0,
    toolCount: 0,
    toolTimeMs: null,
    errorCount: 0,
    subagentRefs: []
  };

  const appDataDir = path.dirname(path.dirname(dbPath));
  const tp = path.join(appDataDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
  try {
    if (!fs.existsSync(tp)) return empty;
    const st = fs.statSync(tp);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_TRANSCRIPT_BYTES) {
      return empty;
    }
    const raw = fs.readFileSync(tp, "utf8");
    const lines = raw.split("\n").filter(Boolean);
    const steps: Array<{
      step_index?: number;
      type?: string;
      content?: string;
      tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
    }> = [];
    for (const line of lines) {
      try {
        steps.push(JSON.parse(line));
      } catch {
        // skip partial line
      }
    }

    let turnCount = 0;
    let toolCount = 0;
    let errorCount = 0;
    const toolIntervals: Array<[number, number]> = [];
    const subagentMap = new Map<string, string>();

    const parseTimeLabel = (content: string, label: string): number | null => {
      const m = content.match(new RegExp(`${label}:\\s*([^\\r\\n]+)`));
      if (!m?.[1]) return null;
      const ms = Date.parse(m[1].trim());
      return Number.isFinite(ms) ? ms : null;
    };

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (step.type === "USER_INPUT") {
        if (!/^Error: The stream was interrupted/i.test(step.content || "")) {
          turnCount++;
        }
        continue;
      }
      if (step.type === "ERROR_MESSAGE") {
        errorCount++;
        continue;
      }
      if (step.type === "PLANNER_RESPONSE" && Array.isArray(step.tool_calls)) {
        const calls = step.tool_calls;
        toolCount += calls.length;
        for (let c = 0; c < calls.length; c++) {
          const call = calls[c];
          const resStep = steps[i + 1 + c];
          const content = resStep?.type === "GENERIC" ? String(resStep.content || "") : "";
          const timing = resStep?.step_index != null ? stepTimes.get(resStep.step_index) : undefined;
          const start = timing?.startedMs ?? parseTimeLabel(content, "Created At");
          const end = timing?.completedMs ?? parseTimeLabel(content, "Completed At");
          if (start != null && end != null && Number.isFinite(start) && Number.isFinite(end) && end > start) {
            toolIntervals.push([start, end]);
          }

          if (call?.name === "invoke_subagent" || call?.name === "swarm") {
            const uuids = content.match(UUID_RE) || [];
            const args = call.args || {};
            let title = "";
            if (call.name === "swarm" && typeof args.name === "string" && args.name.trim()) {
              title = `蜂群成员 (${args.name.trim()})`;
            } else if (typeof args.Role === "string" && args.Role.trim()) {
              title = args.Role.trim();
            } else if (typeof args.TypeName === "string" && args.TypeName.trim()) {
              title = args.TypeName.trim();
            }
            for (const uid of uuids) {
              const lower = uid.toLowerCase();
              if (lower === conversationId.toLowerCase()) continue;
              if (!subagentMap.has(lower)) {
                subagentMap.set(lower, title || `Subagent (${lower.slice(0, 8)})`);
              } else if (title && subagentMap.get(lower)?.startsWith("Subagent (")) {
                subagentMap.set(lower, title);
              }
            }
          }
        }
      }
    }

    const subagentRefs: SubagentRef[] = Array.from(subagentMap.entries()).map(([id, title]) => ({
      id,
      title
    }));

    return {
      hasTranscript: true,
      turnCount,
      toolCount,
      toolTimeMs: mergeDurationIntervals(toolIntervals),
      errorCount,
      subagentRefs
    };
  } catch {
    return empty;
  }
}

function buildSubagentSummaries(
  parentDbPath: string,
  source: "ide" | "hub",
  refs: SubagentRef[]
): { subagents: SubagentMetricsSummary[]; subagentTotals?: SubagentAggregateTotals } {
  if (refs.length === 0) {
    return { subagents: [] };
  }
  const convDir = path.dirname(parentDbPath);
  const subagents: SubagentMetricsSummary[] = [];

  for (const ref of refs) {
    const subDbPath = path.join(convDir, `${ref.id}.db`);
    if (!fs.existsSync(subDbPath)) continue;
    const subSnap = readConversationMetrics(subDbPath, ref.id, source, ref.title, {
      includeSubagents: false
    });
    if (!subSnap) continue;
    subagents.push({
      conversationId: ref.id,
      title: ref.title,
      modelName: subSnap.modelName,
      shortModel: subSnap.modelName ? shortModelDisplayName(subSnap.modelName) : "",
      usedTokens: subSnap.latestContext?.usedTokens ?? 0,
      maxTokens: subSnap.latestContext?.maxTokens ?? null,
      usedPercent: subSnap.latestContext?.usagePercent ?? null,
      compactions: subSnap.compactionCount,
      totalTokens: subSnap.totalTokens,
      inputTokens: subSnap.totalInputTokens,
      cacheReadTokens: subSnap.totalCacheReadTokens,
      outputTokens: subSnap.totalOutputTokens,
      cacheHitPercent: subSnap.avgCacheHitPercent,
      tps: subSnap.avgTps,
      requestCount: subSnap.generations.length,
      toolCount: subSnap.toolCount,
      costUsd: subSnap.estimatedCostUsd > 0 ? subSnap.estimatedCostUsd : 0
    });
  }

  if (subagents.length === 0) {
    return { subagents: [] };
  }

  let totalTokens = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let requestCount = 0;
  let toolCount = 0;
  let costUsd = 0;
  for (const s of subagents) {
    totalTokens += s.totalTokens;
    inputTokens += s.inputTokens;
    cacheReadTokens += s.cacheReadTokens;
    outputTokens += s.outputTokens;
    requestCount += s.requestCount;
    toolCount += s.toolCount;
    costUsd += s.costUsd ?? 0;
  }
  const totalIn = inputTokens + cacheReadTokens;
  return {
    subagents,
    subagentTotals: {
      count: subagents.length,
      totalTokens,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      cacheHitPercent:
        totalIn > 0 ? Number(((cacheReadTokens / totalIn) * 100).toFixed(1)) : null,
      requestCount,
      toolCount,
      costUsd: Number(costUsd.toFixed(4))
    }
  };
}

/**
 * Extracts a quick title fallback from protobuf `step_payload` (USER_INPUT step_type=14)
 * when LS `GetAllCascadeTrajectories` titles are unavailable.
 */
function extractFallbackTitleFromStepPayload(stepPayload: Uint8Array | Buffer | null | undefined): string {
  if (!stepPayload || stepPayload.length === 0) {
    return "";
  }
  const text = Buffer.from(stepPayload).toString("utf8");
  const reqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (reqMatch?.[1]) {
    return reqMatch[1].trim().split(/\r?\n/)[0].slice(0, 80);
  }
  // Extract longest plausible UTF-8 segment skipping UUIDs / internal tool signatures
  const candidates = text.match(/[\u4e00-\u9fa5A-Za-z0-9][^\x00-\x1f]{3,160}/g) || [];
  for (const c of candidates) {
    if (
      /^[0-9a-f-]{20,}$/i.test(c) ||
      c.includes("mcp(") ||
      c.includes("execute_url(") ||
      c.startsWith("?")
    ) {
      continue;
    }
    const clean = c.replace(/[^\u4e00-\u9fa5A-Za-z0-9 _.,:;!?()\[\]\-\/]/g, "").trim();
    if (clean.length >= 2) {
      return clean.slice(0, 64);
    }
  }
  return "";
}

export function readConversationMetrics(
  dbPath: string,
  conversationId: string,
  source: "ide" | "hub",
  overrideTitle?: string,
  options?: { includeSubagents?: boolean }
): ConversationMetricsSnapshot | null {
  const attachSubagents = (
    snap: ConversationMetricsSnapshot,
    refs: SubagentRef[]
  ): ConversationMetricsSnapshot => {
    const resolved =
      overrideTitle && overrideTitle !== snap.title
        ? { ...snap, title: overrideTitle }
        : snap;
    if (options?.includeSubagents !== true || refs.length === 0) {
      return resolved;
    }
    const { subagents, subagentTotals } = buildSubagentSummaries(dbPath, source, refs);
    return { ...resolved, subagents, subagentTotals };
  };

  const DatabaseSync = getDatabaseSyncConstructor();
  if (!DatabaseSync || !fs.existsSync(dbPath)) {
    return null;
  }

  let fileStat: fs.Stats;
  try {
    fileStat = fs.statSync(dbPath);
  } catch {
    return null;
  }
  const wal = getWalStamp(`${dbPath}-wal`);
  const stamp = `${fileStat.mtimeMs}:${fileStat.size}|${wal?.stamp ?? ""}`;
  const cached = snapshotCache.get(dbPath);
  if (cached && cached.stamp === stamp) {
    return attachSubagents(cached.snapshot, cached.subagentRefs);
  }

  let db: SqliteDatabase | undefined;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=1000;");

    const stepTimes = new Map<
      number,
      { createdMs: number | null; viewableMs: number | null; finishedMs: number | null; completedMs: number | null; startedMs: number | null }
    >();
    const compactionStepIndices = new Set<number>();
    let latestCheckpoint: { stepIndex: number; summaryTokens: number } | null = null;
    let stepCount = 0;
    let dbTurnCount = 0;
    let dbErrorCount = 0;
    let dbToolStepCount = 0;
    const dbToolIntervals: Array<[number, number]> = [];
    let fallbackTitle = "";

    const cols = db
      .prepare("PRAGMA table_info(steps)")
      .all()
      .map((c) => String(c.name || ""));
    const hasStepType = cols.includes("step_type");
    const hasStatus = cols.includes("status");
    const hasPayload = cols.includes("step_payload");

    const stepSql = hasStepType
      ? `SELECT idx, step_type${hasStatus ? ", status" : ""}${hasPayload ? ", step_payload" : ""}, metadata FROM steps ORDER BY idx`
      : `SELECT idx, metadata FROM steps ORDER BY idx`;

    const NON_TOOL_STEP_TYPES = new Set([14, 15, 17, 23, 90, 98, 99, 101, 132]);

    for (const row of db.prepare(stepSql).all()) {
      stepCount++;
      const idx = Number(row.idx);
      const stepType = hasStepType ? Number(row.step_type) : -1;
      const status = hasStatus && row.status != null ? Number(row.status) : null;

      let parsedTiming: {
        createdMs: number | null;
        viewableMs: number | null;
        finishedMs: number | null;
        completedMs: number | null;
        startedMs: number | null;
      } | null = null;
      try {
        const metaBuf = row.metadata as Uint8Array | Buffer | null | undefined;
        if (metaBuf && metaBuf.length > 0) {
          const f = parseProtoFields(metaBuf);
          parsedTiming = {
            createdMs: protoMilliseconds(f.get(1)?.[0]),
            viewableMs: protoMilliseconds(f.get(6)?.[0]),
            finishedMs: protoMilliseconds(f.get(7)?.[0]),
            completedMs: protoMilliseconds(f.get(8)?.[0]),
            startedMs: protoMilliseconds(f.get(32)?.[0])
          };
          stepTimes.set(idx, parsedTiming);
        }
      } catch {
        // ignore malformed step metadata
      }

      if (hasStepType && stepType === 14) dbTurnCount++;
      if (hasStepType && stepType === 17) dbErrorCount++;
      if (hasStepType && stepType >= 0 && !NON_TOOL_STEP_TYPES.has(stepType)) {
        dbToolStepCount++;
        const sMs = parsedTiming?.startedMs ?? parsedTiming?.createdMs;
        const eMs = parsedTiming?.completedMs ?? parsedTiming?.finishedMs;
        if (sMs != null && eMs != null && Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) {
          dbToolIntervals.push([sMs, eMs]);
        }
      }

      if (hasStepType && stepType === 23) {
        const payload = hasPayload ? (row.step_payload as Uint8Array | Buffer | null | undefined) : null;
        let isCompaction = false;
        let summaryTokens = 0;
        if (payload && payload.length > 0) {
          try {
            const pf = parseProtoFields(payload);
            const cp = nestedFields(pf, 30);
            if (cp.size > 0) {
              isCompaction = Boolean(firstString(cp, 5));
              if (isCompaction) {
                summaryTokens = estimateCheckpointSummaryTokens(payload);
              }
            } else if (status === 5) {
              isCompaction = true;
            }
          } catch {
            isCompaction = false;
          }
        } else if (status === 3 || status === 5) {
          isCompaction = true;
        }
        if (isCompaction) {
          compactionStepIndices.add(idx);
          if (!hasStatus || status === 3) {
            latestCheckpoint = { stepIndex: idx, summaryTokens };
          }
        }
      }

      if (!fallbackTitle && hasStepType && stepType === 14 && hasPayload) {
        fallbackTitle = extractFallbackTitleFromStepPayload(
          row.step_payload as Uint8Array | Buffer | null | undefined
        );
      }
    }

    const rawGens: Array<ReturnType<typeof decodeGenerationRow>> = [];
    for (const row of db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx").all()) {
      try {
        const g = decodeGenerationRow(Number(row.idx), row.data as Uint8Array | Buffer);
        if (g.modelName || g.error || g.outputTokens > 0 || g.inputTokens > 0 || g.cacheReadTokens > 0) {
          rawGens.push(g);
        }
      } catch {
        // ignore partial row
      }
    }

    const knownExecutionEnum = rawGens.find((g) => g.executionModelEnum)?.executionModelEnum ?? null;
    const generations: GenerationTelemetry[] = rawGens.map((g) => {
      const times = g.stepIndices.map((i) => stepTimes.get(i)).filter(Boolean) as Array<{
        createdMs: number | null;
        viewableMs: number | null;
        finishedMs: number | null;
        completedMs: number | null;
        startedMs: number | null;
      }>;
      const createdList = times.map((t) => t.createdMs).filter((v): v is number => v != null && Number.isFinite(v));
      const timestampMs = createdList.length > 0 ? Math.min(...createdList) : null;

      const singleTiming = g.stepIndices.length === 1 ? times[0] : undefined;
      const posDiff = (a: number | null | undefined, b: number | null | undefined): number | null =>
        a != null && b != null && Number.isFinite(a) && Number.isFinite(b) && b > a ? b - a : null;

      const startAnchor = singleTiming?.createdMs ?? singleTiming?.startedMs;
      const endAnchor = singleTiming?.finishedMs ?? singleTiming?.completedMs;
      const ttftMs = g.ttftMs ?? posDiff(startAnchor, singleTiming?.viewableMs);
      const streamingMs = g.streamingMs ?? posDiff(singleTiming?.viewableMs, endAnchor);
      const durationMs = posDiff(startAnchor, endAnchor);
      const speed = computeSpeed(g.outputTokens, ttftMs, streamingMs, durationMs);

      const totalIn = g.inputTokens + g.cacheReadTokens;
      const cacheHitPercent = totalIn > 0 ? Number(((g.cacheReadTokens / totalIn) * 100).toFixed(1)) : null;
      const stepIndex = g.stepIndices.length > 0 ? Math.min(...g.stepIndices) : null;
      const role = g.role || (knownExecutionEnum && g.modelEnum ? (g.modelEnum === knownExecutionEnum ? "execution" : "planner") : "");

      return {
        ...g,
        role,
        stepIndex,
        timestampMs,
        ttftMs,
        streamingMs,
        durationMs,
        ...speed,
        cacheHitPercent
      };
    });

    // Detect abnormal short-interval cache drops (ignoring drops right after compaction checkpoints)
    let cacheDropCount = 0;
    for (let i = 1; i < generations.length; i++) {
      const prev = generations[i - 1];
      const curr = generations[i];
      if (
        prev.timestampMs != null &&
        curr.timestampMs != null &&
        curr.timestampMs - prev.timestampMs <= CACHE_DROP_WINDOW_MS &&
        prev.cacheReadTokens > 10_000 &&
        curr.cacheReadTokens < prev.cacheReadTokens * 0.3
      ) {
        const minStep = prev.stepIndex ?? -1;
        const maxStep = curr.stepIndex ?? -1;
        const hadCompactionBetween = Array.from(compactionStepIndices).some(
          (cIdx) => cIdx >= minStep && cIdx <= maxStep
        );
        if (!hadCompactionBetween) {
          curr.isCacheDropAnomaly = true;
          const prevPct = prev.cacheHitPercent ?? 0;
          const currPct = curr.cacheHitPercent ?? 0;
          curr.cacheDropDeltaHint = `${prevPct.toFixed(0)}% → ${currPct.toFixed(0)}%`;
          cacheDropCount++;
        }
      }
    }

    let workspaceName = "";
    let workspacePath = "";
    try {
      const metaRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
      const rawData = metaRow?.data as Uint8Array | Buffer | undefined;
      if (rawData && rawData.length > 0) {
        const root = parseProtoFields(rawData);
        for (const wsBuf of root.get(1) || []) {
          if (!Buffer.isBuffer(wsBuf)) continue;
          const wsMap = parseProtoFields(wsBuf);
          const parsed = parseWorkspaceUri(firstString(wsMap, 1) || firstString(wsMap, 2));
          if (parsed) {
            workspaceName = parsed.name;
            workspacePath = parsed.path;
            break;
          }
        }
      }
    } catch {
      // Optional table in minimal DBs
    }

    let totalInputTokens = 0;
    let totalCacheReadTokens = 0;
    let totalOutputTokens = 0;
    let totalThinkingTokens = 0;
    let estimatedCostUsd = 0;
    let estimatedCacheSavingsUsd = 0;
    let modelTimeMsTotal = 0;
    let timedOutTokens = 0;
    let decodeDurationMs = 0;
    let retryCount = 0;
    let genErrorCount = 0;
    const tpsSamples: number[] = [];
    const ttftSamples: number[] = [];
    const modelBreakdownMap = new Map<
      string,
      {
        id: string;
        modelName: string;
        shortName: string;
        requestCount: number;
        totalTokens: number;
        weightedOut: number;
        weightedDur: number;
        tpsSum: number;
        tpsCount: number;
        costUsd: number;
        pricedCount: number;
      }
    >();

    for (const g of generations) {
      totalInputTokens += g.inputTokens;
      totalCacheReadTokens += g.cacheReadTokens;
      totalOutputTokens += g.outputTokens;
      totalThinkingTokens += g.thinkingTokens;
      retryCount += g.retries > 0 ? g.retries : g.retryErrors.length;
      if (g.error) genErrorCount++;

      const genDur =
        g.durationMs != null && g.durationMs > 0
          ? g.durationMs
          : (g.ttftMs ?? 0) + (g.streamingMs ?? 0);
      if (genDur > 0) {
        modelTimeMsTotal += genDur;
      }

      const { costUsd, cacheSavingsUsd } = estimateRequestCostUsd({
        modelName: g.modelName,
        role: g.role,
        timestampMs: g.timestampMs,
        inputTokens: g.inputTokens,
        cacheReadTokens: g.cacheReadTokens,
        outputTokens: g.outputTokens
      });
      if (costUsd != null) {
        estimatedCostUsd += costUsd;
      }
      estimatedCacheSavingsUsd += cacheSavingsUsd;
      if (g.tps != null && g.tpsMode === "stream") {
        tpsSamples.push(g.tps);
        if (g.streamingMs && g.streamingMs > 0 && g.outputTokens > 0) {
          timedOutTokens += g.outputTokens;
          decodeDurationMs += g.streamingMs;
        }
      }
      if (g.ttftMs != null && g.ttftMs > 0) {
        ttftSamples.push(g.ttftMs);
      }

      const isAux = g.role === "compaction" || g.role === "checkpoint";
      if (!isAux && g.modelName) {
        const cleanFull = g.modelName
          .replace(/\s*\((?:low|medium|high|xhigh|extra\s*high|max|minimal|thinking)\)\s*/gi, " ")
          .replace(/\s+/g, " ")
          .trim();
        const normId = cleanFull.toLowerCase();
        const existing = modelBreakdownMap.get(normId) ?? {
          id: normId,
          modelName: g.modelName,
          shortName: shortModelDisplayName(g.modelName),
          requestCount: 0,
          totalTokens: 0,
          weightedOut: 0,
          weightedDur: 0,
          tpsSum: 0,
          tpsCount: 0,
          costUsd: 0,
          pricedCount: 0
        };
        existing.modelName = g.modelName;
        existing.requestCount++;
        existing.totalTokens += g.inputTokens + g.cacheReadTokens + g.outputTokens;
        const speedDur = g.tpsMode === "stream" ? (g.streamingMs ?? 0) : (g.durationMs ?? 0);
        if (g.outputTokens > 0 && speedDur > 0) {
          existing.weightedOut += g.outputTokens;
          existing.weightedDur += speedDur;
        }
        if (g.tps != null && g.tps > 0) {
          existing.tpsSum += g.tps;
          existing.tpsCount++;
        }
        if (costUsd != null) {
          existing.costUsd += costUsd;
          existing.pricedCount++;
        }
        modelBreakdownMap.set(normId, existing);
      }
    }

    const totalIn = totalInputTokens + totalCacheReadTokens;
    const totalTokens = totalIn + totalOutputTokens;
    const avgCacheHitPercent =
      totalIn > 0 ? Number(((totalCacheReadTokens / totalIn) * 100).toFixed(1)) : null;

    const landedGens = generations.filter(
      (g) => g.inputTokens + g.cacheReadTokens > 0 || Boolean(g.context && g.stepIndices.length > 0)
    );
    const latestContextGen =
      landedGens.length > 0
        ? landedGens[landedGens.length - 1]
        : [...generations].reverse().find((g) => Boolean(g.context));
    const latestContext = buildContextWindowSnapshot({
      latestGen: latestContextGen,
      generations,
      latestCheckpoint
    });
    const multiModel = buildModelContextLanes(
      generations,
      compactionStepIndices.size,
      latestContext
    );

    const latestGen = generations[generations.length - 1];
    const weightedAvgTps =
      decodeDurationMs > 0 && timedOutTokens > 0
        ? Number(((timedOutTokens * 1000) / decodeDurationMs).toFixed(1))
        : tpsSamples.length > 0
          ? Number((tpsSamples.reduce((a, b) => a + b, 0) / tpsSamples.length).toFixed(1))
          : null;
    const peakTps = computeRobustPeakTps(generations);
    const ttftStats = summarizeTtft(ttftSamples);

    const speedSeries: SpeedSparkPoint[] = generations
      .filter((g) => g.role !== "compaction" && g.role !== "checkpoint" && g.tps != null && g.tps > 0)
      .slice(-14)
      .map((g) => ({
        idx: g.index + 1,
        tps: g.tps!,
        outputTokens: g.outputTokens,
        thinkingTokens: g.thinkingTokens,
        ttftMs: g.ttftMs,
        tpsMode: g.tpsMode,
        retries: g.retries > 0 ? g.retries : g.retryErrors.length,
        durationMs: g.durationMs,
        model: g.modelName,
        timestampMs: g.timestampMs
      }));

    const modelBreakdown: SessionModelBreakdownRow[] = Array.from(modelBreakdownMap.values())
      .map((m) => ({
        id: m.id,
        modelName: m.modelName,
        shortName: m.shortName,
        requestCount: m.requestCount,
        totalTokens: m.totalTokens,
        avgTps:
          m.weightedDur > 0
            ? Number(((m.weightedOut * 1000) / m.weightedDur).toFixed(1))
            : m.tpsCount > 0
              ? Number((m.tpsSum / m.tpsCount).toFixed(1))
              : null,
        costUsd: m.pricedCount > 0 ? Number(m.costUsd.toFixed(4)) : null
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.requestCount - a.requestCount);

    const transcriptInfo = readTranscriptEnrichment(dbPath, conversationId, stepTimes);
    const turnCount = transcriptInfo.hasTranscript
      ? Math.max(transcriptInfo.turnCount, dbTurnCount)
      : dbTurnCount;
    const toolCount = transcriptInfo.hasTranscript
      ? transcriptInfo.toolCount
      : dbToolStepCount;
    const toolTimeMs = transcriptInfo.hasTranscript
      ? transcriptInfo.toolTimeMs ?? mergeDurationIntervals(dbToolIntervals)
      : mergeDurationIntervals(dbToolIntervals);
    const errorCount = transcriptInfo.hasTranscript
      ? Math.max(genErrorCount, transcriptInfo.errorCount)
      : Math.max(genErrorCount, dbErrorCount);

    const modelName =
      latestContextGen?.modelName ||
      latestGen?.modelName ||
      generations.find((g) => g.modelName)?.modelName ||
      "";

    const snapshot: ConversationMetricsSnapshot = {
      conversationId,
      source,
      dbPath,
      title: overrideTitle || fallbackTitle || workspaceName || conversationId.slice(0, 8),
      modelName,
      workspaceName,
      workspacePath,
      updatedAtMs: Math.max(fileStat.mtimeMs, wal?.mtimeMs ?? 0),
      turnCount,
      stepCount,
      toolCount,
      errorCount,
      retryCount,
      compactionCount: multiModel.compactions,
      latestContext,
      latestCacheHitPercent: latestGen?.cacheHitPercent ?? null,
      avgCacheHitPercent,
      latestTps:
        speedSeries.length > 0
          ? speedSeries[speedSeries.length - 1].tps
          : (latestGen?.tps ?? null),
      avgTps: weightedAvgTps,
      peakTps,
      latestTtftMs: latestGen?.ttftMs ?? null,
      avgTtftMs: ttftStats.avgMs,
      ttftStats,
      modelTimeMs: modelTimeMsTotal > 0 ? modelTimeMsTotal : null,
      toolTimeMs,
      totalTokens,
      totalInputTokens,
      totalCacheReadTokens,
      totalOutputTokens,
      totalThinkingTokens,
      estimatedCostUsd,
      estimatedCacheSavingsUsd,
      cacheDropCount,
      hasOrchestrator: multiModel.hasOrchestrator,
      modelContexts: multiModel.models,
      speedSeries,
      modelBreakdown,
      subagents: [],
      generations
    };

    snapshotCache.delete(dbPath);
    if (snapshotCache.size >= DB_CACHE_LIMIT) {
      const oldestKey = snapshotCache.keys().next().value;
      if (oldestKey) {
        snapshotCache.delete(oldestKey);
      }
    }
    snapshotCache.set(dbPath, {
      stamp,
      snapshot,
      subagentRefs: transcriptInfo.subagentRefs
    });
    return attachSubagents(snapshot, transcriptInfo.subagentRefs);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

/**
 * Decodes valid UTF-8 percent-encoded paths and strips internal XML wrappers,
 * replacement characters (`\uFFFD`), and protobuf wire artifacts from search snippets.
 */
export function cleanSearchSnippetText(raw: string): string {
  const decoded = (raw || "").replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq;
    }
  });
  return decoded
    .replace(/<\/?(?:USER_REQUEST|ADDITIONAL_METADATA|SYSTEM_MESSAGE|CONTEXT_SUMMARY|ATTACHMENT)[^>]*>/gi, " ")
    .replace(/[\uFFFD\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[^a-zA-Z0-9\u4e00-\u9fff("'/`~#[\]{}]+(?=[a-zA-Z0-9\u4e00-\u9fff"'/`~#])/, "")
    .trim();
}

/**
 * Extracts readable UTF-8 text lines from a conversation `.db` (plus optional transcript.jsonl)
 * for offline full-text search.
 */
export function searchConversationTextOffline(
  dbPath: string,
  paths: OnlyToolsPaths,
  conversationId: string,
  queryLower: string
): string | null {
  // Check transcript.jsonl / transcript_full.jsonl first if present and non-empty
  for (const baseDir of [
    path.dirname(paths.ideConversationsDir),
    path.dirname(paths.hubConversationsDir)
  ]) {
    for (const fileName of ["transcript.jsonl", "transcript_full.jsonl"]) {
      const tp = path.join(baseDir, "brain", conversationId, ".system_generated", "logs", fileName);
      try {
        if (fs.existsSync(tp) && fs.statSync(tp).size > 0) {
          const lines = fs.readFileSync(tp, "utf8").split("\n");
          for (const line of lines) {
            if (line.toLowerCase().includes(queryLower)) {
              try {
                const obj = JSON.parse(line) as { content?: string };
                const content = String(obj.content || line);
                const idx = content.toLowerCase().indexOf(queryLower);
                if (idx >= 0) {
                  const cleaned = cleanSearchSnippetText(
                    content.slice(Math.max(0, idx - 35), idx + 115)
                  );
                  if (cleaned) {
                    return cleaned.length > 120 ? `${cleaned.slice(0, 119)}…` : cleaned;
                  }
                }
              } catch {
                const cleaned = cleanSearchSnippetText(line.slice(0, 130));
                if (cleaned) {
                  return cleaned.length > 120 ? `${cleaned.slice(0, 119)}…` : cleaned;
                }
              }
            }
          }
        }
      } catch {
        // continue
      }
    }
  }

  const DatabaseSync = getDatabaseSyncConstructor();
  if (!DatabaseSync || !fs.existsSync(dbPath)) {
    return null;
  }
  let db: SqliteDatabase | undefined;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=500;");
    const rows = db.prepare("SELECT idx, step_payload FROM steps WHERE step_payload IS NOT NULL ORDER BY idx").all();
    for (const row of rows) {
      const raw = row.step_payload as Uint8Array | Buffer | null;
      if (!raw) continue;
      const text = Buffer.from(raw).toString("utf8");
      const hitIdx = text.toLowerCase().indexOf(queryLower);
      if (hitIdx >= 0) {
        const snippet = cleanSearchSnippetText(
          text.slice(Math.max(0, hitIdx - 40), hitIdx + 120)
        );
        if (snippet) {
          const clipped = snippet.length > 120 ? `${snippet.slice(0, 119)}…` : snippet;
          return `#${row.idx} · ${clipped}`;
        }
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
