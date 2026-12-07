import { spawn } from "node:child_process";
import * as vscode from "vscode";
import { LanguageServerClient } from "../../core/lsClient";
import { firstString, parseProtoFields } from "../../core/protobuf";
import { UssBridge } from "../../core/ussBridge";
import { AutoSwitchQuotaGroup, OAuthTokenPayload, StoredAccountRecord } from "../../types";
import { AccountStore } from "./accountStore";
import { refreshGoogleAccessToken } from "./oauthClient";
import { fetchAccountQuotaRemote, isAccountRestrictedRecord } from "./quotaClient";

export interface HotSwitchDependencies {
  accountStore: AccountStore;
  ussBridge: UssBridge;
  lsClient: LanguageServerClient;
  output: vscode.OutputChannel;
  removePreviousAuthSession?: (previousEmail: string) => Promise<void>;
  executeAuthRefreshCommand?: () => Promise<void>;
  executeRestartLsCommand?: () => Promise<void>;
  refreshTokenFn?: (refreshToken: string) => Promise<{
    accessToken: string;
    refreshToken: string;
    expiryTimestamp: number;
  }>;
  initialRestartSettleMs?: number;
  pollIntervalMs?: number;
  confirmTimeoutMs?: number;
}

export interface HotSwitchResult {
  switched: boolean;
  rolledBack: boolean;
  email: string;
  error?: string;
}

const TOKEN_REFRESH_LEAD_SECONDS = 300;
const AUTO_SWITCH_COOLDOWN_MS = 5 * 60_000;

export class HotSwitchService {
  private switchInFlight: Promise<HotSwitchResult> | null = null;
  private lastAutoSwitchAt = 0;

  constructor(private readonly deps: HotSwitchDependencies) {}

  public isSwitching(): boolean {
    return this.switchInFlight !== null;
  }

  /**
   * Executes the Antigravity IDE 2.5.5+ host-coordinated atomic hot account switch:
   * 1) Pre-check USS & snapshot previous state; record ExtHost LS (`--enable_lsp`) vs LS Main PIDs; refresh OAuth token if expiring.
   * 2) Write `setOAuthTokenInfo(newToken)` FIRST (before changing email, so 1s `maybeUpdate()` spawns the new ExtHost LS with the new token) and read back.
   * 3) Push new `uss-userStatus` summary & trigger `antigravity.handleAuthRefresh` (never call `authentication.removeSession`, which clears USS OAuth tokens).
   * 4) Wait up to `initialRestartSettleMs` (default 2.4s) for `maybeUpdate()` to begin restarting ExtHost LS (detectable by PID change/exit before HTTP port binds); invoke `antigravity.restartLanguageServer` ONLY if ExtHost LS did not restart.
   * 5) Poll IDE LS endpoints (up to 38s), confirm ExtHost LS immediately via local `GetUnleashData.context.userId === accessToken` (or `GetUserStatus` email), invalidate LS cache, update `accountStore`, and sync full `UserStatus` in background.
   * 6) Rollback USS & `currentAccountId` automatically if any step fails.
   */
  public async hotSwitchAccount(accountId: string): Promise<HotSwitchResult> {
    if (this.switchInFlight) {
      return this.switchInFlight;
    }

    const task = this.executeHotSwitch(accountId).finally(() => {
      this.switchInFlight = null;
    });
    this.switchInFlight = task;
    return task;
  }

  private async executeHotSwitch(accountId: string): Promise<HotSwitchResult> {
    const { accountStore, ussBridge, lsClient, output } = this.deps;
    const target = accountStore.getAccountById(accountId);
    if (!target) {
      throw new Error(`account_not_found: ${accountId}`);
    }
    if (target.isDisabled) {
      throw new Error(`account_disabled: ${target.email}`);
    }

    if (!ussBridge.isAvailable()) {
      throw new Error("antigravity_unified_state_sync_unavailable");
    }

    // Step 1: Capture rollback snapshot, record previous ExtHost LS PID & refresh token if needed
    const prevTokenRaw = await ussBridge.getOAuthTokenInfo();
    const prevUserStatusBytes = await ussBridge.getUserStatusRawBytes();
    const prevIdentity = await ussBridge.getCurrentUserIdentity();
    const prevEmail = prevIdentity.email || accountStore.getAccounts().find((a) => a.isCurrent)?.email;
    const prevCurrentId = accountStore.getCurrentAccountId();
    const initialCandidates = await this.snapshotLsCandidates();
    const prevExtLs = initialCandidates.find((c) => c.isExtensionHostLs);
    const prevAnyPid = initialCandidates[0]?.pid ?? null;

    const storedTokens = await accountStore.getTokensForAccount(accountId);
    if (!storedTokens.refreshToken) {
      throw new Error(`missing_refresh_token: ${target.email}`);
    }

    let accessToken = storedTokens.accessToken;
    let refreshToken = storedTokens.refreshToken;
    let expiryTimestamp = storedTokens.expiryTimestamp ?? 0;
    const nowSec = Math.floor(Date.now() / 1000);
    const refreshFn = this.deps.refreshTokenFn || refreshGoogleAccessToken;

    if (!accessToken || expiryTimestamp - nowSec <= TOKEN_REFRESH_LEAD_SECONDS) {
      output.appendLine(`[hot-switch] refreshing OAuth token for ${target.email}`);
      const refreshed = await refreshFn(refreshToken);
      accessToken = refreshed.accessToken;
      refreshToken = refreshed.refreshToken;
      expiryTimestamp = refreshed.expiryTimestamp;
      await accountStore.updateAccountTokens(accountId, {
        accessToken,
        refreshToken,
        expiryTimestamp
      });
    }

    const newOAuthPayload: OAuthTokenPayload = {
      accessToken,
      refreshToken,
      expiryDateSeconds: expiryTimestamp,
      tokenType: "Bearer",
      isGcpTos: false
    };

    try {
      // Step 2: Push OAuth token FIRST before changing email, then read back to confirm
      const pushMode = await ussBridge.setOAuthTokenInfo(newOAuthPayload);
      output.appendLine(`[hot-switch] Step 2: token pushed via ${pushMode} for ${target.email}`);

      const readBack = await ussBridge.getOAuthTokenInfo();
      if (readBack && readBack.accessToken && readBack.accessToken !== accessToken) {
        throw new Error("oauth_token_readback_mismatch");
      }

      // Step 3: Push new identity to USS & trigger handleAuthRefresh
      // Never call `vscode.authentication.removeSession` because ExternalAuthProvider.removeSession wipes OAuthPreferences + UserStatus.
      const displayName = target.name?.trim() || target.email;
      await ussBridge.pushUserStatusSummary(displayName, target.email);
      await this.triggerAuthRefresh();
      output.appendLine(`[hot-switch] Step 3: pushed new userStatus (${target.email}) & refreshed auth`);

      // Step 4: Observe whether host maybeUpdate() already initiated an ExtHost LS restart (avoids queuing a 2nd 13s restart)
      const settleMs = this.deps.initialRestartSettleMs ?? 2400;
      const settleStepMs = settleMs > 0 ? Math.min(400, Math.max(15, Math.floor(settleMs / 4))) : 0;
      const settleDeadline = Date.now() + settleMs;
      let extLsRestarting = false;
      let curExtPid: number | null = null;
      let curAnyPid: number | null = null;
      let curCount = 0;

      const checkExtLsRestarted = async (): Promise<boolean> => {
        const curCands = await this.snapshotLsCandidates();
        curCount = curCands.length;
        const curExtLs = curCands.find((c) => c.isExtensionHostLs);
        curExtPid = curExtLs?.pid ?? null;
        curAnyPid = curCands[0]?.pid ?? null;

        if (prevExtLs) {
          return !curExtLs || curExtLs.pid !== prevExtLs.pid;
        }
        if (prevAnyPid !== null) {
          return curCands.length > 0 && curCands[0].pid !== prevAnyPid;
        }
        return false;
      };

      extLsRestarting = await checkExtLsRestarted();
      while (!extLsRestarting && settleMs > 0 && Date.now() < settleDeadline) {
        const remaining = settleDeadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, Math.min(settleStepMs, remaining)));
        extLsRestarting = await checkExtLsRestarted();
      }

      lsClient.invalidateCache();
      if (!extLsRestarting) {
        output.appendLine(
          `[hot-switch] Step 4: invoking host restartLanguageServer (candidates=${curCount}, prevExtPid=${prevExtLs?.pid ?? "none"}, curExtPid=${curExtPid ?? "none"}, prevPid=${prevAnyPid ?? "none"}, curPid=${curAnyPid ?? "none"})`
        );
        await this.triggerHostRestartLs();
        lsClient.invalidateCache();
      } else {
        output.appendLine(
          `[hot-switch] Step 4: host maybeUpdate() already restarting ExtHost LS (prevExtPid=${prevExtLs?.pid ?? prevAnyPid ?? "none"} -> curExtPid=${curExtPid ?? "booting"})`
        );
      }

      // Step 5: Poll IDE LS endpoints -> verify ExtHost LS via instant GetUnleashData token match or GetUserStatus -> update USS & store
      const confirmRes = await this.waitForNewLsAndConfirmAccount(target.email, accessToken);
      if (confirmRes.userStatusBytes) {
        await ussBridge.pushRawUserStatus(confirmRes.userStatusBytes);
      }
      await this.triggerAuthRefresh();
      lsClient.invalidateCache();
      accountStore.setCurrentAccountId(accountId);
      output.appendLine(`[hot-switch] Step 5: confirmed ${target.email} active in IDE LS & USS`);

      if (confirmRes.needsBackgroundStatusSync) {
        void this.syncFullUserStatusInBackground(accountId, target.email);
      }

      return { switched: true, rolledBack: false, email: target.email };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      output.appendLine(`[hot-switch] failed for ${target.email}: ${msg}; initiating rollback...`);

      let rolledBack = false;
      try {
        if (prevTokenRaw?.accessToken && prevTokenRaw?.refreshToken) {
          await ussBridge.setOAuthTokenInfo({
            accessToken: prevTokenRaw.accessToken,
            refreshToken: prevTokenRaw.refreshToken,
            expiryDateSeconds: prevTokenRaw.expiryDateSeconds ?? 0,
            tokenType: prevTokenRaw.tokenType || "Bearer",
            isGcpTos: Boolean(prevTokenRaw.isGcpTos)
          });
        }
        if (prevUserStatusBytes && prevUserStatusBytes.length > 0) {
          await ussBridge.pushRawUserStatus(prevUserStatusBytes);
        } else if (prevEmail) {
          await ussBridge.pushUserStatusSummary(prevIdentity.name || prevEmail, prevEmail);
        }
        await this.triggerAuthRefresh();
        accountStore.setCurrentAccountId(prevCurrentId);

        const afterRb = await lsClient.discoverAllIdeEndpoints().catch(() => []);
        if (afterRb.length === 0) {
          await this.triggerHostRestartLs();
        }
        rolledBack = true;
        output.appendLine(`[hot-switch] rollback restored previous account ${prevEmail || "unknown"}`);
      } catch (rbErr) {
        output.appendLine(
          `[hot-switch] rollback encountered error: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`
        );
      }

      return { switched: false, rolledBack, email: target.email, error: msg };
    }
  }

  private async snapshotLsCandidates(): Promise<Array<{ pid: number; isExtensionHostLs: boolean }>> {
    const lsClient = this.deps.lsClient as LanguageServerClient & {
      queryIdeProcessCandidates?: () => Promise<Array<{ pid: number; isExtensionHostLs?: boolean }>>;
    };
    if (typeof lsClient.queryIdeProcessCandidates === "function") {
      try {
        const cands = await lsClient.queryIdeProcessCandidates();
        return cands.map((c) => ({ pid: c.pid, isExtensionHostLs: Boolean(c.isExtensionHostLs) }));
      } catch {
        // fallback to discoverAllIdeEndpoints
      }
    }
    const eps = await lsClient.discoverAllIdeEndpoints().catch(() => []);
    return eps.map((ep) => ({
      pid: ep.pid,
      isExtensionHostLs: Boolean((ep as { isExtensionHostLs?: boolean }).isExtensionHostLs)
    }));
  }

  private async triggerAuthRefresh(): Promise<void> {
    if (this.deps.executeAuthRefreshCommand) {
      await this.deps.executeAuthRefreshCommand();
      return;
    }
    try {
      await vscode.commands.executeCommand("antigravity.handleAuthRefresh");
    } catch {
      // Non-fatal if command unavailable during mock/test
    }
  }

  private async triggerHostRestartLs(): Promise<void> {
    if (this.deps.executeRestartLsCommand) {
      await this.deps.executeRestartLsCommand();
      return;
    }
    try {
      const getMeta = (vscode as unknown as {
        getAntigravityExtensionMetadata?: () => {
          commands?: { RESTART_LS?: { id?: string } };
        };
      }).getAntigravityExtensionMetadata;
      const cmdId =
        getMeta?.()?.commands?.RESTART_LS?.id || "antigravity.restartLanguageServer";
      await vscode.commands.executeCommand(cmdId);
    } catch (err) {
      this.deps.output.appendLine(
        `[hot-switch] restartLanguageServer warning: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async waitForNewLsAndConfirmAccount(
    targetEmail: string,
    accessToken: string
  ): Promise<{ userStatusBytes: Buffer | null; needsBackgroundStatusSync: boolean }> {
    const { lsClient, output } = this.deps;
    const pollInterval = this.deps.pollIntervalMs ?? 600;
    const timeoutMs = this.deps.confirmTimeoutMs ?? 38_000;
    const targetLower = targetEmail.trim().toLowerCase();
    const expectedToken = accessToken.trim();
    const deadline = Date.now() + timeoutMs;
    const registeredPids = new Set<number>();

    while (Date.now() < deadline) {
      const [cands, endpoints] = await Promise.all([
        this.snapshotLsCandidates(),
        lsClient.discoverAllIdeEndpoints().catch(() => [])
      ]);
      const hasExtHostProcess = cands.some((c) => c.isExtensionHostLs);

      if (endpoints.length > 0) {
        // Trigger RegisterGdmUser asynchronously at most once per discovered PID so outbound latency never stalls polling
        for (const ep of endpoints) {
          if (!registeredPids.has(ep.pid)) {
            registeredPids.add(ep.pid);
            void Promise.resolve(
              lsClient.callProtoRpc("RegisterGdmUser", Buffer.alloc(0), ep, 8_000)
            ).catch(() => {});
          }
        }

        const extHostEndpoints = endpoints.filter(
          (ep) => (ep as { isExtensionHostLs?: boolean }).isExtensionHostLs
        );
        const requireExtHostConfirm = hasExtHostProcess || extHostEndpoints.length > 0;
        const candidatesToVerify = requireExtHostConfirm ? extHostEndpoints : [endpoints[0]];

        for (const ep of candidatesToVerify) {
          if (!ep) continue;
          const isExt = Boolean((ep as { isExtensionHostLs?: boolean }).isExtensionHostLs);

          // 1. Fast local in-memory verification (~2ms, 0 outbound calls):
          // ExtHost LS exposes its stdin apiKey in GetUnleashData.context.userId.
          if (expectedToken && typeof lsClient.callJsonRpc === "function") {
            try {
              const unleash = await lsClient.callJsonRpc<{
                context?: { userId?: string };
              }>("GetUnleashData", { wrapper_data: {} }, ep, 2_000);
              const activeUserId = (unleash?.context?.userId || "").trim();
              if (activeUserId && activeUserId === expectedToken) {
                output.appendLine(
                  `[hot-switch] confirmed via GetUnleashData token match pid=${ep.pid} port=${ep.port} extHost=${isExt}`
                );
                // Best-effort quick check if GetUserStatus already populated full UserStatus proto
                try {
                  const rawResp = await lsClient.callProtoRpc("GetUserStatus", Buffer.alloc(0), ep, 2_500);
                  const map = parseProtoFields(rawResp);
                  const userStatusBuf = map.get(1)?.[0];
                  const innerBytes = Buffer.isBuffer(userStatusBuf) ? userStatusBuf : rawResp;
                  const innerEmail = firstString(parseProtoFields(innerBytes), 7).trim().toLowerCase();
                  if (innerEmail === targetLower) {
                    return { userStatusBytes: innerBytes, needsBackgroundStatusSync: false };
                  }
                } catch {
                  // Sync full UserStatus asynchronously after returning immediate success
                }
                return { userStatusBytes: null, needsBackgroundStatusSync: true };
              }
            } catch {
              // continue to GetUserStatus checks
            }
          }

          // 2. Try Protobuf GetUserStatus (returns full binary UserStatus for USS sync)
          try {
            const rawResp = await lsClient.callProtoRpc("GetUserStatus", Buffer.alloc(0), ep, 3_500);
            const map = parseProtoFields(rawResp);
            const userStatusBuf = map.get(1)?.[0];
            const innerBytes = Buffer.isBuffer(userStatusBuf) ? userStatusBuf : rawResp;
            const innerMap = parseProtoFields(innerBytes);
            const email = firstString(innerMap, 7).trim().toLowerCase();
            if (email === targetLower) {
              output.appendLine(
                `[hot-switch] confirmed via Proto GetUserStatus pid=${ep.pid} port=${ep.port} extHost=${isExt}`
              );
              return { userStatusBytes: innerBytes, needsBackgroundStatusSync: false };
            }
          } catch (err) {
            output.appendLine(
              `[hot-switch] LS proto probe pid=${ep.pid} port=${ep.port}: ${err instanceof Error ? err.message : String(err)}`
            );
          }

          // 3. Fallback JSON GetUserStatus check in case proto layout varies
          try {
            const jsonResp = await lsClient.callJsonRpc<{
              userStatus?: { email?: string };
            }>("GetUserStatus", { metadata: { ideName: "antigravity-ide" } }, ep, 3_000);
            const jsonEmail = (jsonResp.userStatus?.email || "").trim().toLowerCase();
            if (jsonEmail === targetLower) {
              output.appendLine(
                `[hot-switch] confirmed via JSON GetUserStatus pid=${ep.pid} port=${ep.port} extHost=${isExt}`
              );
              return { userStatusBytes: null, needsBackgroundStatusSync: false };
            }
          } catch {
            // continue polling
          }
        }
      }

      await new Promise((r) => setTimeout(r, pollInterval));
    }

    throw new Error("hot_switch_ls_confirmation_timeout");
  }

  private async syncFullUserStatusInBackground(
    accountId: string,
    targetEmail: string
  ): Promise<void> {
    const { accountStore, ussBridge, lsClient, output } = this.deps;
    const targetLower = targetEmail.trim().toLowerCase();
    const stepDelayMs = this.deps.pollIntervalMs ? Math.min(250, this.deps.pollIntervalMs * 2) : 4_000;

    for (let attempt = 0; attempt < 3; attempt++) {
      await new Promise((r) => {
        const t = setTimeout(r, attempt === 0 ? Math.min(500, stepDelayMs) : stepDelayMs);
        (t as { unref?: () => void }).unref?.();
      });
      if (this.isSwitching() || accountStore.getCurrentAccountId() !== accountId) {
        return;
      }

      try {
        const endpoints = await lsClient.discoverAllIdeEndpoints();
        const targetEp = endpoints.find((ep) => ep.isExtensionHostLs) || endpoints[0];
        if (!targetEp) continue;

        const rawResp = await lsClient.callProtoRpc("GetUserStatus", Buffer.alloc(0), targetEp, 6_000);
        const map = parseProtoFields(rawResp);
        const userStatusBuf = map.get(1)?.[0];
        const innerBytes = Buffer.isBuffer(userStatusBuf) ? userStatusBuf : rawResp;
        const email = firstString(parseProtoFields(innerBytes), 7).trim().toLowerCase();
        if (email === targetLower && !this.isSwitching() && accountStore.getCurrentAccountId() === accountId) {
          await ussBridge.pushRawUserStatus(innerBytes);
          await this.triggerAuthRefresh();
          output.appendLine(`[hot-switch] background USS full userStatus synced for ${targetEmail}`);
          return;
        }
      } catch {
        // retry silently
      }
    }
  }

  /**
   * Evaluates whether the active account's monitored quota group dropped below `thresholdPercent`,
   * double-checks remotely, and hot-switches to the highest-quota enabled candidate.
   */
  public async maybeAutoSwitchOnLowQuota(options: {
    enabled: boolean;
    thresholdPercent: number;
    group: AutoSwitchQuotaGroup;
    isZh: boolean;
    performSwitch?: (
      accountId: string
    ) => Promise<{ switched: boolean; email?: string; error?: string }>;
  }): Promise<HotSwitchResult | null> {
    if (!options.enabled || this.switchInFlight) {
      return null;
    }
    if (Date.now() - this.lastAutoSwitchAt < AUTO_SWITCH_COOLDOWN_MS) {
      return null;
    }

    const accounts = this.deps.accountStore.getAccounts();
    const current = accounts.find((a) => a.isCurrent);
    if (!current || current.isDisabled) {
      return null;
    }

    const currentPct = getMonitoredGroupPercent(current, options.group);
    if (currentPct === null || currentPct > options.thresholdPercent) {
      return null;
    }

    const tokens = await this.deps.accountStore.getTokensForAccount(current.id);
    if (tokens.accessToken && !isAccountRestrictedRecord(current)) {
      try {
        const fresh = await fetchAccountQuotaRemote(tokens.accessToken, current.projectId);
        this.deps.accountStore.updateQuotaSnapshot(current.id, fresh);
        const rechecked = this.deps.accountStore.getAccountById(current.id);
        const recheckedPct = rechecked ? getMonitoredGroupPercent(rechecked, options.group) : null;
        if (recheckedPct !== null && recheckedPct > options.thresholdPercent) {
          return null;
        }
      } catch {
        // Proceed with cached check if remote recheck transiently fails
      }
    }

    const candidates = accounts
      .filter(
        (a) =>
          !a.isCurrent &&
          !a.isDisabled &&
          !isAccountRestrictedRecord(a) &&
          Boolean(a.refreshToken)
      )
      .map((a) => ({
        account: a,
        score: getMonitoredGroupPercent(a, options.group) ?? -1
      }))
      .filter((item) => item.score > options.thresholdPercent)
      .sort((a, b) => b.score - a.score);

    if (candidates.length === 0) {
      return null;
    }

    this.lastAutoSwitchAt = Date.now();
    const chosen = candidates[0].account;
    this.deps.output.appendLine(
      `[auto-switch] ${current.email} (${currentPct}%) <= ${options.thresholdPercent}%; switching to ${chosen.email} (${candidates[0].score}%)`
    );

    let res: HotSwitchResult;
    if (options.performSwitch) {
      const delegated = await options.performSwitch(chosen.id);
      res = {
        switched: delegated.switched,
        rolledBack: false,
        email: delegated.email || chosen.email,
        error: delegated.error
      };
    } else {
      res = await this.hotSwitchAccount(chosen.id);
    }

    if (res.switched) {
      void vscode.window.showInformationMessage(
        options.isZh
          ? `当前账号额度已低于 ${options.thresholdPercent}%，已自动无感热切至 ${chosen.email}`
          : `Quota dropped below ${options.thresholdPercent}%; automatically hot-switched to ${chosen.email}`
      );
    }
    return res;
  }

  /**
   * Safe fallback relaunch ONLY for the current Antigravity IDE executable (`process.execPath`),
   * stripping `ELECTRON_RUN_AS_NODE` and never touching Antigravity 2.0 Hub.
   */
  public async fallbackRelaunchCurrentIdeWindow(): Promise<void> {
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    delete cleanEnv.VSCODE_IPC_HOOK_EXTHOST;

    const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    const args = folders.length > 0 ? folders : [];

    spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
      env: cleanEnv,
      windowsHide: false
    }).unref();

    await vscode.commands.executeCommand("workbench.action.quit");
  }
}

export function getMonitoredGroupPercent(
  account: StoredAccountRecord,
  group: AutoSwitchQuotaGroup
): number | null {
  if (account.quotaGroups.length === 0 && account.models.length === 0) {
    return null;
  }
  if (group === "any") {
    const fiveHourPcts = account.quotaGroups
      .map((g) => g.fiveHourPercent)
      .filter((v): v is number => typeof v === "number");
    if (fiveHourPcts.length > 0) {
      return Math.min(...fiveHourPcts);
    }
    const modelPcts = account.models.map((m) => m.percentage);
    return modelPcts.length > 0 ? Math.min(...modelPcts) : null;
  }

  const targetGroups: AutoSwitchQuotaGroup[] =
    group === "argon" ? ["argon", "gemini"] : [group];

  for (const target of targetGroups) {
    const matchedGroup = account.quotaGroups.find((g) => g.key === target);
    if (matchedGroup?.fiveHourPercent !== undefined) {
      return matchedGroup.fiveHourPercent;
    }
    const matchedModels = account.models.filter((m) => m.groupKey === target);
    if (matchedModels.length > 0) {
      return Math.min(...matchedModels.map((m) => m.percentage));
    }
  }
  return null;
}
