import * as fs from "node:fs";
import * as path from "node:path";
import * as esbuild from "esbuild";

const watchMode = process.argv.includes("--watch");
const rootDir = path.resolve(import.meta.dirname);
const distDir = path.join(rootDir, "dist");
const mediaDir = path.join(rootDir, "media");

fs.mkdirSync(distDir, { recursive: true });
fs.mkdirSync(mediaDir, { recursive: true });

function copyCssAssets() {
  fs.copyFileSync(
    path.join(rootDir, "src", "webview", "sidebarStyles.css"),
    path.join(mediaDir, "sidebar.css")
  );
  fs.copyFileSync(
    path.join(rootDir, "src", "webview", "dashboardStyles.css"),
    path.join(mediaDir, "dashboard.css")
  );
}

const extensionConfig = {
  entryPoints: [path.join(rootDir, "src", "extension.ts")],
  bundle: true,
  outfile: path.join(distDir, "extension.js"),
  external: ["vscode", "node:sqlite"],
  format: "cjs",
  platform: "node",
  target: "node22",
  sourcemap: true,
  logLevel: "info"
};

const webviewConfig = {
  entryPoints: {
    sidebar: path.join(rootDir, "src", "webview", "sidebarApp.ts"),
    dashboard: path.join(rootDir, "src", "webview", "dashboardApp.ts"),
    "onlytools-inject": path.join(rootDir, "src", "modules", "workbenchPatch", "injectPayload.ts"),
    "composer-inject": path.join(rootDir, "src", "webview", "composerInject.ts")
  },
  bundle: true,
  outdir: mediaDir,
  format: "iife",
  platform: "browser",
  target: "chrome126",
  sourcemap: false,
  logLevel: "info"
};

async function run() {
  copyCssAssets();
  if (watchMode) {
    const ctxExt = await esbuild.context(extensionConfig);
    const ctxWeb = await esbuild.context(webviewConfig);
    await Promise.all([ctxExt.watch(), ctxWeb.watch()]);
    console.log("[esbuild] watching for changes...");
    return;
  }
  await Promise.all([
    esbuild.build(extensionConfig),
    esbuild.build(webviewConfig)
  ]);
  console.log("[esbuild] build complete.");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
