import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import {
  AppLocale,
  DashboardAccountQuotaSummary,
  DashboardTimeRange,
  StoredAccountRecord
} from "../../types";
import { DashboardService } from "./dashboardService";

export function toDashboardAccountsSummary(
  accounts: StoredAccountRecord[]
): DashboardAccountQuotaSummary[] {
  return accounts.map((a) => ({
    id: a.id,
    email: a.email,
    customLabel: a.customLabel,
    tier: a.tier,
    isCurrent: a.isCurrent,
    isDisabled: a.isDisabled,
    quotaUpdatedAt: a.quotaUpdatedAt,
    quotaError: a.quotaError,
    quotaGroups: a.quotaGroups
  }));
}

export function resolveCycleWindowForAccounts(accounts: StoredAccountRecord[]): {
  cycleStartMs: number | null;
  cycleResetAtMs: number | null;
} {
  const target = accounts.find((a) => a.isCurrent) ?? accounts[0];
  if (!target) {
    return { cycleStartMs: null, cycleResetAtMs: null };
  }
  const preferredGroups = [
    ...target.quotaGroups.filter((g) => g.key === "gemini"),
    ...target.quotaGroups.filter((g) => g.key === "claude"),
    ...target.quotaGroups
  ];
  for (const g of preferredGroups) {
    if (!g.weeklyResetTime) continue;
    const resetMs = Date.parse(g.weeklyResetTime);
    if (Number.isFinite(resetMs) && resetMs > Date.now() - 86400_000) {
      return {
        cycleResetAtMs: resetMs,
        cycleStartMs: resetMs - 7 * 86400_000
      };
    }
  }
  return { cycleStartMs: null, cycleResetAtMs: null };
}

export class DashboardPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private range: DashboardTimeRange = "7d";
  private rangeInitialized = false;
  private currency = "USD";
  private locale: AppLocale = "zh-CN";
  private loadToken = 0;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly dashboardService: DashboardService,
    private readonly getTitles: () => Promise<Map<string, string>>,
    private readonly onForkOrExport?: (
      action: "fork" | "export",
      conversationId: string
    ) => Promise<void>,
    private readonly options?: {
      getAccounts?: () => StoredAccountRecord[];
      onRefreshQuotas?: () => Promise<void>;
      onCopyText?: (text: string) => Promise<void>;
    }
  ) {}

  public async show(options: {
    locale: AppLocale;
    includeHub?: boolean;
    currency: string;
  }): Promise<void> {
    this.locale = options.locale;
    this.currency = options.currency;

    if (!this.rangeInitialized && this.options?.getAccounts) {
      const cycle = resolveCycleWindowForAccounts(this.options.getAccounts());
      if (cycle.cycleStartMs && cycle.cycleResetAtMs) {
        this.range = "cycle";
      }
      this.rangeInitialized = true;
    }

    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      await this.pushSummary();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      "onlytools.dashboard",
      this.locale === "zh-CN" ? "OnlyTools 本地用量大看板" : "OnlyTools Usage Dashboard",
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")]
      }
    );

    this.panel.webview.html = this.renderHtml(this.panel.webview);

    this.panel.webview.onDidReceiveMessage(
      async (msg: {
        type?: string;
        range?: DashboardTimeRange;
        currency?: string;
        conversationId?: string;
        text?: string;
      }) => {
        if (msg.type === "ready" || msg.type === "refresh") {
          void this.dashboardService.refreshFxRatesIfStale();
          await this.pushSummary();
        } else if (msg.type === "set-filter") {
          if (msg.range) {
            this.range = msg.range;
            this.rangeInitialized = true;
          }
          if (msg.currency) this.currency = msg.currency;
          await this.pushSummary();
        } else if (msg.type === "fork-session" && msg.conversationId && this.onForkOrExport) {
          await this.onForkOrExport("fork", msg.conversationId);
        } else if (msg.type === "export-session" && msg.conversationId && this.onForkOrExport) {
          await this.onForkOrExport("export", msg.conversationId);
        } else if (msg.type === "refresh-quotas") {
          await this.options?.onRefreshQuotas?.();
          await this.pushSummary();
        } else if (msg.type === "copy-text" && typeof msg.text === "string") {
          if (this.options?.onCopyText) {
            await this.options.onCopyText(msg.text);
          } else {
            await vscode.env.clipboard.writeText(msg.text);
          }
        }
      }
    );

    this.panel.onDidDispose(() => {
      this.loadToken++;
      this.panel = undefined;
    });
  }

  public async pushAccountsOnly(
    accounts: StoredAccountRecord[],
    opts?: {
      refreshingQuotas?: boolean;
      refreshProgress?: { completed: number; total: number } | null;
    }
  ): Promise<void> {
    if (!this.panel) return;
    await this.panel.webview.postMessage({
      type: "accounts-update",
      accounts: toDashboardAccountsSummary(accounts),
      refreshingQuotas: opts?.refreshingQuotas,
      refreshProgress: opts?.refreshProgress
    });
  }

  public async pushSummary(): Promise<void> {
    if (!this.panel) {
      return;
    }
    const token = ++this.loadToken;
    const rawAccounts = this.options?.getAccounts ? this.options.getAccounts() : [];
    const accountsSummary = toDashboardAccountsSummary(rawAccounts);
    const cycle = resolveCycleWindowForAccounts(rawAccounts);

    // Strictly isolate Dashboard data to IDE-only sessions (never merge Antigravity 2.0 Hub)
    const cached = this.dashboardService.getCachedSummary({
      range: this.range,
      includeHub: false,
      currency: this.currency,
      accounts: accountsSummary
    });
    if (cached) {
      await this.panel.webview.postMessage({
        type: "summary",
        locale: this.locale,
        summary: cached,
        progress: { scanned: 0, total: 0, done: false, fromCache: true }
      });
    } else {
      await this.panel.webview.postMessage({
        type: "summary-loading",
        locale: this.locale,
        progress: { scanned: 0, total: 0, done: false }
      });
    }

    const panelRef = this.panel;
    void (async () => {
      const titleMap = await Promise.race([
        this.getTitles().catch(() => new Map<string, string>()),
        new Promise<Map<string, string>>((r) => setTimeout(() => r(new Map()), 600))
      ]);
      if (token !== this.loadToken || !this.panel || this.panel !== panelRef) return;

      await this.dashboardService.buildSummaryProgressive(
        {
          range: this.range,
          includeHub: false,
          currency: this.currency,
          titleMap,
          cycleStartMs: cycle.cycleStartMs,
          cycleResetAtMs: cycle.cycleResetAtMs,
          accounts: accountsSummary,
          isCancelled: () => token !== this.loadToken || this.panel !== panelRef
        },
        async (partial, progress) => {
          if (token !== this.loadToken || this.panel !== panelRef) return;
          await panelRef.webview.postMessage({
            type: "summary",
            locale: this.locale,
            summary: partial,
            progress
          });
        }
      );
    })().catch(() => undefined);
  }

  private renderHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString("hex");
    const cssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "dashboard.css")
    );
    const jsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "dashboard.js")
    );
    const csp = `default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';`;

    return `<!DOCTYPE html>
<html lang="${this.locale === "zh-CN" ? "zh-CN" : "en"}">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${cssUri}" />
  <title>OnlyTools Usage Dashboard</title>
</head>
<body class="dash-page">
  <div id="dashboard-root"></div>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
  }

  public dispose(): void {
    this.loadToken++;
    this.panel?.dispose();
    this.panel = undefined;
  }
}
