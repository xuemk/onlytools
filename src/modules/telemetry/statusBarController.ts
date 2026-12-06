import * as vscode from "vscode";
import { formatCurrencyAmount } from "../dashboard/pricing";
import {
  AppLocale,
  ConversationMetricsSnapshot,
  StoredAccountRecord
} from "../../types";

function formatShortTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatResetCountdown(resetTime: string | undefined, isZh: boolean): string {
  if (!resetTime) return "-";
  const target = Date.parse(resetTime);
  if (!Number.isFinite(target)) return "-";
  const diffMs = target - Date.now();
  if (diffMs <= 0) return isZh ? "即将重置" : "Due";
  const totalMin = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function renderProgressBar(pct: number): string {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  const filled = Math.round(clamped / 10);
  return `${"█".repeat(filled)}${"░".repeat(10 - filled)}`;
}

function formatDualGroupPart(
  prefix: string,
  grp: { fiveHourPercent?: number; weeklyPercent?: number } | undefined
): string | null {
  if (!grp) return null;
  const five = grp.fiveHourPercent;
  const wk = grp.weeklyPercent;
  if (five !== undefined && wk !== undefined) {
    return wk < five ? `${prefix} ${five}%/${wk}%` : `${prefix} ${five}%`;
  }
  if (five !== undefined) {
    return `${prefix} ${five}%`;
  }
  if (wk !== undefined) {
    return `${prefix} ${wk}%`;
  }
  return null;
}

export class StatusBarController implements vscode.Disposable {
  private readonly quotaItem: vscode.StatusBarItem;
  private readonly contextItem: vscode.StatusBarItem;

  constructor() {
    this.quotaItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 96);
    this.quotaItem.command = "onlytools.switchAccount";
    this.quotaItem.show();

    this.contextItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 95);
    this.contextItem.command = "onlytools.openDashboard";
    this.contextItem.show();
  }

  public updateQuota(params: {
    locale: AppLocale;
    currentAccount?: StoredAccountRecord;
    selectedModelName?: string;
  }): void {
    const isZh = params.locale === "zh-CN";
    const acc = params.currentAccount;
    if (!acc) {
      this.quotaItem.text = `$(account) ${isZh ? "未选账号" : "No Account"}`;
      this.quotaItem.tooltip = isZh
        ? "点击切换或导入 Antigravity IDE 账号"
        : "Click to switch or import an Antigravity IDE account";
      return;
    }

    const geminiGrp = acc.quotaGroups.find((g) => g.key === "gemini");
    const claudeGrp = acc.quotaGroups.find((g) => g.key === "claude");
    const parts = [
      formatDualGroupPart("G", geminiGrp),
      formatDualGroupPart("C", claudeGrp)
    ].filter((v): v is string => Boolean(v));

    this.quotaItem.text =
      parts.length > 0
        ? `$(account) ${parts.join(" · ")}`
        : `$(account) ${acc.email.split("@")[0]}`;

    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = true;
    const tierPart = acc.tier ? ` · \`${acc.tier}\`` : "";
    const labelPart = acc.customLabel ? ` · [${acc.customLabel}]` : "";
    md.appendMarkdown(`**${acc.email}**${tierPart}${labelPart}\n\n`);

    if (acc.aiCredits) {
      md.appendMarkdown(`- **AI Credits**: \`${acc.aiCredits.formattedLabel}\`\n`);
    }

    for (const grp of acc.quotaGroups) {
      const fiveStr =
        grp.fiveHourPercent !== undefined
          ? `5h \`${renderProgressBar(grp.fiveHourPercent)}\` **${grp.fiveHourPercent}%** (${formatResetCountdown(grp.fiveHourResetTime, isZh)})`
          : "";
      const weekStr =
        grp.weeklyPercent !== undefined
          ? `${isZh ? "周" : "Wk"} \`${renderProgressBar(grp.weeklyPercent)}\` **${grp.weeklyPercent}%** (${formatResetCountdown(grp.weeklyResetTime, isZh)})`
          : "";
      const hintStr = grp.modelsHint ? ` _(${grp.modelsHint})_` : "";
      md.appendMarkdown(`- **${grp.displayName}**: ${[fiveStr, weekStr].filter(Boolean).join(" | ")}${hintStr}\n`);
    }

    md.appendMarkdown(
      `\n---\n[$(arrow-swap) ${isZh ? "热切账号" : "Hot Switch"}](command:onlytools.switchAccount) · ` +
        `[$(refresh) ${isZh ? "刷新配额" : "Refresh"}](command:onlytools.refreshQuotas)`
    );

    this.quotaItem.tooltip = md;
  }

  public updateContextTelemetry(params: {
    locale: AppLocale;
    currency: string;
    fxRates: Record<string, number>;
    snapshot: ConversationMetricsSnapshot | null;
  }): void {
    const isZh = params.locale === "zh-CN";
    const s = params.snapshot;

    if (!s) {
      this.contextItem.text = `$(pulse) ${isZh ? "上下文待命中" : "Ctx Idle"}`;
      this.contextItem.tooltip = isZh
        ? "暂无活跃会话统计，点击打开本地用量大看板"
        : "No active conversation metrics yet. Click to open Usage Dashboard.";
      return;
    }

    const parts: string[] = [];
    if (s.latestContext?.usagePercent != null) {
      parts.push(`Ctx ${s.latestContext.usagePercent}%`);
    }
    if (s.latestCacheHitPercent != null) {
      parts.push(`Cache ${s.latestCacheHitPercent}%`);
    }
    if (s.latestTps != null) {
      parts.push(`${s.latestTps} t/s`);
    }
    this.contextItem.text = `$(pulse) ${parts.join(" · ") || `${s.generations.length} reqs`}`;

    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = true;
    md.appendMarkdown(`**${s.title}**\n\n`);

    if (s.latestContext) {
      const capStr = s.latestContext.maxTokens
        ? ` / ${formatShortTokens(s.latestContext.maxTokens)}`
        : "";
      const pctStr =
        s.latestContext.usagePercent != null ? ` (**${s.latestContext.usagePercent}%**)` : "";
      md.appendMarkdown(
        `- **${isZh ? "上下文窗口" : "Context"}**: ${formatShortTokens(s.latestContext.usedTokens)}${capStr}${pctStr} · ${isZh ? "压缩" : "Compactions"} ${s.compactionCount}\n`
      );
      for (const cat of s.latestContext.categories) {
        md.appendMarkdown(`  - ${cat.label}: ${formatShortTokens(cat.tokens)}\n`);
      }
    }

    if (s.avgCacheHitPercent != null) {
      md.appendMarkdown(
        `- **${isZh ? "缓存命中" : "Cache Hit"}**: ${isZh ? "最近" : "Latest"} ${s.latestCacheHitPercent ?? "-"}% · ${isZh ? "平均" : "Avg"} ${s.avgCacheHitPercent}%${s.cacheDropCount > 0 ? ` · $(warning) ${isZh ? `异常掉缓存 ${s.cacheDropCount} 次` : `${s.cacheDropCount} cache drop(s)`}` : ""}\n`
      );
    }

    md.appendMarkdown(
      `- **${isZh ? "速度与延迟" : "Speed / TTFT"}**: ${s.latestTps ?? "-"} tok/s (${isZh ? "均" : "avg"} ${s.avgTps ?? "-"}) · TTFT ${s.latestTtftMs != null ? `${Math.round(s.latestTtftMs)}ms` : "-"}\n`
    );

    md.appendMarkdown(
      `- **${isZh ? "参考费用" : "Est. Cost"}**: ${formatCurrencyAmount(s.estimatedCostUsd, params.currency, params.fxRates)} (${isZh ? "缓存省" : "Saved"} ${formatCurrencyAmount(s.estimatedCacheSavingsUsd, params.currency, params.fxRates)})\n`
    );

    md.appendMarkdown(
      `\n---\n[$(graph) ${isZh ? "用量大看板" : "Dashboard"}](command:onlytools.openDashboard) · ` +
        `[$(repo-forked) ${isZh ? "分支此会话" : "Fork Session"}](command:onlytools.forkSession) · ` +
        `[$(markdown) ${isZh ? "导出 MD" : "Export MD"}](command:onlytools.exportSessionMarkdown)`
    );

    this.contextItem.tooltip = md;
  }

  public dispose(): void {
    this.quotaItem.dispose();
    this.contextItem.dispose();
  }
}
