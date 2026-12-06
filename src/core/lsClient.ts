import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { LanguageServerEndpoint } from "../types";

const execFileAsync = promisify(execFile);

export interface RawProcessInfo {
  pid: number;
  parentPid?: number;
  commandLine: string;
}

export interface DiscoveredLsCandidate {
  pid: number;
  parentPid?: number;
  csrfToken: string;
  workspaceId?: string;
  httpsPort?: number;
  httpPort?: number;
  lspPort?: number;
  extensionPort?: number;
  persistentMode: boolean;
  isExtensionHostLs: boolean;
  commandLine: string;
}

interface DaemonDiscoveryData {
  pid?: number;
  httpsPort?: number;
  httpPort?: number;
  lspPort?: number;
  csrfToken?: string;
}

const PROTOCOL_CACHE_TTL_MS = 5 * 60_000;

export function extractCliFlagValue(commandLine: string, flagName: string): string | undefined {
  const escaped = flagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`--${escaped}=(?:"([^"]+)"|'([^']+)'|(\\S+))`, "i"),
    new RegExp(`--${escaped}\\s+(?:"([^"]+)"|'([^']+)'|(\\S+))`, "i")
  ];
  for (const re of patterns) {
    const m = commandLine.match(re);
    const val = m?.[1] || m?.[2] || m?.[3];
    if (val && !val.startsWith("--")) {
      return val.trim();
    }
  }
  return undefined;
}

function parseCsvRow(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === "," && !inQuotes) {
      cells.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur);
  return cells;
}

function extractLastFlagValue(commandLine: string, flagName: string): string | undefined {
  if (!commandLine || !flagName) {
    return undefined;
  }
  const clean = flagName.replace(/^-+/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\s)--${clean}(?:=|\\s+)(?:"([^"]+)"|'([^']+)'|(\\S+))`, "gi");
  let last: string | undefined;
  let m: RegExpExecArray | null;
  while ((m = re.exec(commandLine)) !== null) {
    const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (val && !val.startsWith("--")) {
      last = val;
    }
  }
  return last;
}

/**
 * Parses `wmic process where ... get CommandLine,ParentProcessId,ProcessId /format:csv` output.
 * Supports arbitrary column ordering via header row lookup.
 */
export function parseWmicCsv(stdout: string): RawProcessInfo[] {
  const lines = stdout
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    return [];
  }

  let headerIdx = -1;
  let colCmd = -1;
  let colPpid = -1;
  let colPid = -1;

  for (let i = 0; i < lines.length; i++) {
    const cols = parseCsvRow(lines[i]).map((c) => c.trim().toLowerCase());
    const pidIdx = cols.indexOf("processid");
    const cmdIdx = cols.indexOf("commandline");
    if (pidIdx >= 0 && cmdIdx >= 0) {
      headerIdx = i;
      colPid = pidIdx;
      colCmd = cmdIdx;
      colPpid = cols.indexOf("parentprocessid");
      break;
    }
  }

  if (headerIdx < 0) {
    return [];
  }

  const results: RawProcessInfo[] = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const row = parseCsvRow(lines[i]);
    if (row.length <= Math.max(colPid, colCmd)) {
      continue;
    }
    const pid = Number(row[colPid]?.trim());
    const commandLine = String(row[colCmd] ?? "").trim();
    const parentPidRaw = colPpid >= 0 ? Number(row[colPpid]?.trim()) : NaN;
    const isLs = commandLine.toLowerCase().includes("language_server");
    const isAgyHub =
      /(?:^|[\\/\s"'])agy(?:\.exe)?(?:["'\s]|$)/i.test(commandLine) &&
      /(?:^|\s)--hub(?:\s|=|$)/i.test(commandLine);
    if (!Number.isInteger(pid) || pid <= 0 || (!isLs && !isAgyHub)) {
      continue;
    }
    results.push({
      pid,
      parentPid: Number.isInteger(parentPidRaw) && parentPidRaw > 0 ? parentPidRaw : undefined,
      commandLine
    });
  }
  return results;
}

/**
 * Strictly distinguishes Antigravity IDE (`--subclient_type ide` / `--app_data_dir antigravity-ide`)
 * from Antigravity 2.0 Hub (`Local\Programs\antigravity\resources\bin\language_server.exe`),
 * guaranteeing zero cross-client interference.
 */
export function isIdeLanguageServerCommandLine(commandLine: string): boolean {
  const lower = commandLine.toLowerCase();
  if (!lower.includes("language_server")) {
    return false;
  }

  const hasIdeSubclient =
    /--subclient_type(?:=|\s+)ide(?:\s|$)/i.test(commandLine) ||
    /--app_data_dir(?:=|\s+)["']?antigravity-ide["']?(?:\s|$)/i.test(commandLine);

  if (hasIdeSubclient) {
    return true;
  }

  const isHubStandalone =
    lower.includes("\\programs\\antigravity\\resources\\bin\\") ||
    lower.includes("/programs/antigravity/resources/bin/") ||
    /--app_data_dir(?:=|\s+)["']?antigravity["']?(?:\s|$)/i.test(commandLine);

  if (isHubStandalone) {
    return false;
  }

  return (
    lower.includes("extensions\\antigravity\\bin") ||
    lower.includes("extensions/antigravity/bin") ||
    lower.includes("antigravity ide")
  );
}

export function isExtensionHostLsCommandLine(
  commandLine: string,
  parentPid?: number,
  currentPid = process.pid
): boolean {
  if (/--enable_lsp(?:\s|$)/i.test(commandLine) || /--persistent_mode(?:\s|$)/i.test(commandLine)) {
    return true;
  }
  return typeof parentPid === "number" && parentPid === currentPid;
}

export function parseIdeLanguageServerCandidates(
  processes: RawProcessInfo[],
  currentPid = process.pid
): DiscoveredLsCandidate[] {
  const candidates: DiscoveredLsCandidate[] = [];
  for (const proc of processes) {
    const cmd = proc.commandLine || "";
    if (!proc.pid || !isIdeLanguageServerCommandLine(cmd)) {
      continue;
    }
    const csrfToken = extractCliFlagValue(cmd, "csrf_token");
    if (!csrfToken) {
      continue;
    }
    const httpsRaw = extractCliFlagValue(cmd, "https_server_port");
    const httpRaw = extractCliFlagValue(cmd, "http_server_port");
    const lspRaw = extractCliFlagValue(cmd, "lsp_port");
    const extRaw = extractCliFlagValue(cmd, "extension_server_port");

    const toPort = (v: string | undefined) => {
      const n = Number(v);
      return v && Number.isInteger(n) && n > 0 && n <= 65535 ? n : undefined;
    };

    candidates.push({
      pid: proc.pid,
      parentPid: proc.parentPid,
      csrfToken,
      workspaceId: extractCliFlagValue(cmd, "workspace_id"),
      httpsPort: toPort(httpsRaw),
      httpPort: toPort(httpRaw),
      lspPort: toPort(lspRaw),
      extensionPort: toPort(extRaw),
      persistentMode: /--persistent_mode(?:\s|$)/i.test(cmd),
      isExtensionHostLs: isExtensionHostLsCommandLine(cmd, proc.parentPid, currentPid),
      commandLine: cmd
    });
  }
  return candidates;
}

/**
 * Matches ONLY isolated IDE 2.9.0 `agy.exe --hub` processes (last `--app_data_dir` === "antigravity-ide"),
 * strictly excluding shared Antigravity 2.0 Hub (`antigravity`) and `language_server*` processes.
 */
export function parseIdeAgyHubCandidates(
  processes: RawProcessInfo[],
  daemonDiscoveries: DiscoveredLsCandidate[],
  _currentPid = process.pid
): DiscoveredLsCandidate[] {
  const daemonByPid = new Map<number, DiscoveredLsCandidate>();
  for (const d of daemonDiscoveries) {
    daemonByPid.set(d.pid, d);
  }

  const candidates: DiscoveredLsCandidate[] = [];
  for (const proc of processes) {
    const cmd = proc.commandLine || "";
    if (!proc.pid || /language_server/i.test(cmd)) {
      continue;
    }
    if (
      !/(?:^|[\\/\s"'])agy(?:\.exe)?(?:["'\s]|$)/i.test(cmd) ||
      !/(?:^|\s)--hub(?:\s|=|$)/i.test(cmd)
    ) {
      continue;
    }
    const appDataDir = (extractLastFlagValue(cmd, "app_data_dir") ?? "antigravity").toLowerCase();
    if (appDataDir !== "antigravity-ide") {
      continue;
    }

    const daemon = daemonByPid.get(proc.pid);
    const csrfToken = daemon?.csrfToken || extractCliFlagValue(cmd, "csrf_token") || "";
    const hubPortRaw = Number(extractLastFlagValue(cmd, "hub-port"));
    const httpPort =
      daemon?.httpPort ??
      (Number.isInteger(hubPortRaw) && hubPortRaw > 0 && hubPortRaw <= 65535 ? hubPortRaw : undefined);
    const httpsPort = daemon?.httpsPort;

    if (!csrfToken || (!httpPort && !httpsPort)) {
      continue;
    }

    candidates.push({
      pid: proc.pid,
      parentPid: proc.parentPid,
      csrfToken,
      workspaceId: extractLastFlagValue(cmd, "add-dir") || daemon?.workspaceId,
      httpsPort,
      httpPort,
      persistentMode: true,
      isExtensionHostLs: true,
      commandLine: cmd
    });
  }
  return candidates;
}

function normalizeWorkspaceIdFragment(fsPath: string): string {
  return fsPath
    .replace(/\\/g, "_")
    .replace(/\//g, "_")
    .replace(/:/g, "_")
    .toLowerCase();
}

export function scoreCandidateForWorkspace(
  candidate: DiscoveredLsCandidate,
  workspacePaths: string[],
  currentPid = process.pid
): number {
  let score = 0;
  if (candidate.parentPid === currentPid) {
    score += 500;
  }
  if (candidate.isExtensionHostLs) {
    score += 300;
  }
  if (candidate.httpsPort) {
    score += 10;
  }
  if (candidate.workspaceId && workspacePaths.length > 0) {
    const wsLower = candidate.workspaceId.toLowerCase();
    for (const wp of workspacePaths) {
      const normalized = normalizeWorkspaceIdFragment(wp);
      if (wsLower === normalized || wsLower.includes(normalized) || normalized.includes(wsLower)) {
        score += 100;
      }
    }
  }
  return score;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class LanguageServerClient {
  private cachedEndpoint: LanguageServerEndpoint | null = null;
  private cacheExpiresAt = 0;
  private inflightProcessQuery: Promise<RawProcessInfo[]> | null = null;
  private readonly protocolCache = new Map<
    string,
    { protocol: "https" | "http"; expiresAt: number }
  >();

  constructor(
    private readonly output: vscode.OutputChannel,
    private readonly customDaemonDir?: string
  ) {}

  public invalidateCache(): void {
    this.cachedEndpoint = null;
    this.cacheExpiresAt = 0;
  }

  public getCachedEndpoint(): LanguageServerEndpoint | null {
    if (this.cachedEndpoint && Date.now() < this.cacheExpiresAt) {
      return this.cachedEndpoint;
    }
    return null;
  }

  /**
   * Zero-overhead scan of `~/.gemini/antigravity-ide/daemon/ls_*.json` for live persistent IDE LS processes.
   */
  public readLiveDaemonDiscoveries(): DiscoveredLsCandidate[] {
    const daemonDir =
      this.customDaemonDir || path.join(os.homedir(), ".gemini", "antigravity-ide", "daemon");
    if (!fs.existsSync(daemonDir)) {
      return [];
    }
    const results: DiscoveredLsCandidate[] = [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(daemonDir, { withFileTypes: true });
    } catch {
      return [];
    }

    for (const ent of entries) {
      if (!ent.isFile() || !/^(?:ls|hub)_.*\.json$/i.test(ent.name)) {
        continue;
      }
      try {
        const raw = fs.readFileSync(path.join(daemonDir, ent.name), "utf8").replace(/^\uFEFF/, "");
        const parsed = JSON.parse(raw) as DaemonDiscoveryData;
        if (
          typeof parsed.pid === "number" &&
          parsed.pid > 0 &&
          typeof parsed.csrfToken === "string" &&
          parsed.csrfToken &&
          isProcessAlive(parsed.pid)
        ) {
          results.push({
            pid: parsed.pid,
            csrfToken: parsed.csrfToken,
            httpsPort: typeof parsed.httpsPort === "number" && parsed.httpsPort > 0 ? parsed.httpsPort : undefined,
            httpPort: typeof parsed.httpPort === "number" && parsed.httpPort > 0 ? parsed.httpPort : undefined,
            lspPort: typeof parsed.lspPort === "number" && parsed.lspPort > 0 ? parsed.lspPort : undefined,
            persistentMode: true,
            isExtensionHostLs: true,
            commandLine: `daemon:${ent.name}`
          });
        }
      } catch {
        // ignore malformed discovery file
      }
    }
    return results;
  }

  public async queryIdeProcessCandidates(): Promise<DiscoveredLsCandidate[]> {
    const [daemonCandidates, rawProcs] = await Promise.all([
      Promise.resolve(this.readLiveDaemonDiscoveries()),
      this.queryRawProcesses()
    ]);

    const lsProcCandidates = parseIdeLanguageServerCandidates(rawProcs);
    const agyHubCandidates = parseIdeAgyHubCandidates(rawProcs, daemonCandidates);
    const procCandidates = [...lsProcCandidates, ...agyHubCandidates];
    const procPidSet = new Set(procCandidates.map((p) => p.pid));
    const mergedByPid = new Map<number, DiscoveredLsCandidate>();

    // Only accept daemon discovery files when they match a confirmed `language_server*` process
    // (or when `wmic`/`ps` returned nothing), preventing OS-recycled PIDs (e.g. RuntimeBroker.exe) from polluting candidates.
    for (const dc of daemonCandidates) {
      if (rawProcs.length === 0 || procPidSet.has(dc.pid)) {
        mergedByPid.set(dc.pid, dc);
      }
    }
    for (const pc of procCandidates) {
      const existing = mergedByPid.get(pc.pid);
      mergedByPid.set(pc.pid, {
        ...existing,
        ...pc,
        httpsPort: pc.httpsPort ?? existing?.httpsPort,
        httpPort: pc.httpPort ?? existing?.httpPort,
        lspPort: pc.lspPort ?? existing?.lspPort,
        isExtensionHostLs: pc.isExtensionHostLs || Boolean(existing?.isExtensionHostLs)
      });
    }

    const candidates = Array.from(mergedByPid.values());
    const wsPaths = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    candidates.sort(
      (a, b) => scoreCandidateForWorkspace(b, wsPaths) - scoreCandidateForWorkspace(a, wsPaths)
    );
    return candidates;
  }

  public async discoverAllIdeEndpoints(): Promise<LanguageServerEndpoint[]> {
    const candidates = await this.queryIdeProcessCandidates();
    if (candidates.length === 0) {
      return [];
    }

    const endpoints: LanguageServerEndpoint[] = [];
    for (const cand of candidates) {
      // Never probe extension_server_port or lsp_port as LS ConnectRPC endpoints
      const excludedPorts = new Set<number>();
      if (cand.extensionPort) excludedPorts.add(cand.extensionPort);
      if (cand.lspPort) excludedPorts.add(cand.lspPort);

      const candidatePorts = new Set<number>();
      if (cand.httpsPort && !excludedPorts.has(cand.httpsPort)) {
        candidatePorts.add(cand.httpsPort);
      }
      if (cand.httpPort && !excludedPorts.has(cand.httpPort)) {
        candidatePorts.add(cand.httpPort);
      }
      if (candidatePorts.size === 0) {
        const listening = await this.queryListeningPortsForPid(cand.pid);
        for (const p of listening) {
          if (!excludedPorts.has(p)) {
            candidatePorts.add(p);
          }
        }
      }

      for (const port of candidatePorts) {
        const httpsOnlyHint = port === cand.httpsPort;
        const protocol = await this.detectProtocol(cand.pid, port, cand.csrfToken, httpsOnlyHint);
        if (protocol) {
          endpoints.push({
            pid: cand.pid,
            parentPid: cand.parentPid,
            port,
            protocol,
            csrfToken: cand.csrfToken,
            workspaceId: cand.workspaceId,
            persistentMode: cand.persistentMode,
            isExtensionHostLs: cand.isExtensionHostLs,
            commandLine: cand.commandLine
          });
          break;
        }
      }
    }
    return endpoints;
  }

  public async getPreferredEndpoint(forceRefresh = false): Promise<LanguageServerEndpoint | null> {
    if (!forceRefresh && this.cachedEndpoint && Date.now() < this.cacheExpiresAt) {
      return this.cachedEndpoint;
    }
    const endpoints = await this.discoverAllIdeEndpoints();
    if (endpoints.length === 0) {
      this.invalidateCache();
      return null;
    }
    this.cachedEndpoint = endpoints[0];
    this.cacheExpiresAt = Date.now() + 30_000;
    return this.cachedEndpoint;
  }

  public async callJsonRpc<T>(
    method: string,
    body: Record<string, unknown> = {},
    endpoint?: LanguageServerEndpoint,
    timeoutMs = 10_000
  ): Promise<T> {
    const target = endpoint || (await this.getPreferredEndpoint());
    if (!target) {
      throw new Error("antigravity_ide_ls_not_found");
    }
    try {
      const raw = await this.postLocalService(
        target.protocol,
        target.port,
        `/exa.language_server_pb.LanguageServerService/${method}`,
        target.csrfToken,
        "application/json",
        Buffer.from(JSON.stringify(body), "utf8"),
        timeoutMs
      );
      const text = raw.toString("utf8").trim();
      return (text ? JSON.parse(text) : {}) as T;
    } catch (err) {
      if (!endpoint) {
        this.invalidateCache();
      }
      throw err;
    }
  }

  public async callProtoRpc(
    method: string,
    payload: Buffer = Buffer.alloc(0),
    endpoint?: LanguageServerEndpoint,
    timeoutMs = 10_000
  ): Promise<Buffer> {
    const target = endpoint || (await this.getPreferredEndpoint());
    if (!target) {
      throw new Error("antigravity_ide_ls_not_found");
    }
    try {
      return await this.postLocalService(
        target.protocol,
        target.port,
        `/exa.language_server_pb.LanguageServerService/${method}`,
        target.csrfToken,
        "application/proto",
        payload,
        timeoutMs
      );
    } catch (err) {
      if (!endpoint) {
        this.invalidateCache();
      }
      throw err;
    }
  }

  /**
   * Probes whether `port` speaks ConnectRPC HTTP or HTTPS for the IDE LS.
   * Strictly requires HTTP 2xx on GetUnleashData or Heartbeat (never accepts 404/400).
   */
  public async detectProtocol(
    pid: number,
    port: number,
    csrfToken: string,
    httpsOnlyHint = false
  ): Promise<"https" | "http" | null> {
    const cacheKey = `${pid}:${port}:${csrfToken}`;
    const cached = this.protocolCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.protocol;
    }
    this.protocolCache.delete(cacheKey);

    const protocols: ReadonlyArray<"https" | "http"> = httpsOnlyHint ? ["https"] : ["https", "http"];
    for (const protocol of protocols) {
      for (const [rpcMethod, payload] of [
        ["GetUnleashData", Buffer.from(JSON.stringify({ wrapper_data: {} }), "utf8")],
        ["Heartbeat", Buffer.from("{}", "utf8")]
      ] as const) {
        try {
          await this.postLocalService(
            protocol,
            port,
            `/exa.language_server_pb.LanguageServerService/${rpcMethod}`,
            csrfToken,
            "application/json",
            payload,
            1200
          );
          this.protocolCache.set(cacheKey, {
            protocol,
            expiresAt: Date.now() + PROTOCOL_CACHE_TTL_MS
          });
          return protocol;
        } catch (err) {
          // If the port hasn't started serving TLS/HTTP yet (timeout / ECONNREFUSED), bail immediately instead of stalling another 1.2s on Heartbeat
          const msg = err instanceof Error ? err.message : "";
          if (msg.includes("timeout") || msg.includes("ECONNREFUSED")) {
            break;
          }
        }
      }
    }
    return null;
  }

  protected postLocalService(
    protocol: "http" | "https",
    port: number,
    rpcPath: string,
    csrfToken: string,
    contentType: string,
    body: Buffer,
    timeoutMs: number
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const transport = protocol === "https" ? https : http;
      const req = transport.request(
        {
          hostname: "127.0.0.1",
          port,
          path: rpcPath,
          method: "POST",
          timeout: timeoutMs,
          ...(protocol === "https" ? { rejectUnauthorized: false } : {}),
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(body.length),
            "Connect-Protocol-Version": "1",
            "X-Codeium-Csrf-Token": csrfToken
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const buf = Buffer.concat(chunks);
            const code = res.statusCode ?? 0;
            if (code >= 200 && code < 300) {
              resolve(buf);
            } else {
              reject(new Error(`HTTP ${code}: ${buf.toString("utf8").slice(0, 200)}`));
            }
          });
        }
      );

      req.on("timeout", () => {
        req.destroy(new Error("ls_request_timeout"));
      });
      req.on("error", reject);
      if (body.length > 0) {
        req.write(body);
      }
      req.end();
    });
  }

  private queryRawProcesses(): Promise<RawProcessInfo[]> {
    if (this.inflightProcessQuery) {
      return this.inflightProcessQuery;
    }
    const task = this.executeRawProcessQuery().finally(() => {
      this.inflightProcessQuery = null;
    });
    this.inflightProcessQuery = task;
    return task;
  }

  private async executeRawProcessQuery(): Promise<RawProcessInfo[]> {
    try {
      if (process.platform === "win32") {
        // Fast path: wmic.exe (~350-450ms vs ~5000ms PowerShell cold start)
        try {
          const { stdout } = await execFileAsync(
            "wmic.exe",
            [
              "process",
              "where",
              "name like 'language_server%' or name='agy.exe'",
              "get",
              "CommandLine,ParentProcessId,ProcessId",
              "/format:csv"
            ],
            { timeout: 5000, windowsHide: true, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }
          );
          const parsed = parseWmicCsv(stdout);
          if (parsed.length > 0) {
            return parsed;
          }
        } catch {
          // Fall back to PowerShell if wmic.exe is removed on newer Windows builds
        }

        const psScript =
          "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); " +
          "Get-CimInstance Win32_Process -Filter \"Name LIKE 'language_server%' OR Name='agy.exe'\" | " +
          "Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress";
        const encodedCmd = Buffer.from(psScript, "utf16le").toString("base64");
        const { stdout } = await execFileAsync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCmd],
          { timeout: 12_000, windowsHide: true, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }
        );
        const text = stdout.trim();
        if (!text) {
          return [];
        }
        const parsed = JSON.parse(text);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        return arr
          .filter((item) => item && typeof item.ProcessId === "number")
          .map((item) => ({
            pid: Number(item.ProcessId),
            parentPid: typeof item.ParentProcessId === "number" ? Number(item.ParentProcessId) : undefined,
            commandLine: String(item.CommandLine || "")
          }));
      }

      const { stdout } = await execFileAsync("ps", ["-ax", "-o", "pid=,ppid=,command="], {
        timeout: 4000,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024
      });
      const result: RawProcessInfo[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
        if (m && m[3].toLowerCase().includes("language_server")) {
          result.push({ pid: Number(m[1]), parentPid: Number(m[2]), commandLine: m[3] });
        }
      }
      return result;
    } catch (err) {
      this.output.appendLine(`[ls] process query failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  private async queryListeningPortsForPid(pid: number): Promise<number[]> {
    try {
      if (process.platform === "win32") {
        const { stdout } = await execFileAsync("netstat.exe", ["-ano", "-p", "TCP"], {
          timeout: 4000,
          windowsHide: true,
          encoding: "utf8"
        });
        const ports = new Set<number>();
        const pidStr = String(pid);
        for (const line of stdout.split(/\r?\n/)) {
          if (!line.includes("LISTENING")) {
            continue;
          }
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 5 && parts[parts.length - 1] === pidStr) {
            const portStr = parts[1].split(":").pop();
            const port = Number(portStr);
            if (Number.isInteger(port) && port > 0 && port <= 65535) {
              ports.add(port);
            }
          }
        }
        return Array.from(ports);
      }

      const { stdout } = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-p", String(pid)], {
        timeout: 4000,
        encoding: "utf8"
      });
      const ports = new Set<number>();
      for (const line of stdout.split(/\r?\n/)) {
        const m = line.match(/:(\d+)\s+\(LISTEN\)/);
        if (m) {
          ports.add(Number(m[1]));
        }
      }
      return Array.from(ports);
    } catch {
      return [];
    }
  }
}
