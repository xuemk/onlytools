import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as vscode from "vscode";
import { OnlyToolsPaths, ensureDirSync, readJsonSafe, writeJsonAtomicUtf8 } from "../../core/paths";
import { UssBridge } from "../../core/ussBridge";
import {
  AccountSource,
  AccountsIndexFile,
  ModelQuotaInfo,
  OAuthTokenPayload,
  QuotaGroupSummary,
  StoredAccountIndexEntry,
  StoredAccountRecord
} from "../../types";

function filterObsoleteArgonGroups(groups: QuotaGroupSummary[] | undefined): QuotaGroupSummary[] {
  return (groups || []).filter((g) => g.key !== "argon" && !/argon/i.test(g.displayName || ""));
}

function filterObsoleteArgonModels(models: ModelQuotaInfo[] | undefined): ModelQuotaInfo[] {
  return (models || []).filter(
    (m) => m.groupKey !== "argon" && !/argon/i.test(m.name || "") && !/argon/i.test(m.label || "")
  );
}

interface AccountSecretFile {
  accessToken?: string;
  refreshToken?: string;
  expiryTimestamp?: number;
  quotaGroups?: StoredAccountRecord["quotaGroups"];
  models?: StoredAccountRecord["models"];
  aiCredits?: StoredAccountRecord["aiCredits"];
  isForbidden?: boolean;
  forbiddenReason?: string;
}

interface DesktopAccountFileRaw {
  id?: string;
  email?: string;
  name?: string;
  custom_label?: string;
  token?: {
    access_token?: string;
    refresh_token?: string;
    expiry_timestamp?: number;
  };
  quota?: {
    subscription_tier?: string;
  };
}

interface HubVaultRaw {
  accounts?: Array<{
    id?: string;
    email?: string;
    name?: string;
    refresh_token?: string;
    access_token?: string;
    expiry_timestamp?: number;
  }>;
}

const INDEX_VERSION = 1;
const SECRET_PREFIX = "onlytools.account.";

export class AccountStore {
  private index: AccountsIndexFile = {
    version: INDEX_VERSION,
    currentAccountId: null,
    order: [],
    accounts: []
  };

  constructor(
    private readonly paths: OnlyToolsPaths,
    private readonly secretStorage?: vscode.SecretStorage
  ) {
    ensureDirSync(this.paths.dataRoot);
    ensureDirSync(this.paths.accountsDetailDir);
    this.reload();
  }

  public reload(): StoredAccountRecord[] {
    const raw = readJsonSafe<AccountsIndexFile>(this.paths.accountsIndexPath);
    if (raw && Array.isArray(raw.accounts)) {
      this.index = {
        version: raw.version || INDEX_VERSION,
        currentAccountId: raw.currentAccountId ?? null,
        order: Array.isArray(raw.order) ? raw.order : raw.accounts.map((a) => a.id),
        accounts: raw.accounts
      };
    } else {
      this.index = { version: INDEX_VERSION, currentAccountId: null, order: [], accounts: [] };
    }
    return this.getAccounts();
  }

  private saveIndex(): void {
    writeJsonAtomicUtf8(this.paths.accountsIndexPath, this.index);
  }

  private detailPath(accountId: string): string {
    return path.join(this.paths.accountsDetailDir, `${accountId}.json`);
  }

  private readDetail(accountId: string): AccountSecretFile {
    return readJsonSafe<AccountSecretFile>(this.detailPath(accountId)) ?? {};
  }

  private writeDetail(accountId: string, detail: AccountSecretFile): void {
    writeJsonAtomicUtf8(this.detailPath(accountId), detail);
  }

  public getCurrentAccountId(): string | null {
    return this.index.currentAccountId;
  }

  public getAccounts(): StoredAccountRecord[] {
    const orderRank = new Map<string, number>();
    this.index.order.forEach((id, i) => orderRank.set(id, i));

    const records: StoredAccountRecord[] = this.index.accounts.map((entry) => {
      const detail = this.readDetail(entry.id);
      return {
        ...entry,
        argonSupported: false,
        isCurrent: entry.id === this.index.currentAccountId,
        accessToken: detail.accessToken,
        refreshToken: detail.refreshToken,
        expiryTimestamp: detail.expiryTimestamp,
        quotaGroups: filterObsoleteArgonGroups(detail.quotaGroups),
        models: filterObsoleteArgonModels(detail.models),
        aiCredits: detail.aiCredits,
        isForbidden: detail.isForbidden,
        forbiddenReason: detail.forbiddenReason
      };
    });

    return records.sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) {
        return a.isCurrent ? -1 : 1;
      }
      if (a.isDisabled !== b.isDisabled) {
        return a.isDisabled ? 1 : -1;
      }
      const rankA = orderRank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rankB = orderRank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (rankA !== rankB) {
        return rankA - rankB;
      }
      return a.email.localeCompare(b.email);
    });
  }

  public getAccountById(accountId: string): StoredAccountRecord | undefined {
    return this.getAccounts().find((a) => a.id === accountId);
  }

  public getAccountByEmail(email: string): StoredAccountRecord | undefined {
    const normalized = email.trim().toLowerCase();
    return this.getAccounts().find((a) => a.email.trim().toLowerCase() === normalized);
  }

  public async getTokensForAccount(
    accountId: string
  ): Promise<{ accessToken?: string; refreshToken?: string; expiryTimestamp?: number }> {
    const detail = this.readDetail(accountId);
    let refreshToken = detail.refreshToken;
    let accessToken = detail.accessToken;
    let expiryTimestamp = detail.expiryTimestamp;

    if ((!refreshToken || !accessToken) && this.secretStorage) {
      try {
        const rawSecret = await this.secretStorage.get(`${SECRET_PREFIX}${accountId}`);
        if (rawSecret) {
          const parsed = JSON.parse(rawSecret) as {
            refreshToken?: string;
            accessToken?: string;
            expiryTimestamp?: number;
          };
          refreshToken = refreshToken || parsed.refreshToken;
          accessToken = accessToken || parsed.accessToken;
          expiryTimestamp = expiryTimestamp ?? parsed.expiryTimestamp;
        }
      } catch {
        // ignore secret storage errors
      }
    }

    return { accessToken, refreshToken, expiryTimestamp };
  }

  public async upsertAccount(input: {
    email: string;
    name?: string;
    customLabel?: string;
    tier?: string;
    projectId?: string;
    accessToken?: string;
    refreshToken?: string;
    expiryTimestamp?: number;
    source: AccountSource;
    markCurrent?: boolean;
  }): Promise<{ account: StoredAccountRecord; created: boolean }> {
    const cleanEmail = input.email.trim();
    if (!cleanEmail) {
      throw new Error("account_email_required");
    }

    const now = Date.now();
    const existing = this.index.accounts.find(
      (a) => a.email.trim().toLowerCase() === cleanEmail.toLowerCase()
    );
    const id = existing?.id || randomUUID();
    const entry: StoredAccountIndexEntry = {
      id,
      email: cleanEmail,
      name: input.name?.trim() || existing?.name,
      customLabel: existing?.customLabel || input.customLabel?.trim() || undefined,
      tier: input.tier || existing?.tier,
      projectId: input.projectId || existing?.projectId,
      isDisabled: existing?.isDisabled ?? false,
      argonSupported: existing?.argonSupported,
      source: existing ? existing.source : input.source,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      quotaUpdatedAt: existing?.quotaUpdatedAt,
      quotaError: existing?.quotaError
    };

    if (existing) {
      this.index.accounts = this.index.accounts.map((a) => (a.id === id ? entry : a));
    } else {
      this.index.accounts.push(entry);
      this.index.order.push(id);
    }

    if (input.markCurrent) {
      this.index.currentAccountId = id;
    }

    const prevDetail = this.readDetail(id);
    const nextDetail: AccountSecretFile = {
      ...prevDetail,
      ...(input.accessToken ? { accessToken: input.accessToken } : {}),
      ...(input.refreshToken ? { refreshToken: input.refreshToken } : {}),
      ...(input.expiryTimestamp !== undefined ? { expiryTimestamp: input.expiryTimestamp } : {})
    };
    this.writeDetail(id, nextDetail);
    this.saveIndex();

    if (this.secretStorage && (nextDetail.refreshToken || nextDetail.accessToken)) {
      await this.secretStorage.store(
        `${SECRET_PREFIX}${id}`,
        JSON.stringify({
          accessToken: nextDetail.accessToken,
          refreshToken: nextDetail.refreshToken,
          expiryTimestamp: nextDetail.expiryTimestamp
        })
      );
    }

    return { account: this.getAccountById(id)!, created: !existing };
  }

  public async updateAccountTokens(
    accountId: string,
    tokens: { accessToken: string; refreshToken?: string; expiryTimestamp: number }
  ): Promise<void> {
    const detail = this.readDetail(accountId);
    const nextDetail: AccountSecretFile = {
      ...detail,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken || detail.refreshToken,
      expiryTimestamp: tokens.expiryTimestamp
    };
    this.writeDetail(accountId, nextDetail);
    this.index.accounts = this.index.accounts.map((a) =>
      a.id === accountId ? { ...a, updatedAt: Date.now() } : a
    );
    this.saveIndex();

    if (this.secretStorage) {
      await this.secretStorage.store(
        `${SECRET_PREFIX}${accountId}`,
        JSON.stringify({
          accessToken: nextDetail.accessToken,
          refreshToken: nextDetail.refreshToken,
          expiryTimestamp: nextDetail.expiryTimestamp
        })
      );
    }
  }

  public updateQuotaSnapshot(
    accountId: string,
    snapshot: {
      tier?: string;
      projectId?: string;
      argonSupported?: boolean;
      isForbidden?: boolean;
      forbiddenReason?: string;
      quotaGroups?: StoredAccountRecord["quotaGroups"];
      models?: StoredAccountRecord["models"];
      aiCredits?: StoredAccountRecord["aiCredits"];
      quotaError?: string;
    }
  ): void {
    const now = Date.now();
    const detail = this.readDetail(accountId);
    const sanitizedGroups =
      snapshot.quotaGroups !== undefined
        ? filterObsoleteArgonGroups(snapshot.quotaGroups)
        : undefined;
    const sanitizedModels =
      snapshot.models !== undefined ? filterObsoleteArgonModels(snapshot.models) : undefined;
    const nextDetail: AccountSecretFile = {
      ...detail,
      ...(sanitizedGroups !== undefined ? { quotaGroups: sanitizedGroups } : {}),
      ...(sanitizedModels !== undefined ? { models: sanitizedModels } : {}),
      ...(snapshot.aiCredits !== undefined ? { aiCredits: snapshot.aiCredits } : {}),
      ...(snapshot.isForbidden !== undefined ? { isForbidden: snapshot.isForbidden } : {}),
      ...(snapshot.forbiddenReason !== undefined ? { forbiddenReason: snapshot.forbiddenReason } : {})
    };
    if (
      (snapshot.isForbidden === false && snapshot.forbiddenReason === undefined) ||
      (snapshot.forbiddenReason !== undefined && snapshot.forbiddenReason.trim() === "")
    ) {
      delete nextDetail.forbiddenReason;
    }
    this.writeDetail(accountId, nextDetail);

    this.index.accounts = this.index.accounts.map((a) =>
      a.id === accountId
        ? {
            ...a,
            tier: snapshot.tier ?? a.tier,
            projectId: snapshot.projectId ?? a.projectId,
            argonSupported: false,
            quotaUpdatedAt: now,
            quotaError: snapshot.quotaError,
            updatedAt: now
          }
        : a
    );
    this.saveIndex();
  }

  public setCurrentAccountId(accountId: string | null): void {
    this.index.currentAccountId = accountId;
    this.saveIndex();
  }

  public syncCurrentEmailFromIde(email: string | undefined): void {
    if (!email) {
      return;
    }
    const matched = this.getAccountByEmail(email);
    if (matched && this.index.currentAccountId !== matched.id) {
      this.index.currentAccountId = matched.id;
      this.saveIndex();
    }
  }

  public resolveAccountByUss(
    tokenInfo: Partial<OAuthTokenPayload> | null | undefined,
    email?: string
  ): StoredAccountRecord | undefined {
    const accounts = this.getAccounts();
    const rt = tokenInfo?.refreshToken?.trim();
    if (rt) {
      const byRt = accounts.find((a) => a.refreshToken?.trim() === rt);
      if (byRt) return byRt;
    }
    const at = tokenInfo?.accessToken?.trim();
    if (at) {
      const byAt = accounts.find((a) => a.accessToken?.trim() === at);
      if (byAt) return byAt;
    }
    const cleanEmail = email?.trim().toLowerCase();
    if (cleanEmail) {
      return accounts.find((a) => a.email.trim().toLowerCase() === cleanEmail);
    }
    return undefined;
  }

  public syncCurrentFromUss(
    tokenInfo: Partial<OAuthTokenPayload> | null | undefined,
    email?: string
  ): StoredAccountRecord | undefined {
    const matched = this.resolveAccountByUss(tokenInfo, email);
    if (matched && this.index.currentAccountId !== matched.id) {
      this.index.currentAccountId = matched.id;
      this.saveIndex();
    }
    return matched;
  }

  public setAccountDisabled(accountId: string, disabled: boolean): void {
    this.index.accounts = this.index.accounts.map((a) =>
      a.id === accountId ? { ...a, isDisabled: disabled, updatedAt: Date.now() } : a
    );
    this.saveIndex();
  }

  public setAccountLabel(accountId: string, label: string): void {
    const clean = label.trim().slice(0, 24);
    const nextLabel = clean || undefined;
    this.index.accounts = this.index.accounts.map((a) =>
      a.id === accountId ? { ...a, customLabel: nextLabel, updatedAt: Date.now() } : a
    );
    this.saveIndex();
  }

  public reorderAccounts(orderedIds: string[]): void {
    const valid = new Set(this.index.accounts.map((a) => a.id));
    const nextOrder = orderedIds.filter((id) => valid.has(id));
    for (const a of this.index.accounts) {
      if (!nextOrder.includes(a.id)) {
        nextOrder.push(a.id);
      }
    }
    this.index.order = nextOrder;
    this.saveIndex();
  }

  public moveAccountInOrder(
    draggedId: string,
    targetId: string,
    position: "before" | "after"
  ): void {
    if (!draggedId || !targetId || draggedId === targetId) {
      return;
    }
    const valid = new Set(this.index.accounts.map((a) => a.id));
    if (!valid.has(draggedId) || !valid.has(targetId)) {
      return;
    }

    // Build complete canonical base order without pinning currentAccountId
    const baseOrder: string[] = [];
    const seen = new Set<string>();
    for (const id of this.index.order) {
      if (valid.has(id) && !seen.has(id)) {
        baseOrder.push(id);
        seen.add(id);
      }
    }
    const missing = this.index.accounts
      .filter((a) => !seen.has(a.id))
      .sort((a, b) => a.email.localeCompare(b.email));
    for (const a of missing) {
      baseOrder.push(a.id);
      seen.add(a.id);
    }

    const withoutDragged = baseOrder.filter((id) => id !== draggedId);
    // If dropped onto the temporarily pinned active account card, place draggedId at index 0
    // of the underlying order WITHOUT moving currentAccountId out of its original slot.
    if (targetId === this.index.currentAccountId) {
      withoutDragged.unshift(draggedId);
      this.index.order = withoutDragged;
      this.saveIndex();
      return;
    }

    const targetIdx = withoutDragged.indexOf(targetId);
    if (targetIdx < 0) {
      return;
    }
    const insertIdx = position === "before" ? targetIdx : targetIdx + 1;
    withoutDragged.splice(insertIdx, 0, draggedId);
    this.index.order = withoutDragged;
    this.saveIndex();
  }

  public async deleteAccount(accountId: string): Promise<void> {
    this.index.accounts = this.index.accounts.filter((a) => a.id !== accountId);
    this.index.order = this.index.order.filter((id) => id !== accountId);
    if (this.index.currentAccountId === accountId) {
      this.index.currentAccountId = null;
    }
    this.saveIndex();
    try {
      fs.rmSync(this.detailPath(accountId), { force: true });
    } catch {
      // ignore
    }
    if (this.secretStorage) {
      try {
        await this.secretStorage.delete(`${SECRET_PREFIX}${accountId}`);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Read-only one-way import from `~/.antigravity_tools/accounts/*.json` and/or
   * `Antigravity2AccountManager/vault.json`. Never writes back to desktop directories.
   */
  public async importFromDesktopReadOnly(): Promise<{ imported: number; updated: number; skipped: number }> {
    let imported = 0;
    let updated = 0;
    let skipped = 0;

    // 1. Read ~/.antigravity_tools/accounts/*.json strictly read-only
    if (fs.existsSync(this.paths.desktopAccountsDir)) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(this.paths.desktopAccountsDir, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const ent of entries) {
        if (!ent.isFile() || !ent.name.endsWith(".json")) {
          continue;
        }
        const filePath = path.join(this.paths.desktopAccountsDir, ent.name);
        const raw = readJsonSafe<DesktopAccountFileRaw>(filePath);
        const email = raw?.email?.trim();
        const refreshToken = raw?.token?.refresh_token?.trim();
        if (!email || !refreshToken) {
          skipped++;
          continue;
        }
        const res = await this.upsertAccount({
          email,
          name: raw?.name,
          customLabel: raw?.custom_label,
          tier: raw?.quota?.subscription_tier,
          accessToken: raw?.token?.access_token,
          refreshToken,
          expiryTimestamp: raw?.token?.expiry_timestamp,
          source: "desktopImport"
        });
        if (res.created) imported++;
        else updated++;
      }
    }

    // 2. Read Antigravity2AccountManager vault.json strictly read-only
    if (fs.existsSync(this.paths.hubManagerVaultPath)) {
      const vault = readJsonSafe<HubVaultRaw>(this.paths.hubManagerVaultPath);
      for (const item of vault?.accounts || []) {
        const email = item?.email?.trim();
        const refreshToken = item?.refresh_token?.trim();
        if (!email || !refreshToken) {
          continue;
        }
        const existing = this.getAccountByEmail(email);
        if (existing && existing.refreshToken === refreshToken) {
          continue;
        }
        const res = await this.upsertAccount({
          email,
          name: item?.name,
          accessToken: item?.access_token,
          refreshToken,
          expiryTimestamp: item?.expiry_timestamp,
          source: "desktopImport"
        });
        if (res.created) imported++;
        else updated++;
      }
    }

    return { imported, updated, skipped };
  }

  /**
   * Captures the currently active Antigravity IDE OAuth session directly from USS memory.
   */
  public async importCurrentIdeSession(
    uss: UssBridge,
    fallbackEmailLookup?: (accessToken: string) => Promise<{ email: string; name?: string }>
  ): Promise<StoredAccountRecord | null> {
    const tokenInfo = await uss.getOAuthTokenInfo();
    if (!tokenInfo?.accessToken || !tokenInfo?.refreshToken) {
      return null;
    }
    const identity = await uss.getCurrentUserIdentity();
    let email = identity.email;
    let name = identity.name;
    if (!email && fallbackEmailLookup) {
      const info = await fallbackEmailLookup(tokenInfo.accessToken);
      email = info.email;
      name = name || info.name;
    }
    if (!email) {
      return null;
    }
    const { account } = await this.upsertAccount({
      email,
      name,
      accessToken: tokenInfo.accessToken,
      refreshToken: tokenInfo.refreshToken,
      expiryTimestamp: tokenInfo.expiryDateSeconds,
      source: "ideSession",
      markCurrent: true
    });
    return account;
  }
}

export async function runOneShotStartupAutoImport(deps: {
  enabled: boolean;
  importAccounts: () => Promise<{ imported: number; updated: number }>;
  resetFlag: () => Promise<void>;
}): Promise<{ ran: boolean; imported: number; updated: number }> {
  if (!deps.enabled) {
    return { ran: false, imported: 0, updated: 0 };
  }
  try {
    const res = await deps.importAccounts();
    return { ran: true, imported: res.imported, updated: res.updated };
  } finally {
    await deps.resetFlag();
  }
}
