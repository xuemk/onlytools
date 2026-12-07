import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { LanguageServerClient } from "./core/lsClient";
import { OnlyToolsPaths, resolveOnlyToolsPaths } from "./core/paths";
import { listConversationDbFiles, readConversationMetrics } from "./core/trajectoryDb";
import { UssBridge } from "./core/ussBridge";
import { AccountStore, runOneShotStartupAutoImport } from "./modules/accounts/accountStore";
import {
  Agy290IsolationService,
  bootstrapAgyIsolationEnvSync,
  hasIsolationConfigFileSync,
  IsolationSwitchStage,
  readIsolatedTokenFile
} from "./modules/accounts/agy290IsolationService";
import { HotSwitchService } from "./modules/accounts/hotSwitchService";
import {
  authorizeWithGoogleLoopback,
  fetchGoogleUserProfile,
  refreshGoogleAccessToken
} from "./modules/accounts/oauthClient";
import {
  computeNextQuotaRefreshDelayMs,
  enrichQuotaGroupsWithModels,
  fetchAccountQuotaRemote,
  fetchActiveRuntimeQuotaFromLs,
  filterAccountsForBatchRefresh,
  hasStaleOrExpiredAccountQuota,
  isAccountRestrictedRecord,
  isTosDisabledReasonText,
  mergeQuotaGroups,
  mergeRuntimeModels,
  resolveQuotaRefreshPacing
} from "./modules/accounts/quotaClient";
import {
  buildComposerOverlayPayload,
  CdpComposerBridge,
  ComposerBridgeAction
} from "./modules/composerBridge/cdpComposerBridge";
import {
  DashboardPanel,
  resolveCycleWindowForAccounts,
  toDashboardAccountsSummary
} from "./modules/dashboard/dashboardPanel";
import { DashboardService } from "./modules/dashboard/dashboardService";
import { RulesManager } from "./modules/rules/rulesManager";
import {
  getAccountWarmupStatus,
  isAccountRestrictionErrorMessage,
  isSessionInWorkspaces,
  normalizeWarmupCooldownSeconds,
  SessionScope,
  SessionService,
  waitCancellableWarmupCooldown
} from "./modules/sessions/sessionService";
import { StatusBarController } from "./modules/telemetry/statusBarController";
import { WorkbenchPatchService } from "./modules/workbenchPatch/patchService";
import {
  AppLocale,
  AutoSwitchQuotaGroup,
  BatchWarmupProgress,
  ComposerSwitchProgress,
  ConfiguredLocale,
  ConversationMetricsSnapshot,
  DashboardTimeRange,
  SidebarViewState,
  WarmupBucketMode,
  WorkbenchPatchConfig
} from "./types";

const CONFIG_SECTION = "onlytools";
const STATE_KEYS = {
  localeOverride: "onlytools.localeOverride",
  selectedModelByAccount: "onlytools.selectedModelByAccount"
} as const;

const SIDEBAR_VIEW_ID = "onlytools.sidebarView";

class SidebarProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly getState: () => Promise<SidebarViewState>,
    private readonly onMessage: (msg: Record<string, unknown>, post: (data: unknown) => void) => Promise<void>
  ) {}

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")]
    };
    webviewView.webview.html = this.buildHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      await this.onMessage(msg, (data) => {
        void webviewView.webview.postMessage(data);
      });
    });

    webviewView.onDidDispose(() => {
      this.view = undefined;
    });
  }

  public async refresh(): Promise<void> {
    if (!this.view) return;
    const state = await this.getState();
    await this.view.webview.postMessage({ type: "state", state });
  }

  public postMessage(data: unknown): void {
    if (!this.view) return;
    void this.view.webview.postMessage(data);
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString("hex");
    const dashCssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "dashboard.css")
    );
    const cssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "sidebar.css")
    );
    const jsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "sidebar.js")
    );
    const csp = `default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';`;

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${dashCssUri}" />
  <link rel="stylesheet" href="${cssUri}" />
  <title>OnlyTools</title>
</head>
<body>
  <div id="sidebar-root"></div>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
  }
}

class OnlyToolsController implements vscode.Disposable {
  private readonly paths: OnlyToolsPaths;
  private readonly output: vscode.OutputChannel;
  private readonly ussBridge: UssBridge;
  private readonly lsClient: LanguageServerClient;
  private readonly accountStore: AccountStore;
  private readonly hotSwitchService: HotSwitchService;
  private readonly agyIsolation: Agy290IsolationService;
  private readonly statusBar: StatusBarController;
  private readonly sessionService: SessionService;
  private readonly dashboardService: DashboardService;
  private readonly dashboardPanel: DashboardPanel;
  private readonly rulesManager: RulesManager;
  private readonly patchService: WorkbenchPatchService;
  private readonly composerBridge: CdpComposerBridge;
  private readonly sidebarProvider: SidebarProvider;

  private activeCascadeIds: string[] = [];
  private cdpActiveConversationId: string | null = null;
  private cdpIsNewChat = false;
  private inspectedConversationId: string | null = null;
  private switchingAccountId: string | null = null;
  private refreshingAllQuotas = false;
  private quotaRefreshProgress: { completed: number; total: number } | null = null;
  private readonly refreshingAccountIds = new Set<string>();
  private refreshAllPromise: Promise<void> | null = null;
  private lastQuotaRefreshAt = 0;
  private lastPostTurnQuotaRefreshAt = 0;
  private warmupProgress: BatchWarmupProgress | null = null;
  private warmupCancelRequested = false;
  private composerSwitchProgress: ComposerSwitchProgress | null = null;
  private switchProgressClearTimer: NodeJS.Timeout | undefined;
  private statusBanner: SidebarViewState["statusBanner"];
  private bannerTimer: NodeJS.Timeout | undefined;
  private bgRefreshTimer: NodeJS.Timeout | undefined;
  private startupStaleRefreshTimer: NodeJS.Timeout | undefined;
  private dbWatcher: fs.FSWatcher | undefined;
  private dbWatchDebounce: NodeJS.Timeout | undefined;
  private tokenWatcher: fs.FSWatcher | undefined;
  private tokenWatchDebounce: NodeJS.Timeout | undefined;
  private telemetryPollTimer: NodeJS.Timeout | undefined;
  private dashboardWarmupTimer: NodeJS.Timeout | undefined;
  private startupAuthRecheckTimer: NodeJS.Timeout | undefined;
  private lastIdeDbStamp = "";
  private inlineDashboardRange: DashboardTimeRange | null = null;
  private inlineDashboardCurrency: string | null = null;
  private inlineDashLoadToken = 0;
  private disposables: vscode.Disposable[] = [];

  constructor(private readonly context: vscode.ExtensionContext) {
    this.paths = resolveOnlyToolsPaths();
    this.output = vscode.window.createOutputChannel("OnlyTools");
    this.ussBridge = new UssBridge();
    this.lsClient = new LanguageServerClient(this.output);
    this.accountStore = new AccountStore(this.paths, context.secrets);
    this.hotSwitchService = new HotSwitchService({
      accountStore: this.accountStore,
      ussBridge: this.ussBridge,
      lsClient: this.lsClient,
      output: this.output
    });
    this.agyIsolation = new Agy290IsolationService(this.paths, this.accountStore, {
      outputLog: (msg) => this.output.appendLine(msg)
    });
    this.statusBar = new StatusBarController();
    this.sessionService = new SessionService(
      this.paths,
      this.lsClient,
      this.ussBridge,
      this.output
    );
    this.dashboardService = new DashboardService(this.paths);
    this.dashboardPanel = new DashboardPanel(
      context.extensionUri,
      this.dashboardService,
      () => this.sessionService.refreshTitlesFromLs(),
      async (action, convId) => {
        if (action === "fork") await this.handleForkSession(convId);
        else await this.handleExportMarkdown(convId);
      },
      {
        getAccounts: () => this.accountStore.getAccounts(),
        onRefreshQuotas: () => this.refreshAllQuotas(),
        onCopyText: async (text) => {
          await vscode.env.clipboard.writeText(text);
        }
      }
    );
    this.rulesManager = new RulesManager(this.paths);
    this.patchService = new WorkbenchPatchService(
      this.paths,
      vscode.Uri.joinPath(context.extensionUri, "media").fsPath
    );
    this.composerBridge = new CdpComposerBridge({
      globalStorageFsPath: context.globalStorageUri.fsPath,
      paths: this.paths,
      mediaDir: vscode.Uri.joinPath(context.extensionUri, "media").fsPath,
      output: this.output,
      onAction: (action) => this.handleComposerBridgeAction(action),
      onStatusChange: (status) => {
        if (!status.connected) {
          this.cdpActiveConversationId = null;
          this.cdpIsNewChat = false;
        }
        if (status.connected) {
          void this.refreshAllViews();
        } else {
          void this.sidebarProvider.refresh();
        }
      }
    });

    this.sidebarProvider = new SidebarProvider(
      context.extensionUri,
      () => this.buildSidebarState(),
      (msg, post) => this.handleSidebarMessage(msg, post)
    );
  }

  public async initialize(): Promise<void> {
    this.disposables.push(
      this.output,
      this.statusBar,
      this.dashboardPanel,
      this.composerBridge,
      vscode.window.registerWebviewViewProvider(SIDEBAR_VIEW_ID, this.sidebarProvider, {
        webviewOptions: { retainContextWhenHidden: true }
      })
    );

    this.registerCommands();

    const activeSub = await this.ussBridge.subscribeActiveCascadeIds((ids) => {
      this.activeCascadeIds = ids;
      void this.refreshAllViews();
    });
    this.disposables.push(activeSub);

    const identitySub = await this.ussBridge.subscribeIdentityChanges(() => {
      if (this.hotSwitchService.isSwitching()) return;
      void this.syncActiveAccountFromUss().then(() => this.refreshAllViews());
    });
    this.disposables.push(identitySub);

    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(CONFIG_SECTION)) {
          const nextCfg = this.getConfigValues();
          this.composerBridge.setConfig({
            enabled: nextCfg.composerOverlayEnabled,
            preferredPort: nextCfg.composerDebugPort
          });
          this.scheduleBackgroundRefresh();
          void this.refreshAllViews();
        }
      }),
      vscode.window.onDidChangeWindowState((state) => {
        const cfg = this.getConfigValues();
        if (
          state.focused &&
          cfg.backgroundRefreshEnabled &&
          hasStaleOrExpiredAccountQuota(
            this.accountStore.getAccounts(),
            Date.now(),
            cfg.backgroundRefreshIntervalMinutes * 60_000
          )
        ) {
          this.lastQuotaRefreshAt = 0;
        }
        this.scheduleBackgroundRefresh();
        if (state.focused && !fs.existsSync(this.paths.ideAgyTokenFilePath)) {
          void this.maybeHealIsolatedToken("focus").then((r) => {
            if (r.healed) void this.refreshAllViews();
          });
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.refreshAllViews();
      })
    );

    this.startConversationWatcher();
    this.startIsolationTokenWatcher();
    this.startTelemetryStampPoller();
    if (initialIsolationBootstrap.applied) {
      this.output.appendLine("[Agy290Isolation] Applied AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true in Extension Host process.");
    }

    await this.maybeRunStartupAutoImportOnce();

    // Auto-enable IDE 2.9.0 isolation on fresh installs (unless user explicitly disabled it)
    const hadIsolationConfigFile = hasIsolationConfigFileSync(this.paths);
    let isoStatus = await this.agyIsolation.getStatus().catch(() => null);
    if (
      isoStatus?.isIde290 &&
      (!hadIsolationConfigFile || (isoStatus.configEnabled && !isoStatus.serverArgsConfigured))
    ) {
      if (this.accountStore.getAccounts().length === 0) {
        await this.accountStore
          .importCurrentIdeSession(this.ussBridge, fetchGoogleUserProfile)
          .catch(() => null);
      }
      try {
        const autoIso = await this.agyIsolation.enableIsolation();
        this.startIsolationTokenWatcher();
        isoStatus = autoIso.status;
        if (!hadIsolationConfigFile && autoIso.needsReload) {
          const isZh = this.isZh();
          const reloadBtn = isZh ? "立即重载窗口 (生效隔离)" : "Reload Window";
          const msg = isZh
            ? `已自动开启 IDE 2.9.0 独立账号隔离（目录 antigravity-ide${autoIso.syncedEmail ? `，已同步 ${autoIso.syncedEmail}` : ""}）。重载一次窗口即可彻底与 Antigravity 2.0 隔离。`
            : "IDE 2.9.0 account isolation enabled automatically. Reload window once to complete isolation.";
          this.setBanner("info", msg, { skipRefresh: true });
          void vscode.window.showInformationMessage(msg, reloadBtn).then((choice) => {
            if (choice === reloadBtn) {
              void vscode.commands.executeCommand("workbench.action.reloadWindow");
            }
          });
        }
      } catch (err) {
        this.output.appendLine(
          `[Agy290Isolation] Auto-enable skipped: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    // Auto-heal & sync active IDE login session silently on startup
    try {
      const currentIso = isoStatus ?? (await this.agyIsolation.getStatus());
      if (currentIso.isIde290 && currentIso.configEnabled) {
        const healRes = await this.maybeHealIsolatedToken("startup");
        await this.syncActiveAccountFromIsolation();
        this.scheduleStartupAuthRecheck(healRes.email);
      } else {
        await this.accountStore.importCurrentIdeSession(this.ussBridge, fetchGoogleUserProfile);
        await this.syncActiveAccountFromUss();
      }
    } catch {
      // Non-fatal if user is not signed in yet
    }

    await this.refreshCurrentAccountLive();
    const initCfg = this.getConfigValues();
    this.composerBridge.setConfig({
      enabled: initCfg.composerOverlayEnabled,
      preferredPort: initCfg.composerDebugPort
    });
    this.composerBridge.start();

    const initAccounts = this.accountStore.getAccounts();
    const enabledInitAccounts = initAccounts.filter(
      (a) => !a.isDisabled && !isAccountRestrictedRecord(a)
    );
    const hasStaleOnBoot = hasStaleOrExpiredAccountQuota(
      initAccounts,
      Date.now(),
      initCfg.backgroundRefreshIntervalMinutes * 60_000
    );
    if (enabledInitAccounts.length === 0) {
      this.lastQuotaRefreshAt = Date.now();
    } else if (hasStaleOnBoot) {
      this.lastQuotaRefreshAt = 0;
      if (initCfg.backgroundRefreshEnabled) {
        this.startupStaleRefreshTimer = setTimeout(() => {
          if (this.getConfigValues().backgroundRefreshEnabled) {
            void this.refreshAllQuotas({ trigger: "background" });
          }
        }, 2_500);
      }
    } else {
      this.lastQuotaRefreshAt = Math.min(
        ...enabledInitAccounts.map((a) => a.quotaUpdatedAt || 0)
      );
    }

    await this.refreshAllViews();
    this.scheduleBackgroundRefresh();
    void this.dashboardService.refreshFxRatesIfStale();
    this.scheduleDashboardCacheWarmup();

    this.output.appendLine(
      `[init] OnlyTools v${this.context.extension.packageJSON?.version ?? "1.0.0"} activated. Store: ${this.paths.dataRoot}`
    );
  }

  private getLocale(): AppLocale {
    const override = this.context.globalState.get<AppLocale>(STATE_KEYS.localeOverride);
    if (override === "zh-CN" || override === "en") return override;
    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION).get<ConfiguredLocale>("language", "zh-CN");
    if (cfg === "zh-CN" || cfg === "en") return cfg;
    return vscode.env.language.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
  }

  private isZh(): boolean {
    return this.getLocale() === "zh-CN";
  }

  private getConfigValues() {
    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
    return {
      backgroundRefreshEnabled: cfg.get<boolean>("backgroundRefreshEnabled", true),
      backgroundRefreshIntervalMinutes: Math.max(1, cfg.get<number>("backgroundRefreshIntervalMinutes", 15)),
      warmupCooldownSeconds: normalizeWarmupCooldownSeconds(cfg.get<number>("warmupCooldownSeconds", 5), 5),
      autoSwitchEnabled: cfg.get<boolean>("autoSwitchEnabled", false),
      autoSwitchThresholdPercent: cfg.get<number>("autoSwitchThresholdPercent", 5),
      autoSwitchQuotaGroup: cfg.get<AutoSwitchQuotaGroup>("autoSwitchQuotaGroup", "any"),
      dashboardIncludeHubData: cfg.get<boolean>("dashboardIncludeHubData", false),
      currency: cfg.get<string>("currency", "USD"),
      composerOverlayEnabled: cfg.get<boolean>("composerOverlayEnabled", true),
      composerDebugPort: cfg.get<number>("composerDebugPort", 0),
      autoImportOnStartupOnce: cfg.get<boolean>("autoImportOnStartupOnce", false)
    };
  }

  private async maybeRunStartupAutoImportOnce(): Promise<void> {
    const enabled = this.getConfigValues().autoImportOnStartupOnce;
    if (!enabled) {
      return;
    }
    const isZh = this.isZh();
    try {
      const res = await runOneShotStartupAutoImport({
        enabled,
        importAccounts: () => this.accountStore.importFromDesktopReadOnly(),
        resetFlag: async () => {
          await vscode.workspace
            .getConfiguration(CONFIG_SECTION)
            .update("autoImportOnStartupOnce", false, vscode.ConfigurationTarget.Global);
        }
      });
      if (res.ran) {
        this.output.appendLine(
          `[autoImportOnStartupOnce] imported=${res.imported}, updated=${res.updated}`
        );
        if (res.imported > 0 || res.updated > 0) {
          this.setBanner(
            "info",
            isZh
              ? `启动自动导入完成：新增 ${res.imported} 个，更新 ${res.updated} 个（桌面端零修改）`
              : `Startup auto-import done: ${res.imported} added, ${res.updated} updated`
          );
          void this.refreshAllQuotas({ trigger: "post-import" });
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.output.appendLine(`[autoImportOnStartupOnce] error: ${msg}`);
    }
  }

  private getSelectedModels(): Record<string, string> {
    return this.context.globalState.get<Record<string, string>>(STATE_KEYS.selectedModelByAccount) ?? {};
  }

  private setBanner(
    tone: "info" | "success" | "error",
    text: string,
    opts?: { skipRefresh?: boolean }
  ): void {
    this.statusBanner = { tone, text };
    if (this.bannerTimer) clearTimeout(this.bannerTimer);
    this.bannerTimer = setTimeout(() => {
      this.statusBanner = undefined;
      void this.sidebarProvider.refresh();
    }, 6_000);
    if (!opts?.skipRefresh) {
      void this.sidebarProvider.refresh();
    }
  }

  private syncLightAccountViewsAsync(): void {
    setImmediate(() => {
      void (async () => {
        const locale = this.getLocale();
        const cfg = this.getConfigValues();
        const accounts = this.accountStore.getAccounts();
        const currentAccount = accounts.find((a) => a.isCurrent);
        const selectedModels = this.getSelectedModels();

        this.statusBar.updateQuota({
          locale,
          currentAccount,
          selectedModelName: currentAccount ? selectedModels[currentAccount.id] : undefined
        });

        if (this.composerBridge.isConnected()) {
          const composerSnapshot = this.getActiveConversationSnapshot(undefined, false, {
            preferCdp: true
          });
          this.composerBridge.updatePayload(
            buildComposerOverlayPayload({
              locale,
              currency: cfg.currency,
              fxRates: this.dashboardService.getFxRates(),
              activeConversation: composerSnapshot,
              accounts,
              switchingAccountId: this.switchingAccountId,
              switchProgress: this.composerSwitchProgress,
              refreshingQuotas: this.refreshingAllQuotas
            }),
            { immediate: true }
          );
        }

        await this.dashboardPanel.pushAccountsOnly(accounts, {
          refreshingQuotas: this.refreshingAllQuotas,
          refreshProgress: this.quotaRefreshProgress
        });
      })().catch(() => undefined);
    });
  }

  private pushQuotaRefreshUiPatch(): void {
    const locale = this.getLocale();
    const cfg = this.getConfigValues();
    const accounts = this.accountStore.getAccounts();
    const currentAccount = accounts.find((a) => a.isCurrent);
    const selectedModels = this.getSelectedModels();
    const refreshingIds = Array.from(this.refreshingAccountIds);

    this.sidebarProvider.postMessage({
      type: "accounts-patch",
      accounts,
      currentAccountId: this.accountStore.getCurrentAccountId(),
      refreshingAllQuotas: this.refreshingAllQuotas,
      refreshProgress: this.quotaRefreshProgress,
      refreshingAccountIds: refreshingIds,
      warmupProgress: this.warmupProgress,
      statusBanner: this.statusBanner
    });

    this.statusBar.updateQuota({
      locale,
      currentAccount,
      selectedModelName: currentAccount ? selectedModels[currentAccount.id] : undefined
    });

    if (this.composerBridge.isConnected()) {
      const composerSnapshot = this.getActiveConversationSnapshot(undefined, false, {
        preferCdp: true
      });
      this.composerBridge.updatePayload(
        buildComposerOverlayPayload({
          locale,
          currency: cfg.currency,
          fxRates: this.dashboardService.getFxRates(),
          activeConversation: composerSnapshot,
          accounts,
          switchingAccountId: this.switchingAccountId,
          switchProgress: this.composerSwitchProgress,
          refreshingQuotas: this.refreshingAllQuotas
        }),
        { immediate: true }
      );
    }

    void this.dashboardPanel.pushAccountsOnly(accounts, {
      refreshingQuotas: this.refreshingAllQuotas,
      refreshProgress: this.quotaRefreshProgress
    });
  }

  private async handleDeleteAccount(
    accountId: string,
    post?: (data: unknown) => void
  ): Promise<void> {
    const target = this.accountStore.getAccountById(accountId);
    if (!target) return;

    const isZh = this.isZh();
    const label = target.customLabel ? `${target.customLabel} (${target.email})` : target.email;
    const confirmBtn = isZh ? "确认删除" : "Delete Account";
    const promptMsg = isZh
      ? target.isCurrent
        ? `确定要删除当前活动账号 ${label} 吗？\n仅从 OnlyTools 本地账号列表移除，不会修改 Antigravity 桌面端数据。`
        : `确定要删除账号 ${label} 吗？\n仅从 OnlyTools 本地账号列表移除，不会修改 Antigravity 桌面端数据。`
      : target.isCurrent
        ? `Delete active account ${label}?\nThis only removes it from OnlyTools and will not modify Antigravity Desktop data.`
        : `Delete account ${label}?\nThis only removes it from OnlyTools and will not modify Antigravity Desktop data.`;

    const choice = await vscode.window.showWarningMessage(promptMsg, { modal: true }, confirmBtn);
    if (choice !== confirmBtn) {
      return;
    }

    await this.accountStore.deleteAccount(target.id);
    this.setBanner(
      "info",
      isZh ? `已删除账号 ${target.email}` : `Deleted account ${target.email}`,
      { skipRefresh: true }
    );
    post?.({
      type: "accounts-patch",
      accounts: this.accountStore.getAccounts(),
      currentAccountId: this.accountStore.getCurrentAccountId(),
      statusBanner: this.statusBanner
    });
    this.syncLightAccountViewsAsync();
  }

  private getCurrentWorkspacePaths(): string[] {
    return (vscode.workspace.workspaceFolders || [])
      .map((f) => f.uri.fsPath)
      .filter(Boolean);
  }

  private getActiveConversationSnapshot(
    titleMap?: Map<string, string>,
    includeSubagents = false,
    opts?: { preferCdp?: boolean }
  ): ConversationMetricsSnapshot | null {
    // Strictly monitor IDE's own conversations only (never share with Antigravity 2.0 Hub)
    const files = listConversationDbFiles(this.paths, false);
    if (files.length === 0) return null;

    if (opts?.preferCdp) {
      if (this.cdpActiveConversationId) {
        const cdpTarget = files.find((f) => f.conversationId === this.cdpActiveConversationId);
        if (cdpTarget) {
          return readConversationMetrics(
            cdpTarget.dbPath,
            cdpTarget.conversationId,
            cdpTarget.source,
            titleMap?.get(cdpTarget.conversationId),
            { includeSubagents }
          );
        }
      }
      if (this.cdpIsNewChat && !this.cdpActiveConversationId) {
        return null;
      }
    }

    if (this.inspectedConversationId) {
      const inspected = files.find((f) => f.conversationId === this.inspectedConversationId);
      if (inspected) {
        return readConversationMetrics(
          inspected.dbPath,
          inspected.conversationId,
          inspected.source,
          titleMap?.get(inspected.conversationId),
          { includeSubagents }
        );
      }
      this.inspectedConversationId = null;
    }

    if (this.cdpActiveConversationId) {
      const cdpMatch = files.find((f) => f.conversationId === this.cdpActiveConversationId);
      if (cdpMatch) {
        return readConversationMetrics(
          cdpMatch.dbPath,
          cdpMatch.conversationId,
          cdpMatch.source,
          titleMap?.get(cdpMatch.conversationId),
          { includeSubagents }
        );
      }
    }

    const activeTarget = files.find((f) => this.activeCascadeIds.includes(f.conversationId));
    if (activeTarget) {
      return readConversationMetrics(
        activeTarget.dbPath,
        activeTarget.conversationId,
        activeTarget.source,
        titleMap?.get(activeTarget.conversationId),
        { includeSubagents }
      );
    }

    const wsPaths = this.getCurrentWorkspacePaths();
    if (wsPaths.length > 0) {
      const ideFiles = files.filter((f) => f.source === "ide").slice(0, 40);
      for (const f of ideFiles) {
        const snap = readConversationMetrics(
          f.dbPath,
          f.conversationId,
          f.source,
          titleMap?.get(f.conversationId),
          { includeSubagents: false }
        );
        if (snap && isSessionInWorkspaces(snap, wsPaths)) {
          return includeSubagents
            ? readConversationMetrics(
                f.dbPath,
                f.conversationId,
                f.source,
                titleMap?.get(f.conversationId),
                { includeSubagents: true }
              )
            : snap;
        }
      }
    }

    const target = files.find((f) => f.source === "ide") || files[0];
    return readConversationMetrics(
      target.dbPath,
      target.conversationId,
      target.source,
      titleMap?.get(target.conversationId),
      { includeSubagents }
    );
  }

  private async buildSidebarState(): Promise<SidebarViewState> {
    const cfg = this.getConfigValues();
    const accounts = this.accountStore.getAccounts();
    const currentWorkspacePaths = this.getCurrentWorkspacePaths();
    const currentWorkspaceName =
      vscode.workspace.workspaceFolders?.[0]?.name ||
      (currentWorkspacePaths[0] ? path.basename(currentWorkspacePaths[0]) : undefined);

    const [lsEndpoint, ideIsolation] = await Promise.all([
      this.lsClient.getCachedEndpoint()
        ? Promise.resolve(this.lsClient.getCachedEndpoint())
        : this.lsClient.getPreferredEndpoint().catch(() => null),
      this.agyIsolation.getStatus().catch(() => undefined)
    ]);
    const titleMap = await this.sessionService.refreshTitlesFromLs().catch(() => new Map<string, string>());
    const activeConversation = this.getActiveConversationSnapshot(titleMap, true);
    const recentSessions = await this.sessionService.listRecentSessions(
      this.activeCascadeIds,
      cfg.dashboardIncludeHubData,
      60,
      currentWorkspacePaths
    );

    return {
      locale: this.getLocale(),
      currency: cfg.currency,
      fxRates: this.dashboardService.getFxRates(),
      ussAvailable: this.ussBridge.isAvailable(),
      lsConnected: Boolean(lsEndpoint),
      lsEndpointSummary: lsEndpoint ? `PID ${lsEndpoint.pid} (${lsEndpoint.protocol}:${lsEndpoint.port})` : "Offline",
      currentAccountId: this.accountStore.getCurrentAccountId(),
      switchingAccountId: this.switchingAccountId,
      refreshingAllQuotas: this.refreshingAllQuotas,
      refreshProgress: this.quotaRefreshProgress,
      refreshingAccountIds: Array.from(this.refreshingAccountIds),
      backgroundRefreshEnabled: cfg.backgroundRefreshEnabled,
      backgroundRefreshIntervalMinutes: cfg.backgroundRefreshIntervalMinutes,
      warmupCooldownSeconds: cfg.warmupCooldownSeconds,
      warmupProgress: this.warmupProgress,
      autoSwitchEnabled: cfg.autoSwitchEnabled,
      autoSwitchThresholdPercent: cfg.autoSwitchThresholdPercent,
      autoSwitchQuotaGroup: cfg.autoSwitchQuotaGroup,
      dashboardIncludeHubData: cfg.dashboardIncludeHubData,
      currentWorkspacePaths,
      currentWorkspaceName,
      inspectedConversationId: this.inspectedConversationId,
      selectedModelByAccount: this.getSelectedModels(),
      accounts,
      activeConversation,
      recentSessions,
      rulesState: this.rulesManager.getState(),
      patchConfig: this.patchService.getConfig(),
      patchStatus: this.patchService.getStatus(),
      ideIsolation,
      composerBridge: this.composerBridge.getStatus(),
      statusBanner: this.statusBanner
    };
  }

  private async refreshAllViews(): Promise<void> {
    const locale = this.getLocale();
    const cfg = this.getConfigValues();
    const accounts = this.accountStore.getAccounts();
    const currentAccount = accounts.find((a) => a.isCurrent);
    const selectedModels = this.getSelectedModels();

    this.statusBar.updateQuota({
      locale,
      currentAccount,
      selectedModelName: currentAccount ? selectedModels[currentAccount.id] : undefined
    });

    const includeSubagents = this.composerBridge.isConnected();
    const activeSnapshot = this.getActiveConversationSnapshot(undefined, includeSubagents);
    const composerSnapshot = includeSubagents
      ? this.getActiveConversationSnapshot(undefined, true, { preferCdp: true })
      : null;
    this.statusBar.updateContextTelemetry({
      locale,
      currency: cfg.currency,
      fxRates: this.dashboardService.getFxRates(),
      snapshot: composerSnapshot ?? activeSnapshot
    });

    this.composerBridge.updatePayload(
      buildComposerOverlayPayload({
        locale,
        currency: cfg.currency,
        fxRates: this.dashboardService.getFxRates(),
        activeConversation: composerSnapshot,
        accounts,
        switchingAccountId: this.switchingAccountId,
        switchProgress: this.composerSwitchProgress,
        refreshingQuotas: this.refreshingAllQuotas
      }),
      { immediate: Boolean(this.composerSwitchProgress) }
    );

    await this.sidebarProvider.refresh();
    await this.dashboardPanel.pushSummary();
  }

  private setComposerSwitchProgress(
    progress: ComposerSwitchProgress | null,
    autoClearMs?: number
  ): void {
    if (this.switchProgressClearTimer) {
      clearTimeout(this.switchProgressClearTimer);
      this.switchProgressClearTimer = undefined;
    }
    this.composerSwitchProgress = progress;

    if (this.composerBridge.isConnected()) {
      const locale = this.getLocale();
      const cfg = this.getConfigValues();
      const accounts = this.accountStore.getAccounts();
      const composerSnapshot = this.getActiveConversationSnapshot(undefined, true, {
        preferCdp: true
      });
      this.composerBridge.updatePayload(
        buildComposerOverlayPayload({
          locale,
          currency: cfg.currency,
          fxRates: this.dashboardService.getFxRates(),
          activeConversation: composerSnapshot,
          accounts,
          switchingAccountId: this.switchingAccountId,
          switchProgress: this.composerSwitchProgress,
          refreshingQuotas: this.refreshingAllQuotas
        }),
        { immediate: true }
      );
    }

    if (progress && autoClearMs && autoClearMs > 0) {
      this.switchProgressClearTimer = setTimeout(() => {
        this.switchProgressClearTimer = undefined;
        this.setComposerSwitchProgress(null);
      }, autoClearMs);
    }
  }

  private async syncActiveAccountFromUss(): Promise<void> {
    if (this.hotSwitchService.isSwitching() || this.agyIsolation.isSwitching()) return;
    try {
      const isoStatus = await this.agyIsolation.getStatus().catch(() => null);
      if (isoStatus?.isIde290 && isoStatus.configEnabled) {
        return;
      }
      const [tokenInfo, identity] = await Promise.all([
        this.ussBridge.getOAuthTokenInfo(),
        this.ussBridge.getCurrentUserIdentity()
      ]);
      this.accountStore.syncCurrentFromUss(tokenInfo, identity.email);
    } catch {
      // Non-fatal if USS unavailable
    }
  }

  private async syncActiveAccountFromIsolation(): Promise<void> {
    if (this.agyIsolation.isSwitching()) return;
    try {
      const cliAuth = await this.agyIsolation.readActiveCliLogAuth();
      if (cliAuth.email) {
        const matched = this.accountStore.getAccountByEmail(cliAuth.email);
        if (matched) {
          if (!matched.isCurrent) {
            await this.accountStore.setCurrentAccountId(matched.id);
          }
          return;
        }
      }

      const tokenPayload = await readIsolatedTokenFile(this.paths.ideAgyTokenFilePath);
      if (!tokenPayload) return;

      let accessToken = tokenPayload.accessToken;
      let refreshToken = tokenPayload.refreshToken;
      let expiryTimestamp = tokenPayload.expiryTimestamp ?? Math.floor(Date.now() / 1000) + 3600;

      if (!accessToken && refreshToken) {
        const refreshed = await refreshGoogleAccessToken(refreshToken);
        accessToken = refreshed.accessToken;
        refreshToken = refreshed.refreshToken;
        expiryTimestamp = refreshed.expiryTimestamp;
      }
      if (!accessToken) return;

      const profile = await fetchGoogleUserProfile(accessToken);
      const existing = this.accountStore.getAccountByEmail(profile.email);
      if (existing) {
        await this.accountStore.updateAccountTokens(existing.id, {
          accessToken,
          refreshToken: refreshToken || undefined,
          expiryTimestamp
        });
        await this.accountStore.setCurrentAccountId(existing.id);
      } else {
        const { account } = await this.accountStore.upsertAccount({
          email: profile.email,
          name: profile.name,
          accessToken,
          refreshToken: refreshToken || undefined,
          expiryTimestamp,
          source: "ideSession"
        });
        await this.accountStore.setCurrentAccountId(account.id);
      }
    } catch {
      // Non-fatal when isolated directory has not signed in yet
    }
  }

  private async refreshCurrentAccountLive(expectedEmail?: string): Promise<void> {
    try {
      const activeAccount = this.accountStore.getAccounts().find((a) => a.isCurrent);
      const targetEmail = expectedEmail || activeAccount?.email;
      const runtime = await fetchActiveRuntimeQuotaFromLs(this.lsClient, targetEmail);
      if (!runtime?.email) return;

      const matched = this.accountStore.getAccountByEmail(runtime.email);
      if (!matched) return;

      // Never let a stale secondary LS overwrite currentAccountId; only update quota snapshot for the matching active account
      const mergedModels = mergeRuntimeModels(matched.models, runtime.models);
      const mergedGroups = enrichQuotaGroupsWithModels(
        mergeQuotaGroups(matched.quotaGroups, runtime.quotaGroups),
        mergedModels,
        false
      );

      const matchedUpper = (matched.tier || "").toUpperCase();
      const matchedIsElevated =
        matchedUpper.includes("PRO") || matchedUpper.includes("ULTRA");
      const preservedTier =
        runtime.tier === "FREE" && matchedIsElevated
          ? matched.tier
          : (runtime.tier ?? matched.tier);

      this.accountStore.updateQuotaSnapshot(matched.id, {
        tier: preservedTier,
        quotaGroups: mergedGroups,
        models: mergedModels,
        aiCredits: runtime.aiCredits || matched.aiCredits,
        argonSupported: false
      });
    } catch {
      // Non-fatal when LS is starting
    }
  }

  private async refreshSwitchedAccountPostSwitch(accountId: string, email: string): Promise<void> {
    try {
      await this.refreshSingleAccountQuota(accountId);
    } catch {
      // Non-fatal; runtime refresh below can still populate live quota
    }
    await this.refreshCurrentAccountLive(email);
    await this.refreshAllViews();
  }

  private async refreshSingleAccountQuota(accountId: string): Promise<void> {
    const acc = this.accountStore.getAccountById(accountId);
    if (!acc) return;

    const tokens = await this.accountStore.getTokensForAccount(accountId);
    if (!tokens.refreshToken) {
      throw new Error(`missing_refresh_token: ${acc.email}`);
    }

    let accessToken = tokens.accessToken;
    const nowSec = Math.floor(Date.now() / 1000);
    if (!accessToken || (tokens.expiryTimestamp ?? 0) - nowSec <= 300) {
      const refreshed = await refreshGoogleAccessToken(tokens.refreshToken);
      accessToken = refreshed.accessToken;
      await this.accountStore.updateAccountTokens(accountId, refreshed);
    }

    const preservePriorTosRestriction = isTosDisabledReasonText(
      acc.forbiddenReason || acc.quotaError
    );
    const remote = await fetchAccountQuotaRemote(accessToken, acc.projectId);
    const remoteRestrictedReason = remote.isForbidden
      ? remote.forbiddenReason || remote.ineligibleReason || "403 Forbidden"
      : remote.ineligibleReason;
    const keepPreviousTos = preservePriorTosRestriction && !remoteRestrictedReason;
    const resolvedForbidden = Boolean(
      remote.isForbidden || remote.ineligibleReason || keepPreviousTos
    );
    const resolvedForbiddenReason = keepPreviousTos
      ? acc.forbiddenReason || acc.quotaError || "账号已被停用（违反服务条款 403 ToS）"
      : resolvedForbidden
        ? remoteRestrictedReason
        : "";
    this.accountStore.updateQuotaSnapshot(accountId, {
      ...remote,
      isForbidden: resolvedForbidden,
      forbiddenReason: resolvedForbiddenReason,
      quotaError: resolvedForbidden ? resolvedForbiddenReason : undefined
    });

    if (acc.isCurrent) {
      await this.refreshCurrentAccountLive();
    }
  }

  private async handleRefreshSingleAccount(accountId: string): Promise<void> {
    if (this.refreshingAccountIds.has(accountId)) {
      return;
    }
    const acc = this.accountStore.getAccountById(accountId);
    if (!acc) return;

    const isZh = this.isZh();
    this.refreshingAccountIds.add(accountId);
    this.pushQuotaRefreshUiPatch();
    try {
      await this.refreshSingleAccountQuota(accountId);
      const updated = this.accountStore.getAccountById(accountId);
      if (updated?.quotaError || updated?.isForbidden) {
        const errDetail = updated.forbiddenReason || updated.quotaError || "";
        const tosHint = isTosDisabledReasonText(errDetail)
          ? isZh
            ? "（如需验证是否已解封，请点卡片上的「复测」或「重登」）"
            : ' (click "Retest" or "Re-Auth" on the card to verify recovery)'
          : "";
        this.setBanner(
          "error",
          isZh
            ? `刷新 ${acc.email} 完成，但存在异常：${errDetail}${tosHint}`
            : `Refreshed ${acc.email} with error: ${errDetail}${tosHint}`,
          { skipRefresh: true }
        );
      } else {
        this.setBanner(
          "success",
          isZh ? `✓ 已刷新 ${acc.email} 最新额度` : `✓ Refreshed ${acc.email} quota`,
          { skipRefresh: true }
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const restrictedInfo = isAccountRestrictionErrorMessage(msg);
      if (restrictedInfo.restricted) {
        const friendly = isZh
          ? restrictedInfo.zhLabel || msg
          : restrictedInfo.enLabel || msg;
        this.accountStore.updateQuotaSnapshot(accountId, {
          isForbidden: true,
          forbiddenReason: friendly,
          quotaError: friendly
        });
      } else {
        this.accountStore.updateQuotaSnapshot(accountId, { quotaError: msg });
      }
      this.setBanner(
        "error",
        isZh ? `刷新 ${acc.email} 失败：${msg}` : `Failed to refresh ${acc.email}: ${msg}`,
        { skipRefresh: true }
      );
    } finally {
      this.refreshingAccountIds.delete(accountId);
      this.pushQuotaRefreshUiPatch();
      await this.refreshAllViews();
    }
  }

  private async maybeRefreshCurrentAccountAfterTurn(): Promise<void> {
    const cfg = this.getConfigValues();
    if (
      !cfg.backgroundRefreshEnabled ||
      this.refreshingAllQuotas ||
      this.warmupProgress?.running ||
      this.hotSwitchService.isSwitching() ||
      this.agyIsolation.isSwitching() ||
      this.switchingAccountId
    ) {
      return;
    }
    const now = Date.now();
    if (now - this.lastPostTurnQuotaRefreshAt < 120_000) {
      return;
    }
    const current = this.accountStore
      .getAccounts()
      .find((a) => a.isCurrent && !a.isDisabled && !isAccountRestrictedRecord(a));
    if (!current || this.refreshingAccountIds.has(current.id)) {
      return;
    }
    this.lastPostTurnQuotaRefreshAt = now;
    try {
      await this.refreshSingleAccountQuota(current.id);
      this.pushQuotaRefreshUiPatch();
    } catch {
      // Non-fatal silent post-turn refresh
    }
  }

  private async refreshAllQuotas(opts?: {
    trigger?: "manual" | "background" | "post-import";
  }): Promise<void> {
    const trigger = opts?.trigger ?? "manual";
    const isZh = this.isZh();
    if (trigger === "background" && this.warmupProgress?.running) {
      return;
    }
    if (this.refreshAllPromise) {
      if (trigger === "manual") {
        const done = this.quotaRefreshProgress?.completed ?? 0;
        const tot = this.quotaRefreshProgress?.total ?? 0;
        this.setBanner(
          "info",
          isZh
            ? `正在刷新全部账号额度 (${done}/${tot})…`
            : `Refreshing quotas (${done}/${tot})...`,
          { skipRefresh: true }
        );
        this.pushQuotaRefreshUiPatch();
      }
      return this.refreshAllPromise;
    }

    const { eligible: accounts, skippedRestricted } = filterAccountsForBatchRefresh(
      this.accountStore.getAccounts()
    );
    if (accounts.length === 0) {
      this.lastQuotaRefreshAt = Date.now();
      if (trigger === "manual") {
        this.setBanner(
          "info",
          skippedRestricted.length > 0
            ? isZh
              ? `已自动跳过 ${skippedRestricted.length} 个受限账号，暂无其他可刷新账号（如需复检请点对应账号「重登」或单账号刷新）。`
              : `Auto-skipped ${skippedRestricted.length} restricted account(s); no other active accounts to refresh.`
            : isZh
              ? "暂无可刷新的启用账号。"
              : "No enabled accounts to refresh."
        );
      }
      return;
    }

    const { concurrency, delayBetweenAccountsMs } = resolveQuotaRefreshPacing(trigger);
    const run = (async () => {
      let idx = 0;
      let completed = 0;
      let succeeded = 0;
      let failed = 0;

      this.refreshingAllQuotas = true;
      this.quotaRefreshProgress = { completed: 0, total: accounts.length };
      this.refreshingAccountIds.clear();
      this.pushQuotaRefreshUiPatch();

      const worker = async () => {
        while (idx < accounts.length) {
          const cur = accounts[idx++];
          this.refreshingAccountIds.add(cur.id);
          this.pushQuotaRefreshUiPatch();
          try {
            await this.refreshSingleAccountQuota(cur.id);
            const after = this.accountStore.getAccountById(cur.id);
            if (after?.quotaError || after?.isForbidden) {
              failed++;
            } else {
              succeeded++;
            }
          } catch (err) {
            failed++;
            const msg = err instanceof Error ? err.message : String(err);
            const restrictedInfo = isAccountRestrictionErrorMessage(msg);
            if (restrictedInfo.restricted) {
              const friendly = isZh
                ? restrictedInfo.zhLabel || msg
                : restrictedInfo.enLabel || msg;
              this.accountStore.updateQuotaSnapshot(cur.id, {
                isForbidden: true,
                forbiddenReason: friendly,
                quotaError: friendly
              });
            } else {
              this.accountStore.updateQuotaSnapshot(cur.id, {
                quotaError: msg
              });
            }
          } finally {
            this.refreshingAccountIds.delete(cur.id);
            completed++;
            this.quotaRefreshProgress = { completed, total: accounts.length };
            this.pushQuotaRefreshUiPatch();
          }
          if (delayBetweenAccountsMs > 0 && idx < accounts.length) {
            await new Promise((r) => setTimeout(r, delayBetweenAccountsMs));
          }
        }
      };

      try {
        await Promise.all(Array.from({ length: Math.min(concurrency, accounts.length) }, worker));
      } finally {
        this.lastQuotaRefreshAt = Date.now();
        this.refreshingAllQuotas = false;
        this.quotaRefreshProgress = null;
        this.refreshingAccountIds.clear();
        this.refreshAllPromise = null;
      }

      if (trigger === "manual") {
        const skipSuffix =
          skippedRestricted.length > 0
            ? isZh
              ? `（已自动跳过 ${skippedRestricted.length} 个受限账号）`
              : ` (skipped ${skippedRestricted.length} restricted)`
            : "";
        if (failed === 0) {
          this.setBanner(
            "success",
            isZh
              ? `✓ 已刷新 ${succeeded}/${accounts.length} 个可用账号最新额度${skipSuffix}`
              : `✓ Refreshed ${succeeded}/${accounts.length} active account quotas${skipSuffix}`,
            { skipRefresh: true }
          );
        } else {
          this.setBanner(
            "info",
            isZh
              ? `已刷新 ${accounts.length} 个账号（成功 ${succeeded}，异常 ${failed}）${skipSuffix}`
              : `Refreshed ${accounts.length} accounts (${succeeded} ok, ${failed} error)${skipSuffix}`,
            { skipRefresh: true }
          );
        }
      }

      this.pushQuotaRefreshUiPatch();
      await this.refreshAllViews();

      const cfg = this.getConfigValues();
      const isoStatus = await this.agyIsolation.getStatus().catch(() => null);
      if (isoStatus?.isIde290) {
        if (isoStatus.configEnabled) {
          const autoRes = await this.hotSwitchService.maybeAutoSwitchOnLowQuota({
            enabled: cfg.autoSwitchEnabled,
            thresholdPercent: cfg.autoSwitchThresholdPercent,
            group: cfg.autoSwitchQuotaGroup,
            isZh: this.isZh(),
            performSwitch: async (accountId) => {
              const preIso = await this.agyIsolation.getStatus().catch(() => null);
              const res = await this.agyIsolation.switchAccountIsolated(accountId);
              const ok = res.method === "in-place-sync" || res.method === "hub-restart";
              if (res.method === "auth-restricted") {
                const reasonText = this.isZh()
                  ? "需完成 Google 账号安全验证 (Verify your account)"
                  : (res.authFailureMessage || "Google account verification required");
                this.accountStore.updateQuotaSnapshot(accountId, {
                  isForbidden: true,
                  forbiddenReason: reasonText,
                  quotaError: reasonText
                });
                return { switched: false, email: res.email };
              }
              if (ok) {
                const uiRefresh = this.composerBridge.isConnected()
                  ? await this.composerBridge.refreshJetskiModels(res.email).catch(() => ({
                      refreshed: false as const,
                      loginGateVisible: false,
                      modelCount: 0
                    }))
                  : { refreshed: false as const, loginGateVisible: false, modelCount: 0 };
                if (
                  preIso?.authMissing ||
                  preIso?.authRestricted ||
                  uiRefresh.loginGateVisible ||
                  res.method === "hub-restart"
                ) {
                  await this.reconnectIdeChatPanel(res.email).catch(() => undefined);
                }
              }
              return { switched: ok, email: res.email };
            }
          });
          if (autoRes?.switched) {
            await this.refreshAllViews();
          }
        }
      } else {
        const autoRes = await this.hotSwitchService.maybeAutoSwitchOnLowQuota({
          enabled: cfg.autoSwitchEnabled,
          thresholdPercent: cfg.autoSwitchThresholdPercent,
          group: cfg.autoSwitchQuotaGroup,
          isZh: this.isZh()
        });
        if (autoRes?.switched) {
          await this.refreshAllViews();
        }
      }

      this.scheduleBackgroundRefresh();
    })();

    this.refreshAllPromise = run;
    return run;
  }

  private scheduleBackgroundRefresh(): void {
    if (this.bgRefreshTimer) clearTimeout(this.bgRefreshTimer);
    const cfg = this.getConfigValues();
    if (!cfg.backgroundRefreshEnabled) return;

    const delayMs = computeNextQuotaRefreshDelayMs({
      intervalMinutes: cfg.backgroundRefreshIntervalMinutes,
      lastRefreshAtMs: this.lastQuotaRefreshAt,
      nowMs: Date.now(),
      focused: vscode.window.state.focused
    });

    this.bgRefreshTimer = setTimeout(async () => {
      try {
        await this.refreshAllQuotas({ trigger: "background" });
      } finally {
        this.scheduleBackgroundRefresh();
      }
    }, delayMs);
  }

  private computeNewestIdeDbStamp(): string {
    try {
      const dir = this.paths.ideConversationsDir;
      if (!fs.existsSync(dir)) return "";
      let newestName = "";
      let maxMtime = 0;
      let maxSize = 0;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.endsWith(".db")) continue;
        const dbPath = path.join(dir, ent.name);
        try {
          const st = fs.statSync(dbPath);
          let walMtime = 0;
          let walSize = 0;
          try {
            const wst = fs.statSync(`${dbPath}-wal`);
            walMtime = wst.mtimeMs;
            walSize = wst.size;
          } catch {
            // WAL absent
          }
          const topMtime = Math.max(st.mtimeMs, walMtime);
          if (topMtime >= maxMtime) {
            maxMtime = topMtime;
            maxSize = st.size + walSize;
            newestName = ent.name;
          }
        } catch {
          // ignore locked/transient file
        }
      }
      return newestName ? `${newestName}:${Math.round(maxMtime)}:${maxSize}` : "";
    } catch {
      return "";
    }
  }

  private startTelemetryStampPoller(): void {
    this.lastIdeDbStamp = this.computeNewestIdeDbStamp();
    this.telemetryPollTimer = setInterval(() => {
      if (!vscode.window.state.focused) return;
      if (!fs.existsSync(this.paths.ideAgyTokenFilePath)) {
        void this.maybeHealIsolatedToken("poll").then((r) => {
          if (r.healed) void this.refreshAllViews();
        });
      }
      const nextStamp = this.computeNewestIdeDbStamp();
      if (nextStamp && nextStamp !== this.lastIdeDbStamp) {
        this.lastIdeDbStamp = nextStamp;
        void this.refreshAllViews();
        void this.maybeRefreshCurrentAccountAfterTurn();
      }
    }, 5_000);
  }

  private async maybeHealIsolatedToken(
    reason: "startup" | "watcher" | "poll" | "focus"
  ): Promise<{ healed: boolean; email?: string }> {
    if (reason === "poll" || reason === "focus") {
      try {
        const st = fs.statSync(this.paths.ideAgyTokenFilePath);
        if (st.size > 20) return { healed: false };
      } catch {
        // Missing token file; continue to heal check
      }
    }
    const res = await this.agyIsolation.healIsolatedTokenIfMissing({
      reason,
      triggerAuthSync: true
    });
    if (res.healed) {
      if (this.composerBridge.isConnected() && res.email) {
        const uiRefresh = await this.composerBridge
          .refreshJetskiModels(res.email)
          .catch(() => ({ refreshed: false as const, loginGateVisible: false, modelCount: 0 }));
        if (uiRefresh.loginGateVisible) {
          void this.reconnectIdeChatPanel(res.email).catch(() => undefined);
        }
      }
      if (reason !== "startup") {
        const isZh = this.isZh();
        this.setBanner(
          "info",
          isZh
            ? `检测到 IDE 隔离凭证被外部清理（如 Antigravity 2.0 切号），已自动恢复 ${res.email || "当前账号"}`
            : `Isolated IDE token was removed externally; auto-restored ${res.email || "active account"}`,
          { skipRefresh: true }
        );
      }
      return { healed: true, email: res.email };
    }
    return { healed: false };
  }

  private scheduleStartupAuthRecheck(healedEmail?: string): void {
    if (this.startupAuthRecheckTimer) clearTimeout(this.startupAuthRecheckTimer);
    this.startupAuthRecheckTimer = setTimeout(() => {
      void (async () => {
        const st = await this.agyIsolation.getStatus().catch(() => null);
        if (!st?.isIde290 || !st.configEnabled) return;
        if (!st.tokenFilePresent) {
          const retry = await this.maybeHealIsolatedToken("startup");
          if (retry.healed) {
            await this.refreshAllViews();
          }
          return;
        }
        if (st.authMissing) {
          const activeAcc = this.accountStore.getAccounts().find((a) => a.isCurrent);
          const expectedEmail = healedEmail || activeAcc?.email;
          if (expectedEmail) {
            const syncRes = await this.agyIsolation
              .triggerInPlaceAuthSync(expectedEmail)
              .catch(() => ({ synced: false }));
            if (syncRes.synced && this.composerBridge.isConnected()) {
              const uiRefresh = await this.composerBridge
                .refreshJetskiModels(expectedEmail)
                .catch(() => ({ refreshed: false as const, loginGateVisible: false, modelCount: 0 }));
              if (uiRefresh.loginGateVisible) {
                await this.reconnectIdeChatPanel(expectedEmail).catch(() => undefined);
              }
            }
          }
          await this.refreshAllViews();
        }
      })().catch(() => undefined);
    }, 5_500);
  }

  private scheduleDashboardCacheWarmup(): void {
    if (this.dashboardWarmupTimer) clearTimeout(this.dashboardWarmupTimer);
    this.dashboardWarmupTimer = setTimeout(() => {
      void (async () => {
        const rawAccounts = this.accountStore.getAccounts();
        const cycle = resolveCycleWindowForAccounts(rawAccounts);
        const range: DashboardTimeRange =
          this.inlineDashboardRange ??
          (cycle.cycleStartMs && cycle.cycleResetAtMs ? "cycle" : "7d");
        const currency = this.inlineDashboardCurrency ?? this.getConfigValues().currency;
        await this.dashboardService.buildSummaryProgressive(
          {
            range,
            includeHub: false,
            currency,
            cycleStartMs: cycle.cycleStartMs,
            cycleResetAtMs: cycle.cycleResetAtMs,
            accounts: toDashboardAccountsSummary(rawAccounts),
            batchSize: 2
          },
          () => undefined
        );
      })().catch(() => undefined);
    }, 2_500);
  }

  private startInlineDashboardProgressive(
    post: (data: unknown) => void,
    opts?: { range?: DashboardTimeRange; currency?: string }
  ): void {
    if (opts?.range) this.inlineDashboardRange = opts.range;
    if (opts?.currency) this.inlineDashboardCurrency = opts.currency;

    const token = ++this.inlineDashLoadToken;
    const rawAccounts = this.accountStore.getAccounts();
    const accountsSummary = toDashboardAccountsSummary(rawAccounts);
    const cycle = resolveCycleWindowForAccounts(rawAccounts);
    const range: DashboardTimeRange =
      this.inlineDashboardRange ??
      (cycle.cycleStartMs && cycle.cycleResetAtMs ? "cycle" : "7d");
    const currency = this.inlineDashboardCurrency ?? this.getConfigValues().currency;

    // 1. Instant cached snapshot (or cold-start skeleton loading frame) in <5ms
    const cached = this.dashboardService.getCachedSummary({
      range,
      includeHub: false,
      currency,
      accounts: accountsSummary
    });
    if (cached) {
      post({
        type: "dashboard-summary",
        summary: cached,
        progress: { scanned: 0, total: 0, done: false, fromCache: true }
      });
    } else {
      post({
        type: "dashboard-loading",
        progress: { scanned: 0, total: 0, done: false }
      });
    }

    // 2. Non-blocking progressive scan strictly for IDE-only sessions (includeHub: false)
    void (async () => {
      void this.dashboardService.refreshFxRatesIfStale();
      const titleMap = await Promise.race([
        this.sessionService.refreshTitlesFromLs().catch(() => new Map<string, string>()),
        new Promise<Map<string, string>>((r) => setTimeout(() => r(new Map()), 600))
      ]);
      if (token !== this.inlineDashLoadToken) return;

      await this.dashboardService.buildSummaryProgressive(
        {
          range,
          includeHub: false,
          currency,
          titleMap,
          cycleStartMs: cycle.cycleStartMs,
          cycleResetAtMs: cycle.cycleResetAtMs,
          accounts: accountsSummary,
          isCancelled: () => token !== this.inlineDashLoadToken
        },
        (partial, progress) => {
          if (token !== this.inlineDashLoadToken) return;
          post({
            type: "dashboard-summary",
            summary: partial,
            progress
          });
        }
      );
    })().catch(() => undefined);
  }

  private startConversationWatcher(): void {
    try {
      if (!fs.existsSync(this.paths.ideConversationsDir)) return;
      this.dbWatcher = fs.watch(this.paths.ideConversationsDir, () => {
        if (this.dbWatchDebounce) clearTimeout(this.dbWatchDebounce);
        this.dbWatchDebounce = setTimeout(() => {
          void this.refreshAllViews();
        }, 1_500);
      });
    } catch {
      // Optional file watcher
    }
  }

  private startIsolationTokenWatcher(): void {
    try {
      this.tokenWatcher?.close();
      this.tokenWatcher = undefined;
      const tokenDir = path.dirname(this.paths.ideAgyTokenFilePath);
      const tokenFile = path.basename(this.paths.ideAgyTokenFilePath);
      if (!fs.existsSync(tokenDir)) return;
      this.tokenWatcher = fs.watch(tokenDir, (_eventType, filename) => {
        if (filename && filename !== tokenFile) {
          return;
        }
        if (this.tokenWatchDebounce) clearTimeout(this.tokenWatchDebounce);
        const missing = !fs.existsSync(this.paths.ideAgyTokenFilePath);
        this.tokenWatchDebounce = setTimeout(async () => {
          if (!fs.existsSync(this.paths.ideAgyTokenFilePath)) {
            await this.maybeHealIsolatedToken("watcher");
          } else {
            await this.syncActiveAccountFromIsolation();
          }
          await this.refreshAllViews();
        }, missing ? 500 : 1_500);
      });
    } catch {
      // Optional file watcher
    }
  }

  private async handleAddAccountFlow(): Promise<void> {
    const isZh = this.isZh();
    const pick = await vscode.window.showQuickPick(
      [
        {
          label: isZh ? "$(globe) Google OAuth 浏览器登录添加" : "$(globe) Sign in with Google OAuth",
          method: "oauth" as const
        },
        {
          label: isZh ? "$(key) 粘贴 Refresh Token (1//...)" : "$(key) Paste Refresh Token",
          method: "token" as const
        },
        {
          label: isZh ? "$(account) 捕获当前 IDE 登录账号" : "$(account) Capture Current IDE Session",
          method: "capture" as const
        },
        {
          label: isZh ? "$(cloud-download) 从桌面端只读批量导入" : "$(cloud-download) Import from Desktop (Read-Only)",
          method: "desktop" as const
        }
      ],
      { placeHolder: isZh ? "选择添加账号方式（仅保存在 IDE 独立存储）" : "Choose how to add account" }
    );
    if (!pick) return;

    try {
      if (pick.method === "oauth") {
        const res = await authorizeWithGoogleLoopback(isZh);
        const { account } = await this.accountStore.upsertAccount({
          email: res.email,
          name: res.name,
          accessToken: res.accessToken,
          refreshToken: res.refreshToken,
          expiryTimestamp: res.expiryTimestamp,
          source: "oauth"
        });
        await this.refreshSingleAccountQuota(account.id);
        this.setBanner("success", isZh ? `已添加账号 ${account.email}` : `Added ${account.email}`);
      } else if (pick.method === "token") {
        const rt = await vscode.window.showInputBox({
          prompt: isZh ? "输入 Google OAuth Refresh Token (1//...)" : "Enter Google OAuth Refresh Token",
          password: true,
          ignoreFocusOut: true
        });
        if (!rt?.trim()) return;
        const tok = await refreshGoogleAccessToken(rt.trim());
        const profile = await fetchGoogleUserProfile(tok.accessToken);
        const { account } = await this.accountStore.upsertAccount({
          email: profile.email,
          name: profile.name,
          accessToken: tok.accessToken,
          refreshToken: tok.refreshToken,
          expiryTimestamp: tok.expiryTimestamp,
          source: "refreshToken"
        });
        await this.refreshSingleAccountQuota(account.id);
        this.setBanner("success", isZh ? `已添加账号 ${account.email}` : `Added ${account.email}`);
      } else if (pick.method === "capture") {
        const acc = await this.accountStore.importCurrentIdeSession(this.ussBridge, fetchGoogleUserProfile);
        if (!acc) {
          throw new Error(isZh ? "当前 IDE 未检测到已登录账号" : "No active IDE OAuth session detected");
        }
        await this.refreshSingleAccountQuota(acc.id);
        this.setBanner("success", isZh ? `已捕获当前账号 ${acc.email}` : `Captured ${acc.email}`);
      } else {
        await this.handleImportDesktop();
      }
      await this.refreshAllViews();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setBanner("error", msg);
      void vscode.window.showErrorMessage(msg);
    }
  }

  private async handleImportDesktop(): Promise<void> {
    const isZh = this.isZh();
    const res = await this.accountStore.importFromDesktopReadOnly();
    this.setBanner(
      "info",
      isZh
        ? `已从桌面端只读导入：新增 ${res.imported} 个，更新 ${res.updated} 个（桌面端零修改）`
        : `Read-only import done: ${res.imported} added, ${res.updated} updated`
    );
    await this.refreshAllViews();
    void this.refreshAllQuotas({ trigger: "post-import" });
  }

  private async handleEnableIdeIsolation(): Promise<void> {
    const isZh = this.isZh();
    try {
      const res = await this.agyIsolation.enableIsolation();
      this.startIsolationTokenWatcher();
      await this.refreshAllViews();
      if (res.needsReload) {
        const reloadBtn = isZh ? "立即重载窗口 (生效隔离)" : "Reload Window";
        const msg = isZh
          ? `已开启 IDE 2.9.0 独立账号隔离（目录 antigravity-ide${res.syncedEmail ? `，已同步 ${res.syncedEmail}` : ""}）。需要重载一次 IDE 窗口使进程参数与隔离环境变量生效。`
          : `Enabled IDE 2.9.0 isolation (app_data_dir=antigravity-ide). Reload IDE window to apply.`;
        this.setBanner("info", msg);
        const choice = await vscode.window.showInformationMessage(msg, reloadBtn);
        if (choice === reloadBtn) {
          await vscode.commands.executeCommand("workbench.action.reloadWindow");
        }
      } else {
        const msg = isZh
          ? "IDE 2.9.0 独立账号隔离已激活，与 Antigravity 2.0 完全隔离。"
          : "IDE 2.9.0 isolation is active.";
        this.setBanner("success", msg);
        void vscode.window.showInformationMessage(msg);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setBanner("error", msg);
      void vscode.window.showErrorMessage(msg);
    }
  }

  private async handleDisableIdeIsolation(opts?: { confirm?: boolean }): Promise<void> {
    const isZh = this.isZh();
    try {
      if (opts?.confirm) {
        const confirmBtn = isZh ? "确认关闭隔离" : "Disable Isolation";
        const promptMsg = isZh
          ? "确定关闭 IDE 2.9.0 独立账号隔离吗？\n关闭并重载窗口后，IDE 将恢复与 Antigravity 2.0 共用系统登录凭据（切号会互相影响）。"
          : "Disable IDE 2.9.0 account isolation?\nAfter reloading, IDE will share system OAuth credentials with Antigravity 2.0 again.";
        const picked = await vscode.window.showWarningMessage(
          promptMsg,
          { modal: true },
          confirmBtn
        );
        if (picked !== confirmBtn) {
          await this.refreshAllViews();
          return;
        }
      }

      const res = await this.agyIsolation.disableIsolation();
      await this.refreshAllViews();
      if (res.needsReload) {
        const reloadBtn = isZh ? "立即重载窗口" : "Reload Window";
        const msg = isZh
          ? "已关闭 IDE 2.9.0 独立账号隔离配置。请重载一次 IDE 窗口以恢复共享模式。"
          : "Disabled IDE 2.9.0 isolation. Reload IDE window to take effect.";
        this.setBanner("info", msg);
        const choice = await vscode.window.showInformationMessage(msg, reloadBtn);
        if (choice === reloadBtn) {
          await vscode.commands.executeCommand("workbench.action.reloadWindow");
        }
      } else {
        const msg = isZh ? "已关闭 IDE 2.9.0 独立账号隔离。" : "IDE 2.9.0 isolation disabled.";
        this.setBanner("info", msg);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setBanner("error", msg);
      void vscode.window.showErrorMessage(msg);
    }
  }

  private async handleClickIsolationPill(): Promise<void> {
    const isZh = this.isZh();
    const iso = await this.agyIsolation.getStatus().catch(() => null);
    if (!iso?.isIde290) {
      return;
    }

    if (iso.mode === "isolated-active") {
      if (iso.authRestricted) {
        const verifyBtn = isZh ? "打开 Google 验证" : "Verify Account";
        const switchBtn = isZh ? "切换可用账号" : "Switch Account";
        const disableBtn = isZh ? "关闭隔离" : "Disable Isolation";
        const buttons = [
          ...(iso.verificationUrl ? [verifyBtn] : []),
          switchBtn,
          disableBtn
        ];
        const choice = await vscode.window.showWarningMessage(
          isZh
            ? "隔离模式已开启，但当前账号触发了 Google 安全验证（VALIDATION_REQUIRED），无法直接登录 IDE。请完成验证或切换到其他正常账号。"
            : "Isolation is active, but the current account requires Google verification (VALIDATION_REQUIRED). Verify it or switch to another account.",
          { modal: true },
          ...buttons
        );
        if (choice === verifyBtn && iso.verificationUrl && /^https:\/\//i.test(iso.verificationUrl)) {
          await vscode.env.openExternal(vscode.Uri.parse(iso.verificationUrl));
        } else if (choice === switchBtn) {
          await this.handleHotSwitch(undefined, { forceReconnectPanel: true });
        } else if (choice === disableBtn) {
          await this.handleDisableIdeIsolation({ confirm: true });
        }
        return;
      }
      if (iso.authMissing) {
        const restoreBtn = isZh ? "立即恢复登录" : "Restore Auth";
        const disableBtn = isZh ? "关闭隔离" : "Disable Isolation";
        const choice = await vscode.window.showWarningMessage(
          isZh
            ? "隔离模式已开启，但 IDE 后端当前凭证缺失（可能被 Antigravity 2.0 切号清理）。是否立即重新同步登录？"
            : "Isolation is active, but the IDE backend token is missing (possibly cleaned by Antigravity 2.0). Restore authentication now?",
          { modal: true },
          restoreBtn,
          disableBtn
        );
        if (choice === restoreBtn) {
          await this.handleResyncIsolatedAuth();
        } else if (choice === disableBtn) {
          await this.handleDisableIdeIsolation({ confirm: true });
        }
        return;
      }
      await this.handleDisableIdeIsolation({ confirm: true });
      return;
    }

    if (iso.mode === "isolated-pending-reload") {
      const reloadBtn = isZh ? "立即重载窗口" : "Reload Window";
      const disableBtn = isZh ? "关闭隔离" : "Disable Isolation";
      const choice = await vscode.window.showInformationMessage(
        isZh
          ? "独立账号隔离配置已开启，重载一次 IDE 窗口即可生效。"
          : "IDE 2.9.0 isolation is enabled. Reload window to apply.",
        { modal: true },
        reloadBtn,
        disableBtn
      );
      if (choice === reloadBtn) {
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
      } else if (choice === disableBtn) {
        await this.handleDisableIdeIsolation({ confirm: false });
      }
      return;
    }

    if (iso.needsReload) {
      const reloadBtn = isZh ? "立即重载窗口" : "Reload Window";
      const enableBtn = isZh ? "重新开启隔离" : "Re-enable Isolation";
      const choice = await vscode.window.showInformationMessage(
        isZh
          ? "已关闭独立账号隔离配置，重载一次 IDE 窗口即可恢复与 Antigravity 2.0 共享模式。"
          : "Isolation is disabled. Reload window to return to shared mode.",
        { modal: true },
        reloadBtn,
        enableBtn
      );
      if (choice === reloadBtn) {
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
      } else if (choice === enableBtn) {
        await this.handleEnableIdeIsolation();
      }
      return;
    }

    await this.handleEnableIdeIsolation();
  }

  private async reconnectIdeChatPanel(expectedEmail?: string): Promise<{ modelCount: number }> {
    try {
      this.output.appendLine(
        `[ui-sync] Triggering antigravity.reconnect to exit sign-in gate (${expectedEmail || "active"})`
      );
      await vscode.commands.executeCommand("antigravity.reconnect");
    } catch (err) {
      this.output.appendLine(
        `[ui-sync] antigravity.reconnect failed: ${err instanceof Error ? err.message : String(err)}`
      );
      return { modelCount: 0 };
    }
    await new Promise((r) => setTimeout(r, 950));
    if (this.composerBridge.isConnected()) {
      const retry = await this.composerBridge
        .refreshJetskiModels(expectedEmail)
        .catch(() => ({ refreshed: false as const, modelCount: 0 }));
      return { modelCount: retry.modelCount ?? 0 };
    }
    return { modelCount: 0 };
  }

  private async handleResyncIsolatedAuth(): Promise<void> {
    const isZh = this.isZh();
    const accounts = this.accountStore.getAccounts();
    if (accounts.length === 0) {
      const msg = isZh
        ? "暂无已保存账号，请先点击「+」添加或「导入」账号。"
        : "No saved accounts yet. Click '+' or 'Import' first.";
      this.setBanner("info", msg);
      return;
    }

    const iso = await this.agyIsolation.getStatus().catch(() => null);
    const curId = this.accountStore.getCurrentAccountId();
    const curAcc = curId ? this.accountStore.getAccountById(curId) : undefined;
    if (iso?.authRestricted || curAcc?.isForbidden) {
      const healthy = accounts.filter(
        (a) => !a.isDisabled && !a.isForbidden && a.id !== curId
      );
      if (healthy.length === 1) {
        await this.handleHotSwitch(healthy[0].id, { forceReconnectPanel: true });
        return;
      }
      if (healthy.length > 1) {
        await this.handleHotSwitch(undefined, { forceReconnectPanel: true });
        return;
      }
    }

    const targetId =
      curId ??
      accounts.find((a) => !a.isDisabled && !a.isForbidden)?.id ??
      accounts.find((a) => !a.isDisabled)?.id ??
      accounts[0]?.id;
    if (!targetId) {
      return;
    }
    await this.handleHotSwitch(targetId, { forceReconnectPanel: true });
  }

  private async switchToAccountSilentForWarmup(accountId: string): Promise<{
    switched: boolean;
    email: string;
    error?: string;
  }> {
    const acc = this.accountStore.getAccountById(accountId);
    if (!acc) {
      throw new Error("warmup_account_not_found");
    }
    const isZh = this.isZh();
    const isoStatus = await this.agyIsolation.getStatus().catch(() => null);
    if (isoStatus?.isIde290) {
      if (!isoStatus.configEnabled) {
        throw new Error(
          isZh
            ? "请先开启 IDE 2.9.0 独立账号隔离后再执行批量唤醒，以免影响 Antigravity 2.0 桌面端。"
            : "Enable IDE 2.9.0 account isolation before batch warmup."
        );
      }
      if (isoStatus.mode !== "isolated-active") {
        throw new Error(
          isZh
            ? "独立隔离配置尚未生效，请先重载一次 IDE 窗口后再执行批量唤醒。"
            : "Reload IDE window once to activate isolation before batch warmup."
        );
      }
      if (
        this.accountStore.getCurrentAccountId() === accountId &&
        !isoStatus.authMissing &&
        !isoStatus.authRestricted
      ) {
        const cliAuth = await this.agyIsolation.readActiveCliLogAuth().catch(() => ({ email: null }));
        if (cliAuth.email && cliAuth.email.trim().toLowerCase() === acc.email.trim().toLowerCase()) {
          return { switched: true, email: acc.email };
        }
      }
      const res = await this.agyIsolation.switchAccountIsolated(accountId);
      if (res.method === "auth-restricted") {
        const reasonText = isZh
          ? "需完成 Google 账号安全验证 (Verify your account)"
          : (res.authFailureMessage || "Google account verification required");
        this.accountStore.updateQuotaSnapshot(accountId, {
          isForbidden: true,
          forbiddenReason: reasonText,
          quotaError: reasonText
        });
        return {
          switched: false,
          email: res.email,
          error: reasonText
        };
      }
      return {
        switched: res.method === "in-place-sync" || res.method === "hub-restart",
        email: res.email,
        error: res.reason
      };
    }

    if (this.accountStore.getCurrentAccountId() === accountId) {
      return { switched: true, email: acc.email };
    }
    const res = await this.hotSwitchService.hotSwitchAccount(accountId);
    return { switched: res.switched, email: res.email, error: res.error };
  }

  private async handlePromptBatchWarmup(mode: WarmupBucketMode = "gc"): Promise<void> {
    const isZh = this.isZh();
    if (this.warmupProgress?.running) {
      this.setBanner(
        "info",
        isZh ? "批量唤醒正在进行中，请等待完成或点击停止。" : "Batch warmup is already running."
      );
      return;
    }

    const candidates = this.accountStore
      .getAccounts()
      .filter((a) => !a.isDisabled && !isAccountRestrictedRecord(a));
    if (candidates.length === 0) {
      this.setBanner(
        "info",
        isZh ? "暂无可用于唤醒的启用账号。" : "No enabled accounts available to warm up."
      );
      return;
    }

    const cooldownSec = this.getConfigValues().warmupCooldownSeconds;
    const nowMs = Date.now();
    const picked = await vscode.window.showQuickPick(
      candidates.map((acc) => {
        const st = getAccountWarmupStatus(acc, nowMs);
        const labelPrefix = acc.isCurrent ? (isZh ? "[当前] " : "[Active] ") : "";
        const customPart = acc.customLabel ? `${acc.customLabel} · ` : "";
        const gText = st.geminiStarted
          ? isZh
            ? "G 已计时"
            : "G ticking"
          : isZh
            ? "G 待唤醒"
            : "G idle";
        const cText = !st.claudeSupported
          ? isZh
            ? "C 无权限"
            : "C N/A"
          : st.claudeStarted
            ? isZh
              ? "C 已计时"
              : "C ticking"
            : isZh
              ? "C 待唤醒"
              : "C idle";
        return {
          label: `${labelPrefix}${customPart}${acc.email}`,
          description: acc.tier || "",
          detail: `${gText} | ${cText}`,
          picked: st.needsAny,
          accountId: acc.id
        };
      }),
      {
        canPickMany: true,
        ignoreFocusOut: true,
        title: isZh
          ? "批量唤醒配额计时（G + C · 反重力客户端原生通道）"
          : "Batch Quota Timer Warmup (G + C · Native Client)",
        placeHolder: isZh
          ? `已默认勾选满额未计时的账号；将逐个原位切号发一句短对话并自动清理临时会话，最后切回原账号${cooldownSec > 0 ? `（账号间冷却 ${cooldownSec}s）` : ""}`
          : `Pre-selected idle 100% accounts; warms up via native IDE client and restores active account${cooldownSec > 0 ? ` (${cooldownSec}s cooldown between accounts)` : ""}`
      }
    );

    if (!picked || picked.length === 0) {
      return;
    }
    await this.runBatchAccountWarmup(
      picked.map((p) => p.accountId),
      mode
    );
  }

  private async runBatchAccountWarmup(
    accountIds: string[],
    mode: WarmupBucketMode = "gc"
  ): Promise<void> {
    const isZh = this.isZh();
    if (this.warmupProgress?.running) {
      return;
    }
    if (this.switchingAccountId) {
      this.setBanner(
        "info",
        isZh ? "正在切换账号中，请稍候再发起批量唤醒。" : "Account switch in progress; please wait."
      );
      return;
    }

    const idSet = new Set(accountIds);
    const targets = this.accountStore
      .getAccounts()
      .filter((a) => idSet.has(a.id) && !a.isDisabled && !isAccountRestrictedRecord(a));
    if (targets.length === 0) {
      this.setBanner(
        "info",
        isZh ? "未选中有效的可用账号。" : "No valid enabled accounts selected."
      );
      return;
    }

    if (this.activeCascadeIds.length > 0) {
      const continueBtn = isZh ? "继续唤醒" : "Continue";
      const pick = await vscode.window.showWarningMessage(
        isZh
          ? "检测到当前 IDE 有正在生成的对话任务，批量切号唤醒可能中断当前回复。确定继续吗？"
          : "An active conversation appears to be running in IDE. Switching accounts for batch warmup may interrupt it. Continue?",
        { modal: true },
        continueBtn
      );
      if (pick !== continueBtn) {
        return;
      }
    }

    const lsEp = await this.lsClient.getPreferredEndpoint(true).catch(() => null);
    if (!lsEp) {
      const msg = isZh
        ? "未检测到运行中的 Antigravity IDE 后台服务，无法通过客户端原生通道发送对话。"
        : "Antigravity IDE Language Server is offline; cannot send native warmup turns.";
      this.setBanner("error", msg);
      void vscode.window.showErrorMessage(msg);
      return;
    }

    const originAccountId = this.accountStore.getCurrentAccountId();
    const workspaceUris = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.toString());

    this.warmupCancelRequested = false;
    this.warmupProgress = {
      running: true,
      completed: 0,
      total: targets.length,
      stepLabel: isZh
        ? `准备唤醒 ${targets.length} 个账号（G+C 原生通道）…`
        : `Preparing batch warmup for ${targets.length} accounts...`,
      succeeded: 0,
      skipped: 0,
      failed: 0
    };
    this.pushQuotaRefreshUiPatch();

    let completed = 0;
    let succeeded = 0;
    let skipped = 0;
    let failed = 0;
    const errors: string[] = [];

    const updateProgress = (patch: Partial<BatchWarmupProgress>) => {
      if (!this.warmupProgress) return;
      this.warmupProgress = {
        ...this.warmupProgress,
        ...patch,
        completed,
        succeeded,
        skipped,
        failed
      };
      this.pushQuotaRefreshUiPatch();
    };

    const cooldownSec = this.getConfigValues().warmupCooldownSeconds;
    let didTouchAnyAccount = false;

    try {
      for (let i = 0; i < targets.length; i++) {
        if (this.warmupCancelRequested) break;
        const acc = targets[i];
        const prefix = isZh
          ? `正在唤醒 (${i + 1}/${targets.length}) ${acc.email}`
          : `Warming (${i + 1}/${targets.length}) ${acc.email}`;

        const cacheFresh =
          Boolean(acc.quotaUpdatedAt) && Date.now() - (acc.quotaUpdatedAt ?? 0) < 180_000;
        const preStatus = getAccountWarmupStatus(acc, Date.now());
        if (cacheFresh && !preStatus.needsAny) {
          skipped++;
          completed++;
          updateProgress({
            currentAccountId: acc.id,
            currentEmail: acc.email,
            stepLabel: isZh ? `${prefix} · 已在计时，跳过` : `${prefix} · Already ticking, skipped`
          });
          continue;
        }

        if (didTouchAnyAccount && cooldownSec > 0) {
          const coolRes = await waitCancellableWarmupCooldown({
            cooldownSeconds: cooldownSec,
            shouldCancel: () => this.warmupCancelRequested,
            onTick: (remSec) => {
              updateProgress({
                currentAccountId: acc.id,
                currentEmail: acc.email,
                stepLabel: isZh
                  ? `冷却中 ${remSec}s 后切换 (${i + 1}/${targets.length}) ${acc.email}…`
                  : `Cooling down ${remSec}s before (${i + 1}/${targets.length}) ${acc.email}...`
              });
            }
          });
          if (coolRes.cancelled || this.warmupCancelRequested) {
            break;
          }
        }

        try {
          didTouchAnyAccount = true;
          this.switchingAccountId = acc.id;
          updateProgress({
            currentAccountId: acc.id,
            currentEmail: acc.email,
            stepLabel: isZh ? `${prefix} · 正在切换账号…` : `${prefix} · Switching account...`
          });

          const swRes = await this.switchToAccountSilentForWarmup(acc.id);
          this.switchingAccountId = null;
          if (!swRes.switched) {
            throw new Error(swRes.error || "switch_failed");
          }
          if (this.warmupCancelRequested) break;

          updateProgress({
            stepLabel: isZh
              ? `${prefix} · 检测模型并准备原生对话…`
              : `${prefix} · Checking models...`
          });

          const latestAcc = this.accountStore.getAccountById(acc.id) ?? acc;
          const warmRes = await this.sessionService.warmupCurrentAccountViaNativeCascade({
            expectedEmail: acc.email,
            storedAccount: latestAcc,
            mode,
            workspaceUris,
            shouldCancel: () => this.warmupCancelRequested,
            onSubStep: (sub) => {
              updateProgress({ stepLabel: `${prefix} · ${sub}` });
            }
          });

          if (warmRes.alreadyTicking || warmRes.triggeredBuckets.length === 0) {
            skipped++;
          } else {
            succeeded++;
          }

          updateProgress({
            stepLabel: isZh ? `${prefix} · 刷新配额倒计时…` : `${prefix} · Refreshing quota...`
          });
          await this.refreshSingleAccountQuota(acc.id).catch(() => undefined);
          await this.refreshCurrentAccountLive(acc.email).catch(() => undefined);
        } catch (err) {
          this.switchingAccountId = null;
          const msg = err instanceof Error ? err.message : String(err);
          if (msg === "warmup_cancelled" || this.warmupCancelRequested) {
            break;
          }
          const restrictedInfo = isAccountRestrictionErrorMessage(msg);
          if (restrictedInfo.restricted) {
            const friendly = isZh
              ? (restrictedInfo.zhLabel || "账号受限/已停用 (403)")
              : (restrictedInfo.enLabel || "Account restricted/disabled (403)");
            this.accountStore.updateQuotaSnapshot(acc.id, {
              isForbidden: true,
              forbiddenReason: friendly,
              quotaError: friendly
            });
            failed++;
            errors.push(`${acc.email}: ${friendly}`);
            this.output.appendLine(`[warmup] Account restricted for ${acc.email}: ${msg}`);
          } else {
            failed++;
            errors.push(`${acc.email}: ${msg}`);
            this.output.appendLine(`[warmup] Failed for ${acc.email}: ${msg}`);
          }
        } finally {
          this.switchingAccountId = null;
        }

        completed++;
        updateProgress({});
      }
    } finally {
      this.switchingAccountId = null;
      const wasCancelled = this.warmupCancelRequested;
      let restoredOk = true;
      if (
        !wasCancelled &&
        didTouchAnyAccount &&
        cooldownSec > 0 &&
        originAccountId &&
        this.accountStore.getCurrentAccountId() !== originAccountId
      ) {
        await waitCancellableWarmupCooldown({
          cooldownSeconds: Math.min(cooldownSec, 1.5),
          shouldCancel: () => false
        });
      }
      if (originAccountId && this.accountStore.getCurrentAccountId() !== originAccountId) {
        updateProgress({
          stepLabel: isZh ? "正在切回原使用账号…" : "Restoring original account..."
        });
        try {
          const swBack = await this.switchToAccountSilentForWarmup(originAccountId);
          if (swBack.switched && this.composerBridge.isConnected()) {
            const origAcc = this.accountStore.getAccountById(originAccountId);
            if (origAcc) {
              const uiRefresh = await this.composerBridge
                .refreshJetskiModels(origAcc.email)
                .catch(() => ({ refreshed: false as const, loginGateVisible: false, modelCount: 0 }));
              if (uiRefresh.loginGateVisible) {
                await this.reconnectIdeChatPanel(origAcc.email).catch(() => undefined);
              }
            }
          }
        } catch (restoreErr) {
          restoredOk = false;
          this.output.appendLine(
            `[warmup] Failed to restore original account: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`
          );
        }
      }

      this.warmupProgress = null;
      this.warmupCancelRequested = false;

      const restoreNote = !restoredOk
        ? isZh
          ? "（注意：原账号回切失败，请手动点切换）"
          : " (Warning: failed to restore original account)"
        : originAccountId
          ? isZh
            ? "（已切回原账号）"
            : " (original account restored)"
          : "";

      const summaryMsg = wasCancelled
        ? isZh
          ? `已停止批量唤醒：已完成 ${succeeded} 个，跳过 ${skipped} 个，异常 ${failed} 个${restoreNote}`
          : `Batch warmup stopped: ${succeeded} warmed, ${skipped} skipped, ${failed} failed${restoreNote}`
        : isZh
          ? `✓ 批量唤醒完成：已触发 ${succeeded} 个，已在计时跳过 ${skipped} 个，异常 ${failed} 个${restoreNote}`
          : `✓ Batch warmup done: ${succeeded} warmed, ${skipped} skipped, ${failed} failed${restoreNote}`;

      const bannerTone =
        failed > 0 && succeeded === 0 ? "error" : wasCancelled ? "info" : "success";
      this.setBanner(
        bannerTone,
        errors.length > 0 ? `${summaryMsg} · ${errors[0]}` : summaryMsg,
        { skipRefresh: true }
      );
      if (!wasCancelled) {
        this.sidebarProvider.postMessage({ type: "warmup-finished" });
      }
      this.pushQuotaRefreshUiPatch();
      await this.refreshAllViews();
      if (!wasCancelled) {
        void vscode.window.showInformationMessage(summaryMsg);
      }
    }
  }

  private async handleRetestRestrictedAccount(accountId: string): Promise<void> {
    const isZh = this.isZh();
    if (this.warmupProgress?.running) {
      this.setBanner(
        "info",
        isZh
          ? "当前已有批量唤醒或复测任务正在进行，请等待完成后再试。"
          : "A warmup or retest operation is already in progress."
      );
      return;
    }
    if (this.switchingAccountId) {
      this.setBanner(
        "info",
        isZh ? "正在切换账号中，请稍候再发起复测。" : "Account switch in progress; please wait."
      );
      return;
    }

    const acc = this.accountStore.getAccountById(accountId);
    if (!acc || acc.isDisabled) {
      return;
    }

    if (this.activeCascadeIds.length > 0) {
      const continueBtn = isZh ? "继续复测" : "Continue";
      const pick = await vscode.window.showWarningMessage(
        isZh
          ? "检测到当前 IDE 有正在生成的对话任务，切换账号复测可能中断当前回复。确定继续吗？"
          : "An active conversation appears to be running in IDE. Switching accounts to retest may interrupt it. Continue?",
        { modal: true },
        continueBtn
      );
      if (pick !== continueBtn) {
        return;
      }
    }

    const lsEp = await this.lsClient.getPreferredEndpoint(true).catch(() => null);
    if (!lsEp) {
      const msg = isZh
        ? "未检测到运行中的 Antigravity IDE 后台服务，无法通过客户端原生通道复测账号。"
        : "Antigravity IDE Language Server is offline; cannot run native client retest.";
      this.setBanner("error", msg);
      void vscode.window.showErrorMessage(msg);
      return;
    }

    const originAccountId = this.accountStore.getCurrentAccountId();
    const workspaceUris = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.toString());

    this.warmupCancelRequested = false;
    this.warmupProgress = {
      running: true,
      completed: 0,
      total: 1,
      currentAccountId: acc.id,
      currentEmail: acc.email,
      stepLabel: isZh
        ? `准备复测受限账号 ${acc.email}（原生客户端通道）…`
        : `Preparing native retest for ${acc.email}...`,
      succeeded: 0,
      skipped: 0,
      failed: 0
    };
    this.pushQuotaRefreshUiPatch();

    const updateRetestProgress = (patch: Partial<BatchWarmupProgress>) => {
      if (!this.warmupProgress) return;
      this.warmupProgress = { ...this.warmupProgress, ...patch };
      this.pushQuotaRefreshUiPatch();
    };

    let recovered = false;
    let stillRestrictedMsg = "";
    let transientErrMsg = "";
    let wasAuthBrokenDuringTest = false;

    try {
      this.switchingAccountId = acc.id;
      updateRetestProgress({
        stepLabel: isZh
          ? `正在复测 ${acc.email} · 切换并验证登录态…`
          : `Retesting ${acc.email} · Switching & checking auth...`
      });

      const swRes = await this.switchToAccountSilentForWarmup(acc.id);
      this.switchingAccountId = null;
      if (!swRes.switched) {
        wasAuthBrokenDuringTest = true;
        throw new Error(swRes.error || "switch_failed");
      }

      if (!this.warmupCancelRequested) {
        updateRetestProgress({
          stepLabel: isZh
            ? `正在复测 ${acc.email} · 发送原生测试对话…`
            : `Retesting ${acc.email} · Sending native test turn...`
        });

        let warmRes = await this.sessionService.warmupCurrentAccountViaNativeCascade({
          expectedEmail: acc.email,
          storedAccount: this.accountStore.getAccountById(acc.id) ?? acc,
          mode: "gemini",
          forceSendWhenTicking: true,
          workspaceUris,
          shouldCancel: () => this.warmupCancelRequested,
          onSubStep: (sub) => {
            updateRetestProgress({
              stepLabel: isZh ? `复测 ${acc.email} · ${sub}` : `Retesting ${acc.email} · ${sub}`
            });
          }
        });
        if (!this.warmupCancelRequested && warmRes.triggeredBuckets.length === 0) {
          warmRes = await this.sessionService.warmupCurrentAccountViaNativeCascade({
            expectedEmail: acc.email,
            storedAccount: this.accountStore.getAccountById(acc.id) ?? acc,
            mode: "gc",
            forceSendWhenTicking: true,
            workspaceUris,
            shouldCancel: () => this.warmupCancelRequested,
            onSubStep: (sub) => {
              updateRetestProgress({
                stepLabel: isZh ? `复测 ${acc.email} · ${sub}` : `Retesting ${acc.email} · ${sub}`
              });
            }
          });
        }

        if (!this.warmupCancelRequested) {
          if (warmRes.triggeredBuckets.length === 0) {
            throw new Error("no_available_model_for_retest");
          }

          updateRetestProgress({
            stepLabel: isZh
              ? `复测 ${acc.email} 已获回复 · 正在刷新配额与状态…`
              : `Test reply received for ${acc.email} · Refreshing quota...`
          });

          // Clear prior restriction only after real native Cascade reply, then verify quota API
          this.accountStore.updateQuotaSnapshot(acc.id, {
            isForbidden: false,
            forbiddenReason: "",
            quotaError: undefined
          });
          await this.refreshSingleAccountQuota(acc.id).catch(() => undefined);
          await this.refreshCurrentAccountLive(acc.email).catch(() => undefined);

          const after = this.accountStore.getAccountById(acc.id);
          if (after && isAccountRestrictedRecord(after)) {
            stillRestrictedMsg =
              after.forbiddenReason ||
              after.quotaError ||
              (isZh ? "账号仍处于受限状态" : "Account still restricted");
          } else {
            recovered = true;
          }
        }
      }
    } catch (err) {
      this.switchingAccountId = null;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== "warmup_cancelled" && !this.warmupCancelRequested) {
        const restrictedInfo = isAccountRestrictionErrorMessage(msg);
        if (restrictedInfo.restricted) {
          const friendly = isZh
            ? restrictedInfo.zhLabel || msg
            : restrictedInfo.enLabel || msg;
          this.accountStore.updateQuotaSnapshot(acc.id, {
            isForbidden: true,
            forbiddenReason: friendly,
            quotaError: friendly
          });
          stillRestrictedMsg = friendly;
          this.output.appendLine(`[retest] Account still restricted for ${acc.email}: ${msg}`);
        } else {
          transientErrMsg = msg;
          this.output.appendLine(`[retest] Retest failed for ${acc.email}: ${msg}`);
        }
      }
    } finally {
      this.switchingAccountId = null;
      const wasCancelled = this.warmupCancelRequested;
      let restoredOk = true;
      if (originAccountId && this.accountStore.getCurrentAccountId() !== originAccountId) {
        updateRetestProgress({
          stepLabel: isZh ? "正在切回原使用账号…" : "Restoring original account..."
        });
        try {
          const swBack = await this.switchToAccountSilentForWarmup(originAccountId);
          if (swBack.switched) {
            const origAcc = this.accountStore.getAccountById(originAccountId);
            if (origAcc) {
              const uiRefresh = this.composerBridge.isConnected()
                ? await this.composerBridge
                    .refreshJetskiModels(origAcc.email)
                    .catch(() => ({ refreshed: false as const, loginGateVisible: false, modelCount: 0 }))
                : { refreshed: false as const, loginGateVisible: false, modelCount: 0 };
              if (wasAuthBrokenDuringTest || uiRefresh.loginGateVisible) {
                await this.reconnectIdeChatPanel(origAcc.email).catch(() => undefined);
              }
            }
          } else {
            restoredOk = false;
          }
        } catch (restoreErr) {
          restoredOk = false;
          this.output.appendLine(
            `[retest] Failed to restore original account: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`
          );
        }
      }

      this.warmupProgress = null;
      this.warmupCancelRequested = false;

      const restoreNote = !restoredOk
        ? isZh
          ? "（注意：原账号回切失败，请手动点切换）"
          : " (Warning: failed to restore original account)"
        : originAccountId && originAccountId !== acc.id
          ? isZh
            ? "（已切回原账号）"
            : " (original account restored)"
          : "";

      if (wasCancelled) {
        this.setBanner(
          "info",
          isZh
            ? `已取消复测 ${acc.email}${restoreNote}`
            : `Cancelled retest for ${acc.email}${restoreNote}`,
          { skipRefresh: true }
        );
      } else if (recovered) {
        const msg = isZh
          ? `✓ 复测通过：${acc.email} 已恢复正常可用（已恢复唤醒勾选）${restoreNote}`
          : `✓ Retest passed: ${acc.email} has recovered and is now active${restoreNote}`;
        this.setBanner("success", msg, { skipRefresh: true });
        void vscode.window.showInformationMessage(msg);
      } else if (stillRestrictedMsg) {
        this.setBanner(
          "error",
          isZh
            ? `复测未通过：${acc.email} 仍处于受限状态（${stillRestrictedMsg}）${restoreNote}`
            : `Retest failed: ${acc.email} is still restricted (${stillRestrictedMsg})${restoreNote}`,
          { skipRefresh: true }
        );
      } else if (transientErrMsg) {
        this.setBanner(
          "error",
          isZh
            ? `复测 ${acc.email} 未完成（已保留原受限标记）：${transientErrMsg}${restoreNote}`
            : `Retest incomplete for ${acc.email} (kept prior restriction): ${transientErrMsg}${restoreNote}`,
          { skipRefresh: true }
        );
      }

      this.pushQuotaRefreshUiPatch();
      await this.refreshAllViews();
    }
  }

  private async handleHotSwitch(
    accountId?: string,
    opts?: { forceReconnectPanel?: boolean }
  ): Promise<void> {
    const isZh = this.isZh();
    let targetId = accountId;
    if (!targetId) {
      const accounts = this.accountStore.getAccounts().filter((a) => !a.isDisabled);
      const picked = await vscode.window.showQuickPick(
        accounts.map((a) => {
          const restricted = isAccountRestrictedRecord(a);
          return {
            label: `${a.isCurrent ? "$(check) " : ""}${restricted ? "$(warning) " : ""}${a.email}`,
            description: restricted
              ? isZh
                ? `${a.tier || ""} · 受限`
                : `${a.tier || ""} · Restricted`
              : a.tier || "",
            detail: a.quotaGroups
              .map((g) => `${g.displayName}: 5h ${g.fiveHourPercent ?? "-"}% / Wk ${g.weeklyPercent ?? "-"}%`)
              .join(" | "),
            accountId: a.id
          };
        }),
        { placeHolder: isZh ? "选择要切换的账号" : "Pick account to switch" }
      );
      if (!picked) return;
      targetId = picked.accountId;
    }

    const targetAccount = this.accountStore.getAccountById(targetId);
    const targetDisplay = targetAccount?.customLabel
      ? `${targetAccount.customLabel} (${targetAccount.email})`
      : targetAccount?.email || targetId;

    const isoStatus = await this.agyIsolation.getStatus().catch(() => null);
    if (isoStatus?.isIde290) {
      if (!isoStatus.configEnabled) {
        const enableAndSwitch = isZh ? "启用隔离并切换" : "Enable Isolation & Switch";
        const promptText = isZh
          ? "当前处于 IDE 2.9.0 共享模式，继续切换可能与 Antigravity 2.0 互相影响。是否启用独立账号隔离并切换？（Antigravity 2.0 不受影响）"
          : "IDE 2.9.0 is currently in shared mode. Enable isolated mode and switch without affecting Antigravity 2.0?";
        const choice = await vscode.window.showWarningMessage(
          promptText,
          { modal: true },
          enableAndSwitch
        );
        if (choice !== enableAndSwitch) {
          return;
        }
      }

      const wasAuthBroken = Boolean(
        isoStatus.authMissing || isoStatus.authRestricted || opts?.forceReconnectPanel
      );
      this.switchingAccountId = targetId;
      this.setBanner(
        "info",
        isZh ? `正在切换至 ${targetDisplay}…` : `Switching isolated IDE account to ${targetDisplay}...`
      );
      this.setComposerSwitchProgress({
        phase: "running",
        targetEmail: targetDisplay,
        stepLabel: isZh ? `正在切换至 ${targetDisplay} · 准备凭证…` : `Switching to ${targetDisplay}...`,
        percent: 15,
        updatedAt: Date.now()
      });
      await this.refreshAllViews();

      const onStage = (stage: IsolationSwitchStage) => {
        const stageMap: Record<IsolationSwitchStage, { pct: number; zh: string; en: string }> = {
          "writing-token": {
            pct: 25,
            zh: `正在切换 ${targetDisplay} · 写入隔离凭证…`,
            en: `Switching ${targetDisplay} · Writing token...`
          },
          "syncing-auth": {
            pct: 45,
            zh: `正在切换 ${targetDisplay} · 热同步认证…`,
            en: `Switching ${targetDisplay} · Syncing auth...`
          },
          "restarting-hub": {
            pct: 52,
            zh: `正在切换 ${targetDisplay} · 重启隔离后端…`,
            en: `Switching ${targetDisplay} · Restarting isolated backend...`
          },
          "syncing-models": {
            pct: 68,
            zh: `正在切换 ${targetDisplay} · 同步等级与模型列表…`,
            en: `Switching ${targetDisplay} · Syncing tier & models...`
          }
        };
        const info = stageMap[stage];
        if (!info) return;
        this.setComposerSwitchProgress({
          phase: "running",
          targetEmail: targetDisplay,
          stepLabel: isZh ? info.zh : info.en,
          percent: info.pct,
          updatedAt: Date.now()
        });
      };

      let restrictedFollowUp: {
        email: string;
        reasonText: string;
        verificationUrl?: string;
      } | null = null;

      try {
        const res = await this.agyIsolation.switchAccountIsolated(targetId, {
          onProgress: onStage
        });
        if (res.method === "auth-restricted") {
          const reasonText = isZh
            ? "需完成 Google 账号安全验证 (Verify your account)"
            : (res.authFailureMessage || "Google account verification required");
          this.accountStore.updateQuotaSnapshot(targetId, {
            isForbidden: true,
            forbiddenReason: reasonText,
            quotaError: reasonText
          });
          this.setComposerSwitchProgress(
            {
              phase: "error",
              targetEmail: targetDisplay,
              stepLabel: isZh ? `账号受限：${reasonText}` : `Account restricted: ${reasonText}`,
              percent: 100,
              updatedAt: Date.now()
            },
            3_500
          );
          const warnBanner = isZh
            ? `切换未生效：${res.email} 触发 Google 安全验证（VALIDATION_REQUIRED），无法登录 IDE，请完成验证或切换其他账号`
            : `${res.email} requires Google verification (VALIDATION_REQUIRED) and cannot sign into IDE.`;
          this.setBanner("error", warnBanner);
          restrictedFollowUp = {
            email: res.email,
            reasonText,
            verificationUrl: res.verificationUrl
          };
        } else if (res.method === "in-place-sync" || res.method === "hub-restart") {
          if (
            targetAccount &&
            isAccountRestrictedRecord(targetAccount) &&
            !isTosDisabledReasonText(targetAccount.forbiddenReason || targetAccount.quotaError)
          ) {
            this.accountStore.updateQuotaSnapshot(targetId, {
              isForbidden: false,
              forbiddenReason: "",
              quotaError: undefined
            });
          }
          this.setComposerSwitchProgress({
            phase: "running",
            targetEmail: targetDisplay,
            stepLabel: isZh
              ? `正在切换 ${targetDisplay} · 刷新对话模型菜单…`
              : `Switching ${targetDisplay} · Refreshing model selector...`,
            percent: 88,
            updatedAt: Date.now()
          });
          const uiRefresh = this.composerBridge.isConnected()
            ? await this.composerBridge
                .refreshJetskiModels(res.email)
                .catch(() => ({ refreshed: false as const, loginGateVisible: false, modelCount: 0 }))
            : { refreshed: false as const, loginGateVisible: false, modelCount: 0 };

          let reconnModelCount = 0;
          if (wasAuthBroken || Boolean(uiRefresh.loginGateVisible) || res.method === "hub-restart") {
            const reconn = await this.reconnectIdeChatPanel(res.email);
            reconnModelCount = reconn.modelCount;
          }

          const syncedModelCount = reconnModelCount || uiRefresh.modelCount || res.modelCount || 0;
          const modelSuffix =
            syncedModelCount > 0
              ? isZh
                ? ` · ${syncedModelCount} 个模型已就绪`
                : ` · ${syncedModelCount} models ready`
              : uiRefresh.refreshed
                ? isZh
                  ? " · 模型菜单已同步"
                  : " · Models synced"
                : "";

          this.setComposerSwitchProgress(
            {
              phase: "done",
              targetEmail: targetDisplay,
              stepLabel: isZh
                ? `已切换至 ${targetDisplay}${modelSuffix}`
                : `Switched to ${targetDisplay}${modelSuffix}`,
              percent: 100,
              updatedAt: Date.now()
            },
            2_400
          );

          const successText = isZh
            ? res.method === "in-place-sync"
              ? `已无感隔离切换至 ${res.email}（原位热同步${syncedModelCount > 0 ? `，已同步 ${syncedModelCount} 个模型` : ""}，Antigravity 2.0 不受影响）`
              : `已隔离切换至 ${res.email}（重启 IDE 后端 PID ${res.newPids.join(", ") || "-"}${syncedModelCount > 0 ? `，已同步 ${syncedModelCount} 个模型` : ""}，Antigravity 2.0 不受影响）`
            : res.method === "in-place-sync"
              ? `Isolated switch to ${res.email} complete (in-place sync, Antigravity 2.0 untouched)`
              : `Isolated switch to ${res.email} complete (Antigravity 2.0 untouched)`;
          this.setBanner("success", successText);
          await this.refreshAllViews();
          void vscode.window.showInformationMessage(successText);
          void this.refreshSwitchedAccountPostSwitch(targetId, res.email);
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.setComposerSwitchProgress(
          {
            phase: "error",
            targetEmail: targetDisplay,
            stepLabel: isZh ? `切换失败：${errMsg}` : `Switch failed: ${errMsg}`,
            percent: 100,
            updatedAt: Date.now()
          },
          3_200
        );
        const errText = isZh ? `IDE 2.9.0 隔离切换失败：${errMsg}` : `Isolated switch failed: ${errMsg}`;
        this.setBanner("error", errText);
        const reloadBtn = isZh ? "重载 IDE 窗口" : "Reload IDE Window";
        const choice = await vscode.window.showErrorMessage(errText, reloadBtn);
        if (choice === reloadBtn) {
          await vscode.commands.executeCommand("workbench.action.reloadWindow");
        }
      } finally {
        this.switchingAccountId = null;
        await this.refreshAllViews();
      }

      if (restrictedFollowUp) {
        const verifyUrl = restrictedFollowUp.verificationUrl;
        const verifyBtn = isZh ? "打开 Google 验证" : "Verify Account";
        const switchOtherBtn = isZh ? "切换其他可用账号" : "Switch Another Account";
        const buttons = [
          ...(verifyUrl && /^https:\/\//i.test(verifyUrl) ? [verifyBtn] : []),
          switchOtherBtn
        ];
        const pick = await vscode.window.showWarningMessage(
          isZh
            ? `账号 ${restrictedFollowUp.email} 触发了 Google 安全验证（Verify your account），IDE 拒绝进入登录态并已停留在登录页。\n可前往完成验证，或直接切换到其他正常账号。`
            : `Account ${restrictedFollowUp.email} requires Google verification (Verify your account) and cannot sign into IDE.\nComplete verification or switch to another healthy account.`,
          ...buttons
        );
        if (pick === verifyBtn && verifyUrl && /^https:\/\//i.test(verifyUrl)) {
          await vscode.env.openExternal(vscode.Uri.parse(verifyUrl));
        } else if (pick === switchOtherBtn) {
          await this.handleHotSwitch(undefined, { forceReconnectPanel: true });
        }
      }
      return;
    }

    this.switchingAccountId = targetId;
    this.setBanner("info", isZh ? "正在执行 2.5.5 原子无感热切号…" : "Running atomic hot-switch...");
    this.setComposerSwitchProgress({
      phase: "running",
      targetEmail: targetDisplay,
      stepLabel: isZh ? `正在切换至 ${targetDisplay}…` : `Switching to ${targetDisplay}...`,
      percent: 35,
      updatedAt: Date.now()
    });
    await this.refreshAllViews();

    let result;
    try {
      result = await this.hotSwitchService.hotSwitchAccount(targetId);
    } finally {
      this.switchingAccountId = null;
    }

    if (result.switched) {
      if (this.composerBridge.isConnected()) {
        await this.composerBridge.refreshJetskiModels(result.email).catch(() => undefined);
      }
      this.setComposerSwitchProgress(
        {
          phase: "done",
          targetEmail: targetDisplay,
          stepLabel: isZh ? `已热切换至 ${result.email}` : `Hot-switched to ${result.email}`,
          percent: 100,
          updatedAt: Date.now()
        },
        2_200
      );
      const successText = isZh
        ? `已无感热切换至 ${result.email}（桌面端账号不受影响）`
        : `Hot-switched to ${result.email}`;
      this.setBanner("success", successText);
      await this.refreshAllViews();
      void vscode.window.showInformationMessage(successText);
      void this.refreshSwitchedAccountPostSwitch(targetId, result.email);
      return;
    }

    this.setComposerSwitchProgress(
      {
        phase: "error",
        targetEmail: targetDisplay,
        stepLabel: isZh ? `切号失败：${result.error || "未知错误"}` : `Switch failed: ${result.error || "unknown"}`,
        percent: 100,
        updatedAt: Date.now()
      },
      3_000
    );

    await this.refreshAllViews();
    const errText = isZh
      ? `无感热切换至 ${result.email} 失败（已${result.rolledBack ? "自动回滚原账号" : "尝试恢复"}）：${result.error}`
      : `Hot-switch to ${result.email} failed: ${result.error}`;
    this.setBanner("error", errText);

    const restartBtn = isZh ? "安全重启当前 IDE 窗口" : "Relaunch IDE Window";
    const choice = await vscode.window.showWarningMessage(errText, restartBtn);
    if (choice === restartBtn) {
      await this.hotSwitchService.fallbackRelaunchCurrentIdeWindow();
    }
  }

  private async handleForkSession(conversationId?: string): Promise<void> {
    const isZh = this.isZh();
    try {
      const targetId =
        conversationId || this.getActiveConversationSnapshot()?.conversationId;
      if (!targetId) {
        throw new Error(isZh ? "未找到可分支的活跃会话" : "No conversation found to fork");
      }
      const res = await this.sessionService.forkConversation(targetId, -1);
      this.setBanner(
        "success",
        isZh ? `已创建分支会话：${res.newCascadeId.slice(0, 8)}` : `Forked: ${res.newCascadeId.slice(0, 8)}`
      );
      await this.refreshAllViews();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setBanner("error", msg);
      void vscode.window.showErrorMessage(msg);
    }
  }

  private async handleExportMarkdown(conversationId?: string): Promise<void> {
    const isZh = this.isZh();
    try {
      const targetId =
        conversationId || this.getActiveConversationSnapshot()?.conversationId;
      if (!targetId) {
        throw new Error(isZh ? "未找到可导出的会话" : "No conversation found to export");
      }
      const md = await this.sessionService.exportConversationMarkdown(targetId, {
        includeThinking: true,
        includeTools: true,
        includeHub: this.getConfigValues().dashboardIncludeHubData,
        isZh
      });
      const doc = await vscode.workspace.openTextDocument({
        language: "markdown",
        content: md
      });
      await vscode.window.showTextDocument(doc, { preview: false });
      this.setBanner("success", isZh ? "已导出为格式化 Markdown" : "Exported formatted Markdown");

      const firstHeading = (md.split("\n")[0] || "")
        .replace(/^#\s*/, "")
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
        .trim()
        .slice(0, 60);
      const baseName = `${firstHeading || targetId.slice(0, 8)}.md`;
      const previewBtn = isZh ? "侧边预览" : "Open Preview";
      const saveBtn = isZh ? "另存为…" : "Save As...";
      void vscode.window
        .showInformationMessage(
          isZh ? "已生成格式化 Markdown 对话文档。" : "Formatted Markdown document generated.",
          previewBtn,
          saveBtn
        )
        .then(async (choice) => {
          if (choice === previewBtn) {
            await vscode.commands.executeCommand("markdown.showPreviewToSide", doc.uri);
          } else if (choice === saveBtn) {
            const wsUri = vscode.workspace.workspaceFolders?.[0]?.uri;
            const defaultUri = wsUri ? vscode.Uri.joinPath(wsUri, baseName) : vscode.Uri.file(baseName);
            const saveUri = await vscode.window.showSaveDialog({
              defaultUri,
              filters: { Markdown: ["md"] }
            });
            if (saveUri) {
              fs.writeFileSync(saveUri.fsPath, md, "utf8");
              void vscode.window.showInformationMessage(
                isZh ? `已保存至 ${saveUri.fsPath}` : `Saved to ${saveUri.fsPath}`
              );
            }
          }
        });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(msg);
    }
  }

  private async handleLoadSessionDetail(
    conversationId: string,
    post: (msg: unknown) => void
  ): Promise<void> {
    try {
      const detail = await this.sessionService.getConversationDetail(
        conversationId,
        this.getConfigValues().dashboardIncludeHubData
      );
      post({ type: "session-detail", detail });
    } catch (err) {
      post({
        type: "session-detail-error",
        conversationId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  private async handleDeleteSession(
    conversationId: string,
    titleHint: string | undefined,
    post: (msg: unknown) => void
  ): Promise<void> {
    const isZh = this.isZh();
    const displayTitle = titleHint?.trim() || conversationId.slice(0, 8);
    const confirmBtn = isZh ? "确认删除" : "Delete";
    const choice = await vscode.window.showWarningMessage(
      isZh
        ? `确定永久删除 IDE 会话「${displayTitle}」？删除后无法恢复（不影响 Antigravity 2.0 桌面端会话）。`
        : `Permanently delete IDE session "${displayTitle}"? This cannot be undone.`,
      { modal: true },
      confirmBtn
    );
    if (choice !== confirmBtn) {
      return;
    }

    try {
      await this.sessionService.deleteConversation(conversationId);
      if (this.inspectedConversationId === conversationId) {
        this.inspectedConversationId = null;
      }
      post({ type: "session-deleted", conversationId });
      this.setBanner(
        "success",
        isZh ? `已删除会话：${displayTitle}` : `Deleted session: ${displayTitle}`
      );
      await this.refreshAllViews();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setBanner("error", msg);
      void vscode.window.showErrorMessage(msg);
    }
  }

  private async handleApplyPatch(config?: WorkbenchPatchConfig): Promise<void> {
    const isZh = this.isZh();
    try {
      const nextCfg = config || { ...this.patchService.getConfig(), enabled: true };
      this.patchService.applyPatch(nextCfg);
      await this.refreshAllViews();
      const reloadBtn = isZh ? "立即重载窗口生效" : "Reload Window";
      const pick = await vscode.window.showInformationMessage(
        isZh
          ? "已写入 Cascade 界面增强补丁并更新 product.json 校验和。重载窗口后生效。"
          : "Workbench patch applied and product.json checksum updated. Reload window to activate.",
        reloadBtn
      );
      if (pick === reloadBtn) {
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setBanner("error", msg);
      void vscode.window.showErrorMessage(msg);
    }
  }

  private async handleRestorePatch(): Promise<void> {
    const isZh = this.isZh();
    try {
      this.patchService.removePatch();
      await this.refreshAllViews();
      const reloadBtn = isZh ? "立即重载窗口" : "Reload Window";
      const pick = await vscode.window.showInformationMessage(
        isZh
          ? "已还原纯净客户端界面并同步 product.json 校验和。"
          : "Workbench restored cleanly and checksum synced.",
        reloadBtn
      );
      if (pick === reloadBtn) {
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(msg);
    }
  }

  private async handleEditAccountLabel(accountId: string): Promise<void> {
    const isZh = this.isZh();
    const acc = this.accountStore.getAccountById(accountId);
    if (!acc) return;

    const input = await vscode.window.showInputBox({
      value: acc.customLabel || "",
      placeHolder: isZh ? "例如：主力Pro / 备用号" : "e.g. Main Pro / Backup",
      prompt: isZh
        ? `为 ${acc.email} 设置短标签（最多 24 个字符，留空清除）`
        : `Set short label for ${acc.email} (max 24 chars, empty to clear)`,
      ignoreFocusOut: true,
      validateInput: (val) =>
        val.trim().length > 24
          ? isZh
            ? "最多 24 个字符"
            : "Max 24 characters"
          : undefined
    });
    if (input === undefined) return;
    this.accountStore.setAccountLabel(acc.id, input);
    await this.refreshAllViews();
  }

  private async handleReauthAccount(accountId?: string): Promise<void> {
    const isZh = this.isZh();
    const targetAcc = accountId ? this.accountStore.getAccountById(accountId) : undefined;
    try {
      this.setBanner(
        "info",
        isZh
          ? `请在浏览器中完成 ${targetAcc?.email || "账号"} 的 Google OAuth 重新授权…`
          : `Complete Google OAuth sign-in in browser for ${targetAcc?.email || "account"}...`
      );
      const res = await authorizeWithGoogleLoopback(isZh);
      const { account } = await this.accountStore.upsertAccount({
        email: res.email,
        name: res.name,
        accessToken: res.accessToken,
        refreshToken: res.refreshToken,
        expiryTimestamp: res.expiryTimestamp,
        source: "oauth"
      });
      this.accountStore.updateQuotaSnapshot(account.id, {
        isForbidden: false,
        forbiddenReason: undefined,
        quotaError: undefined
      });
      await this.refreshSingleAccountQuota(account.id);
      this.setBanner(
        "success",
        isZh ? `已重新授权并刷新 ${account.email}` : `Re-authorized and refreshed ${account.email}`
      );
      await this.refreshAllViews();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setBanner("error", isZh ? `重新授权失败：${msg}` : `Re-auth failed: ${msg}`);
    }
  }

  private async handleCleanupErrorAccounts(): Promise<void> {
    const isZh = this.isZh();
    const targets = this.accountStore
      .getAccounts()
      .filter((a) => !a.isCurrent && Boolean(a.quotaError || isAccountRestrictedRecord(a)));

    if (targets.length === 0) {
      this.setBanner(
        "info",
        isZh ? "没有可清理的非当前异常/失效账号。" : "No removable error accounts found."
      );
      return;
    }

    const confirmBtn = isZh ? `确认删除 (${targets.length})` : `Delete (${targets.length})`;
    const choice = await vscode.window.showWarningMessage(
      isZh
        ? `确定删除以下 ${targets.length} 个非当前异常/失效账号吗？\n${targets.map((t) => t.email).join("\n")}`
        : `Delete ${targets.length} non-active error account(s)?\n${targets.map((t) => t.email).join("\n")}`,
      { modal: true },
      confirmBtn
    );
    if (choice !== confirmBtn) return;

    for (const t of targets) {
      await this.accountStore.deleteAccount(t.id);
    }
    this.setBanner(
      "success",
      isZh ? `已清理 ${targets.length} 个失效账号` : `Removed ${targets.length} error account(s)`
    );
    await this.refreshAllViews();
  }

  private async handleOpenGeminiRules(): Promise<void> {
    const target = this.paths.globalGeminiRulesPath;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (!fs.existsSync(target)) {
      fs.writeFileSync(target, "", "utf8");
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  private async handleOpenMcpConfig(): Promise<void> {
    const isoStatus = await this.agyIsolation.getStatus().catch(() => null);
    const target =
      isoStatus?.isIde290 && isoStatus.configEnabled
        ? path.join(this.paths.ideAppDataDir, "mcp_config.json")
        : path.join(path.dirname(this.paths.ideAppDataDir), "antigravity", "mcp_config.json");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (!fs.existsSync(target)) {
      fs.writeFileSync(target, '{\n  "mcpServers": {}\n}\n', "utf8");
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  private async handleComposerBridgeAction(action: ComposerBridgeAction): Promise<void> {
    if (action.type === "switch-account") {
      await this.handleHotSwitch(action.accountId);
    } else if (action.type === "refresh-quotas") {
      await this.refreshAllQuotas({ trigger: "manual" });
    } else if (action.type === "refresh-telemetry") {
      await this.refreshCurrentAccountLive();
      await this.refreshAllViews();
    } else if (action.type === "open-dashboard") {
      await vscode.commands.executeCommand("onlytools.openDashboard");
    } else if (action.type === "focus-sidebar") {
      await vscode.commands.executeCommand("onlytools.sidebarView.focus");
    } else if (action.type === "active-conversation") {
      const changed =
        this.cdpActiveConversationId !== action.conversationId ||
        this.cdpIsNewChat !== action.isNewChat;
      this.cdpActiveConversationId = action.conversationId;
      this.cdpIsNewChat = action.isNewChat;
      if (changed) {
        await this.refreshAllViews();
      }
    }
  }

  private async handleCopyDebugPortFlag(): Promise<void> {
    const isZh = this.isZh();
    await vscode.env.clipboard.writeText("--remote-debugging-port=0");
    this.setBanner(
      "success",
      isZh
        ? "已复制 --remote-debugging-port=0（添加到 IDE 快捷方式“目标”末尾即可永久自动开启输入框内嵌监控）"
        : "Copied --remote-debugging-port=0 (append to your IDE shortcut Target for persistent activation)."
    );
  }

  private async handleCleanIdeLogs(): Promise<void> {
    const isZh = this.isZh();
    const logDir = path.join(this.paths.ideAppDataDir, "log");
    if (!fs.existsSync(logDir)) {
      const msg = isZh ? "未发现 IDE 2.9.0 日志目录，无需清理。" : "No IDE 2.9.0 log directory found.";
      this.setBanner("info", msg);
      return;
    }

    const logFiles: Array<{ fullPath: string; mtimeMs: number; size: number }> = [];
    for (const ent of fs.readdirSync(logDir, { withFileTypes: true })) {
      if (!ent.isFile() || !/^cli-.*\.log$/i.test(ent.name)) continue;
      const fullPath = path.join(logDir, ent.name);
      try {
        const st = fs.statSync(fullPath);
        logFiles.push({ fullPath, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // ignore stat errors
      }
    }

    logFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const toDelete = logFiles.slice(3);
    let freedBytes = 0;
    let deletedCount = 0;
    for (const f of toDelete) {
      try {
        fs.rmSync(f.fullPath, { force: true });
        freedBytes += f.size;
        deletedCount++;
      } catch {
        // ignore locked active log file
      }
    }

    const freedKb = (freedBytes / 1024).toFixed(1);
    const msg =
      deletedCount > 0
        ? isZh
          ? `已清理 ${deletedCount} 个旧日志文件（保留最新 3 个，释放 ${freedKb} KB）`
          : `Cleaned ${deletedCount} old log files (kept newest 3, freed ${freedKb} KB)`
        : isZh
          ? `当前仅 ${logFiles.length} 个日志文件（保留最新 3 个，无需清理）`
          : `Only ${logFiles.length} log file(s) present (newest 3 preserved)`;
    this.setBanner(deletedCount > 0 ? "success" : "info", msg);
    void vscode.window.showInformationMessage(msg);
  }

  private async handleSidebarMessage(
    msg: Record<string, unknown>,
    post: (data: unknown) => void
  ): Promise<void> {
    const type = String(msg.type || "");
    switch (type) {
      case "ready":
      case "refresh-telemetry":
        await this.refreshCurrentAccountLive();
        await this.refreshAllViews();
        break;
      case "toggle-locale": {
        const next: AppLocale = this.getLocale() === "zh-CN" ? "en" : "zh-CN";
        await this.context.globalState.update(STATE_KEYS.localeOverride, next);
        await this.refreshAllViews();
        break;
      }
      case "add-account":
        await this.handleAddAccountFlow();
        break;
      case "import-desktop":
        await this.handleImportDesktop();
        break;
      case "refresh-all-quotas":
        await this.refreshAllQuotas({ trigger: "manual" });
        break;
      case "refresh-quota":
        if (typeof msg.accountId === "string") {
          await this.handleRefreshSingleAccount(msg.accountId);
        }
        break;
      case "start-batch-warmup": {
        const ids = Array.isArray(msg.accountIds)
          ? msg.accountIds.filter((id): id is string => typeof id === "string")
          : [];
        const mode: WarmupBucketMode =
          msg.mode === "gemini" || msg.mode === "claude" ? msg.mode : "gc";
        if (ids.length > 0) {
          void this.runBatchAccountWarmup(ids, mode);
        } else {
          void this.handlePromptBatchWarmup(mode);
        }
        break;
      }
      case "prompt-batch-warmup": {
        const mode: WarmupBucketMode =
          msg.mode === "gemini" || msg.mode === "claude" ? msg.mode : "gc";
        void this.handlePromptBatchWarmup(mode);
        break;
      }
      case "cancel-batch-warmup":
        if (this.warmupProgress?.running) {
          this.warmupCancelRequested = true;
          this.warmupProgress = {
            ...this.warmupProgress,
            cancelling: true,
            stepLabel: this.isZh()
              ? "正在停止并准备切回原账号…"
              : "Stopping and restoring original account..."
          };
          this.pushQuotaRefreshUiPatch();
        }
        break;
      case "update-refresh-settings": {
        const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
        if (typeof msg.enabled === "boolean") {
          await cfg.update(
            "backgroundRefreshEnabled",
            msg.enabled,
            vscode.ConfigurationTarget.Global
          );
        }
        if (typeof msg.intervalMinutes === "number" && Number.isFinite(msg.intervalMinutes)) {
          const clamped = Math.max(1, Math.min(1440, Math.round(msg.intervalMinutes)));
          await cfg.update(
            "backgroundRefreshIntervalMinutes",
            clamped,
            vscode.ConfigurationTarget.Global
          );
        }
        if (typeof msg.warmupCooldownSeconds === "number" && Number.isFinite(msg.warmupCooldownSeconds)) {
          const clampedCooldown = normalizeWarmupCooldownSeconds(msg.warmupCooldownSeconds, 5);
          await cfg.update(
            "warmupCooldownSeconds",
            clampedCooldown,
            vscode.ConfigurationTarget.Global
          );
        }
        this.scheduleBackgroundRefresh();
        await this.refreshAllViews();
        break;
      }
      case "switch-account":
        if (typeof msg.accountId === "string") {
          await this.handleHotSwitch(msg.accountId);
        }
        break;
      case "enable-ide-isolation":
        await this.handleEnableIdeIsolation();
        break;
      case "disable-ide-isolation":
        await this.handleDisableIdeIsolation({ confirm: Boolean(msg.confirm) });
        break;
      case "click-isolation-pill":
        await this.handleClickIsolationPill();
        break;
      case "resync-isolated-auth":
        await this.handleResyncIsolatedAuth();
        break;
      case "open-external-url":
        if (typeof msg.url === "string" && /^https:\/\//i.test(msg.url.trim())) {
          await vscode.env.openExternal(vscode.Uri.parse(msg.url.trim()));
        }
        break;
      case "reload-window":
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
        break;
      case "toggle-disabled":
        if (typeof msg.accountId === "string") {
          const cur = this.accountStore.getAccountById(msg.accountId);
          if (cur) {
            const nextDisabled =
              typeof msg.disabled === "boolean" ? msg.disabled : !cur.isDisabled;
            this.accountStore.setAccountDisabled(cur.id, nextDisabled);
            post({
              type: "accounts-patch",
              accounts: this.accountStore.getAccounts(),
              currentAccountId: this.accountStore.getCurrentAccountId()
            });
            this.syncLightAccountViewsAsync();
          }
        }
        break;
      case "move-account-order":
        if (
          typeof msg.draggedId === "string" &&
          typeof msg.targetId === "string" &&
          (msg.position === "before" || msg.position === "after")
        ) {
          this.accountStore.moveAccountInOrder(msg.draggedId, msg.targetId, msg.position);
          post({
            type: "accounts-patch",
            accounts: this.accountStore.getAccounts(),
            currentAccountId: this.accountStore.getCurrentAccountId()
          });
          this.syncLightAccountViewsAsync();
        }
        break;
      case "reorder-accounts":
        if (Array.isArray(msg.orderedIds)) {
          const ids = msg.orderedIds.filter((id): id is string => typeof id === "string");
          this.accountStore.reorderAccounts(ids);
          post({
            type: "accounts-patch",
            accounts: this.accountStore.getAccounts(),
            currentAccountId: this.accountStore.getCurrentAccountId()
          });
          this.syncLightAccountViewsAsync();
        }
        break;
      case "edit-account-label":
        if (typeof msg.accountId === "string") {
          await this.handleEditAccountLabel(msg.accountId);
        }
        break;
      case "reauth-account":
        await this.handleReauthAccount(
          typeof msg.accountId === "string" ? msg.accountId : undefined
        );
        break;
      case "retest-restricted-account":
        if (typeof msg.accountId === "string") {
          void this.handleRetestRestrictedAccount(msg.accountId);
        }
        break;
      case "cleanup-error-accounts":
        await this.handleCleanupErrorAccounts();
        break;
      case "open-gemini-rules":
        await this.handleOpenGeminiRules();
        break;
      case "open-mcp-config":
        await this.handleOpenMcpConfig();
        break;
      case "clean-ide-logs":
        await this.handleCleanIdeLogs();
        break;
      case "toggle-composer-overlay":
        await vscode.workspace
          .getConfiguration(CONFIG_SECTION)
          .update(
            "composerOverlayEnabled",
            Boolean(msg.enabled),
            vscode.ConfigurationTarget.Global
          );
        await this.refreshAllViews();
        break;
      case "reconnect-composer-overlay": {
        const st = await this.composerBridge.reconnectNow();
        const isZh = this.isZh();
        if (st.connected) {
          this.setBanner(
            "success",
            isZh
              ? `已连接输入框内嵌监控（端口 ${st.debugPort ?? "-"} · ${st.attachedTargets} 个窗口）`
              : `Composer overlay attached (port ${st.debugPort ?? "-"})`
          );
        } else {
          this.setBanner(
            "info",
            isZh
              ? "未检测到 IDE 调试端口，请右键 IDE 快捷方式并在“目标”末尾添加 --remote-debugging-port=0 后重新打开 IDE。"
              : "IDE debug port not detected. Append --remote-debugging-port=0 to your IDE shortcut Target and reopen IDE."
          );
        }
        await this.refreshAllViews();
        break;
      }
      case "copy-debug-port-flag":
        await this.handleCopyDebugPortFlag();
        break;
      case "delete-account":
        if (typeof msg.accountId === "string") {
          await this.handleDeleteAccount(msg.accountId, post);
        }
        break;
      case "select-model":
        if (typeof msg.accountId === "string" && typeof msg.modelName === "string") {
          const map = { ...this.getSelectedModels(), [msg.accountId]: msg.modelName };
          await this.context.globalState.update(STATE_KEYS.selectedModelByAccount, map);
          await this.refreshAllViews();
        }
        break;
      case "update-autoswitch": {
        const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
        await cfg.update("autoSwitchEnabled", Boolean(msg.enabled), vscode.ConfigurationTarget.Global);
        if (typeof msg.thresholdPercent === "number") {
          await cfg.update(
            "autoSwitchThresholdPercent",
            msg.thresholdPercent,
            vscode.ConfigurationTarget.Global
          );
        }
        if (typeof msg.group === "string") {
          await cfg.update("autoSwitchQuotaGroup", msg.group, vscode.ConfigurationTarget.Global);
        }
        await this.refreshAllViews();
        break;
      }
      case "open-dashboard":
        await vscode.commands.executeCommand("onlytools.openDashboard");
        break;
      case "load-dashboard-summary":
        this.startInlineDashboardProgressive(post, {
          range: typeof msg.range === "string" ? (msg.range as DashboardTimeRange) : undefined,
          currency: typeof msg.currency === "string" ? msg.currency : undefined
        });
        break;
      case "copy-text":
        if (typeof msg.text === "string") {
          await vscode.env.clipboard.writeText(msg.text);
        }
        break;
      case "select-monitor-conversation":
        this.inspectedConversationId =
          typeof msg.conversationId === "string" && msg.conversationId.trim()
            ? msg.conversationId.trim()
            : null;
        await this.refreshAllViews();
        break;
      case "fork-session":
        if (typeof msg.conversationId === "string") {
          await this.handleForkSession(msg.conversationId);
        }
        break;
      case "export-session":
        if (typeof msg.conversationId === "string") {
          await this.handleExportMarkdown(msg.conversationId);
        }
        break;
      case "load-session-detail":
        if (typeof msg.conversationId === "string") {
          await this.handleLoadSessionDetail(msg.conversationId, post);
        }
        break;
      case "delete-session":
        if (typeof msg.conversationId === "string") {
          await this.handleDeleteSession(
            msg.conversationId,
            typeof msg.title === "string" ? msg.title : undefined,
            post
          );
        }
        break;
      case "search-sessions": {
        const query = String(msg.query || "");
        const scopeRaw = String(msg.scope || "all");
        const scope: SessionScope =
          scopeRaw === "workspace" || scopeRaw === "ide" ? scopeRaw : "all";
        const results = await this.sessionService.searchSessions(
          query,
          this.getConfigValues().dashboardIncludeHubData,
          25,
          scope,
          this.getCurrentWorkspacePaths()
        );
        post({ type: "session-search-results", results });
        break;
      }
      case "update-rules":
        this.rulesManager.setRules({
          stageUpdates: Boolean(msg.stageUpdates),
          efficientIo: Boolean(msg.efficientIo)
        });
        await this.refreshAllViews();
        break;
      case "apply-patch":
        await this.handleApplyPatch(msg.config as WorkbenchPatchConfig | undefined);
        break;
      case "restore-patch":
        await this.handleRestorePatch();
        break;
    }
  }

  private registerCommands(): void {
    const reg = (cmd: string, fn: (...args: unknown[]) => unknown) => {
      this.disposables.push(vscode.commands.registerCommand(cmd, fn));
    };

    reg("onlytools.openDashboard", async () => {
      const cfg = this.getConfigValues();
      await this.dashboardPanel.show({
        locale: this.getLocale(),
        includeHub: cfg.dashboardIncludeHubData,
        currency: cfg.currency
      });
    });
    reg("onlytools.addAccount", () => this.handleAddAccountFlow());
    reg("onlytools.importDesktopAccounts", () => this.handleImportDesktop());
    reg("onlytools.switchAccount", (id?: unknown) =>
      this.handleHotSwitch(typeof id === "string" ? id : undefined)
    );
    reg("onlytools.refreshQuotas", () => this.refreshAllQuotas({ trigger: "manual" }));
    reg("onlytools.warmupAccounts", () => this.handlePromptBatchWarmup("gc"));
    reg("onlytools.pickQuotaModel", async () => {
      const current = this.accountStore.getAccounts().find((a) => a.isCurrent);
      if (!current || current.models.length === 0) return;
      const picked = await vscode.window.showQuickPick(
        current.models.map((m) => ({
          label: m.label,
          description: `${m.percentage}%`,
          modelName: m.name
        }))
      );
      if (!picked) return;
      const map = { ...this.getSelectedModels(), [current.id]: picked.modelName };
      await this.context.globalState.update(STATE_KEYS.selectedModelByAccount, map);
      await this.refreshAllViews();
    });
    reg("onlytools.forkSession", () => this.handleForkSession());
    reg("onlytools.searchSessions", async () => {
      const isZh = this.isZh();
      const query = await vscode.window.showInputBox({
        prompt: isZh ? "输入要检索的会话关键词" : "Enter keyword to search conversations"
      });
      if (!query?.trim()) return;
      const hits = await this.sessionService.searchSessions(
        query,
        this.getConfigValues().dashboardIncludeHubData
      );
      if (hits.length === 0) {
        void vscode.window.showInformationMessage(isZh ? "未找到匹配的会话" : "No matching conversations");
        return;
      }
      const chosen = await vscode.window.showQuickPick(
        hits.map((h) => ({
          label: `[${h.source.toUpperCase()}] ${h.title}`,
          detail: h.snippet,
          conversationId: h.conversationId
        }))
      );
      if (chosen) {
        await this.handleExportMarkdown(chosen.conversationId);
      }
    });
    reg("onlytools.exportSessionMarkdown", () => this.handleExportMarkdown());
    reg("onlytools.toggleWorkbenchPatch", () => this.handleApplyPatch());
    reg("onlytools.restoreWorkbenchClean", () => this.handleRestorePatch());
    reg("onlytools.enableIdeIsolation", () => this.handleEnableIdeIsolation());
    reg("onlytools.disableIdeIsolation", () => this.handleDisableIdeIsolation());
    reg("onlytools.showOutput", () => this.output.show(true));
  }

  public dispose(): void {
    if (this.bannerTimer) clearTimeout(this.bannerTimer);
    if (this.switchProgressClearTimer) clearTimeout(this.switchProgressClearTimer);
    if (this.bgRefreshTimer) clearTimeout(this.bgRefreshTimer);
    if (this.startupStaleRefreshTimer) clearTimeout(this.startupStaleRefreshTimer);
    if (this.dbWatchDebounce) clearTimeout(this.dbWatchDebounce);
    if (this.tokenWatchDebounce) clearTimeout(this.tokenWatchDebounce);
    if (this.telemetryPollTimer) clearInterval(this.telemetryPollTimer);
    if (this.dashboardWarmupTimer) clearTimeout(this.dashboardWarmupTimer);
    if (this.startupAuthRecheckTimer) clearTimeout(this.startupAuthRecheckTimer);
    this.dbWatcher?.close();
    this.tokenWatcher?.close();
    for (const d of this.disposables) d.dispose();
  }
}

// Synchronously seed Extension Host process env before activate() so agy.exe inherits file storage
const initialIsolationBootstrap = bootstrapAgyIsolationEnvSync();

let controller: OnlyToolsController | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  controller = new OnlyToolsController(context);
  await controller.initialize();
}

export function deactivate(): void {
  controller?.dispose();
  controller = undefined;
}
