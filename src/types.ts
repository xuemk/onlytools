export type AppLocale = "zh-CN" | "en";
export type ConfiguredLocale = "auto" | AppLocale;

export type QuotaGroupKey = "claude" | "gemini" | "argon" | "other";
export type AutoSwitchQuotaGroup = "any" | "gemini" | "claude" | "argon";
export type WarmupBucketMode = "gc" | "gemini" | "claude";

export interface BatchWarmupProgress {
  running: boolean;
  cancelling?: boolean;
  completed: number;
  total: number;
  currentAccountId?: string;
  currentEmail?: string;
  stepLabel: string;
  succeeded: number;
  skipped: number;
  failed: number;
}

export interface QuotaWindowBucket {
  bucketId: string;
  window: "5h" | "weekly" | string;
  remainingFraction: number;
  percentage: number;
  resetTime?: string;
  resetTimeMs?: number | null;
  displayName?: string;
}

export interface QuotaGroupSummary {
  key: QuotaGroupKey;
  displayName: string;
  fiveHourPercent?: number;
  fiveHourResetTime?: string;
  weeklyPercent?: number;
  weeklyResetTime?: string;
  modelsHint?: string;
  buckets: QuotaWindowBucket[];
}

export interface ModelQuotaInfo {
  name: string;
  label: string;
  percentage: number;
  resetTime?: string;
  resetTimeMs?: number | null;
  groupKey: QuotaGroupKey;
}

export interface AiCreditsInfo {
  creditType?: string;
  availableAmount?: number;
  monthlyPromptCredits?: number;
  monthlyFlowCredits?: number;
  formattedLabel: string;
}

export type AccountSource = "oauth" | "refreshToken" | "desktopImport" | "ideSession";

export interface StoredAccountIndexEntry {
  id: string;
  email: string;
  name?: string;
  customLabel?: string;
  tier?: string;
  projectId?: string;
  isDisabled: boolean;
  argonSupported?: boolean;
  source: AccountSource;
  createdAt: number;
  updatedAt: number;
  quotaUpdatedAt?: number;
  quotaError?: string;
}

export interface StoredAccountRecord extends StoredAccountIndexEntry {
  isCurrent: boolean;
  isForbidden?: boolean;
  forbiddenReason?: string;
  accessToken?: string;
  refreshToken?: string;
  expiryTimestamp?: number;
  quotaGroups: QuotaGroupSummary[];
  models: ModelQuotaInfo[];
  aiCredits?: AiCreditsInfo;
}

export interface AccountsIndexFile {
  version: number;
  currentAccountId: string | null;
  order: string[];
  accounts: StoredAccountIndexEntry[];
}

export interface OAuthTokenPayload {
  accessToken: string;
  refreshToken: string;
  expiryDateSeconds: number;
  tokenType: string;
  isGcpTos: boolean;
}

export interface LanguageServerEndpoint {
  pid: number;
  parentPid?: number;
  port: number;
  protocol: "http" | "https";
  csrfToken: string;
  workspaceId?: string;
  persistentMode: boolean;
  isExtensionHostLs: boolean;
  commandLine: string;
}

export interface ContextCategoryItem {
  key?: string;
  label: string;
  tokens: number;
  percent?: number | null;
  tone?: "active" | "free";
  children?: Array<{ label: string; tokens: number; percent?: number | null }>;
}

export interface ModelContextLane {
  key: string;
  role: "" | "planner" | "execution";
  shortName: string;
  fullName: string;
  usedTokens: number;
  maxTokens: number | null;
  usedPercent: number | null;
  compactions: number;
  isCurrent: boolean;
}

export interface SpeedSparkPoint {
  idx: number;
  tps: number;
  outputTokens: number;
  thinkingTokens: number;
  ttftMs: number | null;
  tpsMode: "stream" | "whole" | "none";
  retries: number;
  durationMs: number | null;
  model: string;
  timestampMs: number | null;
}

export interface SessionModelBreakdownRow {
  id: string;
  modelName: string;
  shortName: string;
  requestCount: number;
  totalTokens: number;
  avgTps: number | null;
  costUsd: number | null;
}

export interface TtftSummaryStats {
  lastMs: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
  avgMs: number | null;
}

export interface SubagentMetricsSummary {
  conversationId: string;
  title: string;
  modelName: string;
  shortModel: string;
  usedTokens: number;
  maxTokens: number | null;
  usedPercent: number | null;
  compactions: number;
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheHitPercent: number | null;
  tps: number | null;
  requestCount: number;
  toolCount: number;
  costUsd: number | null;
}

export interface SubagentAggregateTotals {
  count: number;
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheHitPercent: number | null;
  requestCount: number;
  toolCount: number;
  costUsd: number | null;
}

export interface GenerationTelemetry {
  index: number;
  executionId: string;
  requestId: string;
  stepIndices: number[];
  stepIndex: number | null;
  timestampMs: number | null;
  modelName: string;
  modelEnum: number | null;
  executionModelEnum: number | null;
  role: "" | "planner" | "execution" | "compaction" | "checkpoint";
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  responseTokens: number;
  cacheHitPercent: number | null;
  ttftMs: number | null;
  streamingMs: number | null;
  durationMs: number | null;
  tps: number | null;
  wholeTps: number | null;
  tpsMode: "stream" | "whole" | "none";
  retries: number;
  retryErrors: string[];
  error: string;
  status: "success" | "error" | "recorded";
  isCacheDropAnomaly?: boolean;
  cacheDropDeltaHint?: string;
  context?: {
    usedTokens: number;
    maxTokens: number;
    categories: ContextCategoryItem[];
  } | null;
}

export interface ConversationMetricsSnapshot {
  conversationId: string;
  source: "ide" | "hub";
  dbPath: string;
  title: string;
  modelName: string;
  workspaceName: string;
  workspacePath: string;
  updatedAtMs: number;
  turnCount: number;
  stepCount: number;
  toolCount: number;
  errorCount: number;
  retryCount: number;
  compactionCount: number;
  latestContext: {
    usedTokens: number;
    maxTokens: number | null;
    usagePercent: number | null;
    inputTokens?: number;
    cacheReadTokens?: number;
    compactedPending?: boolean;
    preCompactPercent?: number | null;
    categories: ContextCategoryItem[];
  } | null;
  latestCacheHitPercent: number | null;
  avgCacheHitPercent: number | null;
  latestTps: number | null;
  avgTps: number | null;
  peakTps: number | null;
  latestTtftMs: number | null;
  avgTtftMs: number | null;
  ttftStats?: TtftSummaryStats;
  modelTimeMs: number | null;
  toolTimeMs: number | null;
  totalTokens: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalOutputTokens: number;
  totalThinkingTokens: number;
  estimatedCostUsd: number;
  estimatedCacheSavingsUsd: number;
  cacheDropCount: number;
  hasOrchestrator: boolean;
  modelContexts: ModelContextLane[];
  speedSeries: SpeedSparkPoint[];
  modelBreakdown: SessionModelBreakdownRow[];
  subagents: SubagentMetricsSummary[];
  subagentTotals?: SubagentAggregateTotals;
  generations: GenerationTelemetry[];
}

export interface SessionSummaryItem {
  conversationId: string;
  source: "ide" | "hub";
  title: string;
  workspaceName: string;
  workspacePath: string;
  updatedAtMs: number;
  stepCount: number;
  requestCount: number;
  estimatedCostUsd: number;
  isActive: boolean;
}

export interface ConversationToolEvent {
  kind: "tool" | "command" | "file";
  name: string;
  detail?: string;
}

export interface ConversationTurn {
  turnIndex: number;
  userText: string;
  userTimestamp?: string;
  assistantText: string;
  assistantTimestamp?: string;
  thinkingBlocks: string[];
  toolEvents: ConversationToolEvent[];
}

export interface SessionDetailView {
  conversationId: string;
  source: "ide" | "hub";
  title: string;
  workspaceName: string;
  workspacePath: string;
  modelName: string;
  updatedAtMs: number;
  stepCount: number;
  turnCount: number;
  requestCount: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalOutputTokens: number;
  avgCacheHitPercent: number | null;
  estimatedCostUsd: number;
  canFork: boolean;
  canDelete: boolean;
  transcriptSource: "ls" | "jsonl" | "offline-summary";
  turns: ConversationTurn[];
}

export type DashboardTimeRange = "cycle" | "24h" | "7d" | "30d" | "all";

export interface DashboardRequestRow {
  id: string;
  conversationId: string;
  source: "ide" | "hub";
  projectName: string;
  timestampMs: number | null;
  model: string;
  role: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheHitPercent: number | null;
  isCacheDropAnomaly: boolean;
  cacheDropDeltaHint?: string;
  ttftMs: number | null;
  tps: number | null;
  durationMs: number | null;
  costUsd: number | null;
  cacheSavingsUsd: number;
  status: "success" | "error" | "recorded";
  error: string;
  retries: number;
}

export interface DashboardModelRow {
  model: string;
  requests: number;
  errors: number;
  retries: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitPercent: number;
  avgTtftMs: number | null;
  avgTps: number | null;
  peakTps: number | null;
  costUsd: number;
}

export interface DashboardHeatmapDay {
  date: string;
  requests: number;
  tokens: number;
  costUsd: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface DashboardSparkBucket {
  startMs: number;
  endMs: number;
  requests: number;
  tokens: number;
  costUsd: number;
}

export interface DashboardHeatmapCell {
  col: number;
  row: number;
  startMs: number;
  endMs: number;
  label: string;
  requests: number;
  tokens: number;
  costUsd: number;
}

export interface DashboardRangeHeatmap {
  cols: number;
  rows: number;
  cells: DashboardHeatmapCell[];
  axisLabels: Array<{ col: number; text: string }>;
}

export interface DashboardHealthSlot {
  startMs: number;
  endMs: number;
  total: number;
  errors: number;
  retries: number;
  state: "empty" | "ok" | "warn" | "error";
}

export interface DashboardModelHealthRow {
  model: string;
  total: number;
  success: number;
  errors: number;
  retries: number;
  successPercent: number;
  slots: DashboardHealthSlot[];
}

export interface DashboardProjectBucket {
  startMs: number;
  endMs: number;
  requests: number;
  tokens: number;
  costUsd: number;
}

export interface DashboardProjectRow {
  projectName: string;
  requests: number;
  tokens: number;
  costUsd: number;
  buckets: DashboardProjectBucket[];
}

export interface DashboardPricingRow {
  model: string;
  inputPerM: number;
  cachePerM: number;
  outputPerM: number;
}

export interface DashboardAccountQuotaSummary {
  id: string;
  email: string;
  customLabel?: string;
  tier?: string;
  isCurrent: boolean;
  isDisabled?: boolean;
  quotaUpdatedAt?: number;
  quotaError?: string;
  quotaGroups: QuotaGroupSummary[];
}

export interface DashboardSummary {
  range: DashboardTimeRange;
  rangeStartMs: number;
  rangeEndMs: number;
  cycleResetAtMs: number | null;
  hasCycleWindow: boolean;
  includeHub: boolean;
  currency: string;
  fxRates: Record<string, number>;
  conversationCount: number;
  totalRequests: number;
  successRequests: number;
  errorRequests: number;
  retryErrors: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalOutputTokens: number;
  totalThinkingTokens: number;
  cacheHitPercent: number;
  cacheDropCount: number;
  avgTtftMs: number | null;
  avgTps: number | null;
  totalCostUsd: number;
  totalCacheSavingsUsd: number;
  kpiSeries: DashboardSparkBucket[];
  rangeHeatmap: DashboardRangeHeatmap;
  overallSuccessPercent: number;
  modelHealth: DashboardModelHealthRow[];
  byModel: DashboardModelRow[];
  byProject: DashboardProjectRow[];
  projectAxisLabels: string[];
  heatmapDays: DashboardHeatmapDay[];
  recentRequests: DashboardRequestRow[];
  errorRows: DashboardRequestRow[];
  pricingRates: DashboardPricingRow[];
  accounts?: DashboardAccountQuotaSummary[];
}

export interface RulesToggleState {
  stageUpdates: boolean;
  efficientIo: boolean;
  targetFilePath: string;
}

export interface WorkbenchPatchConfig {
  enabled: boolean;
  language: "zh-CN" | "zh-TW" | "off";
  compactLayout: boolean;
  compactLineHeight: number;
  bubbleTint: "off" | "subtle" | "accent";
  customCss: string;
}

export interface WorkbenchPatchTargetStatus {
  label: string;
  htmlPath: string;
  exists: boolean;
  patched: boolean;
  checksumMatch: boolean;
}

export interface WorkbenchPatchStatus {
  supported: boolean;
  appRoot: string;
  patched: boolean;
  hasBackup: boolean;
  targets: WorkbenchPatchTargetStatus[];
  error?: string;
}

export type IdeIsolationMode =
  | "isolated-active"
  | "isolated-pending-reload"
  | "shared"
  | "legacy-ide";

export interface IdeIsolationStatus {
  isIde290: boolean;
  configEnabled: boolean;
  envAppliedInProcess: boolean;
  serverArgsConfigured: boolean;
  mode: IdeIsolationMode;
  runningAppDataDirs: string[];
  runningHubCount: number;
  isolatedEmail?: string | null;
  needsReload: boolean;
  tokenFilePresent?: boolean;
  authMissing?: boolean;
  authRestricted?: boolean;
  authFailureReason?: string | null;
  verificationUrl?: string | null;
}

export interface CdpComposerBridgeStatus {
  enabled: boolean;
  connected: boolean;
  debugPort: number | null;
  attachedTargets: number;
  devToolsFileFound: boolean;
  ideUserDataDir: string;
  mountModes: string[];
  lastError?: string;
}

export type ComposerOverlayConversation = Omit<ConversationMetricsSnapshot, "generations"> & {
  requestCount: number;
};

export interface ComposerOverlayAccountSummary {
  id: string;
  email: string;
  customLabel?: string;
  tier?: string;
  isCurrent: boolean;
  isForbidden?: boolean;
  quotaError?: string;
  g5h?: number;
  g5hReset?: string;
  gWk?: number;
  gWkReset?: string;
  c5h?: number;
  c5hReset?: string;
  cWk?: number;
  cWkReset?: string;
  isProTrial: boolean;
}

export interface ComposerSwitchProgress {
  phase: "running" | "done" | "error";
  targetEmail: string;
  stepLabel: string;
  percent: number;
  updatedAt: number;
}

export interface ComposerOverlayPayload {
  locale: AppLocale;
  currency: string;
  fxRates: Record<string, number>;
  conversation: ComposerOverlayConversation | null;
  currentAccount: ComposerOverlayAccountSummary | null;
  switchableAccounts: ComposerOverlayAccountSummary[];
  switchingAccountId?: string | null;
  switchProgress?: ComposerSwitchProgress | null;
  refreshingQuotas?: boolean;
  updatedAt: number;
}

export interface SidebarViewState {
  locale: AppLocale;
  currency: string;
  fxRates: Record<string, number>;
  ussAvailable: boolean;
  lsConnected: boolean;
  lsEndpointSummary: string;
  currentAccountId?: string | null;
  switchingAccountId?: string | null;
  refreshingAllQuotas?: boolean;
  refreshProgress?: { completed: number; total: number } | null;
  refreshingAccountIds?: string[];
  backgroundRefreshEnabled?: boolean;
  backgroundRefreshIntervalMinutes?: number;
  warmupCooldownSeconds?: number;
  warmupProgress?: BatchWarmupProgress | null;
  autoSwitchEnabled: boolean;
  autoSwitchThresholdPercent: number;
  autoSwitchQuotaGroup: AutoSwitchQuotaGroup;
  dashboardIncludeHubData: boolean;
  currentWorkspacePaths: string[];
  currentWorkspaceName?: string;
  inspectedConversationId?: string | null;
  selectedModelByAccount: Record<string, string>;
  accounts: StoredAccountRecord[];
  activeConversation: ConversationMetricsSnapshot | null;
  recentSessions: SessionSummaryItem[];
  rulesState: RulesToggleState;
  patchConfig: WorkbenchPatchConfig;
  patchStatus: WorkbenchPatchStatus;
  ideIsolation?: IdeIsolationStatus;
  composerBridge?: CdpComposerBridgeStatus;
  statusBanner?: { tone: "info" | "success" | "error"; text: string };
}
