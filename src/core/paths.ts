import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface OnlyToolsPaths {
  /** Isolated store root for OnlyTools (~/.onlytools) */
  dataRoot: string;
  accountsIndexPath: string;
  accountsDetailDir: string;
  patchBackupDir: string;
  patchConfigPath: string;
  isolationConfigPath: string;
  pricingCachePath: string;
  fxCachePath: string;
  /** IDE isolated app data root (~/.gemini/antigravity-ide) */
  ideAppDataDir: string;
  /** File-based OAuth token path used by agy.exe when AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true */
  ideAgyTokenFilePath: string;
  /** IDE active conversation directory (~/.gemini/antigravity-ide/conversations) */
  ideConversationsDir: string;
  /** Antigravity 2.0 Hub conversation directory (~/.gemini/antigravity/conversations) */
  hubConversationsDir: string;
  /** User global Gemini rules file (~/.gemini/GEMINI.md) */
  globalGeminiRulesPath: string;
  /** Desktop Antigravity-Manager read-only import directory (~/.antigravity_tools/accounts) */
  desktopAccountsDir: string;
  desktopAccountsIndexPath: string;
  /** Antigravity2-Manager read-only import vault */
  hubManagerVaultPath: string;
}

export function resolveOnlyToolsPaths(customHomeDir?: string): OnlyToolsPaths {
  const home = customHomeDir || os.homedir();
  const dataRoot = process.env.ONLYTOOLS_DIR
    ? path.resolve(process.env.ONLYTOOLS_DIR)
    : path.join(home, ".onlytools");

  const localAppData =
    process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");

  return {
    dataRoot,
    accountsIndexPath: path.join(dataRoot, "accounts-index.json"),
    accountsDetailDir: path.join(dataRoot, "accounts"),
    patchBackupDir: path.join(dataRoot, "patch-backup"),
    patchConfigPath: path.join(dataRoot, "workbench-patch.json"),
    isolationConfigPath: path.join(dataRoot, "ide-isolation.json"),
    pricingCachePath: path.join(dataRoot, "pricing-cache.json"),
    fxCachePath: path.join(dataRoot, "fx-cache.json"),
    ideAppDataDir: path.join(home, ".gemini", "antigravity-ide"),
    ideAgyTokenFilePath: path.join(home, ".gemini", "jetski-standalone-oauth-token"),
    ideConversationsDir: path.join(home, ".gemini", "antigravity-ide", "conversations"),
    hubConversationsDir: path.join(home, ".gemini", "antigravity", "conversations"),
    globalGeminiRulesPath: path.join(home, ".gemini", "GEMINI.md"),
    desktopAccountsDir: path.join(home, ".antigravity_tools", "accounts"),
    desktopAccountsIndexPath: path.join(home, ".antigravity_tools", "accounts.json"),
    hubManagerVaultPath: path.join(localAppData, "Antigravity2AccountManager", "vault.json")
  };
}

export function ensureDirSync(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function writeFileAtomicUtf8(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  ensureDirSync(dir);
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${randomUUID()}.tmp`);
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}

export function writeJsonAtomicUtf8(targetPath: string, data: unknown): void {
  writeFileAtomicUtf8(targetPath, JSON.stringify(data, null, 2) + "\n");
}

export function readJsonSafe<T>(targetPath: string): T | null {
  try {
    if (!fs.existsSync(targetPath)) {
      return null;
    }
    const raw = fs.readFileSync(targetPath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
