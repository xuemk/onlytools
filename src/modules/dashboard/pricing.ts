export interface ModelPriceRate {
  model: string;
  input: number;
  cache: number;
  output: number;
  until?: string;
  next?: { input: number; cache: number; output: number };
}

export interface CurrencyMeta {
  code: string;
  symbol: string;
  decimals: number;
  fallback: number;
  min: number;
  max: number;
}

const DEFAULT_RATES: ModelPriceRate[] = [
  { model: "gemini-4-carbon", input: 2, cache: 0.1, output: 10, until: "2026-12-01", next: { input: 4, cache: 0.2, output: 20 } },
  { model: "gemini-4-argon", input: 2, cache: 0.1, output: 10, until: "2026-12-01", next: { input: 4, cache: 0.2, output: 20 } },
  { model: "gemini-4-neon", input: 3, cache: 0.15, output: 15 },
  { model: "gemini-4-hydrogen", input: 1.5, cache: 0.075, output: 7.5 },
  { model: "gemini-3-8-flash", input: 0.5, cache: 0.05, output: 3 },
  { model: "gemini-3-7-flash", input: 0.5, cache: 0.05, output: 3 },
  { model: "gemini-3-6-flash", input: 0.5, cache: 0.05, output: 3 },
  { model: "gemini-3-5-flash", input: 0.5, cache: 0.05, output: 3 },
  { model: "gemini-3-1-pro", input: 2, cache: 0.2, output: 12 },
  { model: "claude-opus-5-5", input: 4, cache: 0.2, output: 20 },
  { model: "claude-sonnet-5-5", input: 2, cache: 0.1, output: 10 },
  { model: "claude-opus-4-6", input: 5, cache: 0.5, output: 25 },
  { model: "claude-sonnet-4-6", input: 3, cache: 0.3, output: 15 }
];

export const CURRENCY_META: Record<string, CurrencyMeta> = {
  USD: { code: "USD", symbol: "$", decimals: 2, fallback: 1, min: 1, max: 1 },
  CNY: { code: "CNY", symbol: "¥", decimals: 2, fallback: 6.7, min: 3, max: 15 },
  HKD: { code: "HKD", symbol: "HK$", decimals: 2, fallback: 7.8, min: 4, max: 16 },
  TWD: { code: "TWD", symbol: "NT$", decimals: 2, fallback: 32.5, min: 15, max: 65 },
  EUR: { code: "EUR", symbol: "€", decimals: 2, fallback: 0.92, min: 0.4, max: 2.5 },
  GBP: { code: "GBP", symbol: "£", decimals: 2, fallback: 0.79, min: 0.35, max: 2.0 },
  JPY: { code: "JPY", symbol: "¥", decimals: 0, fallback: 150, min: 50, max: 400 },
  KRW: { code: "KRW", symbol: "₩", decimals: 0, fallback: 1380, min: 600, max: 3500 }
};

export const DEFAULT_FX_RATES: Record<string, number> = Object.fromEntries(
  Object.entries(CURRENCY_META).map(([k, v]) => [k, v.fallback])
);

export function normalizeModelPricingKey(modelName: string, role?: string): string {
  const raw = String(modelName || "").trim();
  if (/orchestrator/i.test(raw)) {
    if (role === "execution" && /^orchestrator\b/i.test(raw)) {
      return "gemini-4-hydrogen";
    }
    const claude = raw.match(/claude[\s-]*(opus|sonnet|haiku)[\s-]*(\d+)[.-](\d+)/i);
    if (claude) {
      return `claude-${claude[1].toLowerCase()}-${claude[2]}-${claude[3]}`;
    }
    if (/hydrogen/i.test(raw)) return "gemini-4-hydrogen";
    if (/neon/i.test(raw)) return "gemini-4-neon";
    if (/argon/i.test(raw)) return "gemini-4-argon";
    if (/carbon/i.test(raw)) return "gemini-4-carbon";
    return role === "execution" ? "gemini-4-hydrogen" : "gemini-4-carbon";
  }

  return raw
    .toLowerCase()
    .replace(/\([^)]*\)/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, "$1-$2")
    .replace(/(gemini-\d+)\.(\d+)/, "$1-$2");
}

function resolveRate(
  modelName: string,
  role?: string,
  timestampMs?: number | null
): { input: number; cache: number; output: number } | null {
  const key = normalizeModelPricingKey(modelName, role);
  let matched = DEFAULT_RATES.find((r) => r.model === key);
  if (!matched) {
    for (const candidate of DEFAULT_RATES) {
      if (
        key.startsWith(`${candidate.model}-`) &&
        (!matched || candidate.model.length > matched.model.length)
      ) {
        matched = candidate;
      }
    }
  }
  if (!matched) {
    return null;
  }
  const day = timestampMs
    ? new Date(timestampMs).toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  if (matched.until && matched.next && day >= matched.until) {
    return matched.next;
  }
  return { input: matched.input, cache: matched.cache, output: matched.output };
}

export function estimateRequestCostUsd(params: {
  modelName: string;
  role?: string;
  timestampMs?: number | null;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}): { costUsd: number | null; cacheSavingsUsd: number } {
  const rate = resolveRate(params.modelName, params.role, params.timestampMs);
  if (!rate) {
    return { costUsd: null, cacheSavingsUsd: 0 };
  }
  const input = Number.isFinite(params.inputTokens) ? Math.max(0, params.inputTokens) : 0;
  const cache = Number.isFinite(params.cacheReadTokens) ? Math.max(0, params.cacheReadTokens) : 0;
  const output = Number.isFinite(params.outputTokens) ? Math.max(0, params.outputTokens) : 0;

  const costUsd = (input * rate.input + cache * rate.cache + output * rate.output) / 1e6;
  const delta = Math.max(0, rate.input - rate.cache);
  const cacheSavingsUsd = (cache * delta) / 1e6;
  return {
    costUsd: Number.isFinite(costUsd) ? costUsd : null,
    cacheSavingsUsd: Number.isFinite(cacheSavingsUsd) ? cacheSavingsUsd : 0
  };
}

export function formatCurrencyAmount(
  usdValue: number | null | undefined,
  currencyCode = "USD",
  fxRates: Record<string, number> = DEFAULT_FX_RATES
): string {
  if (usdValue == null || !Number.isFinite(usdValue)) {
    return "-";
  }
  const meta = CURRENCY_META[currencyCode] ?? CURRENCY_META.USD;
  const rate =
    meta.code === "USD"
      ? 1
      : fxRates[meta.code] &&
          fxRates[meta.code] >= meta.min &&
          fxRates[meta.code] <= meta.max
        ? fxRates[meta.code]
        : meta.fallback;

  const val = usdValue * rate;
  const abs = Math.abs(val);
  const sign = val < 0 ? "-" : "";
  if (meta.decimals === 0) {
    if (abs === 0) return `${meta.symbol}0`;
    if (abs >= 1) return `${sign}${meta.symbol}${Math.round(abs).toLocaleString("en-US")}`;
    return `${sign}${meta.symbol}${abs.toFixed(2)}`;
  }
  return `${sign}${meta.symbol}${abs.toFixed(abs > 0 && abs < 0.01 ? 4 : 2)}`;
}

export function getDisplayModelPricingRates(
  nowMs = Date.now()
): Array<{ model: string; inputPerM: number; cachePerM: number; outputPerM: number }> {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  return DEFAULT_RATES.filter((r) => r.model !== "gemini-4-argon").map((r) => {
    const active = r.until && r.next && day >= r.until ? r.next : r;
    return {
      model: r.model,
      inputPerM: active.input,
      cachePerM: active.cache,
      outputPerM: active.output
    };
  });
}
