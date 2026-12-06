import * as vscode from "vscode";
import { OAuthTokenPayload } from "../types";
import {
  buildOAuthTokenUssPayload,
  buildRawUserStatusUssPayload,
  buildUserStatusSummaryUssPayload,
  firstString,
  parseProtoFields
} from "./protobuf";

export interface UssOAuthPreferencesApi {
  getOAuthTokenInfo?(): Promise<Partial<OAuthTokenPayload> | null | undefined>;
  setOAuthTokenInfo(info: OAuthTokenPayload | null): Promise<void>;
}

export interface UssUserStatusApi {
  getUserStatus?(): Promise<string | Uint8Array | null | undefined>;
  clearUserStatus?(): Promise<void>;
}

export interface UssTopicSubscription {
  getState(): { data?: Record<string, { value?: string }> };
  onDidChange(listener: () => void): vscode.Disposable;
  dispose?(): void;
}

export interface LsClientMachineInfo {
  host?: string;
  resource?: string;
  port?: number;
  csrfToken?: string;
  homeDir?: string;
}

export interface AntigravityUnifiedStateSyncRaw {
  OAuthPreferences?: UssOAuthPreferencesApi;
  UserStatus?: UssUserStatusApi;
  LsClientMachineInfos?: {
    getLsClientMachineInfos?(): Promise<LsClientMachineInfo[]>;
  };
  pushSerializedUpdateIPC?(base64UpdateRequest: string): Promise<void>;
  subscribe?(topic: string): Promise<UssTopicSubscription>;
}

export interface AntigravityCascadeApi {
  openPanel?(): Promise<void> | void;
  togglePanel?(): Promise<void> | void;
}

export interface AntigravityExtensibilityApi {
  sendToAgentPanel?(prompt: string): Promise<void>;
  refreshMcpServers?(): Promise<void>;
}

export class UssBridge {
  private get rawUss(): AntigravityUnifiedStateSyncRaw | undefined {
    return (vscode as unknown as {
      antigravityUnifiedStateSync?: AntigravityUnifiedStateSyncRaw;
    }).antigravityUnifiedStateSync;
  }

  private get rawCascade(): AntigravityCascadeApi | undefined {
    return (vscode as unknown as { Cascade?: AntigravityCascadeApi }).Cascade;
  }

  public get rawExtensibility(): AntigravityExtensibilityApi | undefined {
    return (vscode as unknown as {
      antigravityExtensibility?: AntigravityExtensibilityApi;
    }).antigravityExtensibility;
  }

  public isAvailable(): boolean {
    const uss = this.rawUss;
    return Boolean(
      uss &&
        (typeof uss.OAuthPreferences?.setOAuthTokenInfo === "function" ||
          typeof uss.pushSerializedUpdateIPC === "function")
    );
  }

  public hasPushSerializedUpdate(): boolean {
    return typeof this.rawUss?.pushSerializedUpdateIPC === "function";
  }

  public async getOAuthTokenInfo(): Promise<Partial<OAuthTokenPayload> | null> {
    const uss = this.rawUss;
    if (!uss?.OAuthPreferences?.getOAuthTokenInfo) {
      return null;
    }
    const info = await uss.OAuthPreferences.getOAuthTokenInfo();
    return info ?? null;
  }

  public async setOAuthTokenInfo(info: OAuthTokenPayload | null): Promise<"oauth-preferences" | "serialized-ipc"> {
    const uss = this.rawUss;
    if (!uss) {
      throw new Error("antigravityUnifiedStateSync_unavailable");
    }
    if (typeof uss.OAuthPreferences?.setOAuthTokenInfo === "function") {
      await uss.OAuthPreferences.setOAuthTokenInfo(info);
      return "oauth-preferences";
    }
    if (info && typeof uss.pushSerializedUpdateIPC === "function") {
      await uss.pushSerializedUpdateIPC(buildOAuthTokenUssPayload(info));
      return "serialized-ipc";
    }
    throw new Error("antigravity_oauth_preferences_unavailable");
  }

  public async getUserStatusRawBytes(): Promise<Buffer | null> {
    const raw = await this.rawUss?.UserStatus?.getUserStatus?.();
    if (!raw) {
      return null;
    }
    if (typeof raw === "string") {
      return raw ? Buffer.from(raw, "base64") : null;
    }
    return Buffer.from(raw);
  }

  public async getCurrentUserIdentity(): Promise<{ name?: string; email?: string }> {
    try {
      const bytes = await this.getUserStatusRawBytes();
      if (!bytes || bytes.length === 0) {
        return {};
      }
      const map = parseProtoFields(bytes);
      const name = firstString(map, 3) || undefined;
      const email = firstString(map, 7) || undefined;
      return { name, email };
    } catch {
      return {};
    }
  }

  public async pushUserStatusSummary(name: string, email: string): Promise<void> {
    const uss = this.rawUss;
    if (!uss?.pushSerializedUpdateIPC) {
      throw new Error("antigravity_uss_push_unavailable");
    }
    await uss.pushSerializedUpdateIPC(buildUserStatusSummaryUssPayload(name, email));
  }

  public async pushRawUserStatus(userStatusBytes: Buffer): Promise<void> {
    const uss = this.rawUss;
    if (!uss?.pushSerializedUpdateIPC) {
      throw new Error("antigravity_uss_push_unavailable");
    }
    await uss.pushSerializedUpdateIPC(buildRawUserStatusUssPayload(userStatusBytes));
  }

  public async clearUserStatus(): Promise<void> {
    await this.rawUss?.UserStatus?.clearUserStatus?.();
  }

  public async getLsClientMachineInfos(): Promise<LsClientMachineInfo[]> {
    try {
      const infos = await this.rawUss?.LsClientMachineInfos?.getLsClientMachineInfos?.();
      return Array.isArray(infos) ? infos : [];
    } catch {
      return [];
    }
  }

  public async subscribeIdentityChanges(onChanged: () => void): Promise<vscode.Disposable> {
    const uss = this.rawUss;
    if (!uss?.subscribe) {
      return new vscode.Disposable(() => {});
    }

    let debounceTimer: NodeJS.Timeout | undefined;
    const trigger = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        onChanged();
      }, 250);
    };

    const subs: UssTopicSubscription[] = [];
    const listeners: vscode.Disposable[] = [];
    for (const topic of ["uss-oauth", "uss-userStatus"]) {
      try {
        const sub = await uss.subscribe(topic);
        subs.push(sub);
        listeners.push(sub.onDidChange(trigger));
      } catch {
        // topic unavailable in current host build
      }
    }

    return new vscode.Disposable(() => {
      if (debounceTimer) clearTimeout(debounceTimer);
      for (const l of listeners) l.dispose();
      for (const s of subs) s.dispose?.();
    });
  }

  public async openCascadePanel(): Promise<void> {
    try {
      await this.rawCascade?.openPanel?.();
    } catch {
      // Optional host convenience API
    }
  }

  public async subscribeActiveCascadeIds(
    onChanged: (cascadeIds: string[]) => void
  ): Promise<vscode.Disposable> {
    const uss = this.rawUss;
    if (!uss?.subscribe) {
      return new vscode.Disposable(() => {});
    }

    try {
      const sub = await uss.subscribe("uss-activeCascadeIds");
      const extractIds = (): string[] => {
        const data = sub.getState()?.data;
        if (!data) {
          return [];
        }
        const ids: string[] = [];
        for (const [key, row] of Object.entries(data)) {
          const rawVal = row?.value;
          if (!rawVal) {
            continue;
          }
          const uuidMatch = rawVal.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
            || key.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
          if (uuidMatch) {
            ids.push(uuidMatch[0]);
          } else {
            try {
              const decoded = Buffer.from(rawVal, "base64").toString("utf8");
              const m = decoded.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
              if (m) {
                ids.push(m[0]);
              }
            } catch {
              // ignore non-base64 row
            }
          }
        }
        return Array.from(new Set(ids));
      };

      onChanged(extractIds());
      const listener = sub.onDidChange(() => {
        onChanged(extractIds());
      });

      return new vscode.Disposable(() => {
        listener.dispose();
        sub.dispose?.();
      });
    } catch {
      return new vscode.Disposable(() => {});
    }
  }
}
