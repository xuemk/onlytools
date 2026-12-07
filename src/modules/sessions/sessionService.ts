import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { LanguageServerClient } from "../../core/lsClient";
import { OnlyToolsPaths } from "../../core/paths";
import {
  listConversationDbFiles,
  readConversationMetrics,
  searchConversationTextOffline
} from "../../core/trajectoryDb";
import { UssBridge } from "../../core/ussBridge";
import {
  ConversationToolEvent,
  ConversationTurn,
  GenerationTelemetry,
  LanguageServerEndpoint,
  SessionDetailView,
  SessionSummaryItem,
  StoredAccountRecord,
  WarmupBucketMode
} from "../../types";

interface LsTrajectorySummary {
  summary?: string;
  lastModifiedTime?: string;
  stepCount?: number;
}

export interface LsStepErrorPayload {
  userErrorMessage?: string;
  shortError?: string;
  fullError?: string;
  modelErrorMessage?: string;
  message?: string;
  errorCode?: string | number;
}

export interface LsStepItem {
  type?: string;
  status?: string;
  metadata?: { createdAt?: string; error?: LsStepErrorPayload | string };
  userInput?: { userResponse?: string; items?: Array<{ text?: string }> };
  plannerResponse?: {
    response?: string;
    modifiedResponse?: string;
    thinking?: string;
    toolCalls?: Array<{ name?: string; argumentsJson?: string }>;
  };
  errorMessage?:
    | ({ error?: LsStepErrorPayload } & LsStepErrorPayload)
    | string;
  error?: LsStepErrorPayload | string;
  runCommand?: { commandLine?: string; cwd?: string };
  viewFile?: { absolutePath?: string };
  writeToFile?: { targetFile?: string };
  replaceFileContent?: { targetFile?: string };
  multiReplaceFileContent?: { targetFile?: string };
  codeAction?: { description?: string };
}

interface LsStepsResponse {
  steps?: LsStepItem[];
}

export type SessionScope = "workspace" | "ide" | "all";

export interface SessionSearchMatch {
  conversationId: string;
  title: string;
  source: "ide" | "hub";
  snippet: string;
  updatedAtMs: number;
}

export function normalizeComparablePath(rawPath: string): string {
  let clean = (rawPath || "").trim();
  if (!clean) return "";
  if (/^file:\/\//i.test(clean)) {
    clean = clean.replace(/^file:\/\//i, "");
  }
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // keep raw if malformed percent encoding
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

export function isSessionInWorkspaces(
  session: { workspacePath?: string; workspaceName?: string },
  workspacePaths: string[]
): boolean {
  if (!Array.isArray(workspacePaths) || workspacePaths.length === 0) {
    return false;
  }
  const normalizedWorkspaces = workspacePaths
    .map((p) => normalizeComparablePath(p))
    .filter(Boolean);
  if (normalizedWorkspaces.length === 0) {
    return false;
  }

  const sp = normalizeComparablePath(session.workspacePath || "");
  if (sp) {
    return normalizedWorkspaces.some(
      (wp) => sp === wp || sp.startsWith(`${wp}/`) || wp.startsWith(`${sp}/`)
    );
  }

  const sessName = (session.workspaceName || "").trim().toLowerCase();
  if (!sessName) {
    return false;
  }
  return normalizedWorkspaces.some((wp) => {
    const base = wp.split("/").filter(Boolean).pop();
    return Boolean(base && base === sessName);
  });
}

const TOOL_ARG_SUMMARY_KEYS = [
  "Path",
  "path",
  "AbsolutePath",
  "absolutePath",
  "TargetFile",
  "targetFile",
  "CommandLine",
  "commandLine",
  "Query",
  "query",
  "Pattern",
  "pattern",
  "SearchPath",
  "searchPath",
  "Url",
  "url",
  "Description",
  "description",
  "TaskId",
  "taskId",
  "toolSummary"
];

/**
 * Strips internal Antigravity prompt envelopes (`<USER_REQUEST>`, `<CONTEXT_SUMMARY>`,
 * `<ADDITIONAL_METADATA>`, `<SYSTEM_MESSAGE>`) so exported Markdown and the UI viewer
 * show what the user actually typed.
 */
export function sanitizeUserPromptText(raw: string): string {
  const input = (raw || "").replace(/\r\n/g, "\n").trim();
  if (!input) {
    return "";
  }

  const reqMatches: string[] = [];
  const reqRe = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi;
  let m: RegExpExecArray | null;
  while ((m = reqRe.exec(input)) !== null) {
    const inner = (m[1] || "").trim();
    if (inner) {
      reqMatches.push(inner);
    }
  }
  if (reqMatches.length > 0) {
    return reqMatches.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  const stripped = input
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
    .replace(/<ATTACHMENT[^>]*>[\s\S]*?<\/ATTACHMENT>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!stripped || /^\[plan review/i.test(stripped) || /^\[Message\] timestamp=/i.test(stripped)) {
    return "";
  }
  return stripped;
}

export function summarizeToolArguments(_name: string, argsJson?: string): string | undefined {
  if (!argsJson || !argsJson.trim()) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(argsJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return undefined;
    }
    for (const key of TOOL_ARG_SUMMARY_KEYS) {
      const val = parsed[key];
      if (typeof val === "string" && val.trim()) {
        const clean = val.replace(/\s+/g, " ").trim();
        return clean.length > 96 ? `${clean.slice(0, 95)}…` : clean;
      }
    }
  } catch {
    const clean = argsJson.replace(/\s+/g, " ").trim();
    if (clean && !clean.startsWith("{")) {
      return clean.length > 96 ? `${clean.slice(0, 95)}…` : clean;
    }
  }
  return undefined;
}

export function buildTurnsFromSteps(steps: LsStepItem[]): ConversationTurn[] {
  interface MutableTurn {
    userText: string;
    userTimestamp?: string;
    assistantParts: string[];
    assistantTimestamp?: string;
    thinkingBlocks: string[];
    toolEvents: ConversationToolEvent[];
  }

  const draftTurns: MutableTurn[] = [];
  let active: MutableTurn | null = null;

  const ensureActive = (): MutableTurn => {
    if (!active) {
      active = {
        userText: "",
        assistantParts: [],
        thinkingBlocks: [],
        toolEvents: []
      };
      draftTurns.push(active);
    }
    return active;
  };

  for (const step of steps) {
    if (!step) {
      continue;
    }
    if (step.userInput) {
      const rawUser =
        step.userInput.userResponse ||
        (step.userInput.items || []).map((i) => i.text || "").join("\n");
      const cleanedUser = sanitizeUserPromptText(rawUser);
      if (cleanedUser) {
        active = {
          userText: cleanedUser,
          userTimestamp: step.metadata?.createdAt,
          assistantParts: [],
          thinkingBlocks: [],
          toolEvents: []
        };
        draftTurns.push(active);
      }
      continue;
    }

    if (step.plannerResponse) {
      const cur = ensureActive();
      const thinking = step.plannerResponse.thinking?.trim();
      if (thinking) {
        cur.thinkingBlocks.push(thinking);
      }
      const resp = (step.plannerResponse.modifiedResponse || step.plannerResponse.response || "").trim();
      if (resp && cur.assistantParts[cur.assistantParts.length - 1] !== resp) {
        cur.assistantParts.push(resp);
      }
      if (step.metadata?.createdAt) {
        cur.assistantTimestamp = step.metadata.createdAt;
      }
      for (const tc of step.plannerResponse.toolCalls || []) {
        const name = tc.name || "tool";
        cur.toolEvents.push({
          kind: "tool",
          name,
          detail: summarizeToolArguments(name, tc.argumentsJson)
        });
      }
      continue;
    }

    if (step.runCommand?.commandLine) {
      const cmd = step.runCommand.commandLine.replace(/\s+/g, " ").trim();
      if (cmd) {
        ensureActive().toolEvents.push({
          kind: "command",
          name: "run_command",
          detail: cmd.length > 110 ? `${cmd.slice(0, 109)}…` : cmd
        });
      }
      continue;
    }

    if (step.viewFile?.absolutePath) {
      ensureActive().toolEvents.push({
        kind: "file",
        name: "read_file",
        detail: step.viewFile.absolutePath
      });
      continue;
    }

    const editedPath =
      step.writeToFile?.targetFile ||
      step.replaceFileContent?.targetFile ||
      step.multiReplaceFileContent?.targetFile;
    if (editedPath) {
      ensureActive().toolEvents.push({
        kind: "file",
        name: "edit_file",
        detail: editedPath
      });
    }
  }

  const result: ConversationTurn[] = [];
  for (const t of draftTurns) {
    const assistantText = t.assistantParts.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
    if (!t.userText && !assistantText && t.toolEvents.length === 0) {
      continue;
    }
    result.push({
      turnIndex: result.length + 1,
      userText: t.userText,
      userTimestamp: t.userTimestamp,
      assistantText,
      assistantTimestamp: t.assistantTimestamp,
      thinkingBlocks: t.thinkingBlocks,
      toolEvents: t.toolEvents
    });
  }
  return result;
}

export function readTranscriptJsonlTurns(
  paths: OnlyToolsPaths,
  conversationId: string,
  source: "ide" | "hub"
): ConversationTurn[] {
  const ideBase = path.dirname(paths.ideConversationsDir);
  const hubBase = path.dirname(paths.hubConversationsDir);
  const baseDirs = source === "hub" ? [hubBase, ideBase] : [ideBase, hubBase];

  for (const baseDir of baseDirs) {
    for (const fileName of ["transcript_full.jsonl", "transcript.jsonl"]) {
      const candidate = path.join(
        baseDir,
        "brain",
        conversationId,
        ".system_generated",
        "logs",
        fileName
      );
      try {
        if (!fs.existsSync(candidate) || fs.statSync(candidate).size === 0) {
          continue;
        }
        const lines = fs.readFileSync(candidate, "utf8").split("\n");
        const syntheticSteps: LsStepItem[] = [];
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed) as {
              type?: string;
              created_at?: string;
              content?: string;
              thinking?: string;
              tool_calls?: Array<{ name?: string; arguments?: unknown; argumentsJson?: string }>;
            };
            const typeUpper = String(obj.type || "").toUpperCase();
            if (typeUpper === "USER_INPUT") {
              syntheticSteps.push({
                metadata: obj.created_at ? { createdAt: obj.created_at } : undefined,
                userInput: { userResponse: typeof obj.content === "string" ? obj.content : "" }
              });
            } else if (typeUpper === "PLANNER_RESPONSE") {
              syntheticSteps.push({
                metadata: obj.created_at ? { createdAt: obj.created_at } : undefined,
                plannerResponse: {
                  response: typeof obj.content === "string" ? obj.content : "",
                  thinking: typeof obj.thinking === "string" ? obj.thinking : undefined,
                  toolCalls: Array.isArray(obj.tool_calls)
                    ? obj.tool_calls.map((tc) => ({
                        name: tc?.name || "tool",
                        argumentsJson:
                          typeof tc?.argumentsJson === "string"
                            ? tc.argumentsJson
                            : tc?.arguments !== undefined
                              ? JSON.stringify(tc.arguments)
                              : undefined
                      }))
                    : undefined
                }
              });
            }
          } catch {
            // Skip malformed transcript line
          }
        }
        const turns = buildTurnsFromSteps(syntheticSteps);
        if (turns.length > 0) {
          return turns;
        }
      } catch {
        // Try next candidate
      }
    }
  }
  return [];
}

function fmtTokensCompactMd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtLocalDateTimeMd(date: Date): string {
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatAsBlockquote(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
}

function shiftMarkdownHeadings(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  let inFence = false;
  return lines
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (!inFence) {
        const m = line.match(/^(\s*)(#{1,3})(\s+.+)$/);
        if (m) {
          return `${m[1]}####${m[3]}`;
        }
      }
      return line;
    })
    .join("\n");
}

function collapseDuplicateToolsForMd(events: ConversationToolEvent[]): string[] {
  const counts = new Map<string, number>();
  const order: string[] = [];
  for (const ev of events) {
    const key = ev.detail ? `\`${ev.name}\` — \`${ev.detail.replace(/`/g, "'")}\`` : `\`${ev.name}\``;
    const prev = counts.get(key) ?? 0;
    if (prev === 0) {
      order.push(key);
    }
    counts.set(key, prev + 1);
  }
  return order.map((key) => {
    const n = counts.get(key) ?? 1;
    return n > 1 ? `- ${key} _(×${n})_` : `- ${key}`;
  });
}

export function formatConversationMarkdown(
  detail: SessionDetailView,
  options: {
    includeThinking?: boolean;
    includeTools?: boolean;
    isZh?: boolean;
    exportedAt?: Date;
    offlineGenerations?: GenerationTelemetry[];
  } = {}
): string {
  const isZh = options.isZh ?? true;
  const includeThinking = options.includeThinking ?? true;
  const includeTools = options.includeTools ?? true;
  const exportedStr = fmtLocalDateTimeMd(options.exportedAt ?? new Date());
  const sourceLabel = detail.source === "ide" ? "Antigravity IDE" : "Antigravity 2.0";
  const cacheStr =
    detail.avgCacheHitPercent !== null ? `${detail.avgCacheHitPercent.toFixed(1)}%` : "-";
  const wsLabel = detail.workspaceName
    ? detail.workspacePath
      ? `${detail.workspaceName} (\`${detail.workspacePath}\`)`
      : detail.workspaceName
    : detail.workspacePath
      ? `\`${detail.workspacePath}\``
      : "-";

  const lines: string[] = [
    `# ${detail.title || detail.conversationId}`,
    "",
    isZh ? "| 项目 | 内容 |" : "| Field | Value |",
    "| :--- | :--- |",
    `| ${isZh ? "会话 ID" : "Session ID"} | \`${detail.conversationId}\` |`,
    `| ${isZh ? "来源 / 工作区" : "Source / Workspace"} | ${sourceLabel} · ${wsLabel} |`,
    `| ${isZh ? "主要模型" : "Model"} | ${detail.modelName || "-"} |`,
    `| ${isZh ? "对话规模" : "Scale"} | ${detail.turns.length || detail.turnCount} ${isZh ? "轮" : "turns"} · ${detail.stepCount} ${isZh ? "步" : "steps"} · ${detail.requestCount} ${isZh ? "次请求" : "requests"} |`,
    `| ${isZh ? "Token 与开销" : "Tokens & Cost"} | ${isZh ? "输入" : "In"} ${fmtTokensCompactMd(detail.totalInputTokens)} · ${isZh ? "缓存命中" : "Cache"} ${cacheStr} (${fmtTokensCompactMd(detail.totalCacheReadTokens)}) · ${isZh ? "输出" : "Out"} ${fmtTokensCompactMd(detail.totalOutputTokens)} · $${detail.estimatedCostUsd.toFixed(2)} |`,
    `| ${isZh ? "导出时间" : "Exported"} | ${exportedStr} |`,
    ""
  ];

  if (detail.turns.length >= 3) {
    lines.push(isZh ? "## 目录" : "## Contents", "");
    for (const t of detail.turns) {
      const firstLine = (t.userText || t.assistantText || "")
        .split("\n")[0]
        .replace(/[\r\n\[\]`]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const snippet = firstLine.length > 52 ? `${firstLine.slice(0, 51)}…` : firstLine || "-";
      lines.push(
        isZh ? `- 第 ${t.turnIndex} 轮：${snippet}` : `- Turn ${t.turnIndex}: ${snippet}`
      );
    }
    lines.push("");
  }

  lines.push("---", "");

  if (detail.turns.length === 0) {
    const gens = options.offlineGenerations || [];
    if (gens.length > 0) {
      lines.push(
        isZh ? "## 离线请求遥测摘要" : "## Generation Telemetry (Offline Summary)",
        "",
        isZh
          ? "| # | 模型 | 输入 | 缓存读取 | 输出 | TPS | 状态 |"
          : "| # | Model | Input | Cache Read | Output | TPS | Status |",
        "| :---: | :--- | ---: | ---: | ---: | ---: | :--- |"
      );
      gens.forEach((g, idx) => {
        lines.push(
          `| ${idx + 1} | ${g.modelName || "-"} | ${g.inputTokens} | ${g.cacheReadTokens} | ${g.outputTokens} | ${g.tps ?? "-"} | ${g.error || "OK"} |`
        );
      });
      lines.push("");
    } else {
      lines.push(
        isZh
          ? "_暂无可导出的对话正文（会话为空或 Language Server 未连接）。_"
          : "_No conversation transcript available (empty session or Language Server offline)._",
        ""
      );
    }
    return lines.join("\n");
  }

  for (const turn of detail.turns) {
    lines.push(isZh ? `## 第 ${turn.turnIndex} 轮` : `## Turn ${turn.turnIndex}`, "");

    if (turn.userText) {
      lines.push(isZh ? "### 👤 用户" : "### 👤 User", "", formatAsBlockquote(turn.userText), "");
    }

    const showThinking = includeThinking && turn.thinkingBlocks.length > 0;
    const showTools = includeTools && turn.toolEvents.length > 0;
    if (turn.assistantText || showThinking || showTools) {
      lines.push(isZh ? "### 🤖 助手" : "### 🤖 Assistant", "");
      if (turn.assistantText) {
        lines.push(shiftMarkdownHeadings(turn.assistantText), "");
      }
      if (showThinking || showTools) {
        const parts: string[] = [];
        if (showThinking) {
          parts.push(
            isZh ? `思考 ${turn.thinkingBlocks.length} 段` : `${turn.thinkingBlocks.length} thinking`
          );
        }
        if (showTools) {
          parts.push(
            isZh ? `操作 ${turn.toolEvents.length} 项` : `${turn.toolEvents.length} actions`
          );
        }
        const summaryLabel = isZh
          ? `⚙️ 执行过程（${parts.join(" · ")}）`
          : `⚙️ Execution details (${parts.join(" · ")})`;
        lines.push("<details>", `<summary>${summaryLabel}</summary>`, "");
        if (showThinking) {
          lines.push(isZh ? "#### 思考摘要" : "#### Thinking", "");
          lines.push(turn.thinkingBlocks.join("\n\n"), "");
        }
        if (showTools) {
          lines.push(isZh ? "#### 调用与操作" : "#### Tool & Command Log", "");
          lines.push(...collapseDuplicateToolsForMd(turn.toolEvents), "");
        }
        lines.push("</details>", "");
      }
    }

    lines.push("---", "");
  }

  return lines.join("\n");
}

export const FIVE_HOUR_LOCKED_MAX_REMAINING_MS = (5 * 3600 - 900) * 1000;

/**
 * Checks whether a 5H quota bucket countdown has genuinely started (locked in) rather than
 * still sitting idle at 100% with no resetTime or a rolling `updatedAt + 5h` preview.
 */
export function isFiveHourTimerAlreadyStarted(params: {
  remainingFraction?: number;
  percentage?: number;
  resetTime?: string;
  referenceMs?: number;
  nowMs?: number;
}): boolean {
  const nowMs = params.nowMs ?? Date.now();
  const resetMs = params.resetTime ? Date.parse(params.resetTime) : NaN;
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) {
    return false;
  }
  if (
    typeof params.remainingFraction === "number" &&
    Number.isFinite(params.remainingFraction) &&
    params.remainingFraction < 1
  ) {
    return true;
  }
  if (
    typeof params.percentage === "number" &&
    Number.isFinite(params.percentage) &&
    params.percentage < 100
  ) {
    return true;
  }
  const baselineMs =
    params.referenceMs && Number.isFinite(params.referenceMs) && params.referenceMs > 0
      ? Math.min(nowMs, params.referenceMs)
      : nowMs;
  return resetMs - baselineMs <= FIVE_HOUR_LOCKED_MAX_REMAINING_MS;
}

export interface AccountWarmupStatus {
  geminiStarted: boolean;
  claudeSupported: boolean;
  claudeStarted: boolean;
  needsGemini: boolean;
  needsClaude: boolean;
  needsAny: boolean;
}

export function getAccountWarmupStatus(
  acc: Pick<
    StoredAccountRecord,
    "tier" | "isDisabled" | "isForbidden" | "quotaGroups" | "models" | "quotaUpdatedAt"
  >,
  nowMs = Date.now()
): AccountWarmupStatus {
  const rawTier = (acc.tier || "").trim().toLowerCase();
  const hasClaudeGroup = acc.quotaGroups.some((g) => g.key === "claude");
  const hasClaudeModels = acc.models.some((m) => m.groupKey === "claude");
  const isTrialOrFree =
    rawTier.includes("trial") ||
    rawTier.includes("试用") ||
    rawTier.includes("free") ||
    rawTier.includes("starter") ||
    rawTier.includes("legacy");
  const claudeSupported =
    !isTrialOrFree &&
    (hasClaudeGroup || hasClaudeModels || rawTier.includes("pro") || rawTier.includes("ultra"));

  const geminiGrp = acc.quotaGroups.find((g) => g.key === "gemini");
  const g5hBucket = geminiGrp?.buckets.find((b) => b.window === "5h");
  const geminiStarted = geminiGrp
    ? isFiveHourTimerAlreadyStarted({
        remainingFraction: g5hBucket?.remainingFraction,
        percentage: geminiGrp.fiveHourPercent,
        resetTime: g5hBucket?.resetTime ?? geminiGrp.fiveHourResetTime,
        referenceMs: acc.quotaUpdatedAt,
        nowMs
      })
    : false;

  const claudeGrp = acc.quotaGroups.find((g) => g.key === "claude");
  const c5hBucket = claudeGrp?.buckets.find((b) => b.window === "5h");
  const claudeStarted = !claudeSupported
    ? true
    : claudeGrp
      ? isFiveHourTimerAlreadyStarted({
          remainingFraction: c5hBucket?.remainingFraction,
          percentage: claudeGrp.fiveHourPercent,
          resetTime: c5hBucket?.resetTime ?? claudeGrp.fiveHourResetTime,
          referenceMs: acc.quotaUpdatedAt,
          nowMs
        })
      : false;

  const blocked = Boolean(acc.isDisabled || acc.isForbidden);
  const needsGemini = !blocked && !geminiStarted;
  const needsClaude = !blocked && claudeSupported && !claudeStarted;
  return {
    geminiStarted,
    claudeSupported,
    claudeStarted,
    needsGemini,
    needsClaude,
    needsAny: needsGemini || needsClaude
  };
}

export function accountNeedsQuotaWarmup(
  acc: Pick<
    StoredAccountRecord,
    "tier" | "isDisabled" | "isForbidden" | "quotaGroups" | "models" | "quotaUpdatedAt"
  >,
  mode: WarmupBucketMode = "gc",
  nowMs = Date.now()
): boolean {
  const st = getAccountWarmupStatus(acc, nowMs);
  if (mode === "gemini") return st.needsGemini;
  if (mode === "claude") return st.needsClaude;
  return st.needsAny;
}

export interface LsClientModelConfigItem {
  label?: string;
  disabled?: boolean;
  modelOrAlias?: { model?: string; alias?: string };
  quotaInfo?: { remainingFraction?: number; resetTime?: string };
}

export interface PlannedWarmupModelTarget {
  bucket: "gemini" | "claude";
  label: string;
  modelEnum: string;
  modelOrAlias: { model?: string; alias?: string };
}

function classifyWarmupModelBucket(label: string, modelId: string): "gemini" | "claude" | null {
  const combined = `${label} ${modelId}`.toLowerCase();
  if (combined.includes("claude") || combined.includes("sonnet") || combined.includes("opus")) {
    return "claude";
  }
  if (
    combined.includes("gemini") ||
    combined.includes("hydrogen") ||
    combined.includes("carbon") ||
    combined.includes("neon")
  ) {
    return "gemini";
  }
  return null;
}

function rankGeminiWarmupCandidate(label: string, modelId: string): number {
  const s = `${label} ${modelId}`.toLowerCase();
  let score = 0;
  if (s.includes("hydrogen") || s.includes("flash")) score += 300;
  else if (s.includes("carbon")) score += 200;
  else if (s.includes("neon")) score += 100;
  else if (s.includes("gemini-4")) score += 80;
  if (s.includes("(low)") || s.includes("_low") || s.endsWith("-low")) score += 20;
  else if (s.includes("(medium)")) score += 10;
  return score;
}

function rankClaudeWarmupCandidate(label: string, modelId: string): number {
  const s = `${label} ${modelId}`.toLowerCase();
  let score = 0;
  if (s.includes("sonnet")) score += 200;
  else if (s.includes("opus")) score += 100;
  if (s.includes("(low)") || s.includes("_low") || s.endsWith("-low")) score += 20;
  return score;
}

export interface WarmupStepOutcome {
  hasReply: boolean;
  anyActive: boolean;
  errorText: string | null;
  settledWithoutReply: boolean;
}

function readStepErrorPayloadText(raw: unknown): string | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const clean = raw.trim();
    return clean ? clean.slice(0, 260) : null;
  }
  if (typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.error && typeof obj.error === "object") {
    const nested = readStepErrorPayloadText(obj.error);
    if (nested) return nested;
  } else if (typeof obj.error === "string" && obj.error.trim()) {
    return obj.error.trim().slice(0, 260);
  }
  for (const key of [
    "userErrorMessage",
    "shortError",
    "modelErrorMessage",
    "fullError",
    "message"
  ]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim().slice(0, 260);
    }
  }
  return null;
}

export function extractStepErrorText(step: LsStepItem): string | null {
  for (const candidate of [step.errorMessage, step.error, step.metadata?.error]) {
    const text = readStepErrorPayloadText(candidate);
    if (text) return text;
  }
  if (/ERROR_MESSAGE/i.test(step.type || "") || /ERROR|FAILED/i.test(step.status || "")) {
    return (step.status || step.type || "step_error").slice(0, 260);
  }
  return null;
}

/**
 * Evaluates LanguageServer trajectory steps strictly so error steps or empty terminations
 * never count as a completed model reply during quota warmup.
 */
export function inspectWarmupStepOutcome(steps: LsStepItem[]): WarmupStepOutcome {
  const hasReply = steps.some((st) =>
    Boolean(
      st?.plannerResponse?.response?.trim() ||
        st?.plannerResponse?.modifiedResponse?.trim() ||
        st?.plannerResponse?.thinking?.trim()
    )
  );
  const anyActive = steps.some((st) =>
    /RUNNING|PENDING|IN_PROGRESS/i.test(st?.status || "")
  );
  let errorText: string | null = null;
  for (let i = steps.length - 1; i >= 0; i--) {
    const msg = extractStepErrorText(steps[i]);
    if (msg) {
      errorText = msg;
      break;
    }
  }
  const settledWithoutReply = !hasReply && !anyActive && steps.length >= 2;
  return { hasReply, anyActive, errorText, settledWithoutReply };
}

export function isAccountRestrictionErrorMessage(message: string): {
  restricted: boolean;
  kind?: "tos-disabled" | "verification-required" | "permission-denied";
  zhLabel?: string;
  enLabel?: string;
} {
  const msg = String(message || "");
  if (!msg) {
    return { restricted: false };
  }
  if (
    /violation of terms of service|service has been disabled|submit an appeal|tos_violation/i.test(
      msg
    )
  ) {
    return {
      restricted: true,
      kind: "tos-disabled",
      zhLabel: "账号已被停用（违反服务条款 403 ToS）",
      enLabel: "Account disabled (403 Terms of Service)"
    };
  }
  if (/verify your account|validation_required|not eligible for antigravity/i.test(msg)) {
    return {
      restricted: true,
      kind: "verification-required",
      zhLabel: "需完成 Google 账号安全验证 (VALIDATION_REQUIRED)",
      enLabel: "Google account verification required"
    };
  }
  if (/permissiondenied|permission_denied|http\s*403|\b403\b|forbidden/i.test(msg)) {
    return {
      restricted: true,
      kind: "permission-denied",
      zhLabel: "账号无权限或已被限制 (403)",
      enLabel: "Account permission denied (403)"
    };
  }
  return { restricted: false };
}

export function normalizeWarmupCooldownSeconds(raw: unknown, fallback = 5): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(0, Math.min(120, Math.round(raw)));
  }
  return fallback;
}

export async function waitCancellableWarmupCooldown(params: {
  cooldownSeconds: number;
  shouldCancel: () => boolean;
  onTick?: (remainingSeconds: number) => void;
  sleep?: (ms: number) => Promise<void>;
  stepMs?: number;
}): Promise<{ waitedMs: number; cancelled: boolean }> {
  const totalMs = Math.max(0, Math.round((params.cooldownSeconds || 0) * 1000));
  if (totalMs <= 0) {
    return { waitedMs: 0, cancelled: params.shouldCancel() };
  }
  const sleep = params.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const stepMs = Math.max(20, Math.min(250, params.stepMs ?? 250));
  let waitedMs = 0;
  let lastNotifiedSec = -1;

  while (waitedMs < totalMs) {
    if (params.shouldCancel()) {
      return { waitedMs, cancelled: true };
    }
    const remainingMs = totalMs - waitedMs;
    const remSec = Math.max(1, Math.ceil(remainingMs / 1000));
    if (remSec !== lastNotifiedSec) {
      lastNotifiedSec = remSec;
      params.onTick?.(remSec);
    }
    const chunkMs = Math.min(stepMs, remainingMs);
    await sleep(chunkMs);
    waitedMs += chunkMs;
  }

  return { waitedMs, cancelled: params.shouldCancel() };
}

export function planAccountWarmupModels(params: {
  clientModelConfigs: LsClientModelConfigItem[];
  storedAccount?: StoredAccountRecord;
  mode?: WarmupBucketMode;
  forceSendWhenTicking?: boolean;
  nowMs?: number;
}): {
  targets: PlannedWarmupModelTarget[];
  skippedBuckets: Array<"gemini" | "claude">;
} {
  const nowMs = params.nowMs ?? Date.now();
  const mode = params.mode ?? "gc";
  const forceAll = Boolean(params.forceSendWhenTicking);

  const geminiCandidates: Array<LsClientModelConfigItem & { score: number }> = [];
  const claudeCandidates: Array<LsClientModelConfigItem & { score: number }> = [];

  for (const cfg of params.clientModelConfigs || []) {
    if (!cfg || cfg.disabled === true) continue;
    const modelEnum = String(cfg.modelOrAlias?.model || cfg.modelOrAlias?.alias || "").trim();
    if (!modelEnum) continue;
    const label = String(cfg.label || modelEnum).trim();
    const bucket = classifyWarmupModelBucket(label, modelEnum);
    if (bucket === "gemini") {
      geminiCandidates.push({ ...cfg, score: rankGeminiWarmupCandidate(label, modelEnum) });
    } else if (bucket === "claude") {
      claudeCandidates.push({ ...cfg, score: rankClaudeWarmupCandidate(label, modelEnum) });
    }
  }

  geminiCandidates.sort((a, b) => b.score - a.score);
  claudeCandidates.sort((a, b) => b.score - a.score);

  const storedStatus = params.storedAccount
    ? getAccountWarmupStatus(params.storedAccount, nowMs)
    : null;

  const isGroupLiveStarted = (items: LsClientModelConfigItem[], storedStarted: boolean): boolean => {
    if (storedStarted) return true;
    return items.some((item) =>
      isFiveHourTimerAlreadyStarted({
        remainingFraction: item.quotaInfo?.remainingFraction,
        resetTime: item.quotaInfo?.resetTime,
        referenceMs: nowMs,
        nowMs
      })
    );
  };

  const targets: PlannedWarmupModelTarget[] = [];
  const skippedBuckets: Array<"gemini" | "claude"> = [];

  if (mode === "gc" || mode === "gemini") {
    const pickG = geminiCandidates[0];
    if (pickG) {
      const gStarted = isGroupLiveStarted(geminiCandidates, Boolean(storedStatus?.geminiStarted));
      if (!forceAll && gStarted) {
        skippedBuckets.push("gemini");
      } else {
        const enumVal = String(pickG.modelOrAlias?.model || pickG.modelOrAlias?.alias || "").trim();
        targets.push({
          bucket: "gemini",
          label: String(pickG.label || enumVal),
          modelEnum: enumVal,
          modelOrAlias: pickG.modelOrAlias || { model: enumVal }
        });
      }
    }
  }

  if (mode === "gc" || mode === "claude") {
    const pickC = claudeCandidates[0];
    if (pickC) {
      const cStarted = isGroupLiveStarted(
        claudeCandidates,
        storedStatus ? storedStatus.claudeStarted : false
      );
      if (!forceAll && cStarted) {
        skippedBuckets.push("claude");
      } else {
        const enumVal = String(pickC.modelOrAlias?.model || pickC.modelOrAlias?.alias || "").trim();
        targets.push({
          bucket: "claude",
          label: String(pickC.label || enumVal),
          modelEnum: enumVal,
          modelOrAlias: pickC.modelOrAlias || { model: enumVal }
        });
      }
    }
  }

  return { targets, skippedBuckets };
}

export class SessionService {
  private titleMap = new Map<string, string>();

  constructor(
    private readonly paths: OnlyToolsPaths,
    private readonly lsClient: LanguageServerClient,
    private readonly ussBridge: UssBridge,
    private readonly output: vscode.OutputChannel
  ) {}

  public async refreshTitlesFromLs(): Promise<Map<string, string>> {
    try {
      const res = await this.lsClient.callJsonRpc<{
        trajectorySummaries?: Record<string, LsTrajectorySummary>;
      }>("GetAllCascadeTrajectories", {});
      if (res.trajectorySummaries) {
        for (const [id, info] of Object.entries(res.trajectorySummaries)) {
          if (info?.summary) {
            this.titleMap.set(id, info.summary);
          }
        }
      }
    } catch {
      // LS offline or unready; rely on cached / local fallback titles
    }
    return this.titleMap;
  }

  public async listRecentSessions(
    activeCascadeIds: string[],
    includeHub = true,
    limit = 60,
    workspacePaths: string[] = []
  ): Promise<SessionSummaryItem[]> {
    await this.refreshTitlesFromLs();
    const scanLimit = Math.max(limit * 2, 120);
    const files = listConversationDbFiles(this.paths, includeHub).slice(0, scanLimit);
    const activeSet = new Set(activeCascadeIds);

    const items: SessionSummaryItem[] = [];
    for (const ref of files) {
      const overrideTitle = this.titleMap.get(ref.conversationId);
      const metrics = readConversationMetrics(ref.dbPath, ref.conversationId, ref.source, overrideTitle);
      items.push({
        conversationId: ref.conversationId,
        source: ref.source,
        title: metrics?.title || overrideTitle || ref.conversationId.slice(0, 8),
        workspaceName: metrics?.workspaceName || "",
        workspacePath: metrics?.workspacePath || "",
        updatedAtMs: ref.updatedAtMs,
        stepCount: metrics?.stepCount ?? 0,
        requestCount: metrics?.generations.length ?? 0,
        estimatedCostUsd: metrics?.estimatedCostUsd ?? 0,
        isActive: activeSet.has(ref.conversationId)
      });
    }

    if (workspacePaths.length > 0) {
      const matchedWorkspace: SessionSummaryItem[] = [];
      const others: SessionSummaryItem[] = [];
      for (const item of items) {
        if (isSessionInWorkspaces(item, workspacePaths)) {
          matchedWorkspace.push(item);
        } else {
          others.push(item);
        }
      }
      return [...matchedWorkspace, ...others].slice(0, Math.max(limit, matchedWorkspace.length));
    }

    return items.slice(0, limit);
  }

  public async forkConversation(
    conversationId: string,
    forkAtStepIndex = -1
  ): Promise<{ newCascadeId: string }> {
    if (!conversationId) {
      throw new Error("missing_conversation_id");
    }

    // Proto3 omits -1 unless explicitly included; IDE expects -1 to fork at the latest completed turn boundary.
    const body: Record<string, unknown> = {
      sourceCascadeId: conversationId,
      forkAtStepIndex,
      targetForkWorkspace: 1
    };

    let res: { newCascadeId?: string };
    try {
      res = await this.lsClient.callJsonRpc<{ newCascadeId?: string }>(
        "ForkConversation",
        body
      );
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (/non-terminal status/i.test(raw)) {
        throw new Error(
          "fork_non_terminal_turn: 当前会话正在生成回复中（尚未到达轮次边界），请等待本轮回复完成后再创建分支。"
        );
      }
      if (/that step is a user message/i.test(raw)) {
        throw new Error(
          "fork_at_user_message: 当前会话尚无已完成的助手回复轮次，无法在该步骤处创建分支。"
        );
      }
      throw err;
    }

    if (!res.newCascadeId) {
      throw new Error("fork_returned_empty_cascade_id");
    }

    this.output.appendLine(
      `[sessions] forked ${conversationId} (step=${forkAtStepIndex}) -> ${res.newCascadeId}`
    );
    await this.ussBridge.openCascadePanel();
    try {
      await vscode.commands.executeCommand("antigravity.panel.focus");
    } catch {
      // Optional IDE 2.9.0 panel focus command
    }
    return { newCascadeId: res.newCascadeId };
  }

  private async loadAllLsSteps(conversationId: string, maxSteps = 3000): Promise<LsStepItem[]> {
    const all: LsStepItem[] = [];
    let stepOffset = 0;
    while (all.length < maxSteps) {
      const res = await this.lsClient.callJsonRpc<LsStepsResponse>(
        "GetCascadeTrajectorySteps",
        { cascadeId: conversationId, stepOffset }
      );
      const batch = res.steps || [];
      if (batch.length === 0) {
        break;
      }
      all.push(...batch);
      stepOffset += batch.length;
    }
    return all;
  }

  public async getConversationDetail(
    conversationId: string,
    includeHub = true
  ): Promise<SessionDetailView> {
    if (!conversationId) {
      throw new Error("missing_conversation_id");
    }
    await this.refreshTitlesFromLs();
    const files = listConversationDbFiles(this.paths, includeHub);
    const ref = files.find((f) => f.conversationId === conversationId);
    const metrics = ref
      ? readConversationMetrics(
          ref.dbPath,
          conversationId,
          ref.source,
          this.titleMap.get(conversationId)
        )
      : null;

    const source: "ide" | "hub" = ref?.source ?? "ide";
    const title = metrics?.title || this.titleMap.get(conversationId) || conversationId.slice(0, 8);

    let turns: ConversationTurn[] = [];
    let transcriptSource: SessionDetailView["transcriptSource"] = "offline-summary";
    let lsStepsCount = 0;
    let lastStepRunning = false;

    if (source === "ide") {
      try {
        const steps = await this.loadAllLsSteps(conversationId);
        lsStepsCount = steps.length;
        const lastStep = steps[steps.length - 1];
        if (lastStep?.status && /RUNNING|PENDING|IN_PROGRESS/i.test(lastStep.status)) {
          lastStepRunning = true;
        }
        if (steps.length > 0) {
          turns = buildTurnsFromSteps(steps);
          transcriptSource = "ls";
        }
      } catch {
        // Fallback to transcript.jsonl below
      }
    }

    if (turns.length === 0) {
      const jsonlTurns = readTranscriptJsonlTurns(this.paths, conversationId, source);
      if (jsonlTurns.length > 0) {
        turns = jsonlTurns;
        transcriptSource = "jsonl";
      }
    }

    const effectiveStepCount = Math.max(metrics?.stepCount ?? 0, lsStepsCount);
    const canFork =
      source === "ide" &&
      effectiveStepCount >= 2 &&
      !lastStepRunning &&
      (turns.length === 0 || turns.some((t) => Boolean(t.assistantText)));

    return {
      conversationId,
      source,
      title,
      workspaceName: metrics?.workspaceName || "",
      workspacePath: metrics?.workspacePath || "",
      modelName: metrics?.modelName || "",
      updatedAtMs: ref?.updatedAtMs || metrics?.updatedAtMs || Date.now(),
      stepCount: effectiveStepCount,
      turnCount: turns.length > 0 ? turns.length : (metrics?.turnCount ?? 0),
      requestCount: metrics?.generations.length ?? 0,
      totalInputTokens: metrics?.totalInputTokens ?? 0,
      totalCacheReadTokens: metrics?.totalCacheReadTokens ?? 0,
      totalOutputTokens: metrics?.totalOutputTokens ?? 0,
      avgCacheHitPercent: metrics?.avgCacheHitPercent ?? null,
      estimatedCostUsd: metrics?.estimatedCostUsd ?? 0,
      canFork,
      canDelete: source === "ide",
      transcriptSource,
      turns
    };
  }

  public async deleteConversation(conversationId: string): Promise<void> {
    if (!conversationId) {
      throw new Error("missing_conversation_id");
    }
    const ideFiles = listConversationDbFiles(this.paths, false);
    const allFiles = listConversationDbFiles(this.paths, true);
    const isIdeSession = ideFiles.some((f) => f.conversationId === conversationId);
    const isHubOnly =
      !isIdeSession &&
      allFiles.some((f) => f.conversationId === conversationId && f.source === "hub");
    if (isHubOnly) {
      throw new Error(
        "protected_hub_session: 为保护 Antigravity 2.0 桌面端数据，仅支持删除 IDE 会话。"
      );
    }

    await this.lsClient.callJsonRpc("DeleteCascadeTrajectory", {
      cascadeId: conversationId
    });
    this.titleMap.delete(conversationId);
    this.output.appendLine(`[sessions] deleted IDE conversation ${conversationId}`);
  }

  public async searchSessions(
    query: string,
    includeHub = true,
    limit = 25,
    scope: SessionScope = "all",
    workspacePaths: string[] = []
  ): Promise<SessionSearchMatch[]> {
    const cleanQuery = query.trim();
    if (!cleanQuery) {
      return [];
    }
    const qLower = cleanQuery.toLowerCase();
    await this.refreshTitlesFromLs();

    const effectiveIncludeHub = scope === "all" ? includeHub : false;
    const files = listConversationDbFiles(this.paths, effectiveIncludeHub).slice(0, 120);
    const results: SessionSearchMatch[] = [];

    for (const ref of files) {
      const overrideTitle = this.titleMap.get(ref.conversationId);
      const metrics =
        scope === "workspace" && workspacePaths.length > 0
          ? readConversationMetrics(ref.dbPath, ref.conversationId, ref.source, overrideTitle)
          : null;

      if (
        scope === "workspace" &&
        workspacePaths.length > 0 &&
        !isSessionInWorkspaces(
          { workspacePath: metrics?.workspacePath, workspaceName: metrics?.workspaceName },
          workspacePaths
        )
      ) {
        continue;
      }

      const title = metrics?.title || overrideTitle || ref.conversationId.slice(0, 8);
      if (title.toLowerCase().includes(qLower)) {
        results.push({
          conversationId: ref.conversationId,
          title,
          source: ref.source,
          snippet: title,
          updatedAtMs: ref.updatedAtMs
        });
      } else {
        const snippet = searchConversationTextOffline(
          ref.dbPath,
          this.paths,
          ref.conversationId,
          qLower
        );
        if (snippet) {
          results.push({
            conversationId: ref.conversationId,
            title,
            source: ref.source,
            snippet,
            updatedAtMs: ref.updatedAtMs
          });
        }
      }
      if (results.length >= limit) {
        break;
      }
    }

    return results;
  }

  public async exportConversationMarkdown(
    conversationId: string,
    options: { includeThinking?: boolean; includeTools?: boolean; includeHub?: boolean; isZh?: boolean } = {}
  ): Promise<string> {
    const includeHub = options.includeHub ?? true;
    const detail = await this.getConversationDetail(conversationId, includeHub);
    const files = listConversationDbFiles(this.paths, includeHub);
    const ref = files.find((f) => f.conversationId === conversationId);
    const metrics = ref
      ? readConversationMetrics(
          ref.dbPath,
          conversationId,
          ref.source,
          this.titleMap.get(conversationId)
        )
      : null;

    return formatConversationMarkdown(detail, {
      includeThinking: options.includeThinking ?? true,
      includeTools: options.includeTools ?? true,
      isZh: options.isZh ?? true,
      offlineGenerations: metrics?.generations
    });
  }

  private async resolveEndpointForWarmup(
    expectedEmail: string,
    shouldCancel?: () => boolean
  ): Promise<{
    endpoint: LanguageServerEndpoint;
    clientModelConfigs: LsClientModelConfigItem[];
  }> {
    const targetLower = expectedEmail.trim().toLowerCase();
    const deadline = Date.now() + 5_000;
    let lastConfigs: LsClientModelConfigItem[] = [];

    while (Date.now() < deadline) {
      if (shouldCancel?.()) {
        throw new Error("warmup_cancelled");
      }
      const endpoints = await this.lsClient.discoverAllIdeEndpoints().catch(() => []);
      const candidates =
        endpoints.length > 0
          ? endpoints
          : await this.lsClient
              .getPreferredEndpoint(true)
              .then((ep) => (ep ? [ep] : []))
              .catch(() => []);

      for (const ep of candidates) {
        try {
          const status = await this.lsClient.callJsonRpc<{
            userStatus?: {
              email?: string;
              cascadeModelConfigData?: { clientModelConfigs?: LsClientModelConfigItem[] };
            };
          }>("GetUserStatus", { metadata: { ideName: "antigravity-ide" } }, ep, 4_000);
          const epEmail = status.userStatus?.email?.trim().toLowerCase();
          const cfgs = status.userStatus?.cascadeModelConfigData?.clientModelConfigs || [];
          if (cfgs.length > 0) lastConfigs = cfgs;
          if (epEmail === targetLower && cfgs.length > 0) {
            return { endpoint: ep, clientModelConfigs: cfgs };
          }
        } catch {
          // Try next endpoint / wait for Hub to settle
        }
      }

      await new Promise((r) => setTimeout(r, 350));
    }

    if (lastConfigs.length > 0) {
      throw new Error(`ide_ls_account_mismatch: ${expectedEmail}`);
    }
    throw new Error(`ide_ls_account_not_ready: ${expectedEmail}`);
  }

  /**
   * Sends minimal genuine conversation turn(s) strictly through the running Antigravity IDE
   * official backend (`LanguageServerService`: StartCascade -> SendUserCascadeMessage ->
   * GetCascadeTrajectorySteps -> DeleteCascadeTrajectory) so 5H quota timers lock in without
   * leaving temporary test chats in history or ever calling external proxy/direct generation APIs.
   */
  public async warmupCurrentAccountViaNativeCascade(params: {
    expectedEmail: string;
    storedAccount?: StoredAccountRecord;
    mode?: WarmupBucketMode;
    forceSendWhenTicking?: boolean;
    workspaceUris?: string[];
    shouldCancel?: () => boolean;
    onSubStep?: (stepText: string) => void;
    pollIntervalMs?: number;
    stepTimeoutMs?: number;
    nowMs?: number;
  }): Promise<{
    triggeredBuckets: Array<"gemini" | "claude">;
    skippedBuckets: Array<"gemini" | "claude">;
    alreadyTicking: boolean;
  }> {
    const { endpoint, clientModelConfigs } = await this.resolveEndpointForWarmup(
      params.expectedEmail,
      params.shouldCancel
    );

    const { targets, skippedBuckets } = planAccountWarmupModels({
      clientModelConfigs,
      storedAccount: params.storedAccount,
      mode: params.mode ?? "gc",
      forceSendWhenTicking: params.forceSendWhenTicking,
      nowMs: params.nowMs
    });

    if (targets.length === 0) {
      return { triggeredBuckets: [], skippedBuckets, alreadyTicking: true };
    }

    const pollIntervalMs = Math.max(5, params.pollIntervalMs ?? 600);
    const stepTimeoutMs = Math.max(500, params.stepTimeoutMs ?? 20_000);
    const triggeredBuckets: Array<"gemini" | "claude"> = [];

    for (const target of targets) {
      if (params.shouldCancel?.()) {
        throw new Error("warmup_cancelled");
      }

      params.onSubStep?.(
        target.bucket === "gemini"
          ? `发送 Gemini 原生对话 (${target.label})…`
          : `发送 Claude 原生对话 (${target.label})…`
      );

      const reqCascadeId = randomUUID();
      let activeCascadeId: string = reqCascadeId;
      let completedTurn = false;

      try {
        const startRes = await this.lsClient.callJsonRpc<{ cascadeId?: string }>(
          "StartCascade",
          {
            cascadeId: reqCascadeId,
            source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
            ...(target.modelEnum ? { requestedModel: target.modelEnum } : {}),
            workspaceUris: params.workspaceUris ?? []
          },
          endpoint,
          12_000
        );
        if (startRes?.cascadeId) {
          activeCascadeId = startRes.cascadeId;
        }

        const buildSendPayload = (agenticMode: boolean) => ({
          metadata: { ideName: "antigravity-ide" },
          cascadeId: activeCascadeId,
          items: [{ text: "Reply with 1 only. Do not use any tools." }],
          cascadeConfig: {
            plannerConfig: {
              conversational: { agenticMode },
              ...(target.modelEnum ? { planModel: target.modelEnum } : {}),
              requestedModel: target.modelOrAlias
            }
          },
          clientType: "CHAT_CLIENT_REQUEST_STREAM_CLIENT_TYPE_IDE"
        });

        try {
          await this.lsClient.callJsonRpc(
            "SendUserCascadeMessage",
            buildSendPayload(false),
            endpoint,
            20_000
          );
        } catch (sendErr) {
          const msg = sendErr instanceof Error ? sendErr.message : String(sendErr);
          if (/HTTP 400|invalid/i.test(msg)) {
            await this.lsClient.callJsonRpc(
              "SendUserCascadeMessage",
              buildSendPayload(true),
              endpoint,
              20_000
            );
          } else {
            throw sendErr;
          }
        }

        const stepDeadline = Date.now() + stepTimeoutMs;
        let firstReplyAt = 0;
        let stepError: string | null = null;
        while (Date.now() < stepDeadline) {
          if (params.shouldCancel?.()) {
            throw new Error("warmup_cancelled");
          }
          await new Promise((r) => setTimeout(r, pollIntervalMs));
          const stepsRes = await this.lsClient
            .callJsonRpc<LsStepsResponse>(
              "GetCascadeTrajectorySteps",
              { cascadeId: activeCascadeId, stepOffset: 0 },
              endpoint,
              6_000
            )
            .catch(() => ({ steps: [] as LsStepItem[] }));
          const steps = stepsRes.steps || [];
          const outcome = inspectWarmupStepOutcome(steps);
          if (outcome.hasReply && firstReplyAt === 0) {
            firstReplyAt = Date.now();
          }
          if (outcome.errorText && !outcome.hasReply) {
            stepError = outcome.errorText;
            break;
          }
          if (
            outcome.hasReply &&
            (!outcome.anyActive ||
              Date.now() - firstReplyAt >= Math.min(2_500, pollIntervalMs * 4))
          ) {
            completedTurn = true;
            break;
          }
          if (outcome.settledWithoutReply) {
            stepError = "warmup_no_model_reply";
            break;
          }
        }

        if (stepError) {
          throw new Error(`${target.bucket}_warmup_failed: ${stepError}`);
        }
        if (!completedTurn) {
          throw new Error(`${target.bucket}_warmup_timeout: no model reply`);
        }

        triggeredBuckets.push(target.bucket);
        this.output.appendLine(
          `[warmup] Triggered ${target.bucket} (${target.label}) on ${params.expectedEmail} (cascade=${activeCascadeId}, settled=${completedTurn})`
        );
      } finally {
        if (!completedTurn) {
          await this.lsClient
            .callJsonRpc("CancelCascadeInvocation", { cascadeId: activeCascadeId }, endpoint, 3_000)
            .catch(() => undefined);
          await new Promise((r) => setTimeout(r, Math.min(250, pollIntervalMs)));
        }
        const convDbPath = path.join(this.paths.ideConversationsDir, `${activeCascadeId}.db`);
        const retryDelayMs = Math.min(350, Math.max(10, pollIntervalMs * 2));
        for (let attempt = 0; attempt < 3; attempt++) {
          let rpcOk = false;
          try {
            await this.lsClient.callJsonRpc(
              "DeleteCascadeTrajectory",
              { cascadeId: activeCascadeId },
              endpoint,
              5_000
            );
            rpcOk = true;
          } catch {
            rpcOk = false;
          }
          if (rpcOk && !fs.existsSync(convDbPath)) {
            break;
          }
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, retryDelayMs));
          }
        }
        this.titleMap.delete(activeCascadeId);
      }
    }

    return { triggeredBuckets, skippedBuckets, alreadyTicking: false };
  }
}
