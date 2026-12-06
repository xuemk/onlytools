import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  OnlyToolsPaths,
  ensureDirSync,
  readJsonSafe,
  writeFileAtomicUtf8,
  writeJsonAtomicUtf8
} from "../../core/paths";
import { WorkbenchPatchConfig, WorkbenchPatchStatus } from "../../types";

const PATCH_START = "<!-- ONLYTOOLS-PATCH-START -->";
const PATCH_END = "<!-- ONLYTOOLS-PATCH-END -->";
const LEGACY_PATCH_START = "<!-- IDE-POWERTOOLS-PATCH-START -->";
const LEGACY_PATCH_END = "<!-- IDE-POWERTOOLS-PATCH-END -->";
const INJECT_JS_NAME = "onlytools-inject.js";
const INJECT_CSS_NAME = "onlytools-inject.css";

const DEFAULT_PATCH_CONFIG: WorkbenchPatchConfig = {
  enabled: false,
  language: "zh-CN",
  compactLayout: true,
  compactLineHeight: 1.42,
  bubbleTint: "subtle",
  customCss: ""
};

interface WorkbenchTargetSpec {
  label: string;
  relChecksumKey: string;
  filePath: string;
}

export function computeVscodeProductChecksum(filePath: string): string {
  const bytes = fs.readFileSync(filePath);
  return createHash("sha256").update(bytes).digest("base64").replace(/=+$/, "");
}

export function buildInjectedCss(config: WorkbenchPatchConfig): string {
  const lh =
    Number.isFinite(config.compactLineHeight) &&
    config.compactLineHeight >= 1.1 &&
    config.compactLineHeight <= 2.0
      ? config.compactLineHeight
      : 1.42;

  const lines: string[] = [
    "/* OnlyTools Workbench Styles */"
  ];

  if (config.compactLayout) {
    lines.push(
      `html[data-agy-ide-compact="true"] .antigravity-agent-side-panel { line-height: ${lh}; }`,
      `html[data-agy-ide-compact="true"] .antigravity-agent-side-panel p { margin-top: 0.35em; margin-bottom: 0.35em; }`,
      `html[data-agy-ide-compact="true"] .antigravity-agent-side-panel ul, html[data-agy-ide-compact="true"] .antigravity-agent-side-panel ol { margin-top: 0.25em; margin-bottom: 0.25em; }`
    );
  }

  if (config.bubbleTint === "subtle") {
    lines.push(
      `html[data-agy-ide-bubble-tint="subtle"] .antigravity-agent-side-panel [data-testid="user-message"], html[data-agy-ide-bubble-tint="subtle"] .antigravity-agent-side-panel .user-message { background-color: rgba(128, 128, 128, 0.08); border: 1px solid rgba(128, 128, 128, 0.22); border-radius: 8px; padding: 6px 10px; }`
    );
  } else if (config.bubbleTint === "accent") {
    lines.push(
      `html[data-agy-ide-bubble-tint="accent"] .antigravity-agent-side-panel [data-testid="user-message"], html[data-agy-ide-bubble-tint="accent"] .antigravity-agent-side-panel .user-message { background-color: rgba(56, 189, 248, 0.11); border: 1px solid rgba(56, 189, 248, 0.35); border-radius: 8px; padding: 6px 10px; }`
    );
  }

  const custom = (config.customCss || "").trim().slice(0, 64_000);
  if (custom) {
    lines.push("", "/* User Custom CSS */", custom);
  }

  return lines.join("\n") + "\n";
}

export class WorkbenchPatchService {
  constructor(
    private readonly paths: OnlyToolsPaths,
    private readonly extensionMediaDir: string,
    private readonly customAppRoot?: string
  ) {}

  private get appRoot(): string {
    return this.customAppRoot || vscode.env.appRoot;
  }

  private get productJsonPath(): string {
    return path.join(this.appRoot, "product.json");
  }

  private getTargetSpecs(): WorkbenchTargetSpec[] {
    const wbDir = path.join(this.appRoot, "out", "vs", "code", "electron-browser", "workbench");
    return [
      {
        label: "workbench.html",
        relChecksumKey: "vs/code/electron-browser/workbench/workbench.html",
        filePath: path.join(wbDir, "workbench.html")
      },
      {
        label: "workbench-jetski-agent.html",
        relChecksumKey: "vs/code/electron-browser/workbench/workbench-jetski-agent.html",
        filePath: path.join(wbDir, "workbench-jetski-agent.html")
      }
    ];
  }

  public getConfig(): WorkbenchPatchConfig {
    const saved = readJsonSafe<Partial<WorkbenchPatchConfig>>(this.paths.patchConfigPath);
    return {
      ...DEFAULT_PATCH_CONFIG,
      ...(saved || {})
    };
  }

  public saveConfig(config: WorkbenchPatchConfig): void {
    writeJsonAtomicUtf8(this.paths.patchConfigPath, config);
  }

  public getStatus(): WorkbenchPatchStatus {
    const specs = this.getTargetSpecs();
    const prod = readJsonSafe<{ checksums?: Record<string, string> }>(this.productJsonPath);
    const checksums = prod?.checksums || {};

    let anyExists = false;
    let anyPatched = false;
    const targets = specs.map((spec) => {
      const exists = fs.existsSync(spec.filePath);
      if (exists) anyExists = true;
      let patched = false;
      let checksumMatch = false;
      if (exists) {
        const html = fs.readFileSync(spec.filePath, "utf8");
        patched = html.includes(PATCH_START) && html.includes(PATCH_END);
        if (patched) anyPatched = true;
        const expected = checksums[spec.relChecksumKey];
        checksumMatch = !expected || computeVscodeProductChecksum(spec.filePath) === expected;
      }
      return {
        label: spec.label,
        htmlPath: spec.filePath,
        exists,
        patched,
        checksumMatch
      };
    });

    const backupDir = this.getBackupDir();
    const hasBackup = fs.existsSync(backupDir) && fs.readdirSync(backupDir).length > 0;

    return {
      supported: anyExists && fs.existsSync(this.productJsonPath),
      appRoot: this.appRoot,
      patched: anyPatched,
      hasBackup,
      targets
    };
  }

  private getBackupDir(): string {
    const prod = readJsonSafe<{ ideVersion?: string; commit?: string }>(this.productJsonPath);
    const tag = `${prod?.ideVersion || "unknown"}-${(prod?.commit || "local").slice(0, 8)}`.replace(
      /[^a-zA-Z0-9._-]/g,
      "_"
    );
    return path.join(this.paths.patchBackupDir, tag);
  }

  private ensureInitialBackup(specs: WorkbenchTargetSpec[]): void {
    const backupDir = this.getBackupDir();
    ensureDirSync(backupDir);

    const prodBackup = path.join(backupDir, "product.json");
    if (!fs.existsSync(prodBackup) && fs.existsSync(this.productJsonPath)) {
      fs.copyFileSync(this.productJsonPath, prodBackup);
    }

    for (const spec of specs) {
      if (!fs.existsSync(spec.filePath)) continue;
      const html = fs.readFileSync(spec.filePath, "utf8");
      // Only snapshot clean-of-our-patch content
      if (!html.includes(PATCH_START)) {
        const dst = path.join(backupDir, spec.label);
        if (!fs.existsSync(dst)) {
          fs.copyFileSync(spec.filePath, dst);
        }
      }
    }
  }

  public applyPatch(config: WorkbenchPatchConfig): WorkbenchPatchStatus {
    const specs = this.getTargetSpecs();
    const existingSpecs = specs.filter((s) => fs.existsSync(s.filePath));
    if (existingSpecs.length === 0) {
      throw new Error(`workbench_html_not_found_under: ${this.appRoot}`);
    }

    const injectSrcPath = path.join(this.extensionMediaDir, INJECT_JS_NAME);
    if (!fs.existsSync(injectSrcPath)) {
      throw new Error(`missing_built_inject_script: ${injectSrcPath}`);
    }
    const injectBundleJs = fs.readFileSync(injectSrcPath, "utf8");

    const nextConfig: WorkbenchPatchConfig = { ...config, enabled: true };
    this.saveConfig(nextConfig);
    this.ensureInitialBackup(existingSpecs);

    const wbDir = path.dirname(existingSpecs[0].filePath);
    const configBanner = `window.__ONLYTOOLS_PATCH_CONFIG__ = ${JSON.stringify(nextConfig)};\n`;
    writeFileAtomicUtf8(path.join(wbDir, INJECT_JS_NAME), configBanner + injectBundleJs);
    writeFileAtomicUtf8(path.join(wbDir, INJECT_CSS_NAME), buildInjectedCss(nextConfig));

    const snippet = [
      PATCH_START,
      `<link rel="stylesheet" href="./${INJECT_CSS_NAME}" />`,
      `<script src="./${INJECT_JS_NAME}"></script>`,
      PATCH_END
    ].join("\n");

    const productRaw = fs.readFileSync(this.productJsonPath, "utf8");
    const productObj = JSON.parse(productRaw) as { checksums?: Record<string, string> };

    for (const spec of existingSpecs) {
      const currentHtml = fs.readFileSync(spec.filePath, "utf8");
      const stripped = stripPatchBlock(currentHtml);
      const patchedHtml = insertBeforeClosingHtml(stripped, snippet);
      writeFileAtomicUtf8(spec.filePath, patchedHtml);

      if (productObj.checksums && Object.prototype.hasOwnProperty.call(productObj.checksums, spec.relChecksumKey)) {
        productObj.checksums[spec.relChecksumKey] = computeVscodeProductChecksum(spec.filePath);
      }
    }

    if (productObj.checksums) {
      writeFileAtomicUtf8(this.productJsonPath, JSON.stringify(productObj, null, "\t"));
    }

    return this.getStatus();
  }

  public removePatch(): WorkbenchPatchStatus {
    const specs = this.getTargetSpecs();
    const existingSpecs = specs.filter((s) => fs.existsSync(s.filePath));
    const currentCfg = this.getConfig();
    this.saveConfig({ ...currentCfg, enabled: false });

    const productExists = fs.existsSync(this.productJsonPath);
    const productObj = productExists
      ? (JSON.parse(fs.readFileSync(this.productJsonPath, "utf8")) as {
          checksums?: Record<string, string>;
        })
      : null;

    if (existingSpecs.length > 0) {
      const wbDir = path.dirname(existingSpecs[0].filePath);
      for (const f of [
        INJECT_JS_NAME,
        INJECT_CSS_NAME,
        "ide-powertools-inject.js",
        "ide-powertools-inject.css"
      ]) {
        const p = path.join(wbDir, f);
        if (fs.existsSync(p)) {
          fs.rmSync(p, { force: true });
        }
      }
    }

    for (const spec of existingSpecs) {
      const currentHtml = fs.readFileSync(spec.filePath, "utf8");
      const restoredHtml = stripPatchBlock(currentHtml);
      writeFileAtomicUtf8(spec.filePath, restoredHtml);

      if (
        productObj?.checksums &&
        Object.prototype.hasOwnProperty.call(productObj.checksums, spec.relChecksumKey)
      ) {
        productObj.checksums[spec.relChecksumKey] = computeVscodeProductChecksum(spec.filePath);
      }
    }

    if (productObj?.checksums) {
      writeFileAtomicUtf8(this.productJsonPath, JSON.stringify(productObj, null, "\t"));
    }

    return this.getStatus();
  }
}

function stripPatchBlock(html: string): string {
  let next = html;
  for (const [pStart, pEnd] of [
    [PATCH_START, PATCH_END],
    [LEGACY_PATCH_START, LEGACY_PATCH_END]
  ] as const) {
    const start = next.indexOf(pStart);
    const end = next.indexOf(pEnd);
    if (start >= 0 && end > start) {
      const before = next.slice(0, start).replace(/\s*$/, "");
      const after = next.slice(end + pEnd.length).replace(/^\s*/, "");
      next = `${before}\n${after}`;
    }
  }
  return next;
}

function insertBeforeClosingHtml(html: string, snippet: string): string {
  const idx = html.lastIndexOf("</html>");
  if (idx >= 0) {
    return `${html.slice(0, idx).replace(/\s*$/, "")}\n${snippet}\n${html.slice(idx)}`;
  }
  return `${html.replace(/\s*$/, "")}\n${snippet}\n`;
}
