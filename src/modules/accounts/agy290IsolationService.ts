import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import * as vscode from "vscode";
import { RawProcessInfo } from "../../core/lsClient";
import { OnlyToolsPaths, readJsonSafe, resolveOnlyToolsPaths, writeJsonAtomicUtf8 } from "../../core/paths";
import { IdeIsolationMode, IdeIsolationStatus } from "../../types";
import { AccountStore } from "./accountStore";
import { OAuthTokenResponse, refreshGoogleAccessToken } from "./oauthClient";

export const AGY_FORCE_FILE_ENV = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE";
export const IDE_APP_DATA_DIR_NAME = "antigravity-ide";
export const IDE_APP_DATA_DIR_ARG = `--app_data_dir=${IDE_APP_DATA_DIR_NAME}`;
export const DEFAULT_ISOLATION_ENABLED = true;
export const AUTO_RECOVER_MAX_ATTEMPTS = 3;
export const AUTO_RECOVER_WINDOW_MS = 600_000;
export const AUTO_HEAL_MAX_ATTEMPTS = 5;
export const AUTO_HEAL_WINDOW_MS = 60_000;

const CLI_LOG_TAIL_BYTES = 64 * 1024;
const TOKEN_REFRESH_LEEWAY_SEC = 120;
const PROCESS_POLL_INTERVAL_MS = 350;

export interface IdeIsolationConfig {
  enabled: boolean;
  updatedAt: string;
  recentRestartTimestamps: number[];
}

export interface AgyHubProcessInfo extends RawProcessInfo {
  appDataDir: string;
  isIsolated: boolean;
}

export interface AgyStoredTokenInput {
  accessToken: string;
  refreshToken: string;
  expiryTimestamp?: number;
  email?: string;
  projectId?: string;
}

export interface AgyStoredTokenPayload {
  token: {
    access_token: string;
    token_type: "Bearer";
    refresh_token: string;
    expiry: string;
  };
  auth_method: "consumer";
  unified?: boolean;
  id_token_email?: string;
  project_id?: string;
}

export interface ParsedIsolatedTokenFile {
  accessToken: string;
  refreshToken: string;
  expiryTimestamp: number | null;
  authMethod: string | null;
  email: string | null;
  projectId: string;
}

export interface CliLogAuthState {
  email: string | null;
  authMethod: string | null;
  fileTokenStorageActive: boolean;
  unauthenticated?: boolean;
  logoutRequested?: boolean;
  authFailureReason?:
    | "no-token"
    | "ineligible"
    | "verification-required"
    | "tos-violation"
    | "unauthenticated"
    | null;
  verificationUrl?: string | null;
}

export type IsolationHealReason = "startup" | "watcher" | "poll" | "focus" | "manual";

export interface IsolationHealResult {
  healed: boolean;
  skippedReason?:
    | "busy"
    | "disabled"
    | "already-present"
    | "logout-requested"
    | "rate-limited"
    | "no-account"
    | "write-failed";
  email?: string;
  authSynced?: boolean;
  error?: string;
}

export type IsolationSwitchStage =
  | "writing-token"
  | "syncing-auth"
  | "restarting-hub"
  | "syncing-models";

export type IsolationAuthFailureKind =
  | "ineligible"
  | "verification-required"
  | "tos-violation"
  | "missing-token"
  | "unauthenticated";

export interface IsolationSwitchResult {
  accountId: string;
  email: string;
  method: "in-place-sync" | "hub-restart" | "reload-fallback" | "auth-restricted";
  reason?: string;
  killedPids: number[];
  newPids: number[];
  confirmed: boolean;
  cliLogEmail?: string | null;
  userStatusSynced?: boolean;
  modelCount?: number;
  tierName?: string | null;
  authFailureKind?: IsolationAuthFailureKind;
  authFailureMessage?: string;
  verificationUrl?: string;
}

export interface IsolationToggleResult {
  enabled: boolean;
  needsReload: boolean;
  syncedEmail?: string | null;
  status: IdeIsolationStatus;
}

export interface Agy290IsolationDeps {
  getConfigServerArgs?: () => string[];
  updateConfigServerArgs?: (args: string[]) => Promise<void>;
  hasAgyExtension?: () => boolean;
  executeReloadWindow?: () => Promise<void>;
  queryHubProcesses?: () => Promise<AgyHubProcessInfo[]>;
  killPid?: (pid: number) => Promise<void>;
  triggerGetAuthStatus?: () => Promise<unknown>;
  queryHubUserStatus?: () => Promise<unknown>;
  userStatusConfirmTimeoutMs?: number;
  refreshToken?: (refreshToken: string) => Promise<OAuthTokenResponse>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  waitForProcessRecoveryTimeoutMs?: number;
  cliLogConfirmGraceMs?: number;
  currentProcessPid?: number;
  env?: NodeJS.ProcessEnv;
  outputLog?: (message: string) => void;
}

/**
 * Extracts the LAST value of a CLI flag (e.g. `--app_data_dir=antigravity-ide`).
 * Go's flag parser lets later flags override earlier defaults, so matching the last
 * occurrence accurately reflects what `agy.exe` uses at runtime.
 */
export function extractLastCliFlagValue(commandLine: string, flagName: string): string | null {
  if (!commandLine || !flagName) {
    return null;
  }
  const cleanName = flagName.replace(/^-+/, "");
  const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(?:^|\\s)--${escaped}(?:=|\\s+)(?:"([^"]+)"|'([^']+)'|(\\S+))`,
    "g"
  );
  let lastValue: string | null = null;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(commandLine)) !== null) {
    const val = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (val) {
      lastValue = val;
    }
  }
  return lastValue;
}

function parseCsvLine(line: string): string[] {
  const cols: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      cols.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cols.push(current);
  return cols;
}

/**
 * Parses CSV output (from PowerShell `ConvertTo-Csv` or WMIC `/format:csv`) and returns
 * ONLY `agy.exe --hub` processes. Explicitly excludes `language_server` processes so we
 * never touch Antigravity 2.0 Hub.
 */
export function parseAgyWmicCsv(csvText: string): RawProcessInfo[] {
  if (!csvText) {
    return [];
  }
  const lines = csvText
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return [];
  }

  let cmdIdx = -1;
  let pidIdx = -1;
  let ppidIdx = -1;
  let startRow = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const headers = parseCsvLine(lines[i]).map((h) => h.trim().toLowerCase());
    const foundCmd = headers.indexOf("commandline");
    const foundPid = headers.indexOf("processid");
    if (foundCmd >= 0 && foundPid >= 0) {
      cmdIdx = foundCmd;
      pidIdx = foundPid;
      ppidIdx = headers.indexOf("parentprocessid");
      startRow = i + 1;
      break;
    }
  }

  if (cmdIdx < 0 || pidIdx < 0) {
    return [];
  }

  const results: RawProcessInfo[] = [];
  for (let i = startRow; i < lines.length; i += 1) {
    const cols = parseCsvLine(lines[i]);
    if (cols.length <= Math.max(cmdIdx, pidIdx)) {
      continue;
    }
    const commandLine = cols[cmdIdx]?.trim() ?? "";
    const pid = Number.parseInt((cols[pidIdx] ?? "").trim(), 10);
    if (!commandLine || !Number.isFinite(pid) || pid <= 0) {
      continue;
    }
    if (/language_server/i.test(commandLine)) {
      continue;
    }
    if (!/(?:^|[\\/\s"'])agy(?:\.exe)?(?:["'\s]|$)/i.test(commandLine)) {
      continue;
    }
    if (!/(?:^|\s)--hub(?:\s|=|$)/i.test(commandLine)) {
      continue;
    }
    const parentPidRaw = ppidIdx >= 0 ? Number.parseInt((cols[ppidIdx] ?? "").trim(), 10) : NaN;
    results.push({
      pid,
      parentPid: Number.isFinite(parentPidRaw) && parentPidRaw > 0 ? parentPidRaw : undefined,
      commandLine
    });
  }
  return results;
}

export function parseAgyHubProcesses(csvText: string): AgyHubProcessInfo[] {
  return parseAgyWmicCsv(csvText).map((proc) => {
    const appDataDir = extractLastCliFlagValue(proc.commandLine, "app_data_dir") ?? "antigravity";
    return {
      ...proc,
      appDataDir,
      isIsolated: appDataDir === IDE_APP_DATA_DIR_NAME
    };
  });
}

function normalizeEpochSeconds(ts?: number): number {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) {
    return Math.floor(Date.now() / 1000) + 3600;
  }
  return ts > 1e12 ? Math.floor(ts / 1000) : Math.floor(ts);
}

/**
 * Builds the `codeassistclient.StoredToken` JSON payload expected by `agy.exe --hub`.
 * Consumer OAuth MUST omit `unified` (which triggers internal Corp staging OAuth config)
 * and uses `project_id` + `id_token_email` per Go struct JSON tags.
 */
export function buildAgyStoredTokenJson(input: AgyStoredTokenInput): AgyStoredTokenPayload {
  const expirySec = normalizeEpochSeconds(input.expiryTimestamp);
  const payload: AgyStoredTokenPayload = {
    token: {
      access_token: input.accessToken,
      token_type: "Bearer",
      refresh_token: input.refreshToken,
      expiry: new Date(expirySec * 1000).toISOString()
    },
    auth_method: "consumer"
  };
  const email = input.email?.trim();
  if (email) {
    payload.id_token_email = email;
  }
  const projectId = input.projectId?.trim();
  if (projectId) {
    payload.project_id = projectId;
  }
  return payload;
}

export async function readIsolatedTokenFile(filePath: string): Promise<ParsedIsolatedTokenFile | null> {
  const raw = await readJsonSafe<Partial<AgyStoredTokenPayload> & { project?: string }>(filePath);
  if (!raw || typeof raw !== "object" || !raw.token || typeof raw.token !== "object") {
    return null;
  }
  const accessToken = typeof raw.token.access_token === "string" ? raw.token.access_token : "";
  const refreshToken = typeof raw.token.refresh_token === "string" ? raw.token.refresh_token : "";
  if (!accessToken && !refreshToken) {
    return null;
  }
  let expiryTimestamp: number | null = null;
  if (typeof raw.token.expiry === "string" && raw.token.expiry.trim()) {
    const parsedMs = Date.parse(raw.token.expiry);
    if (Number.isFinite(parsedMs)) {
      expiryTimestamp = Math.floor(parsedMs / 1000);
    }
  }
  const email =
    typeof raw.id_token_email === "string" && raw.id_token_email.trim()
      ? raw.id_token_email.trim()
      : null;
  const projectId =
    typeof raw.project_id === "string"
      ? raw.project_id
      : typeof raw.project === "string"
        ? raw.project
        : "";
  return {
    accessToken,
    refreshToken,
    expiryTimestamp,
    authMethod: typeof raw.auth_method === "string" ? raw.auth_method : null,
    email,
    projectId
  };
}

/**
 * Parses the latest startup section of `~/.gemini/antigravity-ide/cli.log` to determine
 * whether file token storage was activated and which email `agy.exe` authenticated as.
 */
export function parseCliLogAuthState(logTailText: string): CliLogAuthState {
  if (!logTailText) {
    return {
      email: null,
      authMethod: null,
      fileTokenStorageActive: false,
      unauthenticated: false,
      logoutRequested: false,
      authFailureReason: null,
      verificationUrl: null
    };
  }

  let latestSection = logTailText;
  const markers = [
    "Creating CLI server backend:",
    "CLI app data directory:",
    "Starting language server process with pid"
  ];
  let latestMarkerIdx = -1;
  for (const marker of markers) {
    const idx = logTailText.lastIndexOf(marker);
    if (idx > latestMarkerIdx) {
      latestMarkerIdx = idx;
    }
  }
  if (latestMarkerIdx >= 0) {
    latestSection = logTailText.slice(latestMarkerIdx);
  }

  const fileTokenStorageActive =
    /Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set/i.test(
      latestSection
    );

  let latestEmail: string | null = null;
  let latestMethod: string | null = null;
  let latestMatchPos = -1;
  let lastPositiveAuthPos = -1;
  let lastNegativeAuthPos = -1;
  let lastLogoutPos = -1;
  let latestNegReason: CliLogAuthState["authFailureReason"] = null;

  const applyRegex = /applyAuthResult:\s*email=([^\s,;\r\n]*)(?:,\s*authMethod=([^\s,;\r\n]+))?/g;
  let match: RegExpExecArray | null;
  while ((match = applyRegex.exec(latestSection)) !== null) {
    if (match.index >= latestMatchPos) {
      latestMatchPos = match.index;
      const email = (match[1] ?? "").trim();
      latestEmail = email || null;
      latestMethod = (match[2] ?? "").trim() || null;
    }
    if ((match[1] ?? "").trim()) {
      if (match.index >= lastPositiveAuthPos) {
        lastPositiveAuthPos = match.index;
      }
    }
  }

  const oauthRegex = /OAuth:\s*authenticated successfully as\s+([^\s,;\r\n]+)/g;
  while ((match = oauthRegex.exec(latestSection)) !== null) {
    if (match.index >= latestMatchPos) {
      latestMatchPos = match.index;
      latestEmail = (match[1] ?? "").trim() || null;
    }
    if ((match[1] ?? "").trim() && match.index >= lastPositiveAuthPos) {
      lastPositiveAuthPos = match.index;
    }
  }

  const posStatusRegex =
    /\[auth-status\][^\r\n]*(?:rpc=get_auth_status[^\r\n]*valid=true|rpc=has_auth_token[^\r\n]*has_token=true)/gi;
  while ((match = posStatusRegex.exec(latestSection)) !== null) {
    if (match.index >= lastPositiveAuthPos) {
      lastPositiveAuthPos = match.index;
    }
  }

  const negStatusRegex =
    /(?:\[auth-status\][^\r\n]*(?:reason=no_token|rpc=get_auth_status[^\r\n]*valid=false|rpc=has_auth_token[^\r\n]*has_token=false)|You are not logged into Antigravity\.)/gi;
  while ((match = negStatusRegex.exec(latestSection)) !== null) {
    if (match.index >= lastNegativeAuthPos) {
      lastNegativeAuthPos = match.index;
      const line = match[0];
      if (/reason=ineligible/i.test(line)) {
        latestNegReason = "ineligible";
      } else if (/reason=(?:verification_required|validation_required)/i.test(line)) {
        latestNegReason = "verification-required";
      } else if (/reason=tos_violation/i.test(line)) {
        latestNegReason = "tos-violation";
      } else if (/reason=no_token|has_token=false|You are not logged into Antigravity\./i.test(line)) {
        latestNegReason = "no-token";
      } else {
        latestNegReason = "unauthenticated";
      }
    }
  }

  const logoutRegex = /logout_requested/gi;
  while ((match = logoutRegex.exec(latestSection)) !== null) {
    if (match.index >= lastLogoutPos) {
      lastLogoutPos = match.index;
    }
  }

  let lastValidationUrl: string | null = null;
  let lastValidationPos = -1;
  const valUrlRegex = /"validation_url"\s*:\s*"(https:\/\/[^"\s]+)"/gi;
  while ((match = valUrlRegex.exec(latestSection)) !== null) {
    if (match.index >= lastValidationPos) {
      lastValidationPos = match.index;
      lastValidationUrl = match[1].replace(/\\u0026/gi, "&");
    }
  }

  let lastValidationReasonPos = -1;
  const valReasonRegex = /"reason"\s*:\s*"VALIDATION_REQUIRED"/gi;
  while ((match = valReasonRegex.exec(latestSection)) !== null) {
    if (match.index >= lastValidationReasonPos) {
      lastValidationReasonPos = match.index;
    }
  }

  const unauthenticated = lastNegativeAuthPos >= 0 && lastNegativeAuthPos > lastPositiveAuthPos;
  let authFailureReason: CliLogAuthState["authFailureReason"] = null;
  let verificationUrl: string | null = null;
  if (unauthenticated) {
    authFailureReason = latestNegReason ?? "unauthenticated";
    if (authFailureReason === "unauthenticated" && lastValidationReasonPos > lastPositiveAuthPos) {
      authFailureReason = "verification-required";
    }
    if (
      (authFailureReason === "ineligible" || authFailureReason === "verification-required") &&
      lastValidationUrl &&
      lastValidationPos > lastPositiveAuthPos
    ) {
      verificationUrl = lastValidationUrl;
    }
  }

  return {
    email: latestEmail,
    authMethod: latestMethod,
    fileTokenStorageActive,
    unauthenticated,
    logoutRequested: lastLogoutPos >= 0 && lastLogoutPos > lastPositiveAuthPos,
    authFailureReason,
    verificationUrl
  };
}

/**
 * Merges or removes `--app_data_dir=antigravity-ide` inside `antigravity.serverArgs`
 * while preserving unrelated user arguments.
 */
export function mergeIsolationServerArgs(
  existingArgs: readonly string[] | undefined,
  enable: boolean
): string[] {
  const source = Array.isArray(existingArgs)
    ? existingArgs.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];

  if (enable) {
    const cleaned: string[] = [];
    for (let i = 0; i < source.length; i += 1) {
      const arg = source[i];
      if (/^--app_data_dir=/i.test(arg)) {
        continue;
      }
      if (/^--app_data_dir$/i.test(arg)) {
        if (i + 1 < source.length && !source[i + 1].startsWith("--")) {
          i += 1;
        }
        continue;
      }
      cleaned.push(arg);
    }
    cleaned.push(IDE_APP_DATA_DIR_ARG);
    return cleaned;
  }

  const cleaned: string[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const arg = source[i];
    if (arg === IDE_APP_DATA_DIR_ARG) {
      continue;
    }
    if (/^--app_data_dir$/i.test(arg) && source[i + 1] === IDE_APP_DATA_DIR_NAME) {
      i += 1;
      continue;
    }
    cleaned.push(arg);
  }
  return cleaned;
}

export function hasIsolationConfigFileSync(
  paths: OnlyToolsPaths = resolveOnlyToolsPaths()
): boolean {
  return fs.existsSync(paths.isolationConfigPath);
}

/**
 * Synchronously checks `ide-isolation.json` at Extension Host startup BEFORE `activate()`
 * triggers downstream work so `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` only lives inside
 * IDE Extension Host's `process.env` (never Windows global environment variables).
 * Defaults to ON on fresh installs unless explicitly disabled (`enabled: false`).
 */
export function bootstrapAgyIsolationEnvSync(
  paths: OnlyToolsPaths = resolveOnlyToolsPaths(),
  env: NodeJS.ProcessEnv = process.env
): { enabled: boolean; applied: boolean } {
  if (!fs.existsSync(paths.isolationConfigPath)) {
    if (DEFAULT_ISOLATION_ENABLED) {
      env[AGY_FORCE_FILE_ENV] = "true";
      return { enabled: true, applied: true };
    }
    return { enabled: false, applied: false };
  }
  try {
    const raw = fs.readFileSync(paths.isolationConfigPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as Partial<IdeIsolationConfig>;
    const enabled =
      typeof parsed?.enabled === "boolean" ? parsed.enabled : DEFAULT_ISOLATION_ENABLED;
    if (enabled) {
      env[AGY_FORCE_FILE_ENV] = "true";
      return { enabled: true, applied: true };
    }
  } catch {
    // Unreadable or malformed config falls back safely without modifying env
  }
  return { enabled: false, applied: false };
}

function readTailUtf8Sync(filePath: string, maxBytes: number): string {
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) {
    return "";
  }
  const bytesToRead = Math.min(stat.size, maxBytes);
  const startOffset = stat.size - bytesToRead;
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(bytesToRead);
    const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, startOffset);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function execFileUtf8(command: string, args: string[], timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { windowsHide: true, timeout: timeoutMs, encoding: "utf8", maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr?.trim() || error.message));
          return;
        }
        resolve(stdout ?? "");
      }
    );
  });
}

async function defaultQueryAgyHubProcesses(): Promise<AgyHubProcessInfo[]> {
  if (process.platform !== "win32") {
    return [];
  }
  try {
    const psScript = [
      "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);",
      "Get-CimInstance Win32_Process -Filter \"Name='agy.exe'\" |",
      "Select-Object CommandLine,ProcessId,ParentProcessId |",
      "ConvertTo-Csv -NoTypeInformation"
    ].join(" ");
    const stdout = await execFileUtf8("powershell.exe", ["-NoProfile", "-Command", psScript]);
    return parseAgyHubProcesses(stdout);
  } catch {
    try {
      const stdout = await execFileUtf8("wmic", [
        "process",
        "where",
        "name='agy.exe'",
        "get",
        "CommandLine,ParentProcessId,ProcessId",
        "/format:csv"
      ]);
      return parseAgyHubProcesses(stdout);
    } catch {
      return [];
    }
  }
}

function isProcessNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  if (code === "ESRCH" || code === "ENOENT") {
    return true;
  }
  const msg = String((err as { message?: unknown }).message ?? err).toLowerCase();
  return (
    msg.includes("esrch") ||
    msg.includes("not found") ||
    msg.includes("no running instance") ||
    msg.includes("找不到") ||
    msg.includes("没有找到")
  );
}

async function defaultKillPid(pid: number): Promise<void> {
  if (process.platform === "win32") {
    try {
      await execFileUtf8("taskkill", ["/PID", String(pid), "/T", "/F"]);
      return;
    } catch (taskkillErr) {
      if (isProcessNotFoundError(taskkillErr)) {
        return;
      }
      try {
        process.kill(pid);
      } catch (killErr) {
        if (!isProcessNotFoundError(killErr)) {
          throw killErr;
        }
      }
      return;
    }
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch (killErr) {
    if (!isProcessNotFoundError(killErr)) {
      throw killErr;
    }
  }
}

interface HubDaemonDiscovery {
  pid?: number;
  httpPort?: number;
  httpsPort?: number;
  csrfToken?: string;
}

function postJsonRpcLocal(
  protocol: "http" | "https",
  port: number,
  rpcPath: string,
  csrfToken: string,
  timeoutMs = 3000
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const body = "{}";
    const mod = protocol === "https" ? https : http;
    const req = mod.request(
      {
        hostname: "127.0.0.1",
        port,
        path: rpcPath,
        method: "POST",
        timeout: timeoutMs,
        ...(protocol === "https" ? { rejectUnauthorized: false } : {}),
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "Content-Length": String(Buffer.byteLength(body)),
          ...(csrfToken ? { "x-codeium-csrf-token": csrfToken } : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const code = res.statusCode ?? 0;
          if (code >= 200 && code < 300) {
            try {
              resolve(text ? JSON.parse(text) : {});
            } catch {
              resolve({ rawText: text });
            }
          } else {
            reject(new Error(`hub_rpc_http_${code}: ${text.slice(0, 160)}`));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("hub_rpc_timeout")));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function queryIsolatedHubRpc(
  ideAppDataDir: string,
  targetPids: number[],
  methodPath: string
): Promise<unknown> {
  const daemonDir = path.join(ideAppDataDir, "daemon");
  if (!fs.existsSync(daemonDir)) {
    throw new Error("no_isolated_daemon_dir");
  }
  const files = fs
    .readdirSync(daemonDir)
    .filter((f) => /^hub_.*\.json$/i.test(f))
    .map((f) => {
      const fullPath = path.join(daemonDir, f);
      return { fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const pidSet = new Set(targetPids);
  const candidates: HubDaemonDiscovery[] = [];
  for (const item of files) {
    const parsed = await readJsonSafe<HubDaemonDiscovery>(item.fullPath);
    if (parsed && (parsed.httpPort || parsed.httpsPort)) {
      candidates.push(parsed);
    }
  }
  candidates.sort((a, b) => {
    const aMatch = a.pid && pidSet.has(a.pid) ? 1 : 0;
    const bMatch = b.pid && pidSet.has(b.pid) ? 1 : 0;
    return bMatch - aMatch;
  });

  let lastErr: Error | null = null;
  for (const hub of candidates) {
    const csrf = hub.csrfToken ?? "";
    if (hub.httpPort && hub.httpPort > 0) {
      try {
        return await postJsonRpcLocal("http", hub.httpPort, methodPath, csrf);
      } catch (err) {
        lastErr = err as Error;
      }
    }
    if (hub.httpsPort && hub.httpsPort > 0) {
      try {
        return await postJsonRpcLocal("https", hub.httpsPort, methodPath, csrf);
      } catch (err) {
        lastErr = err as Error;
      }
    }
  }
  throw lastErr ?? new Error("no_isolated_hub_rpc_available");
}

async function queryHubGetAuthStatusRpc(
  ideAppDataDir: string,
  targetPids: number[]
): Promise<unknown> {
  return queryIsolatedHubRpc(
    ideAppDataDir,
    targetPids,
    "/exa.language_server_pb.LanguageServerService/GetAuthStatus"
  );
}

/**
 * Extracts email, tier display name and active model count from an isolated Hub `GetUserStatus` response.
 */
export function parseHubUserStatusSync(payload: unknown): {
  email: string | null;
  tierName: string | null;
  modelCount: number;
} {
  if (!payload || typeof payload !== "object") {
    return { email: null, tierName: null, modelCount: 0 };
  }
  const root = payload as Record<string, unknown>;
  const us =
    root.userStatus && typeof root.userStatus === "object"
      ? (root.userStatus as Record<string, unknown>)
      : root;

  const emailRaw = typeof us.email === "string" ? us.email.trim() : "";
  const email = emailRaw.includes("@") ? emailRaw : null;

  const userTier =
    us.userTier && typeof us.userTier === "object"
      ? (us.userTier as Record<string, unknown>)
      : null;
  const planInfo =
    us.planStatus &&
    typeof us.planStatus === "object" &&
    (us.planStatus as Record<string, unknown>).planInfo &&
    typeof (us.planStatus as Record<string, unknown>).planInfo === "object"
      ? ((us.planStatus as Record<string, unknown>).planInfo as Record<string, unknown>)
      : null;

  const tierRaw =
    (typeof userTier?.name === "string" && userTier.name.trim()) ||
    (typeof planInfo?.planName === "string" && planInfo.planName.trim()) ||
    (typeof userTier?.id === "string" && userTier.id.trim()) ||
    "";
  const tierName = tierRaw || null;

  const modelCfg =
    us.cascadeModelConfigData && typeof us.cascadeModelConfigData === "object"
      ? (us.cascadeModelConfigData as Record<string, unknown>)
      : null;
  const cfgs = Array.isArray(modelCfg?.clientModelConfigs)
    ? (modelCfg.clientModelConfigs as Array<Record<string, unknown>>)
    : [];
  const enabledCount = cfgs.filter((item) => item && item.disabled !== true).length;
  const modelCount = enabledCount > 0 ? enabledCount : cfgs.length;

  return { email, tierName, modelCount };
}

function extractEmailFromAuthStatusPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const obj = payload as Record<string, unknown>;
  const direct = obj.email;
  if (typeof direct === "string" && direct.includes("@")) {
    return direct.trim();
  }
  for (const key of ["authResult", "auth_result", "user", "userStatus", "user_status"]) {
    const nested = extractEmailFromAuthStatusPayload(obj[key]);
    if (nested) {
      return nested;
    }
  }
  return null;
}

export interface AuthStatusDiagnosis {
  unauthenticated: boolean;
  authRestricted: boolean;
  authFailureKind?: IsolationAuthFailureKind;
  uiMessage?: string;
  verificationUrl?: string;
  appealUrl?: string;
  email: string | null;
}

function readFirstNonEmptyString(
  obj: Record<string, unknown> | undefined | null,
  keys: string[]
): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const val = obj[k];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

/**
 * Diagnoses both `antigravity.internal.getAuthStatus` summaries and raw `GetAuthStatus`
 * Protobuf JSON responses (where proto3 omits `hasValidAuth: false` and sets
 * `ineligible` / `verificationRequired` / `tosViolation`).
 */
export function parseAuthStatusDiagnosis(payload: unknown): AuthStatusDiagnosis {
  const email = extractEmailFromAuthStatusPayload(payload);
  if (!payload || typeof payload !== "object") {
    return { unauthenticated: false, authRestricted: false, email };
  }

  const root = payload as Record<string, unknown>;
  const candidates: Array<Record<string, unknown>> = [root];
  for (const key of ["authResult", "auth_result"]) {
    const nested = root[key];
    if (nested && typeof nested === "object") {
      candidates.push(nested as Record<string, unknown>);
    }
  }

  for (const obj of candidates) {
    const uiMessage = readFirstNonEmptyString(obj, ["uiMessage", "ui_message"]);
    const failureDetails =
      (obj.failureDetails && typeof obj.failureDetails === "object"
        ? (obj.failureDetails as Record<string, unknown>)
        : null) ??
      (obj.failure_details && typeof obj.failure_details === "object"
        ? (obj.failure_details as Record<string, unknown>)
        : null);
    const failureCaseRaw =
      readFirstNonEmptyString(obj, ["failureCase", "failure_case"]) ??
      readFirstNonEmptyString(failureDetails, ["case"]);
    const failureValue =
      failureDetails?.value && typeof failureDetails.value === "object"
        ? (failureDetails.value as Record<string, unknown>)
        : null;

    const verifReqObj =
      (obj.verificationRequired && typeof obj.verificationRequired === "object"
        ? (obj.verificationRequired as Record<string, unknown>)
        : null) ??
      (obj.verification_required && typeof obj.verification_required === "object"
        ? (obj.verification_required as Record<string, unknown>)
        : null);
    const ineligibleObj =
      obj.ineligible && typeof obj.ineligible === "object"
        ? (obj.ineligible as Record<string, unknown>)
        : null;
    const tosObj =
      (obj.tosViolation && typeof obj.tosViolation === "object"
        ? (obj.tosViolation as Record<string, unknown>)
        : null) ??
      (obj.tos_violation && typeof obj.tos_violation === "object"
        ? (obj.tos_violation as Record<string, unknown>)
        : null);

    const topVerifUrl = readFirstNonEmptyString(obj, [
      "verificationUrl",
      "verification_url",
      "validationUrl",
      "validation_url"
    ]);
    const topAppealUrl = readFirstNonEmptyString(obj, ["appealUrl", "appeal_url"]);

    if (failureCaseRaw === "verificationRequired" || verifReqObj) {
      const verificationUrl =
        readFirstNonEmptyString(verifReqObj ?? failureValue, [
          "verificationUrl",
          "verification_url",
          "validationUrl",
          "validation_url"
        ]) ?? topVerifUrl;
      return {
        unauthenticated: true,
        authRestricted: true,
        authFailureKind: "verification-required",
        uiMessage,
        verificationUrl,
        appealUrl: topAppealUrl,
        email
      };
    }

    if (failureCaseRaw === "ineligible" || ineligibleObj) {
      const verificationUrl =
        readFirstNonEmptyString(ineligibleObj ?? failureValue, [
          "verificationUrl",
          "verification_url",
          "validationUrl",
          "validation_url"
        ]) ?? topVerifUrl;
      return {
        unauthenticated: true,
        authRestricted: true,
        authFailureKind: "ineligible",
        uiMessage,
        verificationUrl,
        appealUrl: topAppealUrl,
        email
      };
    }

    if (failureCaseRaw === "tosViolation" || tosObj) {
      const appealUrl =
        readFirstNonEmptyString(tosObj ?? failureValue, ["appealUrl", "appeal_url"]) ??
        topAppealUrl;
      return {
        unauthenticated: true,
        authRestricted: true,
        authFailureKind: "tos-violation",
        uiMessage,
        verificationUrl: topVerifUrl ?? appealUrl,
        appealUrl,
        email
      };
    }

    if (
      uiMessage &&
      obj.hasValidAuth !== true &&
      obj.has_valid_auth !== true &&
      /verify your account|not eligible for antigravity|validation_required/i.test(uiMessage)
    ) {
      return {
        unauthenticated: true,
        authRestricted: true,
        authFailureKind: "ineligible",
        uiMessage,
        verificationUrl: topVerifUrl ?? topAppealUrl,
        appealUrl: topAppealUrl,
        email
      };
    }
  }

  for (const obj of candidates) {
    if (
      obj.signedIn === false ||
      obj.signed_in === false ||
      obj.hasToken === false ||
      obj.has_token === false ||
      obj.valid === false ||
      obj.hasValidAuth === false ||
      obj.has_valid_auth === false
    ) {
      return {
        unauthenticated: true,
        authRestricted: false,
        authFailureKind: "unauthenticated",
        uiMessage: readFirstNonEmptyString(obj, ["uiMessage", "ui_message"]),
        email
      };
    }
  }

  const errStr = JSON.stringify(root).toLowerCase();
  if (errStr.includes("not logged into antigravity") || errStr.includes("no stored token")) {
    return {
      unauthenticated: true,
      authRestricted: false,
      authFailureKind: "missing-token",
      email
    };
  }

  return { unauthenticated: false, authRestricted: false, email };
}

function isAuthStatusExplicitlyUnauthenticated(payload: unknown): boolean {
  return parseAuthStatusDiagnosis(payload).unauthenticated;
}

function defaultHasAgyExtension(): boolean {
  try {
    if (vscode.extensions?.getExtension?.("google.google-antigravity")) {
      return true;
    }
    const appRoot = vscode.env?.appRoot;
    if (appRoot) {
      return fs.existsSync(path.join(appRoot, "extensions", "agy", "package.json"));
    }
  } catch {
    // Fallback below
  }
  return false;
}

export class Agy290IsolationService {
  private readonly paths: OnlyToolsPaths;
  private readonly accountStore: AccountStore;
  private readonly deps: Required<
    Pick<
      Agy290IsolationDeps,
      | "getConfigServerArgs"
      | "updateConfigServerArgs"
      | "hasAgyExtension"
      | "executeReloadWindow"
      | "queryHubProcesses"
      | "killPid"
      | "triggerGetAuthStatus"
      | "userStatusConfirmTimeoutMs"
      | "refreshToken"
      | "now"
      | "sleep"
      | "waitForProcessRecoveryTimeoutMs"
      | "cliLogConfirmGraceMs"
      | "currentProcessPid"
      | "env"
    >
  > & { queryHubUserStatus?: () => Promise<unknown> };
  private readonly outputLog?: (message: string) => void;
  private switchInProgress = false;
  private disablingInProgress = false;
  private healInProgress = false;
  private recentHealTimestamps: number[] = [];

  constructor(paths: OnlyToolsPaths, accountStore: AccountStore, deps: Agy290IsolationDeps = {}) {
    this.paths = paths;
    this.accountStore = accountStore;
    this.outputLog = deps.outputLog;
    const defaultQueryUserStatus =
      deps.triggerGetAuthStatus !== undefined
        ? undefined
        : async () => {
            const hubs = await (deps.queryHubProcesses ?? defaultQueryAgyHubProcesses)();
            const isolatedPids = hubs.filter((h) => h.isIsolated).map((h) => h.pid);
            return await queryIsolatedHubRpc(
              this.paths.ideAppDataDir,
              isolatedPids,
              "/exa.language_server_pb.LanguageServerService/GetUserStatus"
            );
          };
    this.deps = {
      getConfigServerArgs:
        deps.getConfigServerArgs ??
        (() => vscode.workspace.getConfiguration("antigravity").get<string[]>("serverArgs", [])),
      updateConfigServerArgs:
        deps.updateConfigServerArgs ??
        (async (args: string[]) => {
          await vscode.workspace
            .getConfiguration("antigravity")
            .update("serverArgs", args, vscode.ConfigurationTarget.Global);
        }),
      hasAgyExtension: deps.hasAgyExtension ?? defaultHasAgyExtension,
      executeReloadWindow:
        deps.executeReloadWindow ??
        (async () => {
          await vscode.commands.executeCommand("workbench.action.reloadWindow");
        }),
      queryHubProcesses: deps.queryHubProcesses ?? defaultQueryAgyHubProcesses,
      killPid: deps.killPid ?? defaultKillPid,
      triggerGetAuthStatus:
        deps.triggerGetAuthStatus ??
        (async () => {
          try {
            const cmdRes = await vscode.commands.executeCommand("antigravity.internal.getAuthStatus");
            if (cmdRes !== undefined) {
              return cmdRes;
            }
          } catch {
            // Command may reject or return nothing; fall back to local isolated Hub RPC
          }
          const hubs = await (deps.queryHubProcesses ?? defaultQueryAgyHubProcesses)();
          const isolatedPids = hubs.filter((h) => h.isIsolated).map((h) => h.pid);
          return await queryHubGetAuthStatusRpc(this.paths.ideAppDataDir, isolatedPids);
        }),
      queryHubUserStatus: deps.queryHubUserStatus ?? defaultQueryUserStatus,
      userStatusConfirmTimeoutMs: deps.userStatusConfirmTimeoutMs ?? 8_000,
      refreshToken: deps.refreshToken ?? refreshGoogleAccessToken,
      now: deps.now ?? (() => Date.now()),
      sleep: deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms))),
      waitForProcessRecoveryTimeoutMs: deps.waitForProcessRecoveryTimeoutMs ?? 12_000,
      cliLogConfirmGraceMs: deps.cliLogConfirmGraceMs ?? 2_000,
      currentProcessPid: deps.currentProcessPid ?? process.pid,
      env: deps.env ?? process.env
    };
  }

  public isSwitching(): boolean {
    return this.switchInProgress;
  }

  public getCliLogPath(): string {
    return path.join(this.paths.ideAppDataDir, "cli.log");
  }

  public async readConfig(): Promise<IdeIsolationConfig> {
    const configExists = fs.existsSync(this.paths.isolationConfigPath);
    const raw = await readJsonSafe<Partial<IdeIsolationConfig>>(this.paths.isolationConfigPath);
    const nowMs = this.deps.now();
    const recentRestartTimestamps = Array.isArray(raw?.recentRestartTimestamps)
      ? raw.recentRestartTimestamps.filter(
          (ts): ts is number =>
            typeof ts === "number" && Number.isFinite(ts) && ts >= nowMs - AUTO_RECOVER_WINDOW_MS
        )
      : [];
    const enabled = !configExists
      ? DEFAULT_ISOLATION_ENABLED
      : typeof raw?.enabled === "boolean"
        ? raw.enabled
        : false;
    return {
      enabled,
      updatedAt: typeof raw?.updatedAt === "string" ? raw.updatedAt : new Date(nowMs).toISOString(),
      recentRestartTimestamps
    };
  }

  public async writeConfig(config: IdeIsolationConfig): Promise<void> {
    await writeJsonAtomicUtf8(this.paths.isolationConfigPath, config);
  }

  public async isConfigEnabled(): Promise<boolean> {
    const cfg = await this.readConfig();
    return cfg.enabled;
  }

  public async setConfigEnabled(enabled: boolean): Promise<IdeIsolationConfig> {
    const current = await this.readConfig();
    const next: IdeIsolationConfig = {
      enabled,
      updatedAt: new Date(this.deps.now()).toISOString(),
      recentRestartTimestamps: enabled ? current.recentRestartTimestamps : []
    };
    await this.writeConfig(next);
    return next;
  }

  public getServerArgs(): string[] {
    return this.deps.getConfigServerArgs();
  }

  public async setServerArgs(args: string[]): Promise<void> {
    await this.deps.updateConfigServerArgs(args);
  }

  public isServerArgsConfigured(): boolean {
    const args = this.getServerArgs();
    return (
      args.includes(IDE_APP_DATA_DIR_ARG) ||
      args.some((arg, idx) => arg === "--app_data_dir" && args[idx + 1] === IDE_APP_DATA_DIR_NAME)
    );
  }

  public async queryRunningAgyHubProcesses(): Promise<AgyHubProcessInfo[]> {
    return this.deps.queryHubProcesses();
  }

  public async readActiveCliLogAuth(): Promise<CliLogAuthState> {
    try {
      let targetLogPath: string | null = null;
      const cliLogPath = this.getCliLogPath();
      if (fs.existsSync(cliLogPath)) {
        try {
          if (fs.statSync(cliLogPath).size > 0) {
            targetLogPath = cliLogPath;
          }
        } catch {
          // Inspect archive directory below
        }
      }
      if (!targetLogPath) {
        const archiveDir = path.join(this.paths.ideAppDataDir, "log");
        if (fs.existsSync(archiveDir)) {
          let newestPath: string | null = null;
          let newestMtime = 0;
          for (const ent of fs.readdirSync(archiveDir, { withFileTypes: true })) {
            if (!ent.isFile() || !/^cli-.*\.log$/i.test(ent.name)) continue;
            const fullPath = path.join(archiveDir, ent.name);
            try {
              const st = fs.statSync(fullPath);
              if (st.size > 0 && st.mtimeMs >= newestMtime) {
                newestMtime = st.mtimeMs;
                newestPath = fullPath;
              }
            } catch {
              // ignore transient log files
            }
          }
          targetLogPath = newestPath;
        }
      }
      if (!targetLogPath) {
        return {
          email: null,
          authMethod: null,
          fileTokenStorageActive: false,
          unauthenticated: false,
          logoutRequested: false
        };
      }
      const tail = readTailUtf8Sync(targetLogPath, CLI_LOG_TAIL_BYTES);
      return parseCliLogAuthState(tail);
    } catch {
      return {
        email: null,
        authMethod: null,
        fileTokenStorageActive: false,
        unauthenticated: false,
        logoutRequested: false
      };
    }
  }

  public async readIsolatedEmail(): Promise<string | null> {
    const cliAuth = await this.readActiveCliLogAuth();
    if (cliAuth.email) {
      return cliAuth.email;
    }
    const tokenPayload = await readIsolatedTokenFile(this.paths.ideAgyTokenFilePath);
    return tokenPayload?.email ?? null;
  }

  private selectWindowHubs(hubs: AgyHubProcessInfo[]): AgyHubProcessInfo[] {
    const matched = hubs.filter((hub) => hub.parentPid === this.deps.currentProcessPid);
    return matched.length > 0 ? matched : hubs;
  }

  public async getStatus(): Promise<IdeIsolationStatus> {
    const [config, hubs, cliAuth, tokenPayload] = await Promise.all([
      this.readConfig(),
      this.queryRunningAgyHubProcesses(),
      this.readActiveCliLogAuth(),
      readIsolatedTokenFile(this.paths.ideAgyTokenFilePath)
    ]);

    const isolatedEmail = cliAuth.email ?? tokenPayload?.email ?? null;
    const tokenFilePresent = Boolean(
      tokenPayload && (tokenPayload.accessToken || tokenPayload.refreshToken)
    );

    const hasAgyExt = this.deps.hasAgyExtension();
    const isIde290 = hasAgyExt || hubs.length > 0;
    const envAppliedInProcess = this.deps.env[AGY_FORCE_FILE_ENV] === "true";
    const serverArgsConfigured = this.isServerArgsConfigured();
    const windowHubs = this.selectWindowHubs(hubs);
    const runningAppDataDirs = Array.from(new Set(windowHubs.map((hub) => hub.appDataDir)));
    const hasIsolatedRunningHub = windowHubs.some((hub) => hub.isIsolated);

    let mode: IdeIsolationMode;
    let needsReload = false;

    if (!isIde290) {
      mode = "legacy-ide";
    } else if (config.enabled) {
      if (envAppliedInProcess && serverArgsConfigured && hasIsolatedRunningHub) {
        mode = "isolated-active";
      } else {
        mode = "isolated-pending-reload";
        needsReload = true;
      }
    } else {
      mode = "shared";
      needsReload = serverArgsConfigured || envAppliedInProcess || hasIsolatedRunningHub;
    }

    const isRestrictedReason =
      cliAuth.authFailureReason === "ineligible" ||
      cliAuth.authFailureReason === "verification-required" ||
      cliAuth.authFailureReason === "tos-violation";
    const authRestricted =
      mode === "isolated-active" &&
      tokenFilePresent &&
      Boolean(cliAuth.unauthenticated) &&
      isRestrictedReason;
    const authMissing =
      mode === "isolated-active" &&
      (!tokenFilePresent || (Boolean(cliAuth.unauthenticated) && !isRestrictedReason));

    return {
      isIde290,
      configEnabled: config.enabled,
      envAppliedInProcess,
      serverArgsConfigured,
      mode,
      runningAppDataDirs,
      runningHubCount: windowHubs.length,
      isolatedEmail,
      needsReload,
      tokenFilePresent,
      authMissing,
      authRestricted,
      authFailureReason: cliAuth.unauthenticated ? (cliAuth.authFailureReason ?? null) : null,
      verificationUrl: authRestricted ? (cliAuth.verificationUrl ?? null) : null
    };
  }

  private async ensureFreshAccountToken(
    accountId: string,
    opts?: { allowStaleOnRefreshError?: boolean }
  ): Promise<{
    email: string;
    accessToken: string;
    refreshToken: string;
    expiryTimestamp: number;
    projectId?: string;
  }> {
    const account = this.accountStore.getAccountById(accountId);
    if (!account) {
      throw new Error("account_not_found");
    }
    const tokens = await this.accountStore.getTokensForAccount(accountId);
    let accessToken = tokens.accessToken?.trim() ?? "";
    let refreshToken = tokens.refreshToken?.trim() ?? "";
    let expiryTimestamp = normalizeEpochSeconds(tokens.expiryTimestamp);

    if (!accessToken && !refreshToken) {
      throw new Error("missing_account_tokens");
    }

    const nowSec = Math.floor(this.deps.now() / 1000);
    if ((!accessToken || expiryTimestamp <= nowSec + TOKEN_REFRESH_LEEWAY_SEC) && refreshToken) {
      try {
        const refreshed = await this.deps.refreshToken(refreshToken);
        accessToken = refreshed.accessToken;
        refreshToken = refreshed.refreshToken || refreshToken;
        expiryTimestamp = normalizeEpochSeconds(refreshed.expiryTimestamp);
        await this.accountStore.updateAccountTokens(accountId, {
          accessToken,
          refreshToken,
          expiryTimestamp
        });
      } catch (err) {
        if (!opts?.allowStaleOnRefreshError) {
          throw err;
        }
        this.outputLog?.(
          `[Agy290Isolation] Token refresh failed during heal (${(err as Error).message}); falling back to cached tokens`
        );
      }
    }

    return {
      email: account.email,
      accessToken,
      refreshToken,
      expiryTimestamp,
      projectId: account.projectId
    };
  }

  public async writeAccountToIsolatedTokenFile(
    accountId: string,
    opts?: { allowStaleOnRefreshError?: boolean }
  ): Promise<{ email: string }> {
    const fresh = await this.ensureFreshAccountToken(accountId, opts);
    await fs.promises.mkdir(path.dirname(this.paths.ideAgyTokenFilePath), { recursive: true });
    const payload = buildAgyStoredTokenJson({
      accessToken: fresh.accessToken,
      refreshToken: fresh.refreshToken,
      expiryTimestamp: fresh.expiryTimestamp,
      email: fresh.email,
      projectId: fresh.projectId
    });
    await writeJsonAtomicUtf8(this.paths.ideAgyTokenFilePath, payload);
    this.outputLog?.(
      `[Agy290Isolation] Wrote isolated token file for ${fresh.email} -> ${this.paths.ideAgyTokenFilePath}`
    );
    return { email: fresh.email };
  }

  /**
   * Enables IDE 2.9.0 official isolation: updates `ide-isolation.json`, injects
   * `--app_data_dir=antigravity-ide` into `antigravity.serverArgs`, syncs current account's
   * token to `~/.gemini/jetski-standalone-oauth-token`, and sets in-process env.
   */
  public async enableIsolation(preferredAccountId?: string | null): Promise<IsolationToggleResult> {
    await this.setConfigEnabled(true);
    const nextArgs = mergeIsolationServerArgs(this.getServerArgs(), true);
    await this.setServerArgs(nextArgs);
    await fs.promises.mkdir(this.paths.ideAppDataDir, { recursive: true });
    await fs.promises.mkdir(path.dirname(this.paths.ideAgyTokenFilePath), { recursive: true });
    this.deps.env[AGY_FORCE_FILE_ENV] = "true";

    let syncedEmail: string | null = null;
    const candidateId =
      preferredAccountId ??
      this.accountStore.getCurrentAccountId() ??
      this.accountStore.getAccounts()[0]?.id ??
      null;

    if (candidateId) {
      const existingToken = await readIsolatedTokenFile(this.paths.ideAgyTokenFilePath);
      if (
        Boolean(preferredAccountId) ||
        !fs.existsSync(this.paths.ideAgyTokenFilePath) ||
        !existingToken?.accessToken
      ) {
        try {
          const res = await this.writeAccountToIsolatedTokenFile(candidateId);
          syncedEmail = res.email;
        } catch (err) {
          this.outputLog?.(`[Agy290Isolation] Initial token sync skipped: ${(err as Error).message}`);
        }
      }
    }

    const status = await this.getStatus();
    return {
      enabled: true,
      needsReload: status.mode !== "isolated-active",
      syncedEmail,
      status
    };
  }

  /**
   * Disables IDE 2.9.0 isolation cleanly: restores `ide-isolation.json`, removes
   * `--app_data_dir=antigravity-ide` from `antigravity.serverArgs`, clears in-process env,
   * and removes the isolated `jetski-standalone-oauth-token` file.
   */
  public async disableIsolation(): Promise<IsolationToggleResult> {
    this.disablingInProgress = true;
    try {
      this.recentHealTimestamps = [];
      await this.setConfigEnabled(false);
      const nextArgs = mergeIsolationServerArgs(this.getServerArgs(), false);
      await this.setServerArgs(nextArgs);
      delete this.deps.env[AGY_FORCE_FILE_ENV];
      await fs.promises.rm(this.paths.ideAgyTokenFilePath, { force: true }).catch(() => undefined);

      const status = await this.getStatus();
      return {
        enabled: false,
        needsReload: status.needsReload,
        status
      };
    } finally {
      this.disablingInProgress = false;
    }
  }

  public async triggerInPlaceAuthSync(
    expectedEmail: string
  ): Promise<{ synced: boolean; confirmed: boolean; cliLogEmail: string | null }> {
    return await this.tryInPlaceGetAuthStatusSync(expectedEmail);
  }

  /**
   * Restores `~/.gemini/jetski-standalone-oauth-token` when isolation is enabled but the file
   * was deleted externally (e.g., by Antigravity 2.0 `compositeTokenStorage` cleanup).
   */
  public async healIsolatedTokenIfMissing(options?: {
    reason?: IsolationHealReason;
    preferredAccountId?: string | null;
    triggerAuthSync?: boolean;
    bypassLogoutGuard?: boolean;
  }): Promise<IsolationHealResult> {
    const reason: IsolationHealReason = options?.reason ?? "watcher";
    if (this.switchInProgress || this.disablingInProgress || this.healInProgress) {
      return { healed: false, skippedReason: "busy" };
    }

    const config = await this.readConfig();
    if (!config.enabled) {
      return { healed: false, skippedReason: "disabled" };
    }

    const existing = await readIsolatedTokenFile(this.paths.ideAgyTokenFilePath);
    if (existing && (existing.accessToken || existing.refreshToken)) {
      return {
        healed: false,
        skippedReason: "already-present",
        email: existing.email ?? undefined
      };
    }

    if (!options?.bypassLogoutGuard && reason !== "manual") {
      const cliAuth = await this.readActiveCliLogAuth();
      if (cliAuth.logoutRequested) {
        return { healed: false, skippedReason: "logout-requested" };
      }
    }

    const nowMs = this.deps.now();
    this.recentHealTimestamps = this.recentHealTimestamps.filter(
      (ts) => ts >= nowMs - AUTO_HEAL_WINDOW_MS
    );
    if (reason !== "manual" && this.recentHealTimestamps.length >= AUTO_HEAL_MAX_ATTEMPTS) {
      return { healed: false, skippedReason: "rate-limited" };
    }

    const candidateId =
      options?.preferredAccountId ??
      this.accountStore.getCurrentAccountId() ??
      this.accountStore.getAccounts().find((a) => !a.isDisabled)?.id ??
      null;
    if (!candidateId) {
      return { healed: false, skippedReason: "no-account" };
    }

    this.healInProgress = true;
    try {
      this.recentHealTimestamps.push(nowMs);
      let email: string;
      try {
        const wrote = await this.writeAccountToIsolatedTokenFile(candidateId, {
          allowStaleOnRefreshError: true
        });
        email = wrote.email;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.outputLog?.(`[Agy290Isolation] Token heal failed (${reason}): ${message}`);
        return { healed: false, skippedReason: "write-failed", error: message };
      }

      let authSynced = false;
      if (options?.triggerAuthSync !== false) {
        const syncRes = await this.tryInPlaceGetAuthStatusSync(email).catch(() => ({
          synced: false,
          confirmed: false,
          cliLogEmail: null
        }));
        authSynced = syncRes.synced;
      }

      this.outputLog?.(
        `[Agy290Isolation] Restored missing jetski-standalone-oauth-token for ${email} (reason=${reason}, authSynced=${authSynced})`
      );
      return { healed: true, email, authSynced };
    } finally {
      this.healInProgress = false;
    }
  }

  private async triggerReloadFallback(
    accountId: string,
    email: string,
    reason: string
  ): Promise<IsolationSwitchResult> {
    const config = await this.readConfig();
    config.recentRestartTimestamps = [];
    config.updatedAt = new Date(this.deps.now()).toISOString();
    await this.writeConfig(config);
    this.outputLog?.(`[Agy290Isolation] Falling back to reloadWindow (${reason}) for ${email}`);
    await this.deps.executeReloadWindow();
    return {
      accountId,
      email,
      method: "reload-fallback",
      reason,
      killedPids: [],
      newPids: [],
      confirmed: false
    };
  }

  private async tryInPlaceGetAuthStatusSync(expectedEmail: string): Promise<{
    synced: boolean;
    confirmed: boolean;
    cliLogEmail: string | null;
    authRestricted?: boolean;
    authFailureKind?: IsolationAuthFailureKind;
    authFailureMessage?: string;
    verificationUrl?: string;
  }> {
    const targetLower = expectedEmail.toLowerCase();
    try {
      const raw1 = await this.deps.triggerGetAuthStatus();
      const diag1 = parseAuthStatusDiagnosis(raw1);
      if (diag1.authRestricted) {
        const cliAuth = await this.readActiveCliLogAuth();
        return {
          synced: false,
          confirmed: false,
          cliLogEmail: diag1.email ?? cliAuth.email ?? null,
          authRestricted: true,
          authFailureKind: diag1.authFailureKind,
          authFailureMessage: diag1.uiMessage,
          verificationUrl: diag1.verificationUrl ?? diag1.appealUrl ?? cliAuth.verificationUrl ?? undefined
        };
      }
      if (!diag1.unauthenticated && diag1.email && diag1.email.toLowerCase() === targetLower) {
        return { synced: true, confirmed: true, cliLogEmail: diag1.email };
      }

      // Brief settle window in case agy.exe updates auth state right after syncWithStoredToken
      await this.deps.sleep(300);

      let raw2: unknown = undefined;
      let rpc2Failed = false;
      try {
        raw2 = await this.deps.triggerGetAuthStatus();
      } catch {
        rpc2Failed = true;
      }
      const cliAuth = await this.readActiveCliLogAuth();
      const latestRaw = !rpc2Failed && raw2 !== undefined ? raw2 : raw1;
      const latestDiag = parseAuthStatusDiagnosis(latestRaw);
      if (latestDiag.authRestricted) {
        return {
          synced: false,
          confirmed: false,
          cliLogEmail: latestDiag.email ?? cliAuth.email ?? null,
          authRestricted: true,
          authFailureKind: latestDiag.authFailureKind,
          authFailureMessage: latestDiag.uiMessage,
          verificationUrl:
            latestDiag.verificationUrl ??
            latestDiag.appealUrl ??
            cliAuth.verificationUrl ??
            undefined
        };
      }
      if (latestDiag.unauthenticated || isAuthStatusExplicitlyUnauthenticated(latestRaw)) {
        return { synced: false, confirmed: false, cliLogEmail: cliAuth.email };
      }
      const detectedEmail =
        extractEmailFromAuthStatusPayload(raw2) ?? diag1.email ?? cliAuth.email ?? null;
      if (detectedEmail && detectedEmail.toLowerCase() !== targetLower) {
        return { synced: false, confirmed: false, cliLogEmail: detectedEmail };
      }
      const matched = Boolean(detectedEmail && detectedEmail.toLowerCase() === targetLower);
      const accepted =
        matched ||
        (!latestDiag.unauthenticated &&
          ((raw2 !== undefined && raw2 !== null) || (raw1 !== undefined && raw1 !== null)));
      return {
        synced: accepted,
        confirmed: matched,
        cliLogEmail: detectedEmail
      };
    } catch {
      return { synced: false, confirmed: false, cliLogEmail: null };
    }
  }

  private async waitForIsolatedHubUserStatusSettle(expectedEmail: string): Promise<{
    synced: boolean;
    modelCount: number;
    tierName: string | null;
  }> {
    const queryFn = this.deps.queryHubUserStatus;
    const timeoutMs = this.deps.userStatusConfirmTimeoutMs;
    if (!queryFn || timeoutMs <= 0) {
      return { synced: false, modelCount: 0, tierName: null };
    }

    const targetLower = expectedEmail.trim().toLowerCase();
    const deadline = this.deps.now() + timeoutMs;
    let lastModelCount = 0;
    let lastTierName: string | null = null;
    const pollStepMs = Math.min(450, Math.max(50, Math.floor(timeoutMs / 6)));

    while (true) {
      try {
        const raw = await queryFn();
        const parsed = parseHubUserStatusSync(raw);
        lastModelCount = parsed.modelCount;
        lastTierName = parsed.tierName;
        if (
          parsed.email &&
          parsed.email.toLowerCase() === targetLower &&
          (parsed.modelCount > 0 || Boolean(parsed.tierName))
        ) {
          this.outputLog?.(
            `[Agy290Isolation] Confirmed Hub GetUserStatus settled for ${expectedEmail} (tier=${parsed.tierName || "-"}, models=${parsed.modelCount})`
          );
          return {
            synced: true,
            modelCount: parsed.modelCount,
            tierName: parsed.tierName
          };
        }
      } catch {
        // Ignore transient cancellation while Hub refreshes availableModels singleflight
      }

      if (this.deps.now() >= deadline) {
        break;
      }
      await this.deps.sleep(pollStepMs);
    }

    return { synced: false, modelCount: lastModelCount, tierName: lastTierName };
  }

  /**
   * Switches account purely inside the isolated IDE 2.9.0 directory without modifying
   * Antigravity 2.0 credentials or shared `agy.exe --hub` processes.
   */
  public async switchAccountIsolated(
    accountId: string,
    options?: { onProgress?: (stage: IsolationSwitchStage) => void }
  ): Promise<IsolationSwitchResult> {
    if (this.switchInProgress) {
      throw new Error("isolation_switch_already_in_progress");
    }
    this.switchInProgress = true;
    try {
      options?.onProgress?.("writing-token");
      const { email } = await this.writeAccountToIsolatedTokenFile(accountId);
      await this.accountStore.setCurrentAccountId(accountId);

      const status = await this.getStatus();
      if (status.mode !== "isolated-active") {
        // Ensure isolation settings are prepared before reloading into isolated mode
        if (!status.configEnabled) {
          await this.setConfigEnabled(true);
        }
        if (!status.serverArgsConfigured) {
          await this.setServerArgs(mergeIsolationServerArgs(this.getServerArgs(), true));
        }
        this.deps.env[AGY_FORCE_FILE_ENV] = "true";
        return await this.triggerReloadFallback(
          accountId,
          email,
          "isolation_not_active_in_running_hub"
        );
      }

      // First try zero-kill in-place sync via agy.exe GetAuthStatus -> syncWithStoredToken
      options?.onProgress?.("syncing-auth");
      const inPlace = await this.tryInPlaceGetAuthStatusSync(email);
      if (inPlace.authRestricted) {
        this.outputLog?.(
          `[Agy290Isolation] Account ${email} rejected by GetAuthStatus (${inPlace.authFailureKind || "restricted"})`
        );
        return {
          accountId,
          email,
          method: "auth-restricted",
          reason: inPlace.authFailureKind || "auth_restricted",
          killedPids: [],
          newPids: [],
          confirmed: false,
          cliLogEmail: inPlace.cliLogEmail,
          authFailureKind: inPlace.authFailureKind,
          authFailureMessage: inPlace.authFailureMessage,
          verificationUrl: inPlace.verificationUrl
        };
      }
      if (inPlace.synced) {
        options?.onProgress?.("syncing-models");
        const usSettle = await this.waitForIsolatedHubUserStatusSettle(email);
        this.outputLog?.(
          `[Agy290Isolation] In-place GetAuthStatus hot-sync succeeded for ${email} (confirmed=${inPlace.confirmed}, userStatusSynced=${usSettle.synced}, models=${usSettle.modelCount})`
        );
        return {
          accountId,
          email,
          method: "in-place-sync",
          killedPids: [],
          newPids: [],
          confirmed: inPlace.confirmed || usSettle.synced,
          cliLogEmail: inPlace.cliLogEmail,
          userStatusSynced: usSettle.synced,
          modelCount: usSettle.modelCount,
          tierName: usSettle.tierName
        };
      }

      const nowMs = this.deps.now();
      const config = await this.readConfig();
      const windowTimestamps = config.recentRestartTimestamps.filter(
        (ts) => ts >= nowMs - AUTO_RECOVER_WINDOW_MS
      );

      if (windowTimestamps.length >= AUTO_RECOVER_MAX_ATTEMPTS) {
        return await this.triggerReloadFallback(accountId, email, "auto_recover_cap_reached");
      }

      config.recentRestartTimestamps = [...windowTimestamps, nowMs];
      config.updatedAt = new Date(nowMs).toISOString();
      await this.writeConfig(config);

      const currentHubs = await this.queryRunningAgyHubProcesses();
      const isolatedHubs = this.selectWindowHubs(currentHubs).filter((proc) => proc.isIsolated);
      if (isolatedHubs.length === 0) {
        return await this.triggerReloadFallback(
          accountId,
          email,
          "no_isolated_agy_hub_process_found"
        );
      }

      options?.onProgress?.("restarting-hub");
      const oldPids = new Set(isolatedHubs.map((proc) => proc.pid));
      const killedPids: number[] = [];
      for (const proc of isolatedHubs) {
        try {
          await this.deps.killPid(proc.pid);
        } catch (err) {
          if (!isProcessNotFoundError(err)) {
            throw err;
          }
          this.outputLog?.(
            `[Agy290Isolation] PID ${proc.pid} already exited before kill (ESRCH ignored).`
          );
        }
        killedPids.push(proc.pid);
      }
      this.outputLog?.(
        `[Agy290Isolation] Restarted isolated agy.exe --hub PID(s): ${killedPids.join(", ")}`
      );

      const maxWaitMs = Math.max(PROCESS_POLL_INTERVAL_MS, this.deps.waitForProcessRecoveryTimeoutMs);
      const deadline = this.deps.now() + maxWaitMs;
      let waitedMs = 0;
      let newPids: number[] = [];
      let cliLogEmail: string | null = null;
      let confirmed = false;

      while (this.deps.now() < deadline && waitedMs < maxWaitMs) {
        await this.deps.sleep(PROCESS_POLL_INTERVAL_MS);
        waitedMs += PROCESS_POLL_INTERVAL_MS;
        const polledHubs = await this.queryRunningAgyHubProcesses();
        const freshIsolated = polledHubs.filter((proc) => proc.isIsolated && !oldPids.has(proc.pid));
        if (freshIsolated.length > 0) {
          newPids = freshIsolated.map((proc) => proc.pid);
          const cliAuth = await this.readActiveCliLogAuth();
          cliLogEmail = cliAuth.email;
          if (cliLogEmail && cliLogEmail.toLowerCase() === email.toLowerCase()) {
            confirmed = true;
            break;
          }
          // Wait briefly for cli.log to flush applyAuthResult after hub comes up
          const graceStepMs = Math.min(PROCESS_POLL_INTERVAL_MS, 250);
          const maxGraceMs = Math.max(0, this.deps.cliLogConfirmGraceMs);
          const graceDeadline = Math.min(deadline, this.deps.now() + maxGraceMs);
          let graceWaitedMs = 0;
          while (this.deps.now() < graceDeadline && graceWaitedMs < maxGraceMs) {
            await this.deps.sleep(graceStepMs);
            graceWaitedMs += graceStepMs;
            const recheck = await this.readActiveCliLogAuth();
            cliLogEmail = recheck.email;
            if (cliLogEmail && cliLogEmail.toLowerCase() === email.toLowerCase()) {
              confirmed = true;
              break;
            }
          }
          break;
        }
      }

      if (newPids.length === 0) {
        return await this.triggerReloadFallback(
          accountId,
          email,
          "isolated_hub_recovery_timeout"
        );
      }

      options?.onProgress?.("syncing-models");
      const usSettle = await this.waitForIsolatedHubUserStatusSettle(email);

      return {
        accountId,
        email,
        method: "hub-restart",
        killedPids,
        newPids,
        confirmed: confirmed || usSettle.synced,
        cliLogEmail,
        userStatusSynced: usSettle.synced,
        modelCount: usSettle.modelCount,
        tierName: usSettle.tierName
      };
    } finally {
      this.switchInProgress = false;
    }
  }
}
