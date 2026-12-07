import * as https from "node:https";
import { LanguageServerClient } from "../../core/lsClient";
import {
  AiCreditsInfo,
  ModelQuotaInfo,
  QuotaGroupKey,
  QuotaGroupSummary,
  QuotaWindowBucket
} from "../../types";

/**
 * Authoritative Hub User-Agent required by CloudCode backend to return Gemini 4 (Neon/Carbon/Hydrogen) & Claude 5.5 buckets and models.
 */
export const CLOUD_CODE_HUB_USER_AGENT =
  "antigravity/hub/2.38.0 windows/amd64 (aidev_client; os_type=windows; arch=amd64; cl=998881661)";

const LOAD_CODE_ASSIST_URLS = [
  "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:loadCodeAssist",
  "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
  "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist"
];

const FETCH_MODELS_URLS = [
  "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:fetchAvailableModels",
  "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
  "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels"
];

const RETRIEVE_QUOTA_SUMMARY_URLS = [
  "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary",
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
  "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"
];

const FETCH_CREDITS_URLS = [
  "https://cloudcode-pa.googleapis.com/v1internal:fetchCredits",
  "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchCredits",
  "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:fetchCredits"
];

interface RawQuotaBucket {
  bucketId?: string;
  window?: string;
  remainingFraction?: number;
  resetTime?: string;
  displayName?: string;
  description?: string;
  disabled?: boolean;
}

interface RawQuotaGroup {
  displayName?: string;
  description?: string;
  buckets?: RawQuotaBucket[];
}

export interface AccountQuotaSnapshot {
  tier?: string;
  projectId?: string;
  argonSupported: boolean;
  isForbidden: boolean;
  forbiddenReason?: string;
  ineligibleReason?: string;
  quotaGroups: QuotaGroupSummary[];
  models: ModelQuotaInfo[];
  aiCredits?: AiCreditsInfo;
}

function postCloudCodeJson(
  urlStr: string,
  accessToken: string,
  payload: unknown,
  timeoutMs = 10_000
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const bodyStr = JSON.stringify(payload ?? {});
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        timeout: timeoutMs,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "User-Agent": CLOUD_CODE_HUB_USER_AGENT,
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(bodyStr))
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("cloudcode_request_timeout")));
    req.on("error", reject);
    req.write(bodyStr);
    req.end();
  });
}

let preferredCloudCodeOrigin: string | null = null;

function prioritizeUrlsByOrigin(urls: string[], preferredOrigin: string | null): string[] {
  if (!preferredOrigin) return urls;
  const preferred: string[] = [];
  const rest: string[] = [];
  for (const url of urls) {
    try {
      if (new URL(url).origin === preferredOrigin) {
        preferred.push(url);
        continue;
      }
    } catch {
      // ignore invalid URL
    }
    rest.push(url);
  }
  return [...preferred, ...rest];
}

async function postFirstWorkingEndpoint(
  urls: string[],
  accessToken: string,
  payload: unknown,
  timeoutMs = 10_000
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  let lastStatus = 0;
  for (const url of prioritizeUrlsByOrigin(urls, preferredCloudCodeOrigin)) {
    try {
      const res = await postCloudCodeJson(url, accessToken, payload, timeoutMs);
      lastStatus = res.status;
      if (res.status === 403) {
        return { status: 403, json: null };
      }
      if (res.status >= 200 && res.status < 300) {
        try {
          preferredCloudCodeOrigin = new URL(url).origin;
        } catch {
          // ignore invalid origin
        }
        return { status: res.status, json: JSON.parse(res.body) as Record<string, unknown> };
      }
    } catch {
      // try next fallback endpoint
    }
  }
  return { status: lastStatus, json: null };
}

export function classifyModelQuotaGroup(modelNameOrDisplay: string): QuotaGroupKey {
  const s = modelNameOrDisplay.toLowerCase();
  if (s.includes("argon")) return "argon";
  if (s.includes("claude") || s.includes("gpt") || s.includes("3p")) return "claude";
  if (s.includes("gemini") || s.includes("google") || s.includes("orchestrator")) return "gemini";
  return "other";
}

export function classifyQuotaGroupSummary(displayName: string, bucketId: string): QuotaGroupKey {
  const combined = `${displayName} ${bucketId}`.toLowerCase();
  if (combined.includes("argon")) return "argon";
  if (combined.includes("claude") || combined.includes("gpt") || combined.includes("3p")) return "claude";
  if (combined.includes("gemini") || combined.includes("google")) return "gemini";
  return "other";
}

export function extractModelsHint(description?: string): string | undefined {
  if (!description) return undefined;
  const match = description.match(/Models within this group:\s*(.+)$/i);
  const hint = match?.[1]?.trim();
  return hint ? hint : undefined;
}

export function isValidQuotaInfo(
  quotaInfo?: { remainingFraction?: number; resetTime?: string } | null
): boolean {
  return Boolean(
    quotaInfo &&
      ((typeof quotaInfo.remainingFraction === "number" &&
        Number.isFinite(quotaInfo.remainingFraction)) ||
        Boolean(quotaInfo.resetTime))
  );
}

export function normalizeModelFamilyId(rawIdOrLabel: string): string {
  const trimmed = rawIdOrLabel.trim().toLowerCase();
  if (!trimmed) return "";

  let clean = trimmed.replace(/\s*\((?:low|medium|high|xhigh|extra\s*high|thinking)\)\s*$/i, "");
  clean = clean.replace(/[\s.]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  clean = clean
    .replace(/-disabled$/, "")
    .replace(/-tiered(?:-(?:low|medium|high|xhigh))?$/, "")
    .replace(/-(?:low|medium|high|xhigh|extra-high|thinking)$/, "");
  return clean;
}

export function stripThinkingLabelSuffix(label: string): string {
  return label
    .replace(/\s*\((?:Low|Medium|High|XHigh|Extra High)\)\s*$/i, "")
    .trim();
}

export function isCurrentUserFacingAgentModelId(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  if (!id) return false;
  if (
    id.endsWith("-disabled") ||
    id.startsWith("tab_") ||
    id.includes("-sonar") ||
    id.includes("-tiered") ||
    id.includes("-image") ||
    id.includes("argon") ||
    id.startsWith("gemini-2.5") ||
    id.startsWith("gemini-3")
  ) {
    return false;
  }
  return (
    id.startsWith("gemini-4-neon") ||
    id.startsWith("gemini-4-carbon") ||
    id.startsWith("gemini-4-hydrogen") ||
    id.startsWith("claude-opus-5-5") ||
    id.startsWith("claude-sonnet-5-5") ||
    id.includes("orchestrator") ||
    id.startsWith("gemini-4") ||
    id.startsWith("claude-") ||
    id.startsWith("gpt-")
  );
}

export function parseQuotaGroups(rawGroups: RawQuotaGroup[] | undefined): {
  groups: QuotaGroupSummary[];
  argonSupported: boolean;
} {
  if (!Array.isArray(rawGroups)) {
    return { groups: [], argonSupported: false };
  }

  const byKey = new Map<QuotaGroupKey, QuotaGroupSummary>();

  for (const grp of rawGroups) {
    const modelsHint = extractModelsHint(grp.description);
    const rawBuckets = Array.isArray(grp.buckets) ? grp.buckets : [];
    for (const b of rawBuckets) {
      if (!b || b.disabled === true) {
        continue;
      }
      const bucketId = String(b.bucketId || "");
      const key = classifyQuotaGroupSummary(grp.displayName || "", bucketId);
      if (key === "argon") {
        continue;
      }

      // Proto3 omits remainingFraction when 0.0; distinguish 0% vs 100% by presence of resetTime
      let remainingFraction: number;
      if (typeof b.remainingFraction === "number" && Number.isFinite(b.remainingFraction)) {
        remainingFraction = Math.max(0, Math.min(1, b.remainingFraction));
      } else {
        remainingFraction = b.resetTime ? 0 : 1;
      }
      const percentage = Math.round(remainingFraction * 100);
      const resetTime = b.resetTime ? String(b.resetTime) : undefined;
      const resetTimeMs = resetTime ? Date.parse(resetTime) : null;

      const isWeekly =
        b.window === "weekly" || /weekly/i.test(bucketId) || /week/i.test(b.window || "");
      const is5h =
        b.window === "5h" || /5h|five.?hour/i.test(bucketId) || /5.?hour/i.test(b.window || "");

      const bucket: QuotaWindowBucket = {
        bucketId,
        window: isWeekly ? "weekly" : is5h ? "5h" : String(b.window || "5h"),
        remainingFraction,
        percentage,
        resetTime,
        resetTimeMs: Number.isFinite(resetTimeMs) ? resetTimeMs : null,
        displayName: b.displayName || grp.displayName
      };

      const defaultTitle = defaultDisplayNameForGroup(key, grp.displayName);

      const target = byKey.get(key) ?? {
        key,
        displayName: grp.displayName || defaultTitle,
        modelsHint,
        buckets: []
      };
      if (modelsHint && !target.modelsHint) {
        target.modelsHint = modelsHint;
      }
      target.buckets.push(bucket);

      if (isWeekly) {
        // Canonical Gemini weekly rule: keep gemini-weekly bucket authoritatively
        if (
          target.weeklyPercent === undefined ||
          bucketId.toLowerCase().includes("gemini-weekly")
        ) {
          target.weeklyPercent = percentage;
          target.weeklyResetTime = resetTime;
        }
      } else {
        target.fiveHourPercent = percentage;
        target.fiveHourResetTime = resetTime;
      }

      byKey.set(key, target);
    }
  }

  const order: QuotaGroupKey[] = ["claude", "gemini", "other"];
  const groups = order
    .map((k) => byKey.get(k))
    .filter((g): g is QuotaGroupSummary => Boolean(g));
  return { groups, argonSupported: false };
}

function defaultDisplayNameForGroup(key: QuotaGroupKey, fallback?: string): string {
  if (key === "claude") return "Claude / GPT";
  if (key === "gemini") return "Gemini Models";
  if (key === "argon") return "Gemini 4 Argon";
  return fallback || "Other";
}

function pickRepresentativeModelReset(models: ModelQuotaInfo[]): {
  minPct: number;
  resetTime?: string;
} {
  let minPct = 100;
  let chosenReset: string | undefined;
  let chosenResetMs = Number.MAX_SAFE_INTEGER;

  for (const m of models) {
    if (m.percentage < minPct) {
      minPct = m.percentage;
      chosenReset = m.resetTime;
      chosenResetMs = m.resetTimeMs ?? Number.MAX_SAFE_INTEGER;
    } else if (m.percentage === minPct && m.resetTime) {
      const ms = m.resetTimeMs ?? Date.parse(m.resetTime);
      if (!chosenReset || (Number.isFinite(ms) && ms < chosenResetMs)) {
        chosenReset = m.resetTime;
        chosenResetMs = Number.isFinite(ms) ? ms : chosenResetMs;
      }
    }
  }

  return { minPct, resetTime: chosenReset };
}

/**
 * Ensures every model family (`claude`, `gemini`) present in `models` has a normalized
 * summary card/bar even when `retrieveUserQuotaSummary` omits a group or only returns a weekly bucket.
 */
export function enrichQuotaGroupsWithModels(
  groups: QuotaGroupSummary[],
  models: ModelQuotaInfo[],
  _argonSupported = false
): QuotaGroupSummary[] {
  const byKey = new Map<QuotaGroupKey, QuotaGroupSummary>();
  for (const g of groups) {
    if (g.key === "argon" || /argon/i.test(g.displayName || "")) continue;
    const normalizeGenericTitle =
      !g.displayName || /weekly limit remaining|quota/i.test(g.displayName);
    byKey.set(g.key, {
      ...g,
      displayName: normalizeGenericTitle
        ? defaultDisplayNameForGroup(g.key, g.displayName)
        : g.displayName,
      modelsHint: g.modelsHint,
      buckets: [...g.buckets]
    });
  }

  const byModelGroup = new Map<QuotaGroupKey, ModelQuotaInfo[]>();
  for (const m of models) {
    if (m.groupKey === "other" || m.groupKey === "argon" || /argon/i.test(m.name || "")) continue;
    const list = byModelGroup.get(m.groupKey) ?? [];
    list.push(m);
    byModelGroup.set(m.groupKey, list);
  }

  for (const [key, grpModels] of byModelGroup.entries()) {
    if (grpModels.length === 0) continue;
    const rep = pickRepresentativeModelReset(grpModels);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        key,
        displayName: defaultDisplayNameForGroup(key),
        fiveHourPercent: rep.minPct,
        fiveHourResetTime: rep.resetTime,
        buckets: []
      });
    } else if (existing.fiveHourPercent === undefined) {
      existing.fiveHourPercent = rep.minPct;
      if (!existing.fiveHourResetTime && rep.resetTime) {
        existing.fiveHourResetTime = rep.resetTime;
      }
    }
  }

  const order: QuotaGroupKey[] = ["claude", "gemini", "other"];
  return order
    .map((k) => byKey.get(k))
    .filter((g): g is QuotaGroupSummary => Boolean(g));
}

function hasWindowBucket(
  buckets: QuotaWindowBucket[] | undefined,
  target: "5h" | "weekly"
): boolean {
  if (!Array.isArray(buckets) || buckets.length === 0) {
    return false;
  }
  return buckets.some((b) => {
    if (!b) return false;
    if (b.window === target) return true;
    const id = String(b.bucketId || "");
    if (target === "5h") {
      return /5h|five.?hour/i.test(id) || /5.?hour/i.test(String(b.window || ""));
    }
    return /weekly|week/i.test(id) || /week/i.test(String(b.window || ""));
  });
}

function isIsoTimeExpired(iso: string | undefined, nowMs: number): boolean {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms <= nowMs;
}

/**
 * Non-destructively merges runtime LS quota groups onto cached account quota groups by group key
 * so partial LS summaries (e.g. Gemini-only) never wipe out cached Claude/GPT groups, and synthetic
 * empty-bucket percentages from GetUserStatus never overwrite authoritative non-expired buckets.
 */
export function mergeQuotaGroups(
  existing: QuotaGroupSummary[],
  incoming: QuotaGroupSummary[],
  nowMs = Date.now()
): QuotaGroupSummary[] {
  const sanitizedExisting = existing.filter(
    (g) => g.key !== "argon" && !/argon/i.test(g.displayName || "")
  );
  if (incoming.length === 0) {
    return sanitizedExisting;
  }
  const map = new Map<QuotaGroupKey, QuotaGroupSummary>();
  for (const g of sanitizedExisting) {
    map.set(g.key, { ...g, buckets: [...g.buckets] });
  }
  for (const g of incoming) {
    if (g.key === "argon" || /argon/i.test(g.displayName || "")) {
      continue;
    }
    const prev = map.get(g.key);
    if (!prev) {
      map.set(g.key, { ...g, buckets: [...g.buckets] });
      continue;
    }
    const prevHas5h = hasWindowBucket(prev.buckets, "5h");
    const inHas5h = hasWindowBucket(g.buckets, "5h");
    const keepPrev5h =
      prevHas5h &&
      !inHas5h &&
      prev.fiveHourPercent !== undefined &&
      !isIsoTimeExpired(prev.fiveHourResetTime, nowMs);

    const prevHasWk = hasWindowBucket(prev.buckets, "weekly");
    const inHasWk = hasWindowBucket(g.buckets, "weekly");
    const keepPrevWk =
      prevHasWk &&
      !inHasWk &&
      prev.weeklyPercent !== undefined &&
      !isIsoTimeExpired(prev.weeklyResetTime, nowMs);

    map.set(g.key, {
      key: g.key,
      displayName: g.displayName || prev.displayName,
      fiveHourPercent: keepPrev5h
        ? prev.fiveHourPercent
        : (g.fiveHourPercent ?? prev.fiveHourPercent),
      fiveHourResetTime: keepPrev5h
        ? prev.fiveHourResetTime
        : (g.fiveHourResetTime ?? prev.fiveHourResetTime),
      weeklyPercent: keepPrevWk
        ? prev.weeklyPercent
        : (g.weeklyPercent ?? prev.weeklyPercent),
      weeklyResetTime: keepPrevWk
        ? prev.weeklyResetTime
        : (g.weeklyResetTime ?? prev.weeklyResetTime),
      modelsHint: g.modelsHint || prev.modelsHint,
      buckets: g.buckets.length > 0 ? [...g.buckets] : [...prev.buckets]
    });
  }
  const order: QuotaGroupKey[] = ["claude", "gemini", "other"];
  return order
    .map((k) => map.get(k))
    .filter((g): g is QuotaGroupSummary => Boolean(g));
}

export function computeNextQuotaRefreshDelayMs(params: {
  intervalMinutes: number;
  lastRefreshAtMs: number;
  nowMs?: number;
  focused: boolean;
  jitterFactor?: number;
}): number {
  const baseMs = Math.max(1, params.intervalMinutes) * 60_000;
  const effectiveMs = params.focused ? baseMs : baseMs * 3;
  const nowMs = params.nowMs ?? Date.now();
  if (!params.lastRefreshAtMs || params.lastRefreshAtMs <= 0) {
    return params.focused ? 1_500 : 5_000;
  }
  const elapsed = Math.max(0, nowMs - params.lastRefreshAtMs);
  if (elapsed >= effectiveMs) {
    return params.focused ? 1_500 : 5_000;
  }
  const remaining = effectiveMs - elapsed;
  const jf = params.jitterFactor ?? 0.9 + Math.random() * 0.2;
  return Math.max(5_000, Math.round(remaining * jf));
}

const RESTRICTED_ERROR_TEXT_RE =
  /validation_required|verify your account|not eligible for antigravity|violation of terms of service|service has been disabled|submit an appeal|tos_violation|403\s*forbidden|403\s*tos|permission_denied|permissiondenied|http\s*403|账号已被停用|安全验证|账号无权限|账号受限|违反服务条款/i;

const TOS_DISABLED_REASON_RE =
  /violation of terms of service|service has been disabled|submit an appeal|tos_violation|403\s*tos|账号已被停用|违反服务条款/i;

export function isRestrictedErrorText(text?: string): boolean {
  const s = String(text || "").trim();
  return s.length > 0 && RESTRICTED_ERROR_TEXT_RE.test(s);
}

export function isTosDisabledReasonText(text?: string): boolean {
  const s = String(text || "").trim();
  return s.length > 0 && TOS_DISABLED_REASON_RE.test(s);
}

export function isAccountRestrictedRecord(
  account:
    | {
        isForbidden?: boolean;
        forbiddenReason?: string;
        quotaError?: string;
      }
    | null
    | undefined
): boolean {
  if (!account) return false;
  return (
    Boolean(account.isForbidden) ||
    isRestrictedErrorText(account.forbiddenReason) ||
    isRestrictedErrorText(account.quotaError)
  );
}

export function filterAccountsForBatchRefresh<
  T extends {
    isDisabled?: boolean;
    isForbidden?: boolean;
    forbiddenReason?: string;
    quotaError?: string;
  }
>(accounts: ReadonlyArray<T>): {
  eligible: T[];
  skippedRestricted: T[];
  skippedDisabled: T[];
} {
  const eligible: T[] = [];
  const skippedRestricted: T[] = [];
  const skippedDisabled: T[] = [];
  for (const acc of accounts) {
    if (acc.isDisabled) {
      skippedDisabled.push(acc);
    } else if (isAccountRestrictedRecord(acc)) {
      skippedRestricted.push(acc);
    } else {
      eligible.push(acc);
    }
  }
  return { eligible, skippedRestricted, skippedDisabled };
}

export function resolveQuotaRefreshPacing(
  trigger: "manual" | "background" | "post-import"
): { concurrency: number; delayBetweenAccountsMs: number } {
  if (trigger === "background") {
    return { concurrency: 1, delayBetweenAccountsMs: 400 };
  }
  return { concurrency: 2, delayBetweenAccountsMs: 200 };
}

export function hasStaleOrExpiredAccountQuota(
  accounts: ReadonlyArray<{
    isDisabled?: boolean;
    isForbidden?: boolean;
    forbiddenReason?: string;
    quotaError?: string;
    quotaUpdatedAt?: number;
    quotaGroups?: QuotaGroupSummary[];
  }>,
  nowMs: number,
  maxAgeMs: number
): boolean {
  for (const acc of accounts) {
    if (acc.isDisabled || isAccountRestrictedRecord(acc)) continue;
    const updatedAt = acc.quotaUpdatedAt ?? 0;
    if (!updatedAt || updatedAt <= 0 || nowMs - updatedAt >= maxAgeMs) {
      return true;
    }
    for (const grp of acc.quotaGroups || []) {
      for (const iso of [grp.fiveHourResetTime, grp.weeklyResetTime]) {
        if (!iso) continue;
        const resetMs = Date.parse(iso);
        if (Number.isFinite(resetMs) && resetMs <= nowMs && resetMs > updatedAt) {
          return true;
        }
      }
    }
  }
  return false;
}

export interface RawAgentModelSort {
  displayName?: string;
  groups?: Array<{ modelIds?: string[] }>;
}

export interface RawGroupedModelMeta {
  displayName?: string;
}

const PREFERRED_FAMILY_ORDER = [
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
  "orchestrator",
  "claude-opus-5-5",
  "claude-sonnet-5-5"
];

export function parseAvailableModels(
  modelsMap: Record<string, unknown> | undefined,
  agentModelSorts?: RawAgentModelSort[],
  groupedModels?: Record<string, RawGroupedModelMeta>
): { models: ModelQuotaInfo[]; hasDisabledArgonOnly: boolean } {
  if (!modelsMap || typeof modelsMap !== "object") {
    return { models: [], hasDisabledArgonOnly: false };
  }

  let sawArgonActive = false;
  let sawArgonDisabled = false;
  for (const [name, rawVal] of Object.entries(modelsMap)) {
    const info = rawVal as { disabled?: boolean } | null;
    const lower = name.toLowerCase();
    if (lower.includes("gemini-4-argon-disabled") || (lower.includes("argon") && info?.disabled === true)) {
      sawArgonDisabled = true;
    } else if (lower.includes("argon")) {
      sawArgonActive = true;
    }
  }

  const sortIds: string[] = [];
  for (const s of agentModelSorts || []) {
    for (const g of s?.groups || []) {
      for (const id of g?.modelIds || []) {
        if (typeof id === "string" && id.trim()) {
          sortIds.push(id.trim());
        }
      }
    }
  }

  const candidateIds =
    sortIds.length > 0
      ? sortIds
      : Object.keys(modelsMap).filter((id) => isCurrentUserFacingAgentModelId(id));

  const groupedKeys = groupedModels ? Object.keys(groupedModels) : [];
  const byFamily = new Map<string, ModelQuotaInfo>();

  for (const id of candidateIds) {
    const rawVal = modelsMap[id];
    const info = rawVal as {
      displayName?: string;
      disabled?: boolean;
      quotaInfo?: { remainingFraction?: number; resetTime?: string };
    } | null;
    if (!info || info.disabled === true || id.toLowerCase().endsWith("-disabled")) {
      continue;
    }
    if (!isValidQuotaInfo(info.quotaInfo) || !isCurrentUserFacingAgentModelId(id)) {
      continue;
    }

    const lowerId = id.toLowerCase();
    const normalizedId = normalizeModelFamilyId(id);
    const matchedGroupKey =
      groupedKeys.find((k) => k.toLowerCase() === normalizedId) ||
      groupedKeys.find((k) => lowerId === k.toLowerCase() || lowerId.startsWith(`${k.toLowerCase()}-`));

    const familyId = matchedGroupKey ? matchedGroupKey : normalizedId;
    const familyLabel = matchedGroupKey
      ? groupedModels?.[matchedGroupKey]?.displayName ||
        stripThinkingLabelSuffix(info.displayName || matchedGroupKey)
      : stripThinkingLabelSuffix(info.displayName || familyId);

    const rawFrac = info.quotaInfo?.remainingFraction;
    const resetTime = info.quotaInfo?.resetTime ? String(info.quotaInfo.resetTime) : undefined;
    const fraction =
      typeof rawFrac === "number" && Number.isFinite(rawFrac)
        ? Math.max(0, Math.min(1, rawFrac))
        : resetTime
          ? 0
          : 1;
    const percentage = Math.round(fraction * 100);
    const resetMs = resetTime ? Date.parse(resetTime) : null;
    const validResetMs = resetMs !== null && Number.isFinite(resetMs) ? resetMs : null;

    const existing = byFamily.get(familyId);
    if (!existing) {
      byFamily.set(familyId, {
        name: familyId,
        label: familyLabel || familyId,
        percentage,
        resetTime,
        resetTimeMs: validResetMs,
        groupKey: classifyModelQuotaGroup(`${familyId} ${familyLabel}`)
      });
    } else {
      if (percentage < existing.percentage) {
        existing.percentage = percentage;
      }
      if (validResetMs !== null && (existing.resetTimeMs == null || validResetMs < existing.resetTimeMs)) {
        existing.resetTime = resetTime;
        existing.resetTimeMs = validResetMs;
      }
    }
  }

  const models = Array.from(byFamily.values());
  if (sortIds.length === 0) {
    models.sort((a, b) => {
      const rankA = PREFERRED_FAMILY_ORDER.indexOf(a.name.toLowerCase());
      const rankB = PREFERRED_FAMILY_ORDER.indexOf(b.name.toLowerCase());
      const effA = rankA === -1 ? Number.MAX_SAFE_INTEGER : rankA;
      const effB = rankB === -1 ? Number.MAX_SAFE_INTEGER : rankB;
      if (effA !== effB) return effA - effB;
      return a.label.localeCompare(b.label);
    });
  }

  return {
    models,
    hasDisabledArgonOnly: sawArgonDisabled && !sawArgonActive
  };
}

/**
 * Merges live IDE LS models onto cached remote models without letting incomplete LS outputs wipe Gemini 4 families.
 */
export function mergeRuntimeModels(
  existing: ModelQuotaInfo[],
  incoming: ModelQuotaInfo[]
): ModelQuotaInfo[] {
  if (incoming.length === 0) {
    return existing;
  }
  if (existing.length === 0) {
    return incoming;
  }
  const map = new Map<string, ModelQuotaInfo>();
  for (const m of existing) {
    map.set(m.name, { ...m });
  }
  for (const m of incoming) {
    const prev = map.get(m.name);
    if (prev) {
      map.set(m.name, {
        ...prev,
        label: m.label || prev.label,
        percentage: m.percentage,
        resetTime: m.resetTime ?? prev.resetTime,
        resetTimeMs: m.resetTimeMs ?? prev.resetTimeMs
      });
    } else {
      map.set(m.name, { ...m });
    }
  }
  return Array.from(map.values());
}

function parseCreditsFromPayloads(
  creditsPayload: Record<string, unknown> | null,
  loadAssistPayload: Record<string, unknown> | null
): AiCreditsInfo | undefined {
  const extractList = (obj: Record<string, unknown> | null): Array<Record<string, unknown>> => {
    if (!obj) return [];
    const list: Array<Record<string, unknown>> = [];
    if (Array.isArray(obj.availableCredits)) {
      list.push(...(obj.availableCredits as Array<Record<string, unknown>>));
    }
    const planInfo = obj.planInfo as Record<string, unknown> | undefined;
    if (Array.isArray(planInfo?.availableCredits)) {
      list.push(...(planInfo!.availableCredits as Array<Record<string, unknown>>));
    }
    return list;
  };

  const candidates = [...extractList(creditsPayload), ...extractList(loadAssistPayload)];
  const priority = (creditType: string) => {
    if (creditType.includes("FLEX")) return 3;
    if (creditType.includes("GOOGLE_ONE_AI")) return 2;
    if (creditType.includes("AI")) return 1;
    return 0;
  };

  let best: { type: string; amount: number } | null = null;
  for (const c of candidates) {
    const type = String(c.creditType || "");
    const rawAmt = Number(c.creditAmount ?? c.amount ?? c.remainingCredits);
    if (!Number.isFinite(rawAmt)) continue;
    if (
      !best ||
      priority(type) > priority(best.type) ||
      (priority(type) === priority(best.type) && rawAmt > best.amount)
    ) {
      best = { type, amount: rawAmt };
    }
  }

  if (best) {
    return {
      creditType: best.type,
      availableAmount: best.amount,
      formattedLabel: `${Math.round(best.amount).toLocaleString("en-US")} Credits`
    };
  }
  return undefined;
}

export type NormalizedAccountTier = "ULTRA" | "PRO" | "PRO · Trial" | "FREE";

export interface AssistTierNode {
  id?: string;
  name?: string;
  isDefault?: boolean;
}

/**
 * Normalizes raw CloudCode / LS tier strings ("Google AI Pro", "Google AI Pro · Trial",
 * "g1-ultra-tier", "Antigravity", etc.) into canonical labels.
 */
export function normalizeAccountTier(rawTier?: string | null): NormalizedAccountTier | undefined {
  const raw = rawTier?.trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower.includes("ultra")) return "ULTRA";
  if (lower.includes("pro") && (lower.includes("trial") || lower.includes("试用"))) {
    return "PRO · Trial";
  }
  if (
    lower.includes("free") ||
    lower.includes("starter") ||
    lower.includes("standard") ||
    lower.includes("legacy")
  ) {
    return "FREE";
  }
  if (lower.includes("pro")) return "PRO";
  if (lower === "antigravity") return "FREE";
  return undefined;
}

/**
 * Resolves authoritative subscription tier from `loadCodeAssist` response:
 * - Non-paid Trial Pro (`Google AI Pro · Trial` or `g1-pro-tier` without Claude access) -> `"PRO · Trial"`
 * - Truly downgraded / ineligible (`currentTier=null`, `paidTier=null`, HTTP 200) -> `"FREE"`
 */
export function resolveSubscriptionTierFromAssist(params: {
  assistStatus: number;
  paidTier?: AssistTierNode | null;
  currentTier?: AssistTierNode | null;
  allowedTiers?: AssistTierNode[] | null;
  ineligibleTiers?: Array<{ reasonCode?: string }> | null;
  hasClaudeAccess?: boolean;
}): NormalizedAccountTier | undefined {
  if (params.assistStatus < 200 || params.assistStatus >= 300) {
    return undefined;
  }

  const paidName = params.paidTier?.name?.trim() || "";
  const paidId = params.paidTier?.id?.trim() || "";
  const paidCombined = `${paidId} ${paidName}`.toLowerCase();
  if (paidCombined.trim()) {
    if (paidCombined.includes("ultra")) {
      return "ULTRA";
    }
    if (paidCombined.includes("pro")) {
      if (paidCombined.includes("trial") || params.hasClaudeAccess === false) {
        return "PRO · Trial";
      }
      return "PRO";
    }
    if (
      paidCombined.includes("free") ||
      paidCombined.includes("starter") ||
      paidCombined.includes("legacy")
    ) {
      return "FREE";
    }
  }

  const curName = params.currentTier?.name?.trim() || "";
  const curId = params.currentTier?.id?.trim() || "";
  const curCombined = `${curId} ${curName}`.toLowerCase();
  if (curCombined.trim()) {
    if (curCombined.includes("ultra")) return "ULTRA";
    if (curCombined.includes("pro") && curCombined.includes("trial")) return "PRO · Trial";
    if (curCombined.includes("pro")) return "PRO";
    return "FREE";
  }

  if (Array.isArray(params.allowedTiers)) {
    const def = params.allowedTiers.find((t) => t?.isDefault === true);
    const mapped = normalizeAccountTier(def?.id) ?? normalizeAccountTier(def?.name);
    if (mapped) return mapped;
  }

  return "FREE";
}

export async function fetchAccountQuotaRemote(
  accessToken: string,
  cachedProjectId?: string
): Promise<AccountQuotaSnapshot> {
  const assistRes = await postFirstWorkingEndpoint(LOAD_CODE_ASSIST_URLS, accessToken, {
    metadata: { ideType: "ANTIGRAVITY" }
  });

  const assistJson = assistRes.json;
  const projectId =
    (typeof assistJson?.cloudaicompanionProject === "string"
      ? assistJson.cloudaicompanionProject
      : undefined) || cachedProjectId;
  const currentTier = assistJson?.currentTier as AssistTierNode | undefined;
  const paidTier = assistJson?.paidTier as AssistTierNode | undefined;
  const allowedTiers = Array.isArray(assistJson?.allowedTiers)
    ? (assistJson.allowedTiers as AssistTierNode[])
    : undefined;
  const ineligibleTiers = Array.isArray(assistJson?.ineligibleTiers)
    ? (assistJson.ineligibleTiers as Array<{
        reasonCode?: string;
        reasonMessage?: string;
        validationErrorMessage?: string;
      }>)
    : [];
  let ineligibleReason: string | undefined;
  if (!currentTier && !paidTier && ineligibleTiers.length > 0) {
    const firstIneligible =
      ineligibleTiers.find((t) => t?.reasonCode === "VALIDATION_REQUIRED") || ineligibleTiers[0];
    const code = firstIneligible?.reasonCode || "INELIGIBLE";
    const detail =
      firstIneligible?.validationErrorMessage ||
      firstIneligible?.reasonMessage ||
      "Account verification required";
    ineligibleReason = `${code}: ${detail.split("\n")[0].trim()}`;
  }

  const modelsReqPayload = projectId ? { project: projectId } : {};
  let [modelsRes, summaryRes, creditsRes] = await Promise.all([
    postFirstWorkingEndpoint(FETCH_MODELS_URLS, accessToken, modelsReqPayload, 10_000),
    postFirstWorkingEndpoint(RETRIEVE_QUOTA_SUMMARY_URLS, accessToken, modelsReqPayload, 10_000),
    postFirstWorkingEndpoint(FETCH_CREDITS_URLS, accessToken, {}, 4_000)
  ]);

  if (modelsRes.status === 403 && projectId) {
    modelsRes = await postFirstWorkingEndpoint(FETCH_MODELS_URLS, accessToken, {}, 10_000);
  }
  if (summaryRes.status === 403 && projectId) {
    summaryRes = await postFirstWorkingEndpoint(RETRIEVE_QUOTA_SUMMARY_URLS, accessToken, {}, 10_000);
  }

  const aiCredits = parseCreditsFromPayloads(creditsRes.json, assistJson);

  if (modelsRes.status === 403 || !modelsRes.json) {
    const tier = resolveSubscriptionTierFromAssist({
      assistStatus: assistRes.status,
      paidTier,
      currentTier,
      allowedTiers,
      ineligibleTiers
    });
    const restricted = modelsRes.status === 403 || Boolean(ineligibleReason);
    return {
      tier,
      projectId,
      argonSupported: false,
      isForbidden: restricted,
      forbiddenReason:
        modelsRes.status === 403
          ? (ineligibleReason || "403 Forbidden")
          : (ineligibleReason || "quota_fetch_failed"),
      ineligibleReason,
      quotaGroups: [],
      models: [],
      aiCredits
    };
  }

  const parsedModels = parseAvailableModels(
    modelsRes.json.models as Record<string, unknown> | undefined,
    modelsRes.json.agentModelSorts as RawAgentModelSort[] | undefined,
    modelsRes.json.groupedModels as Record<string, RawGroupedModelMeta> | undefined
  );
  const parsedGroups = parseQuotaGroups(
    summaryRes.json?.groups as RawQuotaGroup[] | undefined
  );
  const argonSupported = false;
  const enrichedGroups = enrichQuotaGroupsWithModels(
    parsedGroups.groups,
    parsedModels.models,
    false
  );

  const hasClaudeAccess =
    enrichedGroups.some((g) => g.key === "claude") ||
    parsedModels.models.some((m) => m.groupKey === "claude");
  const tier = resolveSubscriptionTierFromAssist({
    assistStatus: assistRes.status,
    paidTier,
    currentTier,
    allowedTiers,
    ineligibleTiers,
    hasClaudeAccess
  });

  return {
    tier,
    projectId,
    argonSupported,
    isForbidden: Boolean(ineligibleReason),
    ...(ineligibleReason ? { forbiddenReason: ineligibleReason } : {}),
    ineligibleReason,
    quotaGroups: enrichedGroups,
    models: parsedModels.models,
    aiCredits
  };
}

interface RawLsUserStatusResponse {
  userStatus?: {
    email?: string;
    userTier?: { name?: string; availableCredits?: Array<Record<string, unknown>> };
    planStatus?: {
      planInfo?: { planName?: string; availableCredits?: Array<Record<string, unknown>> };
      availableCredits?: Array<Record<string, unknown>>;
    };
    cascadeModelConfigData?: {
      clientModelConfigs?: Array<{
        label?: string;
        disabled?: boolean;
        modelOrAlias?: { model?: string };
        quotaInfo?: { remainingFraction?: number; resetTime?: string };
      }>;
    };
  };
}

/**
 * Queries the active Antigravity IDE Language Server directly for live runtime quota & AI Credits.
 * When `targetEmail` is provided, selects the matching IDE LS endpoint (preferring Extension Host LS)
 * and returns `null` if no endpoint is running that account yet, preventing stale-account cross-pollution.
 */
export async function fetchActiveRuntimeQuotaFromLs(
  lsClient: LanguageServerClient,
  targetEmail?: string
): Promise<{
  email?: string;
  tier?: string;
  quotaGroups: QuotaGroupSummary[];
  models: ModelQuotaInfo[];
  aiCredits?: AiCreditsInfo;
} | null> {
  const targetLower = targetEmail?.trim().toLowerCase();
  const endpoints = await lsClient.discoverAllIdeEndpoints().catch(() => []);
  const fallbackPreferred = endpoints.length > 0 ? endpoints : ((await lsClient.getPreferredEndpoint().catch(() => null)) ? [await lsClient.getPreferredEndpoint() as NonNullable<Awaited<ReturnType<LanguageServerClient["getPreferredEndpoint"]>>>] : []);
  if (fallbackPreferred.length === 0) {
    return null;
  }

  let chosenEndpoint = fallbackPreferred[0];
  let prefetchedStatus: RawLsUserStatusResponse | null = null;

  if (targetLower) {
    let matched = false;
    for (const ep of fallbackPreferred) {
      try {
        const res = await lsClient.callJsonRpc<RawLsUserStatusResponse>(
          "GetUserStatus",
          { metadata: { ideName: "antigravity-ide" } },
          ep
        );
        const epEmail = res.userStatus?.email?.trim().toLowerCase();
        if (epEmail === targetLower) {
          chosenEndpoint = ep;
          prefetchedStatus = res;
          matched = true;
          break;
        }
      } catch {
        // try next endpoint
      }
    }
    if (!matched) {
      return null;
    }
  }

  const [statusRes, summaryRes] = await Promise.allSettled([
    prefetchedStatus
      ? Promise.resolve(prefetchedStatus)
      : lsClient.callJsonRpc<RawLsUserStatusResponse>(
          "GetUserStatus",
          { metadata: { ideName: "antigravity-ide" } },
          chosenEndpoint
        ),
    lsClient.callJsonRpc<{ groups?: RawQuotaGroup[] }>(
      "RetrieveUserQuotaSummary",
      {},
      chosenEndpoint
    )
  ]);

  const userStatus = statusRes.status === "fulfilled" ? statusRes.value.userStatus : undefined;
  const groupsRaw = summaryRes.status === "fulfilled" ? summaryRes.value.groups : undefined;
  if (!userStatus && !groupsRaw) {
    return null;
  }

  const parsedGroups = parseQuotaGroups(groupsRaw);
  const modelsByFamily = new Map<string, ModelQuotaInfo>();
  for (const cfg of userStatus?.cascadeModelConfigData?.clientModelConfigs || []) {
    if (cfg.disabled === true || !isValidQuotaInfo(cfg.quotaInfo)) continue;
    const rawLabel = cfg.label || cfg.modelOrAlias?.model || "";
    const familyId = normalizeModelFamilyId(rawLabel);
    if (!familyId) continue;
    const labelLower = rawLabel.toLowerCase();
    const isRelevant =
      isCurrentUserFacingAgentModelId(familyId) ||
      labelLower.includes("claude") ||
      labelLower.includes("gemini") ||
      labelLower.includes("orchestrator");
    if (!isRelevant) continue;

    const familyLabel = stripThinkingLabelSuffix(cfg.label || familyId) || familyId;
    const resetTime = cfg.quotaInfo?.resetTime;
    const frac =
      typeof cfg.quotaInfo?.remainingFraction === "number"
        ? Math.max(0, Math.min(1, cfg.quotaInfo.remainingFraction))
        : resetTime
          ? 0
          : 1;
    const percentage = Math.round(frac * 100);
    const resetMs = resetTime ? Date.parse(resetTime) : null;
    const validResetMs = resetMs !== null && Number.isFinite(resetMs) ? resetMs : null;

    const existing = modelsByFamily.get(familyId);
    if (!existing) {
      modelsByFamily.set(familyId, {
        name: familyId,
        label: familyLabel,
        percentage,
        resetTime,
        resetTimeMs: validResetMs,
        groupKey: classifyModelQuotaGroup(`${familyId} ${familyLabel}`)
      });
    } else {
      if (percentage < existing.percentage) existing.percentage = percentage;
      if (validResetMs !== null && (existing.resetTimeMs == null || validResetMs < existing.resetTimeMs)) {
        existing.resetTime = resetTime;
        existing.resetTimeMs = validResetMs;
      }
    }
  }
  const models = Array.from(modelsByFamily.values());

  const enrichedGroups = enrichQuotaGroupsWithModels(
    parsedGroups.groups,
    models,
    false
  );

  const aiCredits = parseCreditsFromPayloads(
    userStatus?.planStatus ? { availableCredits: userStatus.planStatus.availableCredits } : null,
    userStatus?.userTier ? { availableCredits: userStatus.userTier.availableCredits } : null
  );

  return {
    email: userStatus?.email,
    tier: normalizeAccountTier(userStatus?.userTier?.name || userStatus?.planStatus?.planInfo?.planName),
    quotaGroups: enrichedGroups,
    models,
    aiCredits
  };
}
