import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { OnlyToolsPaths } from "../../core/paths";
import {
  AppLocale,
  CdpComposerBridgeStatus,
  ComposerOverlayAccountSummary,
  ComposerOverlayConversation,
  ComposerOverlayPayload,
  ComposerSwitchProgress,
  ConversationMetricsSnapshot,
  StoredAccountRecord
} from "../../types";

export interface CdpTargetInfo {
  id: string;
  type?: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
  parentId?: string;
}

export type ComposerBridgeAction =
  | { type: "switch-account"; accountId: string }
  | { type: "refresh-quotas" }
  | { type: "refresh-telemetry" }
  | { type: "open-dashboard" }
  | { type: "focus-sidebar" }
  | { type: "active-conversation"; conversationId: string | null; isNewChat: boolean };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const POLL_INTERVAL_MS = 5_000;
const PUSH_DEBOUNCE_MS = 180;
const CDP_CALL_TIMEOUT_MS = 5_000;
const BINDING_NAME = "__onlyToolsAction";

/**
 * Parses Chromium's two-line `DevToolsActivePort` file (`<port>\n<wsPath>`).
 */
export function parseDevToolsActivePort(
  content: string
): { port: number; wsPath: string } | null {
  if (!content || typeof content !== "string") {
    return null;
  }
  const lines = content
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return null;
  }
  if (!/^\d{1,5}$/.test(lines[0])) {
    return null;
  }
  const port = Number(lines[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const wsPath = lines[1] && lines[1].startsWith("/") ? lines[1] : "";
  return { port, wsPath };
}

/**
 * Resolves Antigravity IDE's own Electron userData directory (`Antigravity IDE`),
 * strictly rejecting Antigravity 2.0 Hub's `%APPDATA%\Antigravity` directory.
 */
export function resolveIdeUserDataDir(
  globalStorageFsPath?: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string {
  const isForbiddenHubDir = (dirPath: string): boolean => {
    const base = path.basename(dirPath).trim().toLowerCase();
    return !base || base === "antigravity" || base === ".antigravity";
  };

  if (globalStorageFsPath && globalStorageFsPath.trim()) {
    // Expected shape: <userDataDir>/User/globalStorage/<publisher.ext>
    const resolved = path.resolve(globalStorageFsPath, "..", "..", "..");
    if (!isForbiddenHubDir(resolved)) {
      return resolved;
    }
    return "";
  }

  let fallback = "";
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    fallback = path.join(appData, "Antigravity IDE");
  } else if (platform === "darwin") {
    fallback = path.join(os.homedir(), "Library", "Application Support", "Antigravity IDE");
  } else {
    const configHome = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    fallback = path.join(configHome, "Antigravity IDE");
  }
  return isForbiddenHubDir(fallback) ? "" : fallback;
}

/**
 * Verifies `/json/list` belongs to a VS Code / Antigravity IDE Electron window,
 * providing a runtime safeguard against attaching to standalone Antigravity 2.0 Hub or Chrome.
 */
export function isIdeWorkbenchCdpInstance(targets: CdpTargetInfo[]): boolean {
  if (!Array.isArray(targets) || targets.length === 0) {
    return false;
  }
  return targets.some((t) => {
    const u = (t.url || "").toLowerCase();
    return (
      u.startsWith("vscode-file://") ||
      u.startsWith("vscode-webview://") ||
      u.includes("/workbench.html")
    );
  });
}

/**
 * Matches ONLY loopback HTTP/HTTPS Jetski targets (`#jetski-frame`) inside IDE's CDP session,
 * optionally constrained to known IDE `agy.exe --hub` ports from `daemon/hub_*.json`.
 */
export function isIdeJetskiCdpTarget(
  target: CdpTargetInfo,
  allowedHubPorts?: number[]
): boolean {
  if (!target || (target.type !== "iframe" && target.type !== "page")) {
    return false;
  }
  const wsUrl = (target.webSocketDebuggerUrl || "").trim();
  if (!wsUrl) {
    return false;
  }
  try {
    const parsedWs = new URL(wsUrl);
    if (!LOOPBACK_HOSTS.has(parsedWs.hostname.toLowerCase())) {
      return false;
    }
  } catch {
    return false;
  }

  const rawUrl = (target.url || "").trim();
  if (!rawUrl) {
    return false;
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return false;
  }
  if (!LOOPBACK_HOSTS.has(parsedUrl.hostname.toLowerCase())) {
    return false;
  }
  if (allowedHubPorts && allowedHubPorts.length > 0) {
    const urlPort = Number(parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80));
    if (!allowedHubPorts.includes(urlPort)) {
      return false;
    }
  }
  return true;
}

/**
 * Reads active `agy.exe --hub` daemon ports from IDE's isolated daemon folder (`hub_*.json`).
 */
export function discoverIdeHubPorts(ideAppDataDir: string): number[] {
  const daemonDir = path.join(ideAppDataDir, "daemon");
  if (!fs.existsSync(daemonDir)) {
    return [];
  }
  const ports = new Set<number>();
  try {
    for (const entry of fs.readdirSync(daemonDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^hub_.*\.json$/i.test(entry.name)) {
        continue;
      }
      try {
        const raw = fs.readFileSync(path.join(daemonDir, entry.name), "utf8").replace(/^\uFEFF/, "");
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        for (const key of ["httpPort", "httpsPort", "port"]) {
          const val = Number(parsed[key]);
          if (Number.isInteger(val) && val > 0 && val <= 65535) {
            ports.add(val);
          }
        }
      } catch {
        // ignore unreadable hub discovery file
      }
    }
  } catch {
    // ignore daemon directory scan failures
  }
  return [...ports];
}

function summarizeAccountForOverlay(acc: StoredAccountRecord): ComposerOverlayAccountSummary {
  const rawTier = (acc.tier || "").trim().toLowerCase();
  const isProTrial =
    (rawTier.includes("pro") && (rawTier.includes("trial") || rawTier.includes("试用"))) ||
    rawTier.includes("trial");

  const geminiGrp = acc.quotaGroups.find((g) => g.key === "gemini");
  const claudeGrp = acc.quotaGroups.find((g) => g.key === "claude");

  return {
    id: acc.id,
    email: acc.email,
    customLabel: acc.customLabel,
    tier: acc.tier,
    isCurrent: acc.isCurrent,
    isForbidden: acc.isForbidden,
    quotaError: acc.quotaError,
    g5h: geminiGrp?.fiveHourPercent,
    g5hReset: geminiGrp?.fiveHourResetTime,
    gWk: geminiGrp?.weeklyPercent,
    gWkReset: geminiGrp?.weeklyResetTime,
    c5h: claudeGrp?.fiveHourPercent,
    c5hReset: claudeGrp?.fiveHourResetTime,
    cWk: claudeGrp?.weeklyPercent,
    cWkReset: claudeGrp?.weeklyResetTime,
    isProTrial
  };
}

export function buildComposerOverlayPayload(input: {
  locale: AppLocale;
  currency: string;
  fxRates: Record<string, number>;
  activeConversation: ConversationMetricsSnapshot | null;
  accounts: StoredAccountRecord[];
  switchingAccountId?: string | null;
  switchProgress?: ComposerSwitchProgress | null;
  refreshingQuotas?: boolean;
}): ComposerOverlayPayload {
  let conversation: ComposerOverlayConversation | null = null;
  if (input.activeConversation) {
    const { generations, ...rest } = input.activeConversation;
    conversation = {
      ...rest,
      requestCount: generations.length
    };
  }

  const currentRecord = input.accounts.find((a) => a.isCurrent) || null;
  const switchableAccounts = input.accounts
    .filter((a) => !a.isDisabled && !a.isForbidden)
    .map(summarizeAccountForOverlay);

  return {
    locale: input.locale,
    currency: input.currency,
    fxRates: input.fxRates,
    conversation,
    currentAccount: currentRecord ? summarizeAccountForOverlay(currentRecord) : null,
    switchableAccounts,
    switchingAccountId: input.switchingAccountId ?? null,
    switchProgress: input.switchProgress ?? null,
    refreshingQuotas: Boolean(input.refreshingQuotas),
    updatedAt: Date.now()
  };
}

function fetchCdpTargetsJson(port: number): Promise<CdpTargetInfo[]> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        host: "127.0.0.1",
        port,
        path: "/json/list",
        timeout: 2_500
      },
      (res) => {
        if ((res.statusCode ?? 0) >= 400) {
          res.resume();
          reject(new Error(`cdp_http_${res.statusCode}`));
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          try {
            const text = Buffer.concat(chunks).toString("utf8");
            const data = JSON.parse(text);
            resolve(Array.isArray(data) ? (data as CdpTargetInfo[]) : []);
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("cdp_http_timeout")));
    req.on("error", reject);
  });
}

interface AttachedCdpTarget {
  targetId: string;
  wsUrl: string;
  mountMode: string;
  socket: WebSocket;
  send: (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ) => Promise<Record<string, unknown>>;
  close: () => void;
  contextRefreshTimer?: NodeJS.Timeout;
}

export interface CdpComposerBridgeOptions {
  globalStorageFsPath?: string;
  paths: OnlyToolsPaths;
  mediaDir: string;
  output: vscode.OutputChannel;
  onAction: (action: ComposerBridgeAction) => Promise<void> | void;
  onStatusChange?: (status: CdpComposerBridgeStatus) => void;
}

export class CdpComposerBridge implements vscode.Disposable {
  private readonly ideUserDataDir: string;
  private readonly scriptPath: string;
  private enabled = true;
  private preferredPort = 0;
  private cachedScriptSource = "";
  private cachedScriptMtimeMs = 0;
  private lastPayload: ComposerOverlayPayload | null = null;
  private lastStatusSignature = "";

  private attached = new Map<string, AttachedCdpTarget>();
  private connectingIds = new Set<string>();
  private lastDebugPort: number | null = null;
  private lastDevToolsFound = false;
  private lastError: string | undefined;

  private pollTimer: NodeJS.Timeout | undefined;
  private pushDebounceTimer: NodeJS.Timeout | undefined;
  private syncing = false;
  private disposed = false;

  constructor(private readonly options: CdpComposerBridgeOptions) {
    this.ideUserDataDir = resolveIdeUserDataDir(options.globalStorageFsPath);
    this.scriptPath = path.join(options.mediaDir, "composer-inject.js");
  }

  public isConnected(): boolean {
    return this.attached.size > 0;
  }

  public getStatus(): CdpComposerBridgeStatus {
    const mountModes = [
      ...new Set(
        [...this.attached.values()].map((t) => t.mountMode).filter((m) => Boolean(m))
      )
    ];
    return {
      enabled: this.enabled,
      connected: this.attached.size > 0,
      debugPort: this.lastDebugPort,
      attachedTargets: this.attached.size,
      devToolsFileFound: this.lastDevToolsFound,
      ideUserDataDir: this.ideUserDataDir,
      mountModes,
      lastError: this.lastError
    };
  }

  public setConfig(config: { enabled: boolean; preferredPort: number }): void {
    const nextPort =
      Number.isInteger(config.preferredPort) &&
      config.preferredPort > 0 &&
      config.preferredPort <= 65535
        ? config.preferredPort
        : 0;
    const changed = this.enabled !== config.enabled || this.preferredPort !== nextPort;
    this.enabled = config.enabled;
    this.preferredPort = nextPort;

    if (!this.enabled) {
      this.disconnectAll();
      this.lastError = undefined;
      this.notifyStatusIfChanged();
      return;
    }

    if (changed) {
      void this.discoverAndSync();
    }
  }

  public start(): void {
    if (this.disposed) return;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      if (this.enabled && !this.disposed) {
        void this.discoverAndSync();
      }
    }, POLL_INTERVAL_MS);
    if (this.enabled) {
      void this.discoverAndSync();
    }
  }

  public async reconnectNow(): Promise<CdpComposerBridgeStatus> {
    this.disconnectAll();
    this.lastError = undefined;
    await this.discoverAndSync();
    return this.getStatus();
  }

  public updatePayload(
    payload: ComposerOverlayPayload,
    options?: { immediate?: boolean }
  ): void {
    this.lastPayload = payload;
    if (!this.enabled || this.attached.size === 0 || this.disposed) {
      return;
    }
    if (this.pushDebounceTimer) {
      clearTimeout(this.pushDebounceTimer);
      this.pushDebounceTimer = undefined;
    }
    if (options?.immediate) {
      void this.pushPayloadToAllTargets();
      return;
    }
    this.pushDebounceTimer = setTimeout(() => {
      this.pushDebounceTimer = undefined;
      void this.pushPayloadToAllTargets();
    }, PUSH_DEBOUNCE_MS);
  }

  public async refreshJetskiModels(expectedEmail?: string): Promise<{
    refreshed: boolean;
    loginGateVisible?: boolean;
    email?: string | null;
    tierName?: string | null;
    modelCount?: number;
  }> {
    if (!this.enabled || this.attached.size === 0 || this.disposed) {
      return { refreshed: false };
    }
    let summary: {
      refreshed: boolean;
      loginGateVisible?: boolean;
      email?: string | null;
      tierName?: string | null;
      modelCount?: number;
    } = { refreshed: false };
    for (const entry of this.attached.values()) {
      try {
        const res = await entry.send(
          "Runtime.evaluate",
          {
            expression: `window.__onlyToolsRefreshModels ? window.__onlyToolsRefreshModels(${JSON.stringify(expectedEmail || "")}) : { refreshed: false }`,
            awaitPromise: true,
            returnByValue: true
          },
          12_000
        );
        const val = (res?.result as {
          value?: {
            refreshed?: boolean;
            loginGateVisible?: boolean;
            email?: string | null;
            tierName?: string | null;
            modelCount?: number;
          };
        } | undefined)?.value;
        if (val?.refreshed && !summary.refreshed) {
          summary = {
            refreshed: true,
            loginGateVisible: Boolean(val.loginGateVisible),
            email: val.email ?? null,
            tierName: val.tierName ?? null,
            modelCount: val.modelCount ?? 0
          };
          this.options.output.appendLine(
            `[cdp-composer] Refreshed Jetski UI models (email=${val.email || "-"}, tier=${val.tierName || "-"}, count=${val.modelCount ?? 0})`
          );
        } else if (!summary.refreshed && val?.loginGateVisible) {
          summary.loginGateVisible = true;
        }
      } catch (err) {
        this.options.output.appendLine(
          `[cdp-composer] refreshJetskiModels error on ${entry.targetId}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    return summary;
  }

  private getInjectScriptSource(): string | null {
    try {
      if (!fs.existsSync(this.scriptPath)) {
        return null;
      }
      const stat = fs.statSync(this.scriptPath);
      if (!this.cachedScriptSource || stat.mtimeMs !== this.cachedScriptMtimeMs) {
        this.cachedScriptSource = fs.readFileSync(this.scriptPath, "utf8");
        this.cachedScriptMtimeMs = stat.mtimeMs;
      }
      return this.cachedScriptSource;
    } catch {
      return null;
    }
  }

  private resolveDebugPort(): number | null {
    if (this.preferredPort > 0) {
      this.lastDevToolsFound = true;
      return this.preferredPort;
    }
    if (!this.ideUserDataDir) {
      this.lastDevToolsFound = false;
      return null;
    }
    const devToolsFile = path.join(this.ideUserDataDir, "DevToolsActivePort");
    if (!fs.existsSync(devToolsFile)) {
      this.lastDevToolsFound = false;
      return null;
    }
    this.lastDevToolsFound = true;
    try {
      const parsed = parseDevToolsActivePort(fs.readFileSync(devToolsFile, "utf8"));
      return parsed?.port ?? null;
    } catch {
      return null;
    }
  }

  private async discoverAndSync(): Promise<void> {
    if (!this.enabled || this.syncing || this.disposed) {
      return;
    }
    const WsCtor = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
    if (typeof WsCtor !== "function") {
      this.lastError = "node_websocket_unavailable";
      this.notifyStatusIfChanged();
      return;
    }

    this.syncing = true;
    try {
      const port = this.resolveDebugPort();
      this.lastDebugPort = port;
      if (!port) {
        if (this.attached.size > 0) this.disconnectAll();
        this.lastError = undefined;
        this.notifyStatusIfChanged();
        return;
      }

      const targets = await fetchCdpTargetsJson(port);
      if (!isIdeWorkbenchCdpInstance(targets)) {
        if (this.attached.size > 0) this.disconnectAll();
        this.lastError = "cdp_not_ide_workbench";
        this.notifyStatusIfChanged();
        return;
      }

      const allowedHubPorts = discoverIdeHubPorts(this.options.paths.ideAppDataDir);
      const matched = targets.filter((t) => isIdeJetskiCdpTarget(t, allowedHubPorts));
      const matchedIds = new Set(matched.map((t) => t.id));

      for (const [id, entry] of this.attached) {
        if (!matchedIds.has(id)) {
          entry.close();
          this.attached.delete(id);
        }
      }

      for (const target of matched) {
        if (!target.id || !target.webSocketDebuggerUrl) continue;
        if (this.attached.has(target.id) || this.connectingIds.has(target.id)) continue;
        await this.attachTarget(target);
      }

      this.lastError = undefined;
    } catch (err) {
      if (this.attached.size > 0) {
        this.disconnectAll();
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg.includes("ECONNREFUSED") ? undefined : msg;
    } finally {
      this.syncing = false;
      this.notifyStatusIfChanged();
    }
  }

  private async attachTarget(target: CdpTargetInfo): Promise<void> {
    const wsUrl = target.webSocketDebuggerUrl;
    if (!wsUrl) return;

    this.connectingIds.add(target.id);
    try {
      const client = await this.openCdpSocket(wsUrl);
      const entry: AttachedCdpTarget = {
        targetId: target.id,
        wsUrl,
        mountMode: "mounted",
        socket: client.socket,
        send: client.send,
        close: () => {
          if (entry.contextRefreshTimer) clearTimeout(entry.contextRefreshTimer);
          try {
            client.socket.close();
          } catch {
            // ignore close error
          }
        }
      };

      client.socket.addEventListener("close", () => {
        if (this.attached.get(target.id) === entry) {
          if (entry.contextRefreshTimer) clearTimeout(entry.contextRefreshTimer);
          this.attached.delete(target.id);
          this.notifyStatusIfChanged();
        }
      });

      client.onEvent((event) => {
        if (event.method === "Runtime.bindingCalled") {
          const p = (event.params || {}) as { name?: string; payload?: string };
          if (p.name === BINDING_NAME && typeof p.payload === "string") {
            this.handleBindingPayload(p.payload);
          }
        } else if (event.method === "Runtime.executionContextCreated") {
          const ctx = (event.params as { context?: { auxData?: { isDefault?: boolean } } })?.context;
          if (ctx?.auxData?.isDefault) {
            if (entry.contextRefreshTimer) clearTimeout(entry.contextRefreshTimer);
            entry.contextRefreshTimer = setTimeout(() => {
              void this.injectIntoTarget(entry);
            }, 400);
          }
        }
      });

      await client.send("Runtime.enable");
      await client.send("Runtime.addBinding", { name: BINDING_NAME });

      const scriptSource = this.getInjectScriptSource();
      if (scriptSource) {
        try {
          await client.send("Page.enable");
          await client.send("Page.addScriptToEvaluateOnNewDocument", { source: scriptSource });
        } catch {
          // Some Chromium iframe targets disallow Page.addScriptToEvaluateOnNewDocument; Runtime.evaluate still works.
        }
      }

      this.attached.set(target.id, entry);
      await this.injectIntoTarget(entry);
      this.options.output.appendLine(
        `[cdp-composer] Attached to IDE Jetski target ${target.id} (${entry.mountMode})`
      );
    } catch (err) {
      this.options.output.appendLine(
        `[cdp-composer] Attach failed for ${target.id}: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      this.connectingIds.delete(target.id);
    }
  }

  private async injectIntoTarget(entry: AttachedCdpTarget): Promise<void> {
    const source = this.getInjectScriptSource();
    if (!source || this.disposed) return;

    try {
      await entry.send("Runtime.evaluate", { expression: source });
      if (this.lastPayload) {
        await this.pushPayloadToTarget(entry, this.lastPayload);
      }
      const infoRes = await entry.send("Runtime.evaluate", {
        expression: "window.__onlyToolsGetMountInfo ? window.__onlyToolsGetMountInfo() : null",
        returnByValue: true
      });
      const val = (infoRes?.result as { value?: { mode?: string } } | undefined)?.value;
      if (val?.mode) {
        entry.mountMode = val.mode;
        this.notifyStatusIfChanged();
      }
    } catch (err) {
      this.options.output.appendLine(
        `[cdp-composer] Inject/evaluate error on ${entry.targetId}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async pushPayloadToAllTargets(): Promise<void> {
    const payload = this.lastPayload;
    if (!payload) return;
    await Promise.all(
      [...this.attached.values()].map((entry) => this.pushPayloadToTarget(entry, payload))
    );
  }

  private async pushPayloadToTarget(
    entry: AttachedCdpTarget,
    payload: ComposerOverlayPayload
  ): Promise<void> {
    try {
      const jsonArg = JSON.stringify(payload);
      await entry.send("Runtime.evaluate", {
        expression: `window.__onlyToolsUpdate && window.__onlyToolsUpdate(${jsonArg});`
      });
    } catch {
      // Ignore transient target disconnect; close listener handles cleanup
    }
  }

  private handleBindingPayload(rawJson: string): void {
    try {
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      const type = String(parsed.type || "");
      if (type === "switch-account" && typeof parsed.accountId === "string") {
        void this.options.onAction({ type: "switch-account", accountId: parsed.accountId });
      } else if (
        type === "refresh-quotas" ||
        type === "refresh-telemetry" ||
        type === "open-dashboard" ||
        type === "focus-sidebar"
      ) {
        void this.options.onAction({ type });
      } else if (type === "active-conversation") {
        const conversationId =
          typeof parsed.conversationId === "string" && parsed.conversationId.trim()
            ? parsed.conversationId.trim()
            : null;
        void this.options.onAction({
          type: "active-conversation",
          conversationId,
          isNewChat: Boolean(parsed.isNewChat)
        });
      }
    } catch {
      // ignore malformed payload from target
    }
  }

  private openCdpSocket(wsUrl: string): Promise<{
    socket: WebSocket;
    onEvent: (listener: (msg: { method?: string; params?: unknown }) => void) => void;
    send: (
      method: string,
      params?: Record<string, unknown>,
      timeoutMs?: number
    ) => Promise<Record<string, unknown>>;
  }> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(wsUrl);
      const pending = new Map<
        number,
        {
          resolve: (val: Record<string, unknown>) => void;
          reject: (err: Error) => void;
          timer: NodeJS.Timeout;
        }
      >();
      const listeners = new Set<(msg: { method?: string; params?: unknown }) => void>();
      let seq = 0;

      const openTimeout = setTimeout(() => {
        try {
          socket.close();
        } catch {
          // ignore
        }
        reject(new Error("cdp_websocket_open_timeout"));
      }, 4_000);

      const cleanupPending = (reason: string) => {
        for (const p of pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error(reason));
        }
        pending.clear();
      };

      socket.addEventListener("error", () => {
        clearTimeout(openTimeout);
        reject(new Error("cdp_websocket_error"));
      });

      socket.addEventListener("close", () => {
        clearTimeout(openTimeout);
        cleanupPending("cdp_websocket_closed");
      });

      socket.addEventListener("message", (event) => {
        let msg: { id?: number; method?: string; params?: unknown; result?: Record<string, unknown>; error?: { message?: string } };
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (typeof msg.id === "number") {
          const p = pending.get(msg.id);
          if (p) {
            clearTimeout(p.timer);
            pending.delete(msg.id);
            if (msg.error) {
              p.reject(new Error(msg.error.message || "cdp_rpc_error"));
            } else {
              p.resolve(msg.result || {});
            }
          }
          return;
        }
        for (const listener of listeners) {
          listener(msg);
        }
      });

      socket.addEventListener("open", () => {
        clearTimeout(openTimeout);
        resolve({
          socket,
          onEvent: (listener) => listeners.add(listener),
          send(method, params = {}, timeoutMs = CDP_CALL_TIMEOUT_MS) {
            if (socket.readyState !== WebSocket.OPEN) {
              return Promise.reject(new Error("cdp_websocket_not_open"));
            }
            return new Promise((res, rej) => {
              const id = ++seq;
              const timer = setTimeout(() => {
                pending.delete(id);
                rej(new Error(`cdp_timeout_${method}`));
              }, timeoutMs);
              pending.set(id, { resolve: res, reject: rej, timer });
              socket.send(JSON.stringify({ id, method, params }));
            });
          }
        });
      });
    });
  }

  private disconnectAll(): void {
    for (const entry of this.attached.values()) {
      entry.close();
    }
    this.attached.clear();
  }

  private notifyStatusIfChanged(): void {
    const st = this.getStatus();
    const sig = JSON.stringify(st);
    if (sig !== this.lastStatusSignature) {
      this.lastStatusSignature = sig;
      this.options.onStatusChange?.(st);
    }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.pushDebounceTimer) clearTimeout(this.pushDebounceTimer);
    this.disconnectAll();
  }
}
