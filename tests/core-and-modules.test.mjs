import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import Module from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import * as esbuild from "esbuild";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

// Build a clean Node test bundle for our TS modules with mocked 'vscode'
const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "onlytools-test-"));
const bundlePath = path.join(testTmpRoot, "test-entry.cjs");

const entrySource = `
export * from ${JSON.stringify(path.join(PROJECT_ROOT, "src/core/paths.ts"))};
export * from ${JSON.stringify(path.join(PROJECT_ROOT, "src/core/protobuf.ts"))};
export * from ${JSON.stringify(path.join(PROJECT_ROOT, "src/core/lsClient.ts"))};
export * from ${JSON.stringify(path.join(PROJECT_ROOT, "src/core/trajectoryDb.ts"))};
export * from ${JSON.stringify(path.join(PROJECT_ROOT, "src/modules/accounts/accountStore.ts"))};
export * from ${JSON.stringify(path.join(PROJECT_ROOT, "src/modules/accounts/agy290IsolationService.ts"))};
export * from ${JSON.stringify(path.join(PROJECT_ROOT, "src/modules/accounts/quotaClient.ts"))};
export * from ${JSON.stringify(path.join(PROJECT_ROOT, "src/modules/accounts/hotSwitchService.ts"))};
export * from ${JSON.stringify(path.join(PROJECT_ROOT, "src/modules/dashboard/dashboardService.ts"))};
export * from ${JSON.stringify(path.join(PROJECT_ROOT, "src/modules/rules/rulesManager.ts"))};
export * from ${JSON.stringify(path.join(PROJECT_ROOT, "src/modules/sessions/sessionService.ts"))};
export * from ${JSON.stringify(path.join(PROJECT_ROOT, "src/modules/workbenchPatch/patchService.ts"))};
export * from ${JSON.stringify(path.join(PROJECT_ROOT, "src/modules/composerBridge/cdpComposerBridge.ts"))};
`;

const mockVscodePlugin = {
  name: "mock-vscode",
  setup(build) {
    build.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "mock-vscode" }));
    build.onLoad({ filter: /.*/, namespace: "mock-vscode" }, () => ({
      contents: `
        class Disposable { constructor(fn) { this.fn = fn; } dispose() { this.fn && this.fn(); } }
        module.exports = {
          Disposable,
          workspace: { workspaceFolders: [] },
          window: { showInformationMessage: async () => undefined, showWarningMessage: async () => undefined },
          commands: { executeCommand: async () => undefined },
          authentication: {},
          env: { appRoot: "" }
        };
      `,
      loader: "js"
    }));
  }
};

await esbuild.build({
  stdin: { contents: entrySource, resolveDir: PROJECT_ROOT, loader: "ts" },
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["node:sqlite"],
  plugins: [mockVscodePlugin],
  outfile: bundlePath
});

const req = Module.createRequire(import.meta.url);
const mod = req(bundlePath);

function createSilentOutput() {
  const logs = [];
  return {
    logs,
    appendLine(line) {
      logs.push(line);
    }
  };
}

test("1. Desktop read-only import & complete storage isolation", async () => {
  const fakeHome = path.join(testTmpRoot, "home-isolation");
  const desktopAccDir = path.join(fakeHome, ".antigravity_tools", "accounts");
  const desktopIndex = path.join(fakeHome, ".antigravity_tools", "accounts.json");
  fs.mkdirSync(desktopAccDir, { recursive: true });

  const desktopAccFile = path.join(desktopAccDir, "u1.json");
  const desktopAccContent = JSON.stringify(
    {
      id: "u1",
      email: "desktop.user@example.com",
      name: "Desktop User",
      token: {
        access_token: "ya29.desktop",
        refresh_token: "1//desktop-refresh",
        expiry_timestamp: 1999999999
      },
      quota: { subscription_tier: "g1-pro-tier" }
    },
    null,
    2
  );
  const desktopIndexContent = JSON.stringify({ current_account_id: "u1", accounts: [{ id: "u1" }] });
  fs.writeFileSync(desktopAccFile, desktopAccContent, "utf8");
  fs.writeFileSync(desktopIndex, desktopIndexContent, "utf8");

  const beforeStatAcc = fs.statSync(desktopAccFile).mtimeMs;
  const beforeStatIdx = fs.statSync(desktopIndex).mtimeMs;

  const paths = mod.resolveOnlyToolsPaths(fakeHome);
  const store = new mod.AccountStore(paths);
  const res = await store.importFromDesktopReadOnly();

  assert.equal(res.imported, 1);
  const imported = store.getAccounts();
  assert.equal(imported.length, 1);
  assert.equal(imported[0].email, "desktop.user@example.com");
  assert.equal(imported[0].refreshToken, "1//desktop-refresh");

  // Mutate IDE store (disable & switch current) and verify desktop files are 100% untouched
  store.setCurrentAccountId(imported[0].id);
  store.setAccountDisabled(imported[0].id, true);

  assert.equal(fs.readFileSync(desktopAccFile, "utf8"), desktopAccContent);
  assert.equal(fs.readFileSync(desktopIndex, "utf8"), desktopIndexContent);
  assert.equal(fs.statSync(desktopAccFile).mtimeMs, beforeStatAcc);
  assert.equal(fs.statSync(desktopIndex).mtimeMs, beforeStatIdx);
  assert.ok(fs.existsSync(paths.accountsIndexPath));
});

test("2. Cross-client LS process filtering & WMIC CSV parser exclude Antigravity 2.0 Hub", () => {
  const wmicSample = [
    "Node,CommandLine,ParentProcessId,ProcessId",
    'DEVHOST,"C:\\Users\\dev\\AppData\\Local\\Programs\\antigravity\\resources\\bin\\language_server.exe --subclient_type hub --csrf_token hub-token --https_server_port 51000 --app_data_dir antigravity",23084,1001',
    'DEVHOST,"C:\\Program Files\\Antigravity\\resources\\app\\extensions\\antigravity\\bin\\language_server_windows_x64.exe --enable_lsp --csrf_token ide-token --https_server_port 52000 --extension_server_port 52099 --lsp_port 52088 --subclient_type ide --app_data_dir antigravity-ide --persistent_mode",2000,2002',
    'DEVHOST,"C:\\other\\helper.exe --arg ""a,b""",100,9999'
  ].join("\r\n");

  const rawParsed = mod.parseWmicCsv(wmicSample);
  assert.equal(rawParsed.length, 2);

  const filtered = mod.parseIdeLanguageServerCandidates(rawParsed);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].pid, 2002);
  assert.equal(filtered[0].csrfToken, "ide-token");
  assert.equal(filtered[0].httpsPort, 52000);
  assert.equal(filtered[0].extensionPort, 52099);
  assert.equal(filtered[0].lspPort, 52088);
  assert.equal(filtered[0].persistentMode, true);
  assert.equal(filtered[0].isExtensionHostLs, true);

  // Scoring must always rank current Extension Host LS above LS Main even if LS Main also has an HTTPS port
  const dualWmicSample = [
    "Node,CommandLine,ParentProcessId,ProcessId",
    'DEVHOST,"C:\\Program Files\\Antigravity\\resources\\app\\extensions\\antigravity\\bin\\language_server_windows_x64.exe --csrf_token main-csrf --extension_server_port 9965 --subclient_type ide --app_data_dir antigravity-ide",26192,21304',
    'DEVHOST,"C:\\Program Files\\Antigravity\\resources\\app\\extensions\\antigravity\\bin\\language_server_windows_x64.exe --enable_lsp --csrf_token ext-csrf --https_server_port 7003 --extension_server_port 6990 --subclient_type ide --app_data_dir antigravity-ide",23336,21816'
  ].join("\r\n");
  const dualCands = mod.parseIdeLanguageServerCandidates(mod.parseWmicCsv(dualWmicSample), 23336);
  assert.equal(dualCands.length, 2);
  const lsMain = dualCands.find((c) => c.pid === 21304);
  const extLs = dualCands.find((c) => c.pid === 21816);
  assert.equal(lsMain.isExtensionHostLs, false);
  assert.equal(extLs.isExtensionHostLs, true);
  assert.ok(
    mod.scoreCandidateForWorkspace(extLs, [], 23336) > mod.scoreCandidateForWorkspace(lsMain, [], 23336)
  );
});

test("2b. detectProtocol strictly requires HTTP 2xx and rejects 404/extension_server_port", async () => {
  class StubLsClient extends mod.LanguageServerClient {
    constructor() {
      super(createSilentOutput());
      this.probedPorts = [];
    }
    async postLocalService(protocol, port, rpcPath) {
      this.probedPorts.push(`${protocol}:${port}:${rpcPath}`);
      if (port === 52099) {
        throw new Error("HTTP 404: Not Found");
      }
      if (protocol === "https" && port === 52000 && rpcPath.endsWith("/GetUnleashData")) {
        return Buffer.from("{}");
      }
      throw new Error("HTTP 404");
    }
  }

  const client = new StubLsClient();
  const bad = await client.detectProtocol(2002, 52099, "csrf");
  assert.equal(bad, null);

  const good = await client.detectProtocol(2002, 52000, "csrf");
  assert.equal(good, "https");
});

test("2c. Stale daemon/ls_*.json recycled by non-LS OS process is ignored by queryIdeProcessCandidates", async () => {
  const fakeDaemonDir = path.join(testTmpRoot, "fake-daemon");
  fs.mkdirSync(fakeDaemonDir, { recursive: true });
  // Use current test Node process.pid so process.kill(pid, 0) is guaranteed true, simulating Windows PID recycling
  fs.writeFileSync(
    path.join(fakeDaemonDir, "ls_stale.json"),
    JSON.stringify({ pid: process.pid, httpsPort: 29134, csrfToken: "stale-csrf" }),
    "utf8"
  );

  class StubRawProcClient extends mod.LanguageServerClient {
    constructor() {
      super(createSilentOutput(), fakeDaemonDir);
    }
    async executeRawProcessQuery() {
      return [
        {
          pid: 20344,
          parentPid: 17300,
          commandLine:
            'language_server_windows_x64.exe --enable_lsp --csrf_token live-csrf --https_server_port 31264 --subclient_type ide --app_data_dir antigravity-ide'
        }
      ];
    }
  }

  const client = new StubRawProcClient();
  const cands = await client.queryIdeProcessCandidates();
  assert.equal(cands.length, 1);
  assert.equal(cands[0].pid, 20344);
  assert.equal(cands.some((c) => c.pid === process.pid), false);
});

test("3. IDE 2.5.5 host-coordinated hot-switch sequence, restart fallback & automatic rollback", async () => {
  const fakeHome = path.join(testTmpRoot, "home-hotswitch");
  const paths = mod.resolveOnlyToolsPaths(fakeHome);
  const store = new mod.AccountStore(paths);

  const accA = await store.upsertAccount({
    email: "alice@example.com",
    name: "Alice",
    accessToken: "token-a",
    refreshToken: "refresh-a",
    expiryTimestamp: Math.floor(Date.now() / 1000) + 3600,
    source: "oauth",
    markCurrent: true
  });
  const accB = await store.upsertAccount({
    email: "bob@example.com",
    name: "Bob",
    accessToken: "token-b",
    refreshToken: "refresh-b",
    expiryTimestamp: Math.floor(Date.now() / 1000) + 3600,
    source: "oauth"
  });

  const makeUserStatusProto = (name, email) =>
    Buffer.concat([
      mod.encodeProtoVarintField(2, 1),
      mod.encodeProtoStringField(3, name),
      mod.encodeProtoStringField(7, email)
    ]);

  const callOrder = [];
  let currentUssToken = {
    accessToken: "token-a",
    refreshToken: "refresh-a",
    expiryDateSeconds: Math.floor(Date.now() / 1000) + 3600,
    tokenType: "Bearer",
    isGcpTos: false
  };
  let currentUssStatus = makeUserStatusProto("Alice", "alice@example.com");
  let activePid = 3001;
  let lsShouldFailConfirm = false;

  const mockUss = {
    isAvailable: () => true,
    getOAuthTokenInfo: async () => currentUssToken,
    setOAuthTokenInfo: async (info) => {
      callOrder.push(`setOAuthTokenInfo:${info.accessToken}`);
      currentUssToken = info;
      return "oauth-preferences";
    },
    getUserStatusRawBytes: async () => currentUssStatus,
    getCurrentUserIdentity: async () => {
      const m = mod.parseProtoFields(currentUssStatus);
      return { name: mod.firstString(m, 3), email: mod.firstString(m, 7) };
    },
    pushUserStatusSummary: async (name, email) => {
      callOrder.push(`pushUserStatusSummary:${email}`);
      currentUssStatus = makeUserStatusProto(name, email);
    },
    pushRawUserStatus: async (bytes) => {
      const m = mod.parseProtoFields(bytes);
      callOrder.push(`pushRawUserStatus:${mod.firstString(m, 7)}`);
      currentUssStatus = bytes;
    }
  };

  let mainLsConfirmedEarly = false;
  let hostRestartCalls = 0;

  const mockLsClient = {
    invalidateCache: () => callOrder.push("invalidateCache"),
    queryIdeProcessCandidates: async () => [
      { pid: activePid, isExtensionHostLs: true },
      { pid: 3099, isExtensionHostLs: false }
    ],
    getPreferredEndpoint: async () => ({
      pid: activePid,
      port: 52001,
      protocol: "https",
      csrfToken: "c1",
      persistentMode: true,
      isExtensionHostLs: true,
      commandLine: ""
    }),
    discoverAllIdeEndpoints: async () => [
      { pid: activePid, port: 52001, protocol: "https", csrfToken: "c1", persistentMode: true, isExtensionHostLs: true, commandLine: "" },
      { pid: 3099, port: 52099, protocol: "https", csrfToken: "c2", persistentMode: false, isExtensionHostLs: false, commandLine: "" }
    ],
    callProtoRpc: async (method, _buf, ep) => {
      callOrder.push(`ls:${method}:${ep.pid}`);
      if (method === "RegisterGdmUser") {
        if (lsShouldFailConfirm) throw new Error("mock_register_failed");
        return Buffer.alloc(0);
      }
      if (method === "GetUserStatus") {
        if (lsShouldFailConfirm) throw new Error("mock_status_unavailable");
        // LS Main (pid=3099, isExtensionHostLs=false) switches to Bob immediately,
        // while ExtHost LS must reach pid=3002 before hot-switch is allowed to confirm!
        if (ep.pid === 3099) {
          mainLsConfirmedEarly = true;
          return mod.encodeProtoBytesField(1, makeUserStatusProto("Bob", "bob@example.com"));
        }
        const email = ep.pid === 3002 ? "bob@example.com" : "alice@example.com";
        const name = ep.pid === 3002 ? "Bob" : "Alice";
        return mod.encodeProtoBytesField(1, makeUserStatusProto(name, email));
      }
      return Buffer.alloc(0);
    },
    callJsonRpc: async () => {
      if (lsShouldFailConfirm) throw new Error("mock_json_status_unavailable");
      return { userStatus: { email: "" } };
    }
  };

  const service = new mod.HotSwitchService({
    accountStore: store,
    ussBridge: mockUss,
    lsClient: mockLsClient,
    output: createSilentOutput(),
    executeAuthRefreshCommand: async () => callOrder.push("handleAuthRefresh"),
    executeRestartLsCommand: async () => {
      hostRestartCalls++;
      callOrder.push("hostRestartLs");
      activePid = 3002;
    },
    initialRestartSettleMs: 30,
    pollIntervalMs: 10,
    confirmTimeoutMs: 200
  });

  // 3A: Wait for ExtHost LS even if LS Main already reports Bob, and verify removeSession is NOT called
  const okRes = await service.hotSwitchAccount(accB.account.id);
  assert.equal(okRes.switched, true);
  assert.equal(store.getCurrentAccountId(), accB.account.id);
  assert.equal(hostRestartCalls, 1);
  assert.ok(callOrder.includes("hostRestartLs"));
  assert.ok(
    callOrder.indexOf("setOAuthTokenInfo:token-b") < callOrder.indexOf("pushUserStatusSummary:bob@example.com")
  );
  assert.ok(
    callOrder.indexOf("hostRestartLs") < callOrder.indexOf("ls:RegisterGdmUser:3002")
  );
  assert.ok(callOrder.includes("pushRawUserStatus:bob@example.com"));

  // 3B: When host maybeUpdate() auto-restarts ExtHost LS (PID swaps 3002 -> 3003 during settle), do NOT call restartLanguageServer twice!
  callOrder.length = 0;
  let extAutoRestartCalls = 0;
  const serviceAuto = new mod.HotSwitchService({
    accountStore: store,
    ussBridge: mockUss,
    lsClient: {
      invalidateCache: () => callOrder.push("invalidateCache"),
      queryIdeProcessCandidates: async () => [
        { pid: activePid, isExtensionHostLs: true },
        { pid: 3099, isExtensionHostLs: false }
      ],
      discoverAllIdeEndpoints: async () => [
        { pid: activePid, port: 52001, protocol: "https", csrfToken: "c1", persistentMode: true, isExtensionHostLs: true, commandLine: "" },
        { pid: 3099, port: 52099, protocol: "https", csrfToken: "c2", persistentMode: false, isExtensionHostLs: false, commandLine: "" }
      ],
      callProtoRpc: async (method, _buf, ep) => {
        if (method === "GetUserStatus") {
          const isAlice = ep.pid === 3003;
          return mod.encodeProtoBytesField(1, makeUserStatusProto(isAlice ? "Alice" : "Bob", isAlice ? "alice@example.com" : "bob@example.com"));
        }
        return Buffer.alloc(0);
      },
      callJsonRpc: async () => ({ userStatus: { email: "" } })
    },
    output: createSilentOutput(),
    executeAuthRefreshCommand: async () => {
      callOrder.push("handleAuthRefresh");
      // Simulate host maybeUpdate() spawning new ExtHost LS pid 3003 asynchronously
      setTimeout(() => { activePid = 3003; }, 15);
    },
    executeRestartLsCommand: async () => {
      extAutoRestartCalls++;
    },
    initialRestartSettleMs: 120,
    pollIntervalMs: 10,
    confirmTimeoutMs: 200
  });
  const okAuto = await serviceAuto.hotSwitchAccount(accA.account.id);
  assert.equal(okAuto.switched, true);
  assert.equal(extAutoRestartCalls, 0, "Must avoid duplicate restartLanguageServer when maybeUpdate() already restarted ExtHost LS");
  assert.equal(store.getCurrentAccountId(), accA.account.id);

  // 3C: Failure path — LS Main alone returning target email while ExtHost LS never confirms must timeout & rollback
  callOrder.length = 0;
  lsShouldFailConfirm = true;
  mainLsConfirmedEarly = false;
  const failRes = await service.hotSwitchAccount(accB.account.id);
  assert.equal(failRes.switched, false);
  assert.equal(failRes.rolledBack, true);
  assert.equal(store.getCurrentAccountId(), accA.account.id);
  assert.equal(currentUssToken.accessToken, "token-a");
  assert.equal(mainLsConfirmedEarly, false);

  // 3D: Instant GetUnleashData.context.userId === accessToken confirmation (even when RegisterGdmUser stalls & GetUserStatus has no email yet)
  lsShouldFailConfirm = false;
  let extTokenPid = 3010;
  const serviceTokenFast = new mod.HotSwitchService({
    accountStore: store,
    ussBridge: mockUss,
    lsClient: {
      invalidateCache: () => {},
      queryIdeProcessCandidates: async () => [{ pid: extTokenPid, isExtensionHostLs: true }],
      discoverAllIdeEndpoints: async () => [
        { pid: extTokenPid, port: 52001, protocol: "https", csrfToken: "c1", persistentMode: false, isExtensionHostLs: true, commandLine: "" }
      ],
      callProtoRpc: async (method) => {
        if (method === "RegisterGdmUser") {
          // Simulate slow CloudCode call that would otherwise exceed timeout if awaited synchronously
          await new Promise((r) => setTimeout(r, 400));
          return Buffer.alloc(0);
        }
        return Buffer.alloc(0);
      },
      callJsonRpc: async (method) => {
        if (method === "GetUnleashData") {
          return { context: { userId: extTokenPid === 3011 ? "token-b" : "token-a" } };
        }
        return { userStatus: { email: "" } };
      }
    },
    output: createSilentOutput(),
    executeAuthRefreshCommand: async () => {
      setTimeout(() => { extTokenPid = 3011; }, 10);
    },
    executeRestartLsCommand: async () => {},
    initialRestartSettleMs: 50,
    pollIntervalMs: 10,
    confirmTimeoutMs: 250
  });
  const okFast = await serviceTokenFast.hotSwitchAccount(accB.account.id);
  assert.equal(okFast.switched, true);
  assert.equal(store.getCurrentAccountId(), accB.account.id);
});

test("4. Real Antigravity IDE conversation SQLite read-only parsing & DashboardSummary", () => {
  const realPaths = mod.resolveOnlyToolsPaths();
  const realFiles = mod.listConversationDbFiles(realPaths, false);
  if (realFiles.length > 0) {
    const sample = realFiles[0];
    const mtimeBefore = fs.statSync(sample.dbPath).mtimeMs;
    const snap = mod.readConversationMetrics(sample.dbPath, sample.conversationId, "ide");
    assert.ok(snap !== null, "Expected real IDE conversation DB to parse cleanly");
    assert.equal(fs.statSync(sample.dbPath).mtimeMs, mtimeBefore);

    const dash = new mod.DashboardService(realPaths);
    const summary = dash.buildSummary({ range: "all", includeHub: true, currency: "CNY" });
    assert.ok(summary.conversationCount >= 1);
    assert.equal(summary.heatmapDays.length, 53 * 7);
    assert.ok(summary.byModel.length >= 1);
  } else {
    assert.ok(true, "Skipped real DB test because no local IDE DB files exist");
  }
});

test("5. Workbench patch CSP/TrustedTypes safety & product.json checksum roundtrip on copy", () => {
  const fakeAppRoot = path.join(testTmpRoot, "fake-app-root");
  const fakeWbDir = path.join(fakeAppRoot, "out", "vs", "code", "electron-browser", "workbench");
  fs.mkdirSync(fakeWbDir, { recursive: true });

  const fixtureHtml = [
    "<!DOCTYPE html>",
    "<html>",
    "<head>",
    '  <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\';" />',
    "  <!-- SUPERSMOOTH-START --><style>.ss{opacity:1}</style><!-- SUPERSMOOTH-END -->",
    "</head>",
    "<body>",
    '  <script src="workbench.js"></script>',
    "</body>",
    "</html>"
  ].join("\n");
  const fixtureHtmlPath = path.join(fakeWbDir, "workbench.html");
  fs.writeFileSync(fixtureHtmlPath, fixtureHtml, "utf8");
  const initialSha = createHash("sha256")
    .update(fs.readFileSync(fixtureHtmlPath))
    .digest("base64")
    .replace(/=+$/, "");
  fs.writeFileSync(
    path.join(fakeAppRoot, "product.json"),
    JSON.stringify(
      {
        nameShort: "Antigravity IDE",
        checksums: {
          "vs/code/electron-browser/workbench/workbench.html": initialSha
        }
      },
      null,
      2
    ),
    "utf8"
  );

  const fakeHome = path.join(testTmpRoot, "home-patch");
  const paths = mod.resolveOnlyToolsPaths(fakeHome);
  const patchSvc = new mod.WorkbenchPatchService(paths, path.join(PROJECT_ROOT, "media"), fakeAppRoot);

  const patchedStatus = patchSvc.applyPatch({
    enabled: true,
    language: "zh-CN",
    compactLayout: true,
    compactLineHeight: 1.42,
    bubbleTint: "subtle",
    customCss: ".test-rule { opacity: 0.99; }"
  });

  assert.equal(patchedStatus.patched, true);
  assert.equal(patchedStatus.hasBackup, true);
  assert.equal(patchedStatus.targets[0].checksumMatch, true);

  const injectedJsPath = path.join(fakeWbDir, "onlytools-inject.js");
  const injectedCssPath = path.join(fakeWbDir, "onlytools-inject.css");
  assert.ok(fs.existsSync(injectedJsPath));
  assert.ok(fs.existsSync(injectedCssPath));

  const jsCode = fs.readFileSync(injectedJsPath, "utf8");
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(jsCode), false, "Must comply with Trusted Types");

  const patchedHtml = fs.readFileSync(path.join(fakeWbDir, "workbench.html"), "utf8");
  // Ensure existing third-party blocks in copy (e.g. SUPERSMOOTH) remained intact
  assert.ok(patchedHtml.includes("SUPERSMOOTH-START"));
  assert.ok(patchedHtml.includes("ONLYTOOLS-PATCH-START"));

  // Checksum matches unpadded SHA-256 base64
  const prodObj = JSON.parse(fs.readFileSync(path.join(fakeAppRoot, "product.json"), "utf8"));
  const expectedSha = createHash("sha256")
    .update(fs.readFileSync(path.join(fakeWbDir, "workbench.html")))
    .digest("base64")
    .replace(/=+$/, "");
  assert.equal(prodObj.checksums["vs/code/electron-browser/workbench/workbench.html"], expectedSha);

  // Clean removal restores checksum and strips our block only
  const cleanStatus = patchSvc.removePatch();
  assert.equal(cleanStatus.patched, false);
  assert.equal(cleanStatus.targets[0].checksumMatch, true);
  assert.equal(fs.existsSync(injectedJsPath), false);
  assert.equal(fs.existsSync(injectedCssPath), false);
  const restoredHtml = fs.readFileSync(path.join(fakeWbDir, "workbench.html"), "utf8");
  assert.equal(restoredHtml.includes("ONLYTOOLS-PATCH-START"), false);
  assert.ok(restoredHtml.includes("SUPERSMOOTH-START"));
});

test("6. RulesManager preserves user rules and cleanly removes managed block", () => {
  const fakeHome = path.join(testTmpRoot, "home-rules");
  const paths = mod.resolveOnlyToolsPaths(fakeHome);
  fs.mkdirSync(path.dirname(paths.globalGeminiRulesPath), { recursive: true });
  const userContent = "# User Global Rules\n\n- Always reply in Chinese.\n";
  fs.writeFileSync(paths.globalGeminiRulesPath, userContent, "utf8");

  const rules = new mod.RulesManager(paths);
  let state = rules.setRules({ stageUpdates: true, efficientIo: true });
  assert.equal(state.stageUpdates, true);
  assert.equal(state.efficientIo, true);
  const withRules = fs.readFileSync(paths.globalGeminiRulesPath, "utf8");
  assert.ok(withRules.includes("Always reply in Chinese."));
  assert.ok(withRules.includes("ONLYTOOLS-RULES:START"));

  state = rules.setRules({ stageUpdates: false, efficientIo: false });
  assert.equal(state.stageUpdates, false);
  assert.equal(state.efficientIo, false);
  const afterRemove = fs.readFileSync(paths.globalGeminiRulesPath, "utf8");
  assert.equal(afterRemove.includes("ONLYTOOLS-RULES:START"), false);
  assert.ok(afterRemove.includes("Always reply in Chinese."));
});

test("7. Quota group enrichment, non-destructive merge & USS token identity sync", async () => {
  // 7A: enrichQuotaGroupsWithModels synthesizes missing Claude 5h bar from model list and keeps Gemini weekly
  const rawGroups = [
    {
      key: "gemini",
      displayName: "Gemini Models",
      fiveHourPercent: 100,
      fiveHourResetTime: "2026-12-05T16:00:00Z",
      weeklyPercent: 100,
      weeklyResetTime: "2026-12-12T10:00:00Z",
      buckets: []
    },
    {
      key: "claude",
      displayName: "Weekly Limit Remaining",
      weeklyPercent: 80,
      weeklyResetTime: "2026-12-12T10:00:00Z",
      buckets: []
    }
  ];
  const models = [
    { name: "claude-opus-5-5", label: "Claude Opus 5.5", percentage: 65, resetTime: "2026-12-05T15:00:00Z", resetTimeMs: Date.parse("2026-12-05T15:00:00Z"), groupKey: "claude" },
    { name: "gemini-3-pro", label: "Gemini 3 Pro", percentage: 100, groupKey: "gemini" },
    { name: "gemini-4-argon", label: "Gemini 4 Argon", percentage: 90, groupKey: "argon" }
  ];

  const enriched = mod.enrichQuotaGroupsWithModels(rawGroups, models, true);
  const claudeGrp = enriched.find((g) => g.key === "claude");
  const geminiGrp = enriched.find((g) => g.key === "gemini");
  const argonGrp = enriched.find((g) => g.key === "argon");
  assert.ok(claudeGrp);
  assert.ok(geminiGrp);
  assert.equal(claudeGrp.displayName, "Claude / GPT");
  assert.equal(claudeGrp.fiveHourPercent, 65);
  assert.equal(claudeGrp.weeklyPercent, 80);
  assert.equal(geminiGrp.fiveHourPercent, 100);
  assert.equal(geminiGrp.weeklyPercent, 100);
  assert.equal(argonGrp, undefined);

  const parsedWithLegacyArgon = mod.parseQuotaGroups([
    {
      displayName: "Gemini Models",
      buckets: [
        { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.42 },
        { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.85 }
      ]
    },
    {
      displayName: "Gemini 4 Argon",
      buckets: [
        { bucketId: "argon-5h", window: "5h", remainingFraction: 1 }
      ]
    }
  ]);
  assert.equal(parsedWithLegacyArgon.argonSupported, false);
  assert.equal(parsedWithLegacyArgon.groups.find((g) => g.key === "argon"), undefined);
  assert.equal(parsedWithLegacyArgon.groups.find((g) => g.key === "gemini")?.fiveHourPercent, 42);
  assert.equal(parsedWithLegacyArgon.groups.find((g) => g.key === "gemini")?.weeklyPercent, 85);

  // 7B: mergeQuotaGroups preserves cached Claude & strips obsolete Argon when runtime LS only returns Gemini Models
  const merged = mod.mergeQuotaGroups(
    [
      ...enriched,
      {
        key: "argon",
        displayName: "Gemini 4 Argon",
        fiveHourPercent: 100,
        buckets: []
      }
    ],
    [
      {
        key: "gemini",
        displayName: "Gemini Models",
        fiveHourPercent: 95,
        fiveHourResetTime: "2026-12-05T16:30:00Z",
        buckets: []
      }
    ]
  );
  assert.equal(merged.length, 2);
  assert.equal(merged.find((g) => g.key === "gemini").fiveHourPercent, 95);
  assert.equal(merged.find((g) => g.key === "gemini").weeklyPercent, 100);
  assert.equal(merged.find((g) => g.key === "claude").fiveHourPercent, 65);
  assert.equal(merged.find((g) => g.key === "argon"), undefined);

  // 7C: AccountStore.syncCurrentFromUss matches refreshToken even if userStatus email in USS lags behind
  const fakeHome = path.join(testTmpRoot, "home-uss-sync");
  const store = new mod.AccountStore(mod.resolveOnlyToolsPaths(fakeHome));
  const u1 = await store.upsertAccount({ email: "first@example.com", refreshToken: "rt-1", accessToken: "at-1", source: "oauth", markCurrent: true });
  const u2 = await store.upsertAccount({ email: "second@example.com", refreshToken: "rt-2", accessToken: "at-2", source: "oauth" });
  const matched = store.syncCurrentFromUss({ refreshToken: "rt-2", accessToken: "at-2" }, "first@example.com");
  assert.equal(matched.id, u2.account.id);
  assert.equal(store.getCurrentAccountId(), u2.account.id);
  assert.notEqual(store.getCurrentAccountId(), u1.account.id);

  // 7D: AccountStore strips obsolete persisted Argon quota groups/models cleanly
  store.updateQuotaSnapshot(u2.account.id, {
    quotaGroups: [
      { key: "gemini", displayName: "Gemini Models", fiveHourPercent: 90, buckets: [] },
      { key: "argon", displayName: "Gemini 4 Argon", fiveHourPercent: 100, buckets: [] }
    ],
    models: [
      { name: "gemini-4-neon", label: "Gemini 4 Neon", percentage: 90, groupKey: "gemini" },
      { name: "gemini-4-argon", label: "Gemini 4 Argon", percentage: 100, groupKey: "argon" }
    ]
  });
  const sanitizedAcc = store.getAccounts().find((a) => a.id === u2.account.id);
  assert.ok(sanitizedAcc);
  assert.equal(sanitizedAcc.quotaGroups.find((g) => g.key === "argon"), undefined);
  assert.equal(sanitizedAcc.models.find((m) => m.groupKey === "argon"), undefined);
  assert.equal(sanitizedAcc.argonSupported, false);
});

test("8. Current Antigravity model roster sync, disabled filtering & runtime merge", async () => {
  // 8A: Paid Pro CloudCode payload collapses variants into 5 ordered families and drops internal/noise models
  const paidProModels = {
    "gemini-4-neon-high": { displayName: "Gemini 4 Neon (High)", quotaInfo: { remainingFraction: 0.23, resetTime: "2026-12-08T06:04:05Z" } },
    "gemini-4-neon-xhigh": { displayName: "Gemini 4 Neon (XHigh)", quotaInfo: { remainingFraction: 0.23, resetTime: "2026-12-08T06:04:05Z" } },
    "gemini-4-neon-medium": { displayName: "Gemini 4 Neon (Medium)", quotaInfo: { remainingFraction: 0.23, resetTime: "2026-12-08T06:04:05Z" } },
    "gemini-4-neon-low": { displayName: "Gemini 4 Neon (Low)", quotaInfo: { remainingFraction: 0.23, resetTime: "2026-12-08T06:04:05Z" } },
    "gemini-4-carbon-medium": { displayName: "Gemini 4 Carbon (Medium)", quotaInfo: { remainingFraction: 0.23, resetTime: "2026-12-08T06:04:05Z" } },
    "gemini-4-carbon-high": { displayName: "Gemini 4 Carbon (High)", quotaInfo: { remainingFraction: 0.23, resetTime: "2026-12-08T06:04:05Z" } },
    "gemini-4-hydrogen-high": { displayName: "Gemini 4 Hydrogen (High)", quotaInfo: { remainingFraction: 0.23, resetTime: "2026-12-08T06:04:05Z" } },
    "claude-opus-5-5-low": { displayName: "Claude Opus 5.5 (Low)", quotaInfo: { remainingFraction: 1, resetTime: "2026-12-05T11:15:08Z" } },
    "claude-opus-5-5-high": { displayName: "Claude Opus 5.5 (High)", quotaInfo: { remainingFraction: 1, resetTime: "2026-12-05T11:15:08Z" } },
    "claude-sonnet-5-5-medium": { displayName: "Claude Sonnet 5.5 (Medium)", quotaInfo: { remainingFraction: 1, resetTime: "2026-12-05T11:15:08Z" } },
    "gemini-3-flash": { displayName: "Gemini 3 Flash", quotaInfo: { remainingFraction: 0.23, resetTime: "2026-12-08T06:04:05Z" } },
    "gemini-3.5-flash-lite": { displayName: "Gemini 3.5 Flash Lite", quotaInfo: { remainingFraction: 0.23, resetTime: "2026-12-08T06:04:05Z" } },
    "gemini-3.8-flash-tiered": { quotaInfo: { remainingFraction: 0.23, resetTime: "2026-12-08T06:04:05Z" } },
    "gemini-4-hydrogen-sonar": { quotaInfo: { remainingFraction: 0.23, resetTime: "2026-12-08T06:04:05Z" } },
    "gemini-4-hydrogen-tiered-high": { displayName: "Gemini 4 Hydrogen (High)", quotaInfo: { remainingFraction: 0.23, resetTime: "2026-12-08T06:04:05Z" } },
    "tab_flash_lite_preview": { quotaInfo: { remainingFraction: 1 } }
  };
  const paidSorts = [
    {
      displayName: "Recommended",
      groups: [
        {
          modelIds: [
            "gemini-4-neon-high",
            "gemini-4-neon-xhigh",
            "gemini-4-neon-medium",
            "gemini-4-neon-low",
            "gemini-4-carbon-medium",
            "gemini-4-carbon-high",
            "gemini-4-hydrogen-high",
            "claude-opus-5-5-low",
            "claude-opus-5-5-high",
            "claude-sonnet-5-5-medium"
          ]
        }
      ]
    }
  ];
  const paidGrouped = {
    "gemini-4-neon": { displayName: "Gemini 4 Neon" },
    "gemini-4-carbon": { displayName: "Gemini 4 Carbon" },
    "gemini-4-hydrogen": { displayName: "Gemini 4 Hydrogen" },
    "claude-opus-5-5": { displayName: "Claude Opus 5.5" },
    "claude-sonnet-5-5": { displayName: "Claude Sonnet 5.5" }
  };

  const parsedPaid = mod.parseAvailableModels(paidProModels, paidSorts, paidGrouped);
  assert.deepEqual(
    parsedPaid.models.map((m) => m.name),
    ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "claude-opus-5-5", "claude-sonnet-5-5"]
  );
  assert.deepEqual(
    parsedPaid.models.map((m) => m.label),
    ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Claude Opus 5.5", "Claude Sonnet 5.5"]
  );

  // 8B: Trial payload excludes disabled Carbon/Neon/Claude placeholders and retains only Hydrogen
  const trialModels = {
    "gemini-4-hydrogen-high": { displayName: "Gemini 4 Hydrogen (High)", quotaInfo: { remainingFraction: 1, resetTime: "2026-12-05T11:15:00Z" } },
    "gemini-4-hydrogen-low": { displayName: "Gemini 4 Hydrogen (Low)", quotaInfo: { remainingFraction: 1, resetTime: "2026-12-05T11:15:00Z" } },
    "gemini-4-carbon-disabled": { displayName: "Gemini 4 Carbon", disabled: true },
    "gemini-4-neon-disabled": { displayName: "Gemini 4 Neon", disabled: true },
    "claude-opus-5-5-disabled": { displayName: "Claude Opus 5.5", disabled: true, quotaInfo: {} },
    "claude-sonnet-5-5-disabled": { displayName: "Claude Sonnet 5.5", disabled: true }
  };
  const trialSorts = [
    {
      displayName: "Recommended",
      groups: [
        {
          modelIds: [
            "gemini-4-hydrogen-high",
            "gemini-4-hydrogen-low",
            "gemini-4-carbon-disabled",
            "gemini-4-neon-disabled",
            "claude-opus-5-5-disabled",
            "claude-sonnet-5-5-disabled"
          ]
        }
      ]
    }
  ];
  const parsedTrial = mod.parseAvailableModels(trialModels, trialSorts, {
    "gemini-4-hydrogen": { displayName: "Gemini 4 Hydrogen" }
  });
  assert.deepEqual(parsedTrial.models.map((m) => m.name), ["gemini-4-hydrogen"]);

  // 8C: Runtime LS returning IDE 2.5.5 disabled placeholders must not fabricate 100% models
  const mockLs = {
    discoverAllIdeEndpoints: async () => [
      { pid: 4776, port: 4685, protocol: "https", csrfToken: "c", persistentMode: false, isExtensionHostLs: false, commandLine: "" }
    ],
    callJsonRpc: async (method) => {
      if (method === "GetUserStatus") {
        return {
          userStatus: {
            email: "trial@example.com",
            cascadeModelConfigData: {
              clientModelConfigs: [
                { label: "Claude Opus 5.5", disabled: true, modelOrAlias: { model: "MODEL_PLACEHOLDER_M538" }, quotaInfo: {} },
                { label: "Claude Sonnet 5.5", disabled: true, modelOrAlias: { model: "MODEL_PLACEHOLDER_M539" }, quotaInfo: {} }
              ]
            }
          }
        };
      }
      return { groups: [] };
    }
  };
  const runtime = await mod.fetchActiveRuntimeQuotaFromLs(mockLs, "trial@example.com");
  assert.ok(runtime !== null);
  assert.equal(runtime.models.length, 0);

  // 8D: mergeRuntimeModels preserves remote Gemini 4 entries when runtime LS returns empty or Claude-only
  const preservedFromEmpty = mod.mergeRuntimeModels(parsedPaid.models, []);
  assert.equal(preservedFromEmpty.length, 5);
  const mergedWithClaudeUpdate = mod.mergeRuntimeModels(parsedPaid.models, [
    { name: "claude-opus-5-5", label: "Claude Opus 5.5", percentage: 80, groupKey: "claude" }
  ]);
  assert.equal(mergedWithClaudeUpdate.length, 5);
  assert.equal(mergedWithClaudeUpdate.find((m) => m.name === "claude-opus-5-5").percentage, 80);
  assert.ok(mergedWithClaudeUpdate.some((m) => m.name === "gemini-4-neon"));

  // 8E: parseQuotaGroups extracts modelsHint from CloudCode group description
  const groupRes = mod.parseQuotaGroups([
    {
      displayName: "Gemini Models",
      description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen",
      buckets: [
        { bucketId: "gemini-5h", window: "5h", remainingFraction: 1, resetTime: "2026-12-05T11:15:09Z" },
        { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.23, resetTime: "2026-12-08T06:04:05Z" }
      ]
    },
    {
      displayName: "Claude and GPT models",
      description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
      buckets: [
        { bucketId: "3p-5h", window: "5h", remainingFraction: 1 },
        { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.5 }
      ]
    }
  ]);
  assert.equal(
    groupRes.groups.find((g) => g.key === "gemini")?.modelsHint,
    "Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen"
  );
  assert.equal(
    groupRes.groups.find((g) => g.key === "claude")?.modelsHint,
    "Claude Opus 5.5, Claude Sonnet 5.5"
  );

  // 8F: Legacy "argon" auto-switch setting falls back cleanly to "gemini" group
  const monitoredPct = mod.getMonitoredGroupPercent(
    { quotaGroups: groupRes.groups, models: parsedPaid.models },
    "argon"
  );
  assert.equal(monitoredPct, 100);
});

test("9. Antigravity IDE 2.9.0 account isolation, Hub process filtering & safe fallback switching", async () => {
  // 9A: Duplicate --app_data_dir flag parsing always takes the last flag value (Go flag override semantics)
  assert.equal(
    mod.extractLastCliFlagValue(
      '"C:\\Users\\dev\\.gemini\\bin\\agy.exe" --hub --hub-port=54321 --app_data_dir=antigravity --app_data_dir=antigravity-ide',
      "app_data_dir"
    ),
    "antigravity-ide"
  );
  assert.equal(
    mod.extractLastCliFlagValue(
      'agy.exe --hub --app_data_dir antigravity --app_data_dir "antigravity-ide"',
      "app_data_dir"
    ),
    "antigravity-ide"
  );

  // 9B: WMIC/PowerShell CSV filtering includes ONLY agy.exe --hub and excludes language_server.exe (Antigravity 2.0 Hub)
  const mixedCsv = [
    '"CommandLine","ProcessId","ParentProcessId"',
    '"""C:\\Users\\dev\\AppData\\Local\\Programs\\antigravity\\resources\\bin\\language_server_windows_x64.exe"" --subclient_type hub --app_data_dir antigravity",1001,900',
    '"""C:\\Users\\dev\\.gemini\\bin\\agy.exe"" --hub --hub-port=50001 --app_data_dir=antigravity",2001,1900',
    '"""C:\\Users\\dev\\.gemini\\bin\\agy.exe"" --hub --hub-port=50002 --app_data_dir=antigravity --app_data_dir=antigravity-ide",3001,2900',
    '"""C:\\Users\\dev\\.gemini\\bin\\agy.exe"" --version",4001,2900'
  ].join("\r\n");

  const parsedHubs = mod.parseAgyHubProcesses(mixedCsv);
  assert.equal(parsedHubs.length, 2);
  assert.deepEqual(
    parsedHubs.map((p) => ({ pid: p.pid, appDataDir: p.appDataDir, isIsolated: p.isIsolated })),
    [
      { pid: 2001, appDataDir: "antigravity", isIsolated: false },
      { pid: 3001, appDataDir: "antigravity-ide", isIsolated: true }
    ]
  );

  // 9C: mergeIsolationServerArgs preserves unrelated flags and cleanly removes only antigravity-ide on disable
  assert.deepEqual(
    mod.mergeIsolationServerArgs(["--verbose", "--app_data_dir=antigravity", "--log=debug"], true),
    ["--verbose", "--log=debug", "--app_data_dir=antigravity-ide"]
  );
  assert.deepEqual(
    mod.mergeIsolationServerArgs(["--verbose", "--app_data_dir", "antigravity"], true),
    ["--verbose", "--app_data_dir=antigravity-ide"]
  );
  assert.deepEqual(
    mod.mergeIsolationServerArgs(["--verbose", "--app_data_dir=antigravity-ide", "--log=debug"], false),
    ["--verbose", "--log=debug"]
  );
  assert.deepEqual(
    mod.mergeIsolationServerArgs(["--verbose", "--app_data_dir", "antigravity-ide"], false),
    ["--verbose"]
  );

  // 9D: StoredToken path (jetski-standalone-oauth-token), schema tags & cli.log latest section parsing
  const fakeHome = fs.mkdtempSync(path.join(testTmpRoot, "iso-home-"));
  const paths = mod.resolveOnlyToolsPaths(fakeHome);
  assert.equal(
    paths.ideAgyTokenFilePath.endsWith(path.join(".gemini", "jetski-standalone-oauth-token")),
    true
  );
  fs.mkdirSync(paths.ideAppDataDir, { recursive: true });

  const tokenPayload = mod.buildAgyStoredTokenJson({
    accessToken: "ya29.test-access",
    refreshToken: "1//test-refresh",
    expiryTimestamp: 1_900_000_000,
    email: "test-user@example.com",
    projectId: "proj-123"
  });
  assert.equal(tokenPayload.token.token_type, "Bearer");
  assert.equal(tokenPayload.auth_method, "consumer");
  assert.equal(tokenPayload.unified, undefined);
  assert.equal(tokenPayload.id_token_email, "test-user@example.com");
  assert.equal(tokenPayload.project_id, "proj-123");
  await mod.writeJsonAtomicUtf8(paths.ideAgyTokenFilePath, tokenPayload);
  const readBack = await mod.readIsolatedTokenFile(paths.ideAgyTokenFilePath);
  assert.equal(readBack?.accessToken, "ya29.test-access");
  assert.equal(readBack?.refreshToken, "1//test-refresh");
  assert.equal(readBack?.expiryTimestamp, 1_900_000_000);
  assert.equal(readBack?.authMethod, "consumer");
  assert.equal(readBack?.email, "test-user@example.com");
  assert.equal(readBack?.projectId, "proj-123");

  const cliLogPath = path.join(paths.ideAppDataDir, "cli.log");
  const sampleCliLog = [
    "Creating CLI server backend: port=50001",
    "OAuth: authenticated successfully as stale@example.com",
    "applyAuthResult: email=stale@example.com, authMethod=consumer",
    "Creating CLI server backend: port=50002",
    "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set",
    "OAuth: authenticated successfully as fresh@example.com",
    "applyAuthResult: email=fresh@example.com, authMethod=consumer"
  ].join("\n");
  fs.writeFileSync(cliLogPath, sampleCliLog, "utf8");
  const parsedCli = mod.parseCliLogAuthState(sampleCliLog);
  assert.equal(parsedCli.email, "fresh@example.com");
  assert.equal(parsedCli.authMethod, "consumer");
  assert.equal(parsedCli.fileTokenStorageActive, true);

  // 9E: enableIsolation -> bootstrapAgyIsolationEnvSync -> isolated hub-restart switches -> 3-attempt auto-recover cap reload fallback
  const prevProcessEnvVal = process.env[mod.AGY_FORCE_FILE_ENV];
  try {
    delete process.env[mod.AGY_FORCE_FILE_ENV];
    const store = new mod.AccountStore(paths);
    const acc1 = await store.upsertAccount({
      email: "first@example.com",
      accessToken: "ya29.first",
      refreshToken: "1//first",
      expiryTimestamp: Math.floor(Date.now() / 1000) + 3600,
      source: "oauth"
    });
    const acc2 = await store.upsertAccount({
      email: "second@example.com",
      accessToken: "ya29.expired",
      refreshToken: "1//second",
      expiryTimestamp: 100,
      source: "oauth"
    });

    let serverArgsState = ["--existing-flag"];
    let reloadCount = 0;
    let fakeNowMs = 1_796_450_000_000;
    let rpcShouldFail = false;
    let throwEsrchOnNextKill = true;
    let runningHubs = [
      { pid: 101, commandLine: "agy.exe --hub --app_data_dir=antigravity", appDataDir: "antigravity", isIsolated: false },
      { pid: 201, commandLine: "agy.exe --hub --app_data_dir=antigravity-ide", appDataDir: "antigravity-ide", isIsolated: true }
    ];
    const killedPids = [];

    const isoService = new mod.Agy290IsolationService(paths, store, {
      getConfigServerArgs: () => [...serverArgsState],
      updateConfigServerArgs: async (next) => {
        serverArgsState = [...next];
      },
      hasAgyExtension: () => true,
      executeReloadWindow: async () => {
        reloadCount += 1;
      },
      queryHubProcesses: async () => runningHubs.map((h) => ({ ...h })),
      triggerGetAuthStatus: async () => {
        if (rpcShouldFail) {
          throw new Error("rpc unavailable");
        }
        return { email: "second@example.com" };
      },
      killPid: async (pid) => {
        killedPids.push(pid);
        const targetProc = runningHubs.find((h) => h.pid === pid);
        runningHubs = runningHubs.filter((h) => h.pid !== pid);
        const nextPid = pid + 10;
        runningHubs.push({
          pid: nextPid,
          parentPid: targetProc?.parentPid,
          commandLine: "agy.exe --hub --app_data_dir=antigravity-ide",
          appDataDir: "antigravity-ide",
          isIsolated: true
        });
        fs.writeFileSync(
          cliLogPath,
          [
            "Creating CLI server backend: port=50009",
            "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set",
            "applyAuthResult: email=second@example.com, authMethod=consumer"
          ].join("\n"),
          "utf8"
        );
        if (throwEsrchOnNextKill) {
          throwEsrchOnNextKill = false;
          const esrchErr = new Error("kill ESRCH");
          esrchErr.code = "ESRCH";
          throw esrchErr;
        }
      },
      refreshToken: async (rt) => ({
        accessToken: `ya29.refreshed.${rt}`,
        refreshToken: rt,
        expiryTimestamp: Math.floor(fakeNowMs / 1000) + 3600
      }),
      now: () => fakeNowMs,
      sleep: async (ms) => {
        fakeNowMs += ms;
      },
      waitForProcessRecoveryTimeoutMs: 500,
      cliLogConfirmGraceMs: 100,
      currentProcessPid: 26204,
      env: process.env
    });

    // Enable isolation and verify bootstrap sync hook picks it up via process.env
    const toggleOn = await isoService.enableIsolation(acc1.account.id);
    assert.equal(toggleOn.enabled, true);
    assert.deepEqual(serverArgsState, ["--existing-flag", "--app_data_dir=antigravity-ide"]);
    assert.equal(process.env[mod.AGY_FORCE_FILE_ENV], "true");

    delete process.env[mod.AGY_FORCE_FILE_ENV];
    const bootstrapped = mod.bootstrapAgyIsolationEnvSync(paths, process.env);
    assert.deepEqual(bootstrapped, { enabled: true, applied: true });
    assert.equal(process.env[mod.AGY_FORCE_FILE_ENV], "true");

    // Simulate active isolated state for this window (parentPid 26204) while an unrelated shared hub (parentPid 99999) also exists
    runningHubs = [
      { pid: 201, parentPid: 26204, commandLine: "agy.exe --hub --app_data_dir=antigravity-ide", appDataDir: "antigravity-ide", isIsolated: true },
      { pid: 888, parentPid: 99999, commandLine: "agy.exe --hub --app_data_dir=antigravity", appDataDir: "antigravity", isIsolated: false }
    ];
    const multiWindowStatus = await isoService.getStatus();
    assert.equal(multiWindowStatus.mode, "isolated-active");

    // Native GetAuthStatus in-place sync switches without killing agy.exe --hub or incrementing restart count
    const inPlaceSw = await isoService.switchAccountIsolated(acc2.account.id);
    assert.equal(inPlaceSw.method, "in-place-sync");
    assert.equal(inPlaceSw.confirmed, true);
    assert.equal(inPlaceSw.killedPids.length, 0);
    assert.equal(killedPids.length, 0);
    assert.equal(reloadCount, 0);
    const inPlaceToken = await mod.readIsolatedTokenFile(paths.ideAgyTokenFilePath);
    assert.equal(inPlaceToken?.email, "second@example.com");
    assert.equal(inPlaceToken?.accessToken, "ya29.refreshed.1//second");

    // When GetAuthStatus RPC fails, switches 1..3 fall back to hub-restart (and ignore ESRCH) without touching unrelated PID 888
    rpcShouldFail = true;
    for (let step = 1; step <= 3; step += 1) {
      fakeNowMs += 10_000;
      const targetAcc = step % 2 === 1 ? acc2.account.id : acc1.account.id;
      const sw = await isoService.switchAccountIsolated(targetAcc);
      assert.equal(sw.method, "hub-restart");
      assert.equal(reloadCount, 0);
    }
    assert.deepEqual(killedPids, [201, 211, 221]);
    assert.equal(killedPids.includes(888), false);
    assert.equal(runningHubs.some((h) => h.pid === 888), true);
    const writtenToken = await mod.readIsolatedTokenFile(paths.ideAgyTokenFilePath);
    assert.equal(writtenToken?.accessToken, "ya29.refreshed.1//second");

    // 4th switch inside AUTO_RECOVER_WINDOW_MS (600s) triggers safe reload-fallback instead of exceeding auto-recover cap
    fakeNowMs += 5_000;
    const cappedSwitch = await isoService.switchAccountIsolated(acc1.account.id);
    assert.equal(cappedSwitch.method, "reload-fallback");
    assert.equal(cappedSwitch.reason, "auto_recover_cap_reached");
    assert.equal(reloadCount, 1);
    assert.equal(killedPids.length, 3);

    // 9F: When running agy.exe --hub is still shared (--app_data_dir=antigravity), refuse to kill it and fall back to reloadWindow
    runningHubs = [
      { pid: 999, parentPid: 26204, commandLine: "agy.exe --hub --app_data_dir=antigravity", appDataDir: "antigravity", isIsolated: false }
    ];
    const sharedFallback = await isoService.switchAccountIsolated(acc2.account.id);
    assert.equal(sharedFallback.method, "reload-fallback");
    assert.equal(sharedFallback.reason, "isolation_not_active_in_running_hub");
    assert.equal(reloadCount, 2);
    assert.equal(killedPids.includes(999), false);

    // Disable isolation cleans serverArgs, in-process env, and jetski-standalone-oauth-token cleanly
    assert.equal(fs.existsSync(paths.ideAgyTokenFilePath), true);
    const toggleOff = await isoService.disableIsolation();
    assert.equal(toggleOff.enabled, false);
    assert.deepEqual(serverArgsState, ["--existing-flag"]);
    assert.equal(process.env[mod.AGY_FORCE_FILE_ENV], undefined);
    assert.equal(fs.existsSync(paths.ideAgyTokenFilePath), false);
  } finally {
    if (prevProcessEnvVal === undefined) {
      delete process.env[mod.AGY_FORCE_FILE_ENV];
    } else {
      process.env[mod.AGY_FORCE_FILE_ENV] = prevProcessEnvVal;
    }
  }
});

test("10. Subscription tier normalization (PRO / PRO · Trial / ULTRA / FREE) & downgraded account overwrite", async () => {
  // 10A: normalizeAccountTier maps raw CloudCode/LS strings cleanly
  assert.equal(mod.normalizeAccountTier("Google AI Pro"), "PRO");
  assert.equal(mod.normalizeAccountTier("g1-pro-tier"), "PRO");
  assert.equal(mod.normalizeAccountTier("Google AI Pro · Trial"), "PRO · Trial");
  assert.equal(mod.normalizeAccountTier("PRO · 试用"), "PRO · Trial");
  assert.equal(mod.normalizeAccountTier("Google AI Ultra"), "ULTRA");
  assert.equal(mod.normalizeAccountTier("g1-ultra-tier"), "ULTRA");
  assert.equal(mod.normalizeAccountTier("Antigravity"), "FREE");
  assert.equal(mod.normalizeAccountTier("Antigravity Starter Quota"), "FREE");
  assert.equal(mod.normalizeAccountTier("free-tier"), "FREE");
  assert.equal(mod.normalizeAccountTier(undefined), undefined);

  // 10B: resolveSubscriptionTierFromAssist across all real CloudCode response shapes
  // Paid Pro user whose base currentTier says "Antigravity" (free-tier) and paidTier says Google AI Pro
  assert.equal(
    mod.resolveSubscriptionTierFromAssist({
      assistStatus: 200,
      currentTier: { id: "free-tier", name: "Antigravity" },
      paidTier: { id: "g1-pro-tier", name: "Google AI Pro" },
      hasClaudeAccess: true
    }),
    "PRO"
  );

  // Ultra subscriber
  assert.equal(
    mod.resolveSubscriptionTierFromAssist({
      assistStatus: 200,
      currentTier: { id: "free-tier", name: "Antigravity" },
      paidTier: { id: "g1-ultra-tier", name: "Google AI Ultra" },
      hasClaudeAccess: true
    }),
    "ULTRA"
  );

  // Google AI Pro · Trial (non-paid Pro, whether Hydrogen-only or with Claude access) -> ALWAYS "PRO · Trial" (NOT "FREE")
  assert.equal(
    mod.resolveSubscriptionTierFromAssist({
      assistStatus: 200,
      currentTier: { id: "free-tier", name: "Antigravity" },
      paidTier: { id: "g1-pro-tier", name: "Google AI Pro · Trial" },
      hasClaudeAccess: true
    }),
    "PRO · Trial"
  );
  assert.equal(
    mod.resolveSubscriptionTierFromAssist({
      assistStatus: 200,
      currentTier: { id: "free-tier", name: "Antigravity" },
      paidTier: { id: "g1-pro-tier", name: "Google AI Pro · Trial" },
      hasClaudeAccess: false
    }),
    "PRO · Trial"
  );
  assert.equal(
    mod.resolveSubscriptionTierFromAssist({
      assistStatus: 200,
      currentTier: { id: "free-tier", name: "Antigravity" },
      paidTier: { id: "g1-pro-tier", name: "Google AI Pro" },
      hasClaudeAccess: false
    }),
    "PRO · Trial"
  );

  // Free user with Starter Quota paidTier
  assert.equal(
    mod.resolveSubscriptionTierFromAssist({
      assistStatus: 200,
      currentTier: { id: "free-tier", name: "Antigravity" },
      paidTier: { id: "free-tier", name: "Antigravity Starter Quota" }
    }),
    "FREE"
  );

  // Downgraded / ineligible account (HTTP 200, currentTier=null, paidTier=null, ineligibleTiers=[1]) -> FREE (NOT undefined)
  const downgradedTier = mod.resolveSubscriptionTierFromAssist({
    assistStatus: 200,
    currentTier: null,
    paidTier: null,
    ineligibleTiers: [{ reasonCode: "INELIGIBLE" }]
  });
  assert.equal(downgradedTier, "FREE");

  // Transient error (HTTP 500) -> undefined so cached tier stays untouched
  const transientTier = mod.resolveSubscriptionTierFromAssist({
    assistStatus: 500,
    currentTier: null,
    paidTier: null
  });
  assert.equal(transientTier, undefined);

  // 10C: AccountStore.updateQuotaSnapshot overwrites stale PRO with FREE on downgrade, preserves PRO on transient error
  const fakeHome = fs.mkdtempSync(path.join(testTmpRoot, "tier-home-"));
  const paths = mod.resolveOnlyToolsPaths(fakeHome);
  const store = new mod.AccountStore(paths);
  const { account } = await store.upsertAccount({
    email: "downgraded@example.com",
    accessToken: "ya29.tier",
    refreshToken: "1//tier",
    expiryTimestamp: Math.floor(Date.now() / 1000) + 3600,
    tier: "PRO",
    source: "oauth"
  });
  assert.equal(store.getAccountById(account.id)?.tier, "PRO");

  store.updateQuotaSnapshot(account.id, {
    tier: transientTier,
    quotaGroups: []
  });
  assert.equal(store.getAccountById(account.id)?.tier, "PRO");

  store.updateQuotaSnapshot(account.id, {
    tier: downgradedTier,
    quotaGroups: []
  });
  assert.equal(store.getAccountById(account.id)?.tier, "FREE");
});

test("11. IDE 2.9.0 agy --hub discovery, session workspace scoping, custom labels, pin-safe drag reorder & auto-switch delegate", async () => {
  // 11A: parseIdeAgyHubCandidates discovers isolated agy.exe --hub + daemon hub_*.json and excludes 2.0 Hub & language_server
  const agyCands = mod.parseIdeAgyHubCandidates(
    [
      {
        pid: 41001,
        parentPid: 1000,
        commandLine:
          '"C:\\Users\\dev\\.gemini\\bin\\agy.exe" --hub --hub-port=0 --app_data_dir=antigravity --app_data_dir=antigravity-ide'
      },
      {
        pid: 41002,
        parentPid: 1000,
        commandLine:
          '"C:\\Users\\dev\\.gemini\\bin\\agy.exe" --hub --hub-port=51000 --app_data_dir=antigravity'
      },
      {
        pid: 41003,
        parentPid: 1000,
        commandLine:
          '"C:\\Program Files\\Antigravity\\resources\\app\\extensions\\antigravity\\bin\\language_server_windows_x64.exe" --enable_lsp --csrf_token ls-csrf --app_data_dir antigravity-ide'
      }
    ],
    [
      {
        pid: 41001,
        csrfToken: "hub-ide-csrf",
        httpPort: 54123,
        httpsPort: 54124,
        persistentMode: true,
        isExtensionHostLs: true,
        commandLine: ""
      }
    ]
  );
  assert.equal(agyCands.length, 1);
  assert.equal(agyCands[0].pid, 41001);
  assert.equal(agyCands[0].csrfToken, "hub-ide-csrf");
  assert.equal(agyCands[0].httpPort, 54123);
  assert.equal(agyCands[0].httpsPort, 54124);

  // 11B: isSessionInWorkspaces handles Windows backslashes, case-insensitivity, subfolders & basename fallback
  const ws = ["d:\\github\\aiTool\\Antigravity-Manager-main"];
  assert.equal(
    mod.isSessionInWorkspaces(
      { workspacePath: "D:/github/aitool/antigravity-manager-main", workspaceName: "Antigravity-Manager-main" },
      ws
    ),
    true
  );
  assert.equal(
    mod.isSessionInWorkspaces(
      { workspacePath: "d:/github/aiTool/Antigravity-Manager-main/onlytools", workspaceName: "onlytools" },
      ws
    ),
    true
  );
  assert.equal(
    mod.isSessionInWorkspaces({ workspacePath: "", workspaceName: "antigravity-manager-main" }, ws),
    true
  );
  assert.equal(
    mod.isSessionInWorkspaces(
      { workspacePath: "d:/github/aiTool/Antigravity-Manager-main2", workspaceName: "Antigravity-Manager-main2" },
      ws
    ),
    false
  );

  // 11C: AccountStore customLabel + read-only desktop custom_label import + pin-preserving drag reorder
  const fakeHome = fs.mkdtempSync(path.join(testTmpRoot, "order-label-home-"));
  const desktopAccDir = path.join(fakeHome, ".antigravity_tools", "accounts");
  fs.mkdirSync(desktopAccDir, { recursive: true });
  const desktopFile = path.join(desktopAccDir, "d1.json");
  const desktopContent = JSON.stringify({
    id: "d1",
    email: "a@example.com",
    custom_label: "主力号",
    token: { refresh_token: "1//a" }
  });
  fs.writeFileSync(desktopFile, desktopContent, "utf8");

  const paths = mod.resolveOnlyToolsPaths(fakeHome);
  const store = new mod.AccountStore(paths);
  const imp = await store.importFromDesktopReadOnly();
  assert.equal(imp.imported, 1);
  assert.equal(store.getAccountByEmail("a@example.com")?.customLabel, "主力号");
  assert.equal(fs.readFileSync(desktopFile, "utf8"), desktopContent);

  const b = (
    await store.upsertAccount({ email: "b@example.com", refreshToken: "1//b", source: "oauth" })
  ).account;
  const c = (
    await store.upsertAccount({ email: "c@example.com", refreshToken: "1//c", source: "oauth" })
  ).account;
  const d = (
    await store.upsertAccount({ email: "d@example.com", refreshToken: "1//d", source: "oauth" })
  ).account;
  const a = store.getAccountByEmail("a@example.com");

  store.setAccountLabel(b.id, "  超过二十四个字符的超级无敌长备注名称123456  ");
  assert.equal(store.getAccountById(b.id)?.customLabel?.length, 24);
  store.setAccountLabel(b.id, "   ");
  assert.equal(store.getAccountById(b.id)?.customLabel, undefined);

  // Pin-preserving reorder verification:
  // Canonical order is [A, B, C, D]; set current = C -> display [C, A, B, D]
  store.setCurrentAccountId(c.id);
  assert.deepEqual(store.getAccounts().map((x) => x.email), [
    "c@example.com",
    "a@example.com",
    "b@example.com",
    "d@example.com"
  ]);

  // Drag D before B -> canonical order becomes [A, D, B, C]; display [C, A, D, B]
  store.moveAccountInOrder(d.id, b.id, "before");
  assert.deepEqual(store.getAccounts().map((x) => x.email), [
    "c@example.com",
    "a@example.com",
    "d@example.com",
    "b@example.com"
  ]);

  // Switch active to A -> C MUST return to its original slot at index 3: [A, D, B, C]
  store.setCurrentAccountId(a.id);
  assert.deepEqual(store.getAccounts().map((x) => x.email), [
    "a@example.com",
    "d@example.com",
    "b@example.com",
    "c@example.com"
  ]);

  // Drag C onto pinned A ("after") -> canonical order becomes [C, A, D, B]; display [A, C, D, B]
  store.moveAccountInOrder(c.id, a.id, "after");
  assert.deepEqual(store.getAccounts().map((x) => x.email), [
    "a@example.com",
    "c@example.com",
    "d@example.com",
    "b@example.com"
  ]);

  // Switch active to D -> A MUST return to its slot after C ([D, C, A, B]), and survive reload()
  store.setCurrentAccountId(d.id);
  store.reload();
  assert.deepEqual(store.getAccounts().map((x) => x.email), [
    "d@example.com",
    "c@example.com",
    "a@example.com",
    "b@example.com"
  ]);

  // Disabled account drops automatically after all enabled accounts, and restores its slot on re-enable
  store.setAccountDisabled(c.id, true);
  assert.deepEqual(store.getAccounts().map((x) => x.email), [
    "d@example.com",
    "a@example.com",
    "b@example.com",
    "c@example.com"
  ]);
  store.setAccountDisabled(c.id, false);
  assert.deepEqual(store.getAccounts().map((x) => x.email), [
    "d@example.com",
    "c@example.com",
    "a@example.com",
    "b@example.com"
  ]);

  // 11D: HotSwitchService.maybeAutoSwitchOnLowQuota invokes performSwitch delegate cleanly
  store.updateQuotaSnapshot(d.id, {
    quotaGroups: [{ key: "claude", displayName: "Claude", fiveHourPercent: 0, buckets: [] }]
  });
  store.updateQuotaSnapshot(c.id, {
    quotaGroups: [{ key: "claude", displayName: "Claude", fiveHourPercent: 100, buckets: [] }]
  });
  const delegatedCalls = [];
  const autoService = new mod.HotSwitchService({
    accountStore: store,
    ussBridge: { isAvailable: () => false },
    lsClient: {},
    output: createSilentOutput()
  });
  const autoRes = await autoService.maybeAutoSwitchOnLowQuota({
    enabled: true,
    thresholdPercent: 5,
    group: "claude",
    isZh: true,
    performSwitch: async (accountId) => {
      delegatedCalls.push(accountId);
      store.setCurrentAccountId(accountId);
      return { switched: true, email: store.getAccountById(accountId)?.email };
    }
  });
  assert.equal(autoRes?.switched, true);
  assert.deepEqual(delegatedCalls, [c.id]);
  assert.equal(store.getCurrentAccountId(), c.id);
});

test("12. Multi-dimensional monitor telemetry: context apportionment, skills split, Orchestrator lanes, peak TPS & subagents", () => {
  // 12A: apportionCounts preserves exact targetTotal via largest remainder
  const apportioned = mod.apportionCounts([1, 1, 1], 100);
  assert.deepEqual(apportioned, [34, 33, 33]);
  assert.equal(apportioned.reduce((a, b) => a + b, 0), 100);

  // 12B: buildContextWindowSnapshot splits skills out of System Prompt, uses providerInputTokens, and appends free space
  const genPlanner = {
    index: 0,
    executionId: "ex-1",
    requestId: "r-1",
    stepIndices: [1, 2],
    stepIndex: 1,
    timestampMs: 1_700_000_000_000,
    modelName: "Gemini 4 Carbon (High)",
    modelEnum: 1427,
    executionModelEnum: 1525,
    role: "planner",
    inputTokens: 1_500,
    cacheReadTokens: 198_500,
    outputTokens: 600,
    thinkingTokens: 200,
    responseTokens: 400,
    cacheHitPercent: 99.3,
    ttftMs: 1200,
    streamingMs: 4000,
    durationMs: 5200,
    tps: 150,
    wholeTps: 115.4,
    tpsMode: "stream",
    retries: 0,
    retryErrors: [],
    error: "",
    status: "success",
    context: {
      usedTokens: 190_000,
      maxTokens: 512_000,
      categories: [
        { label: "Chat Messages", tokens: 170_000 },
        {
          label: "System Prompt",
          tokens: 15_000,
          children: [
            { label: "rules", tokens: 5_000 },
            { label: "skills", tokens: 4_000 }
          ]
        },
        { label: "Tools", tokens: 5_000 }
      ]
    }
  };
  const genExec = {
    ...genPlanner,
    index: 1,
    requestId: "r-2",
    stepIndices: [3, 4],
    stepIndex: 3,
    modelName: "Gemini 4 Hydrogen (High)",
    modelEnum: 1525,
    role: "execution",
    inputTokens: 2_000,
    cacheReadTokens: 272_000,
    outputTokens: 520,
    streamingMs: 3500,
    tps: 148.6,
    context: {
      usedTokens: 260_000,
      maxTokens: 512_000,
      categories: [
        { label: "Chat Messages", tokens: 240_000 },
        {
          label: "System Prompt",
          tokens: 12_000,
          children: [
            { label: "system_prompt", tokens: 8_000 },
            { label: "skills", tokens: 4_000 }
          ]
        },
        { label: "Tools", tokens: 8_000 }
      ]
    }
  };

  const cw = mod.buildContextWindowSnapshot({
    latestGen: genExec,
    generations: [genPlanner, genExec]
  });
  assert.ok(cw !== null);
  assert.equal(cw.usedTokens, 274_000);
  assert.equal(cw.maxTokens, 512_000);
  assert.equal(cw.usagePercent, 53.5);
  assert.equal(cw.inputTokens, 2_000);
  assert.equal(cw.cacheReadTokens, 272_000);

  const skillsCat = cw.categories.find((c) => c.key === "skills");
  assert.ok(skillsCat && skillsCat.tokens > 0);
  const freeCat = cw.categories.find((c) => c.key === "free");
  assert.ok(freeCat && freeCat.tokens === 512_000 - 274_000);
  const activeSum = cw.categories
    .filter((c) => c.tone !== "free")
    .reduce((sum, c) => sum + c.tokens, 0);
  assert.equal(activeSum, 274_000);

  // 12C: buildModelContextLanes separates Orchestrator planner vs execution lanes + marks current lane
  const lanesRes = mod.buildModelContextLanes([genPlanner, genExec], 2, cw);
  assert.equal(lanesRes.hasOrchestrator, true);
  assert.equal(lanesRes.compactions, 2);
  assert.equal(lanesRes.models.length, 2);
  assert.equal(lanesRes.models[0].role, "planner");
  assert.equal(lanesRes.models[0].shortName, "Carbon");
  assert.equal(lanesRes.models[0].isCurrent, false);
  assert.equal(lanesRes.models[1].role, "execution");
  assert.equal(lanesRes.models[1].shortName, "Hydrogen");
  assert.equal(lanesRes.models[1].isCurrent, true);

  // 12D: computeRobustPeakTps prefers sustained stream & summarizeTtft computes quantiles
  const burstOutlier = { ...genExec, outputTokens: 20, streamingMs: 120, tps: 950.0, tpsMode: "stream" };
  assert.equal(mod.computeRobustPeakTps([genPlanner, genExec, burstOutlier]), 150);
  const ttft = mod.summarizeTtft([800, 1200, 1500, 2200, 4500]);
  assert.equal(ttft.lastMs, 4500);
  assert.equal(ttft.p50Ms, 1500);
  assert.equal(ttft.p90Ms, 2200);
  assert.equal(ttft.avgMs, 2040);

  // 12E: Real local conversation DB parses multi-dimensional metrics cleanly when present
  const realPaths = mod.resolveOnlyToolsPaths();
  const realFiles = mod.listConversationDbFiles(realPaths, true);
  if (realFiles.length > 0) {
    const rich = mod.readConversationMetrics(
      realFiles[0].dbPath,
      realFiles[0].conversationId,
      realFiles[0].source,
      undefined,
      { includeSubagents: true }
    );
    assert.ok(rich !== null);
    assert.equal(typeof rich.turnCount, "number");
    assert.equal(typeof rich.toolCount, "number");
    assert.equal(typeof rich.totalTokens, "number");
    assert.ok(Array.isArray(rich.modelContexts));
    assert.ok(Array.isArray(rich.speedSeries));
    assert.ok(Array.isArray(rich.subagents));
  }
});

test("13. Electron CDP composer bridge isolation, target filtering, payload builder & Trusted Types safety", () => {
  // 13A: parseDevToolsActivePort handles valid and malformed inputs
  assert.deepEqual(
    mod.parseDevToolsActivePort("\uFEFF54321\r\n/devtools/browser/abc-123\r\n"),
    { port: 54321, wsPath: "/devtools/browser/abc-123" }
  );
  assert.equal(mod.parseDevToolsActivePort("0\n/devtools/browser/abc"), null);
  assert.equal(mod.parseDevToolsActivePort("70000\n/devtools/browser/abc"), null);
  assert.equal(mod.parseDevToolsActivePort("not-a-port\n/devtools/browser/abc"), null);

  // 13B: resolveIdeUserDataDir resolves IDE dir and strictly rejects Antigravity 2.0 Hub dir
  const ideStorage = path.join("C:", "Users", "Test", "AppData", "Roaming", "Antigravity IDE", "User", "globalStorage", "onlytools.onlytools");
  const hubStorage = path.join("C:", "Users", "Test", "AppData", "Roaming", "Antigravity", "User", "globalStorage", "some.ext");
  assert.equal(
    path.basename(mod.resolveIdeUserDataDir(ideStorage, "win32", {})).toLowerCase(),
    "antigravity ide"
  );
  assert.equal(mod.resolveIdeUserDataDir(hubStorage, "win32", {}), "");
  assert.equal(
    path.basename(mod.resolveIdeUserDataDir(undefined, "win32", { APPDATA: "C:\\Users\\Test\\AppData\\Roaming" })).toLowerCase(),
    "antigravity ide"
  );

  // 13C: isIdeWorkbenchCdpInstance distinguishes IDE Electron workbench from Antigravity 2.0 Hub / Browser
  assert.equal(
    mod.isIdeWorkbenchCdpInstance([
      { id: "1", type: "page", url: "vscode-file://vscode-app/d:/software/Antigravity/resources/app/out/vs/code/electron-sandbox/workbench/workbench.html" },
      { id: "2", type: "iframe", url: "http://127.0.0.1:41234/" }
    ]),
    true
  );
  assert.equal(
    mod.isIdeWorkbenchCdpInstance([
      { id: "1", type: "page", url: "http://127.0.0.1:59000/" }
    ]),
    false
  );

  // 13D: isIdeJetskiCdpTarget accepts loopback Jetski iframe matching IDE hub port & rejects non-Jetski targets
  const validIframe = {
    id: "t-1",
    type: "iframe",
    url: "http://127.0.0.1:41234/?token=abc",
    webSocketDebuggerUrl: "ws://127.0.0.1:54321/devtools/page/t-1"
  };
  assert.equal(mod.isIdeJetskiCdpTarget(validIframe, [41234]), true);
  assert.equal(mod.isIdeJetskiCdpTarget(validIframe, [49999]), false);
  assert.equal(mod.isIdeJetskiCdpTarget(validIframe, []), true);
  assert.equal(
    mod.isIdeJetskiCdpTarget({
      id: "t-2",
      type: "iframe",
      url: "vscode-webview://123/index.html",
      webSocketDebuggerUrl: "ws://127.0.0.1:54321/devtools/page/t-2"
    }),
    false
  );
  assert.equal(
    mod.isIdeJetskiCdpTarget({
      id: "t-3",
      type: "page",
      url: "devtools://devtools/bundled/inspector.html",
      webSocketDebuggerUrl: "ws://127.0.0.1:54321/devtools/page/t-3"
    }),
    false
  );
  assert.equal(
    mod.isIdeJetskiCdpTarget({
      id: "t-4",
      type: "iframe",
      url: "https://example.com/",
      webSocketDebuggerUrl: "ws://127.0.0.1:54321/devtools/page/t-4"
    }),
    false
  );

  // 13E: discoverIdeHubPorts reads daemon/hub_*.json cleanly
  const fakeIdeData = fs.mkdtempSync(path.join(testTmpRoot, "hub-ports-"));
  fs.mkdirSync(path.join(fakeIdeData, "daemon"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeIdeData, "daemon", "hub_999.json"),
    JSON.stringify({ httpPort: 41234, httpsPort: 41235 }),
    "utf8"
  );
  assert.deepEqual(mod.discoverIdeHubPorts(fakeIdeData), [41234, 41235]);

  // 13F: buildComposerOverlayPayload summarizes accounts & omits raw generations array
  const payload = mod.buildComposerOverlayPayload({
    locale: "zh-CN",
    currency: "USD",
    fxRates: { USD: 1, CNY: 7.2 },
    activeConversation: {
      conversationId: "conv-1",
      source: "ide",
      dbPath: "/tmp/conv.pb",
      title: "Test",
      modelName: "Gemini 4 Hydrogen",
      workspaceName: "ws",
      workspacePath: "/tmp/ws",
      updatedAtMs: 1000,
      turnCount: 3,
      stepCount: 12,
      toolCount: 4,
      errorCount: 0,
      retryCount: 0,
      compactionCount: 1,
      latestContext: { usedTokens: 100_000, maxTokens: 512_000, usagePercent: 19.5, categories: [] },
      latestCacheHitPercent: 92.1,
      avgCacheHitPercent: 88.4,
      latestTps: 180,
      avgTps: 155,
      peakTps: 210,
      latestTtftMs: 1200,
      avgTtftMs: 1400,
      modelTimeMs: 10_000,
      toolTimeMs: 2_000,
      totalTokens: 500_000,
      totalInputTokens: 20_000,
      totalCacheReadTokens: 450_000,
      totalOutputTokens: 30_000,
      totalThinkingTokens: 5_000,
      estimatedCostUsd: 1.25,
      estimatedCacheSavingsUsd: 0.9,
      cacheDropCount: 0,
      hasOrchestrator: false,
      modelContexts: [],
      speedSeries: [],
      modelBreakdown: [],
      subagents: [],
      generations: [{ index: 0 }, { index: 1 }]
    },
    accounts: [
      {
        id: "a1",
        email: "active@example.com",
        tier: "PRO",
        isCurrent: true,
        isDisabled: false,
        source: "oauth",
        createdAt: 1,
        updatedAt: 1,
        quotaGroups: [
          { key: "gemini", displayName: "Gemini", fiveHourPercent: 85, buckets: [] },
          { key: "claude", displayName: "Claude", fiveHourPercent: 60, buckets: [] }
        ],
        models: []
      },
      {
        id: "a2",
        email: "trial@example.com",
        tier: "PRO · 试用",
        isCurrent: false,
        isDisabled: false,
        source: "oauth",
        createdAt: 1,
        updatedAt: 1,
        quotaGroups: [{ key: "gemini", displayName: "Gemini", fiveHourPercent: 100, buckets: [] }],
        models: []
      },
      {
        id: "a3",
        email: "disabled@example.com",
        tier: "FREE",
        isCurrent: false,
        isDisabled: true,
        source: "oauth",
        createdAt: 1,
        updatedAt: 1,
        quotaGroups: [],
        models: []
      }
    ],
    switchingAccountId: null
  });
  assert.equal(payload.conversation?.requestCount, 2);
  assert.equal("generations" in (payload.conversation || {}), false);
  assert.equal(payload.currentAccount?.email, "active@example.com");
  assert.equal(payload.currentAccount?.g5h, 85);
  assert.equal(payload.currentAccount?.c5h, 60);
  assert.equal(payload.switchableAccounts.length, 2);
  assert.equal(payload.switchableAccounts[1].isProTrial, true);

  // 13G: Static audit on compiled media/composer-inject.js (Trusted Types & zero innerHTML/outerHTML)
  const injectBundle = path.join(PROJECT_ROOT, "media", "composer-inject.js");
  assert.equal(fs.existsSync(injectBundle), true);
  const injectCode = fs.readFileSync(injectBundle, "utf8");
  assert.ok(injectCode.length > 1000);
  assert.equal(/\.(innerHTML|outerHTML)\s*=/.test(injectCode), false);
});

test("14. Context breakdown preserved when ctx.4 maxTokens is omitted (e.g. older IDE 3.6 Flash records)", () => {
  const varint = (num) => {
    const out = [];
    let n = BigInt(num);
    while (n >= 0x80n) {
      out.push(Number((n & 0x7fn) | 0x80n));
      n >>= 7n;
    }
    out.push(Number(n));
    return Buffer.from(out);
  };
  const fieldVarint = (id, val) => Buffer.concat([varint((id << 3) | 0), varint(val)]);
  const fieldBytes = (id, buf) => Buffer.concat([varint((id << 3) | 2), varint(buf.length), buf]);
  const fieldStr = (id, str) => fieldBytes(id, Buffer.from(str, "utf8"));

  const mkGroup = (label, tokens) =>
    fieldBytes(1, Buffer.concat([fieldStr(1, label), fieldVarint(4, tokens)]));

  const breakdown = Buffer.concat([
    mkGroup("Chat Messages", 58926),
    mkGroup("System Prompt", 16916),
    mkGroup("Tools", 14892)
  ]);
  // Note: ctx omits field 4 (maxCtx = 0) intentionally
  const ctx = Buffer.concat([fieldVarint(1, 90734), fieldBytes(3, breakdown)]);
  const start = fieldBytes(10, ctx);
  const usage = Buffer.concat([
    fieldVarint(2, 3034),
    fieldVarint(3, 100),
    fieldVarint(5, 86586)
  ]);
  const chat = Buffer.concat([
    fieldVarint(3, 1264),
    fieldBytes(4, usage),
    fieldBytes(9, start)
  ]);
  const genBytes = fieldBytes(1, chat);

  const decoded = mod.decodeGenerationRow(0, genBytes);
  assert.equal(decoded.modelName, "Gemini 3.6 Flash (High)");
  assert.ok(decoded.context !== null);
  assert.equal(decoded.context.maxTokens, 0);
  assert.equal(decoded.context.usedTokens, 90734);
  assert.equal(decoded.context.categories.length, 3);

  const fullGen = {
    ...decoded,
    timestampMs: null,
    durationMs: null,
    tps: null,
    wholeTps: null,
    tpsMode: "none",
    stepIndex: 1,
    cacheHitPercent: 96.6
  };
  const cw = mod.buildContextWindowSnapshot({ latestGen: fullGen, generations: [fullGen] });
  assert.ok(cw !== null);
  assert.equal(cw.usedTokens, 89620);
  assert.equal(cw.maxTokens, null);
  assert.equal(cw.usagePercent, null);
  assert.equal(cw.categories.length, 3);
  assert.deepEqual(
    cw.categories.map((c) => c.label),
    ["Chat Messages", "System Prompt", "Tools"]
  );
  assert.equal(
    cw.categories.reduce((sum, c) => sum + c.tokens, 0),
    89620
  );
});

test("15. IDE 2.9.0 hot-switch waits for Hub GetUserStatus settle, emits progress stages & passes switchProgress", async () => {
  // 15A: parseHubUserStatusSync extracts email, tierName and enabled model count
  const parsedUs = mod.parseHubUserStatusSync({
    userStatus: {
      email: "paid@example.com",
      userTier: { id: "g1-pro-tier", name: "Google AI Pro" },
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: "Gemini 4 Neon (High)" },
          { label: "Claude Opus 5.5 (High)" },
          { label: "Disabled Model", disabled: true }
        ]
      }
    }
  });
  assert.deepEqual(parsedUs, {
    email: "paid@example.com",
    tierName: "Google AI Pro",
    modelCount: 2
  });

  // 15B: switchAccountIsolated polls queryHubUserStatus until new account & models settle and emits stage callbacks
  const fakeHome = fs.mkdtempSync(path.join(testTmpRoot, "iso-us-settle-"));
  const paths = mod.resolveOnlyToolsPaths(fakeHome);
  fs.mkdirSync(paths.ideAppDataDir, { recursive: true });
  const store = new mod.AccountStore(paths);
  const acc = await store.upsertAccount({
    email: "newpro@example.com",
    accessToken: "ya29.newpro",
    refreshToken: "1//newpro",
    expiryTimestamp: Math.floor(Date.now() / 1000) + 3600,
    source: "oauth"
  });

  let pollCount = 0;
  const stages = [];
  const iso = new mod.Agy290IsolationService(paths, store, {
    getConfigServerArgs: () => ["--app_data_dir=antigravity-ide"],
    updateConfigServerArgs: async () => undefined,
    hasAgyExtension: () => true,
    queryHubProcesses: async () => [
      { pid: 9001, parentPid: 1, commandLine: "", appDataDir: "antigravity-ide", isIsolated: true }
    ],
    currentProcessPid: 1,
    env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" },
    triggerGetAuthStatus: async () => ({ authResult: { hasValidAuth: true }, email: "newpro@example.com" }),
    queryHubUserStatus: async () => {
      pollCount += 1;
      if (pollCount === 1) {
        return { userStatus: { email: "oldtrial@example.com", userTier: { name: "Google AI Pro · Trial" }, cascadeModelConfigData: { clientModelConfigs: [{ label: "Gemini 4 Hydrogen" }] } } };
      }
      if (pollCount === 2) {
        throw new Error("context canceled");
      }
      return {
        userStatus: {
          email: "newpro@example.com",
          userTier: { name: "Google AI Pro" },
          cascadeModelConfigData: {
            clientModelConfigs: Array.from({ length: 20 }, (_, i) => ({ label: `Model ${i}` }))
          }
        }
      };
    },
    userStatusConfirmTimeoutMs: 2_000,
    sleep: async () => undefined
  });
  await iso.setConfigEnabled(true);

  const switchRes = await iso.switchAccountIsolated(acc.account.id, {
    onProgress: (stage) => stages.push(stage)
  });
  assert.equal(switchRes.method, "in-place-sync");
  assert.equal(switchRes.userStatusSynced, true);
  assert.equal(switchRes.modelCount, 20);
  assert.equal(switchRes.tierName, "Google AI Pro");
  assert.equal(pollCount, 3);
  assert.deepEqual(stages, ["writing-token", "syncing-auth", "syncing-models"]);

  // 15C: buildComposerOverlayPayload includes live switchProgress cleanly
  const overlayPayload = mod.buildComposerOverlayPayload({
    locale: "zh-CN",
    currency: "USD",
    fxRates: { USD: 1 },
    activeConversation: null,
    accounts: [],
    switchProgress: {
      phase: "running",
      targetEmail: "newpro@example.com",
      stepLabel: "正在同步账号等级与模型列表…",
      percent: 68,
      updatedAt: 1000
    }
  });
  assert.equal(overlayPayload.switchProgress?.percent, 68);
  assert.equal(overlayPayload.switchProgress?.phase, "running");
});

test("16. Session Fork -1 payload, prompt sanitization, formatted Markdown export & safe IDE-only delete", async () => {
  const fakeHome = fs.mkdtempSync(path.join(testTmpRoot, "session-ops-"));
  const paths = mod.resolveOnlyToolsPaths(fakeHome);
  fs.mkdirSync(paths.ideConversationsDir, { recursive: true });
  fs.mkdirSync(paths.hubConversationsDir, { recursive: true });

  const ideId = "11111111-1111-4111-8111-111111111111";
  const hubId = "22222222-2222-4222-8222-222222222222";
  fs.writeFileSync(path.join(paths.ideConversationsDir, `${ideId}.db`), "stub", "utf8");
  fs.writeFileSync(path.join(paths.hubConversationsDir, `${hubId}.db`), "stub", "utf8");

  const rpcCalls = [];
  let forkErrorToThrow = null;
  const mockLsClient = {
    callJsonRpc: async (method, body) => {
      rpcCalls.push({ method, body });
      if (method === "ForkConversation") {
        if (forkErrorToThrow) throw forkErrorToThrow;
        return { newCascadeId: "33333333-3333-4333-8333-333333333333" };
      }
      if (method === "DeleteCascadeTrajectory") {
        return {};
      }
      return {};
    }
  };
  const mockUss = { openCascadePanel: async () => undefined };
  const mockOut = { appendLine: () => undefined };
  const sessSvc = new mod.SessionService(paths, mockLsClient, mockUss, mockOut);

  // 16A: forkConversation always sends forkAtStepIndex: -1 (not omitted to Proto3 0)
  const forkRes = await sessSvc.forkConversation(ideId, -1);
  assert.equal(forkRes.newCascadeId, "33333333-3333-4333-8333-333333333333");
  const forkCall = rpcCalls.find((c) => c.method === "ForkConversation");
  assert.ok(forkCall);
  assert.equal(forkCall.body.sourceCascadeId, ideId);
  assert.equal(forkCall.body.forkAtStepIndex, -1);
  assert.equal(forkCall.body.targetForkWorkspace, 1);

  forkErrorToThrow = new Error('HTTP 500: {"message":"cannot fork conversation at step 0: that step is a user message"}');
  await assert.rejects(() => sessSvc.forkConversation(ideId, -1), /fork_at_user_message/);

  forkErrorToThrow = new Error('HTTP 500: {"message":"a fork must be taken at a turn boundary, but step 5 has non-terminal status RUNNING"}');
  await assert.rejects(() => sessSvc.forkConversation(ideId, -1), /fork_non_terminal_turn/);

  // 16B: sanitizeUserPromptText strips internal wrappers & hides internal system wakeups
  assert.equal(
    mod.sanitizeUserPromptText("<CONTEXT_SUMMARY>\ntruncated\n</CONTEXT_SUMMARY>\n<USER_REQUEST>\n  你好，请帮我导出格式化对话\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n2026\n</ADDITIONAL_METADATA>"),
    "你好，请帮我导出格式化对话"
  );
  assert.equal(
    mod.sanitizeUserPromptText("<SYSTEM_MESSAGE>\n[plan review] internal\n</SYSTEM_MESSAGE>"),
    ""
  );

  // 16C: buildTurnsFromSteps + formatConversationMarkdown render clean turns, shifted headings & collapsed tools
  const turns = mod.buildTurnsFromSteps([
    { userInput: { userResponse: "<USER_REQUEST>第一轮提问</USER_REQUEST>" } },
    {
      plannerResponse: {
        thinking: "先分析结构",
        response: "# 方案设计\n\n这是第一段回复。\n\n```md\n# Code Heading Stay Intact\n```",
        toolCalls: [{ name: "read_file", argumentsJson: '{"Path":"src/index.ts"}' }]
      }
    },
    { viewFile: { absolutePath: "src/index.ts" } },
    { userInput: { userResponse: "第二轮追问" } },
    { plannerResponse: { response: "第二轮简洁回答。" } },
    { userInput: { userResponse: "第三轮确认" } },
    { plannerResponse: { response: "第三轮已完成。" } }
  ]);
  assert.equal(turns.length, 3);
  assert.equal(turns[0].turnIndex, 1);
  assert.equal(turns[0].userText, "第一轮提问");
  assert.equal(turns[0].toolEvents.length, 2);

  const md = mod.formatConversationMarkdown(
    {
      conversationId: ideId,
      source: "ide",
      title: "格式化导出验证",
      workspaceName: "demo",
      workspacePath: "d:/demo",
      modelName: "Gemini 4 Neon (High)",
      updatedAtMs: Date.now(),
      stepCount: 7,
      turnCount: 3,
      requestCount: 3,
      totalInputTokens: 12000,
      totalCacheReadTokens: 10000,
      totalOutputTokens: 800,
      avgCacheHitPercent: 83.3,
      estimatedCostUsd: 0.42,
      canFork: true,
      canDelete: true,
      transcriptSource: "ls",
      turns
    },
    { isZh: true, exportedAt: new Date(2026, 11, 5, 20, 50, 0) }
  );
  assert.ok(md.includes("# 格式化导出验证"));
  assert.ok(md.includes("## 目录"));
  assert.ok(md.includes("## 第 1 轮"));
  assert.ok(md.includes("> 第一轮提问"));
  assert.ok(md.includes("#### 方案设计"));
  assert.ok(md.includes("# Code Heading Stay Intact"));
  assert.ok(md.includes("<details>"));

  // 16D: deleteConversation allows IDE session via DeleteCascadeTrajectory and blocks 2.0 hub session
  await assert.rejects(() => sessSvc.deleteConversation(hubId), /protected_hub_session/);
  await sessSvc.deleteConversation(ideId);
  const delCall = rpcCalls.find((c) => c.method === "DeleteCascadeTrajectory");
  assert.ok(delCall);
  assert.equal(delCall.body.cascadeId, ideId);

  // 16E: cleanSearchSnippetText decodes UTF-8 percent-encoded paths and strips replacement/XML noise
  const cleanedSnippet = mod.cleanSearchSnippetText(
    "<USER_REQUEST>path=%E6%93%8D%E4%BD%9C%E5%A4%87%E5%BF%98/demo-app/DemoApp_2.6.0_Android%E7%AB%AF.md \uFFFD\uFFFD 测试</USER_REQUEST>"
  );
  assert.ok(cleanedSnippet.includes("操作备忘/demo-app/DemoApp_2.6.0_Android端.md"));
  assert.equal(cleanedSnippet.includes("\uFFFD"), false);
  assert.equal(cleanedSnippet.includes("USER_REQUEST"), false);
});

test("17. Rich Usage Dashboard analytics, CSP/DOM safety & account confirmation/fast-toggle guards", async () => {
  const { DatabaseSync } = req("node:sqlite");
  const fakeHome = fs.mkdtempSync(path.join(testTmpRoot, "dash-rich-"));
  const paths = mod.resolveOnlyToolsPaths(fakeHome);
  fs.mkdirSync(paths.ideConversationsDir, { recursive: true });

  const convId = "44444444-4444-4444-8444-444444444444";
  const dbPath = path.join(paths.ideConversationsDir, `${convId}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
  `);

  const wsProto = mod.encodeProtoBytesField(
    1,
    mod.encodeProtoStringField(1, "file:///d:/work/demo-proj")
  );
  db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)").run("main", wsProto);

  const nowSec = Math.floor(Date.now() / 1000);
  const makeTs = (sec) =>
    Buffer.concat([
      mod.encodeProtoVarintField(1, sec),
      mod.encodeProtoVarintField(2, 0)
    ]);
  const makeStepMeta = (startSec, viewSec, endSec) =>
    Buffer.concat([
      mod.encodeProtoBytesField(1, makeTs(startSec)),
      mod.encodeProtoBytesField(6, makeTs(viewSec)),
      mod.encodeProtoBytesField(7, makeTs(endSec)),
      mod.encodeProtoBytesField(8, makeTs(endSec))
    ]);

  const insertStep = db.prepare(
    "INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)"
  );
  insertStep.run(0, 14, 3, Buffer.from("user msg"), makeStepMeta(nowSec - 1800, nowSec - 1798, nowSec - 1796));
  insertStep.run(1, 15, 3, Buffer.from("resp 1"), makeStepMeta(nowSec - 1200, nowSec - 1196, nowSec - 1192));
  insertStep.run(2, 17, 4, Buffer.from("err resp"), makeStepMeta(nowSec - 300, nowSec - 298, nowSec - 296));

  const makeGen = ({ stepIdx, modelEnum, inTok, cacheTok, outTok, retries, errText }) => {
    const usage = Buffer.concat([
      mod.encodeProtoVarintField(2, inTok),
      mod.encodeProtoVarintField(3, outTok),
      mod.encodeProtoVarintField(5, cacheTok)
    ]);
    const chat = Buffer.concat([
      mod.encodeProtoVarintField(3, modelEnum),
      mod.encodeProtoBytesField(4, usage),
      ...(retries > 0 ? [mod.encodeProtoVarintField(14, retries)] : [])
    ]);
    return Buffer.concat([
      mod.encodeProtoBytesField(1, chat),
      mod.encodeProtoVarintField(2, stepIdx),
      ...(errText ? [mod.encodeProtoStringField(5, errText)] : [])
    ]);
  };

  const insertGen = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
  insertGen.run(0, makeGen({ stepIdx: 0, modelEnum: 1525, inTok: 10000, cacheTok: 90000, outTok: 1200, retries: 0, errText: "" }));
  insertGen.run(1, makeGen({ stepIdx: 1, modelEnum: 1532, inTok: 5000, cacheTok: 45000, outTok: 600, retries: 1, errText: "" }));
  insertGen.run(2, makeGen({ stepIdx: 2, modelEnum: 1532, inTok: 2000, cacheTok: 0, outTok: 0, retries: 1, errText: "upstream 429 rate limited" }));
  db.close();

  const dash = new mod.DashboardService(paths);
  const cycleStartMs = Date.now() - 3600_000;
  const cycleResetAtMs = cycleStartMs + 7 * 86400_000;
  const summary = dash.buildSummary({
    range: "cycle",
    includeHub: false,
    currency: "USD",
    cycleStartMs,
    cycleResetAtMs,
    accounts: []
  });

  assert.equal(summary.hasCycleWindow, true);
  assert.equal(summary.totalRequests, 3);
  assert.equal(summary.successRequests, 2);
  assert.equal(summary.errorRequests, 1);
  assert.equal(summary.retryErrors, 2);
  assert.equal(summary.overallSuccessPercent, 66.7);
  assert.equal(summary.kpiSeries.length, 24);
  assert.equal(summary.rangeHeatmap.cols, 52);
  assert.equal(summary.rangeHeatmap.rows, 7);
  assert.equal(summary.rangeHeatmap.cells.length, 52 * 7);
  assert.equal(summary.rangeHeatmap.axisLabels.length, 5);
  assert.equal(summary.heatmapDays.length, 53 * 7);

  assert.equal(summary.byModel.length, 2);
  assert.ok(summary.byModel.every((m) => typeof m.totalTokens === "number" && m.totalTokens > 0));
  assert.equal(summary.modelHealth.length, 2);
  assert.ok(summary.modelHealth.every((h) => h.slots.length === 32));
  assert.equal(summary.byProject.length, 1);
  assert.equal(summary.byProject[0].projectName, "demo-proj");
  assert.equal(summary.byProject[0].buckets.length, 28);
  assert.equal(summary.projectAxisLabels.length, 3);
  assert.equal(summary.errorRows.length, 2);
  assert.ok(summary.pricingRates.length > 0);
  assert.equal(summary.pricingRates.some((p) => p.model === "gemini-4-argon"), false);

  // 17B: Webviews forbid innerHTML/outerHTML & extension guards delete-account + fast toggle-disabled
  for (const webviewFile of ["src/webview/dashboardApp.ts", "src/webview/sidebarApp.ts"]) {
    const src = fs.readFileSync(path.join(PROJECT_ROOT, webviewFile), "utf8");
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(src), false, `${webviewFile} must not use unsafe HTML assignment`);
  }
  const extSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/extension.ts"), "utf8");
  assert.ok(extSrc.includes("handleDeleteAccount"));
  assert.ok(extSrc.includes("showWarningMessage(promptMsg, { modal: true }, confirmBtn)"));
  assert.ok(extSrc.includes("accounts-patch"));
  assert.ok(extSrc.includes("syncLightAccountViewsAsync"));
});

test("18. Strict IDE-only Dashboard isolation, progressive async streaming, cache & UI alignment guards", async () => {
  const { DatabaseSync } = req("node:sqlite");
  const fakeHome = fs.mkdtempSync(path.join(testTmpRoot, "dash-iso-"));
  const paths = mod.resolveOnlyToolsPaths(fakeHome);
  fs.mkdirSync(paths.ideConversationsDir, { recursive: true });
  fs.mkdirSync(paths.hubConversationsDir, { recursive: true });

  const makeDb = (dir, convId, projName, secOffset) => {
    const dbFile = path.join(dir, `${convId}.db`);
    const db = new DatabaseSync(dbFile);
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    `);
    db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)").run(
      "main",
      mod.encodeProtoBytesField(1, mod.encodeProtoStringField(1, `file:///d:/work/${projName}`))
    );
    const tsSec = Math.floor(Date.now() / 1000) + secOffset;
    const tsBuf = Buffer.concat([mod.encodeProtoVarintField(1, tsSec), mod.encodeProtoVarintField(2, 0)]);
    const meta = Buffer.concat([
      mod.encodeProtoBytesField(1, tsBuf),
      mod.encodeProtoBytesField(6, tsBuf),
      mod.encodeProtoBytesField(7, tsBuf),
      mod.encodeProtoBytesField(8, tsBuf)
    ]);
    db.prepare("INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (?, ?, ?, ?, ?)").run(
      0, 14, 3, Buffer.from("hi"), meta
    );
    const usage = Buffer.concat([
      mod.encodeProtoVarintField(2, 4000),
      mod.encodeProtoVarintField(3, 500),
      mod.encodeProtoVarintField(5, 16000)
    ]);
    const chat = Buffer.concat([mod.encodeProtoVarintField(3, 1525), mod.encodeProtoBytesField(4, usage)]);
    db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(
      0,
      Buffer.concat([mod.encodeProtoBytesField(1, chat), mod.encodeProtoVarintField(2, 0)])
    );
    db.close();
    if (secOffset < -86400 * 5) {
      const targetDate = new Date((Math.floor(Date.now() / 1000) + secOffset) * 1000);
      fs.utimesSync(dbFile, targetDate, targetDate);
    }
  };

  makeDb(paths.ideConversationsDir, "aaaa1111-1111-4111-8111-111111111111", "ide-active-proj", -300);
  makeDb(paths.ideConversationsDir, "bbbb2222-2222-4222-8222-222222222222", "ide-ancient-proj", -86400 * 45);
  makeDb(paths.hubConversationsDir, "cccc3333-3333-4333-8333-333333333333", "hub-20-secret-proj", -120);

  const dash = new mod.DashboardService(paths);
  const partialEvents = [];
  const finalSummary = await dash.buildSummaryProgressive(
    {
      range: "24h",
      includeHub: false,
      currency: "USD",
      batchSize: 1
    },
    (summary, progress) => {
      partialEvents.push({ summary, progress });
    }
  );

  assert.ok(finalSummary !== null);
  assert.ok(partialEvents.length >= 1);
  const lastEvt = partialEvents[partialEvents.length - 1];
  assert.equal(lastEvt.progress.done, true);
  assert.equal(lastEvt.progress.scanned, lastEvt.progress.total);
  // Strictly includes ONLY recent IDE session (excludes 2.0 Hub & prunes 45d ancient DB)
  assert.equal(finalSummary.conversationCount, 1);
  assert.equal(finalSummary.totalRequests, 1);
  assert.equal(finalSummary.byProject.length, 1);
  assert.equal(finalSummary.byProject[0].projectName, "ide-active-proj");
  assert.equal(finalSummary.byProject.some((p) => p.projectName === "hub-20-secret-proj"), false);

  // Disk/memory cache hit returns immediately
  const cached = dash.getCachedSummary({ range: "24h", includeHub: false, currency: "USD" });
  assert.ok(cached !== null);
  assert.equal(cached.byProject[0].projectName, "ide-active-proj");

  // Cancellation aborts cleanly
  const cancelledRes = await dash.buildSummaryProgressive(
    {
      range: "24h",
      includeHub: false,
      currency: "USD",
      isCancelled: () => true
    },
    () => {
      throw new Error("Should not emit when already cancelled");
    }
  );
  assert.equal(cancelledRes, null);

  // 18B: Config default, badge alignment, zero-innerHTML & IDE-only isolation guards
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "onlytools");
  assert.equal(pkg.publisher, "onlytools");
  assert.equal(pkg.version, "1.0.1");
  assert.equal(
    pkg.contributes.configuration.properties["onlytools.dashboardIncludeHubData"].default,
    false
  );

  for (const wf of [
    "src/webview/dashboardRenderer.ts",
    "src/webview/dashboardApp.ts",
    "src/webview/sidebarApp.ts"
  ]) {
    const code = fs.readFileSync(path.join(PROJECT_ROOT, wf), "utf8");
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(code), false, `${wf} forbids unsafe HTML`);
  }

  const sidebarSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/webview/sidebarApp.ts"), "utf8");
  assert.ok(sidebarSrc.includes("acc-badges-top"));
  assert.ok(sidebarSrc.includes("renderDashboardView("));
  assert.ok(sidebarSrc.indexOf("acc-badges-top") < sidebarSrc.indexOf("identity = el(\"div\", { className: \"acc-identity\" }, [topBadges, titleRow])"));

  const extSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/extension.ts"), "utf8");
  assert.ok(extSrc.includes("startInlineDashboardProgressive"));
  assert.ok(extSrc.includes("startTelemetryStampPoller"));
  assert.ok(extSrc.includes("listConversationDbFiles(this.paths, false)"));
});

test("19. One-shot startup auto-import switch behavior & config schema", async () => {
  // 19A: Disabled flag is strict no-op
  let ranCount = 0;
  let resetCount = 0;
  const noopRes = await mod.runOneShotStartupAutoImport({
    enabled: false,
    importAccounts: async () => {
      ranCount++;
      return { imported: 1, updated: 0 };
    },
    resetFlag: async () => {
      resetCount++;
    }
  });
  assert.equal(noopRes.ran, false);
  assert.equal(ranCount, 0);
  assert.equal(resetCount, 0);

  // 19B: Enabled flag imports real desktop accounts once and resets flag afterward
  const fakeHome = fs.mkdtempSync(path.join(testTmpRoot, "oneshot-import-"));
  const paths = mod.resolveOnlyToolsPaths(fakeHome);
  const desktopAccDir = path.join(fakeHome, ".antigravity_tools", "accounts");
  fs.mkdirSync(desktopAccDir, { recursive: true });
  fs.writeFileSync(
    path.join(desktopAccDir, "acc1.json"),
    JSON.stringify({
      id: "acc1",
      email: "oneshot@example.com",
      name: "OneShot",
      token: { access_token: "ya29.oneshot", refresh_token: "1//oneshot-refresh", expiry_timestamp: 1999999999 }
    }),
    "utf8"
  );
  const store = new mod.AccountStore(paths);
  let flagState = true;
  const okRes = await mod.runOneShotStartupAutoImport({
    enabled: flagState,
    importAccounts: () => store.importFromDesktopReadOnly(),
    resetFlag: async () => {
      flagState = false;
    }
  });
  assert.equal(okRes.ran, true);
  assert.equal(okRes.imported, 1);
  assert.equal(flagState, false);
  assert.equal(store.getAccounts().length, 1);
  assert.equal(store.getAccounts()[0].email, "oneshot@example.com");

  // 19C: Even if import throws, resetFlag runs in finally so IDE never loops
  let errResetCalled = false;
  await assert.rejects(
    () =>
      mod.runOneShotStartupAutoImport({
        enabled: true,
        importAccounts: async () => {
          throw new Error("boom_import");
        },
        resetFlag: async () => {
          errResetCalled = true;
        }
      }),
    /boom_import/
  );
  assert.equal(errResetCalled, true);

  // 19D: package.json schema, extension startup hook wiring & zero residual powertools identifiers
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  const prop = pkg.contributes.configuration.properties["onlytools.autoImportOnStartupOnce"];
  assert.equal(prop.type, "boolean");
  assert.equal(prop.default, false);
  const extSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/extension.ts"), "utf8");
  assert.ok(extSrc.includes("maybeRunStartupAutoImportOnce"));
  assert.ok(extSrc.includes("runOneShotStartupAutoImport"));

  for (const rel of [
    "package.json",
    "src/extension.ts",
    "src/webview/dashboardRenderer.ts",
    "src/webview/sidebarApp.ts",
    "src/webview/composerInject.ts"
  ]) {
    const text = fs.readFileSync(path.join(PROJECT_ROOT, rel), "utf8");
    assert.equal(/powertools|agy-pt|agyIdePt/i.test(text), false, `${rel} must not contain residual powertools identifiers`);
  }
});

test("20. Default Simplified Chinese, default-ON isolation bootstrap & explicit disable persistence", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.version, "1.0.1");
  assert.equal(pkg.contributes.configuration.properties["onlytools.language"].default, "zh-CN");
  assert.deepEqual(pkg.contributes.configuration.properties["onlytools.language"].enum, ["zh-CN", "en", "auto"]);

  const nlsDefault = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.nls.json"), "utf8"));
  assert.ok(nlsDefault.displayName.includes("全能增强"));
  assert.equal(nlsDefault["cmd.openDashboard"], "打开本地用量大看板");

  // Fresh install without ide-isolation.json defaults to ON
  const freshHome = fs.mkdtempSync(path.join(testTmpRoot, "fresh-iso-home-"));
  const freshPaths = mod.resolveOnlyToolsPaths(freshHome);
  assert.equal(mod.hasIsolationConfigFileSync(freshPaths), false);

  const envFresh = {};
  const bootFresh = mod.bootstrapAgyIsolationEnvSync(freshPaths, envFresh);
  assert.deepEqual(bootFresh, { enabled: true, applied: true });
  assert.equal(envFresh[mod.AGY_FORCE_FILE_ENV], "true");

  const store = new mod.AccountStore(freshPaths);
  let serverArgsState = [];
  const isoService = new mod.Agy290IsolationService(freshPaths, store, {
    getConfigServerArgs: () => [...serverArgsState],
    updateConfigServerArgs: async (next) => {
      serverArgsState = [...next];
    },
    hasAgyExtension: () => true,
    env: envFresh
  });

  const defaultCfg = await isoService.readConfig();
  assert.equal(defaultCfg.enabled, true);

  // Explicit disable persists enabled=false and bootstrap respects it on subsequent restarts
  const offRes = await isoService.disableIsolation();
  assert.equal(offRes.enabled, false);
  assert.equal(mod.hasIsolationConfigFileSync(freshPaths), true);
  assert.equal((await isoService.readConfig()).enabled, false);
  assert.equal(envFresh[mod.AGY_FORCE_FILE_ENV], undefined);

  const envAfterDisable = {};
  const bootAfterDisable = mod.bootstrapAgyIsolationEnvSync(freshPaths, envAfterDisable);
  assert.deepEqual(bootAfterDisable, { enabled: false, applied: false });
  assert.equal(envAfterDisable[mod.AGY_FORCE_FILE_ENV], undefined);

  // Verify header interactive pill + Enhance tab isolation switch + Chinese default locale wiring
  const sidebarSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/webview/sidebarApp.ts"), "utf8");
  assert.ok(sidebarSrc.includes("click-isolation-pill"));
  assert.ok(sidebarSrc.includes("reload-window"));
  assert.ok(sidebarSrc.includes("IDE 2.9.0 独立账号隔离"));
  assert.ok(sidebarSrc.includes("加载中…"));
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(sidebarSrc), false);

  const extSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/extension.ts"), "utf8");
  assert.ok(extSrc.includes("hasIsolationConfigFileSync"));
  assert.ok(extSrc.includes("handleClickIsolationPill"));
  assert.ok(extSrc.includes('get<ConfiguredLocale>("language", "zh-CN")'));
});

test("21. Isolated token auto-heal, cli.log no_token detection, logout & rate-limit guards", async () => {
  // 21A: parseCliLogAuthState detects reason=no_token / valid=false / has_token=false and later recovery
  const noTokenLog = [
    "Starting language server process with pid 22092",
    "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set",
    "[auth-status] reason=no_token rpc=get_auth_status valid=false",
    "[auth-status] rpc=has_auth_token has_token=false",
    "Error: You are not logged into Antigravity."
  ].join("\n");
  const parsedNoTok = mod.parseCliLogAuthState(noTokenLog);
  assert.equal(parsedNoTok.fileTokenStorageActive, true);
  assert.equal(parsedNoTok.unauthenticated, true);
  assert.equal(parsedNoTok.logoutRequested, false);

  const recoveredLog = [
    noTokenLog,
    "OAuth: authenticated successfully as recover@example.com",
    "applyAuthResult: email=recover@example.com, authMethod=consumer",
    "[auth-status] rpc=get_auth_status valid=true"
  ].join("\n");
  const parsedRec = mod.parseCliLogAuthState(recoveredLog);
  assert.equal(parsedRec.email, "recover@example.com");
  assert.equal(parsedRec.unauthenticated, false);

  const logoutLog = [
    "Starting language server process with pid 30001",
    "applyAuthResult: email=user@example.com, authMethod=consumer",
    "[auth-status] logout_requested reason=user_sign_out",
    "[auth-status] reason=no_token rpc=get_auth_status valid=false"
  ].join("\n");
  const parsedLogout = mod.parseCliLogAuthState(logoutLog);
  assert.equal(parsedLogout.logoutRequested, true);
  assert.equal(parsedLogout.unauthenticated, true);

  // 21B: Isolated token healing lifecycle, getStatus().authMissing, offline fallback & guards
  const homeDir = fs.mkdtempSync(path.join(testTmpRoot, "heal-home-"));
  const paths = mod.resolveOnlyToolsPaths(homeDir);
  fs.mkdirSync(paths.ideAppDataDir, { recursive: true });
  const store = new mod.AccountStore(paths);
  const acc = await store.upsertAccount({
    email: "healed@example.com",
    accessToken: "ya29.cached-access",
    refreshToken: "1//heal-refresh",
    expiryTimestamp: 100, // expired to verify offline fallback writes cached/refresh token cleanly
    source: "oauth",
    markCurrent: true
  });

  let fakeNowMs = 1_796_500_000_000;
  let serverArgs = ["--app_data_dir=antigravity-ide"];
  let getAuthStatusCalls = 0;
  let refreshShouldFailOffline = true;
  const cliLogPath = path.join(paths.ideAppDataDir, "cli.log");

  const iso = new mod.Agy290IsolationService(paths, store, {
    getConfigServerArgs: () => [...serverArgs],
    updateConfigServerArgs: async (next) => {
      serverArgs = [...next];
    },
    hasAgyExtension: () => true,
    queryHubProcesses: async () => [
      {
        pid: 4401,
        parentPid: 1234,
        commandLine: "agy.exe --hub --app_data_dir=antigravity-ide",
        appDataDir: "antigravity-ide",
        isIsolated: true
      }
    ],
    currentProcessPid: 1234,
    env: { [mod.AGY_FORCE_FILE_ENV]: "true" },
    refreshToken: async (rt) => {
      if (refreshShouldFailOffline) {
        throw new Error("ENETUNREACH");
      }
      return {
        accessToken: `ya29.fresh.${rt}`,
        refreshToken: rt,
        expiryTimestamp: Math.floor(fakeNowMs / 1000) + 3600
      };
    },
    triggerGetAuthStatus: async () => {
      getAuthStatusCalls += 1;
      fs.writeFileSync(
        cliLogPath,
        [
          "Starting language server process with pid 4401",
          "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set",
          "applyAuthResult: email=healed@example.com, authMethod=consumer",
          "[auth-status] rpc=get_auth_status valid=true"
        ].join("\n"),
        "utf8"
      );
      return { email: "healed@example.com" };
    },
    now: () => fakeNowMs,
    sleep: async (ms) => {
      fakeNowMs += ms;
    }
  });

  await iso.setConfigEnabled(true);
  fs.writeFileSync(cliLogPath, noTokenLog, "utf8");

  // Missing token file -> getStatus flags tokenFilePresent=false & authMissing=true
  const statusBeforeHeal = await iso.getStatus();
  assert.equal(statusBeforeHeal.mode, "isolated-active");
  assert.equal(statusBeforeHeal.tokenFilePresent, false);
  assert.equal(statusBeforeHeal.authMissing, true);

  // Heal restores deleted token even while offline (falls back to cached tokens with refresh_token) and invokes GetAuthStatus
  const healRes = await iso.healIsolatedTokenIfMissing({ reason: "watcher", triggerAuthSync: true });
  assert.equal(healRes.healed, true);
  assert.equal(healRes.email, "healed@example.com");
  assert.equal(healRes.authSynced, true);
  assert.equal(getAuthStatusCalls, 1);

  const restoredFile = await mod.readIsolatedTokenFile(paths.ideAgyTokenFilePath);
  assert.equal(restoredFile?.email, "healed@example.com");
  assert.equal(restoredFile?.refreshToken, "1//heal-refresh");

  const statusAfterHeal = await iso.getStatus();
  assert.equal(statusAfterHeal.tokenFilePresent, true);
  assert.equal(statusAfterHeal.authMissing, false);

  // When file is already present, heal is clean no-op
  const noopHeal = await iso.healIsolatedTokenIfMissing({ reason: "poll" });
  assert.equal(noopHeal.healed, false);
  assert.equal(noopHeal.skippedReason, "already-present");

  // Respect explicit logout_requested in cli.log unless bypassLogoutGuard/manual
  fs.rmSync(paths.ideAgyTokenFilePath, { force: true });
  fs.writeFileSync(cliLogPath, logoutLog, "utf8");
  const blockedByLogout = await iso.healIsolatedTokenIfMissing({ reason: "watcher" });
  assert.equal(blockedByLogout.healed, false);
  assert.equal(blockedByLogout.skippedReason, "logout-requested");
  assert.equal(fs.existsSync(paths.ideAgyTokenFilePath), false);

  // Rate limit stops excessive repeated automatic heals after AUTO_HEAL_MAX_ATTEMPTS inside AUTO_HEAL_WINDOW_MS
  refreshShouldFailOffline = false;
  fs.writeFileSync(cliLogPath, noTokenLog, "utf8");
  for (let i = 1; i < mod.AUTO_HEAL_MAX_ATTEMPTS; i += 1) {
    fs.rmSync(paths.ideAgyTokenFilePath, { force: true });
    fakeNowMs += 1000;
    const stepHeal = await iso.healIsolatedTokenIfMissing({ reason: "watcher", triggerAuthSync: false });
    assert.equal(stepHeal.healed, true);
  }
  fs.rmSync(paths.ideAgyTokenFilePath, { force: true });
  fakeNowMs += 1000;
  const capped = await iso.healIsolatedTokenIfMissing({ reason: "watcher", triggerAuthSync: false });
  assert.equal(capped.healed, false);
  assert.equal(capped.skippedReason, "rate-limited");
  assert.equal(fs.existsSync(paths.ideAgyTokenFilePath), false);

  // Manual heal bypasses rate limit & logout guard
  const manualHeal = await iso.healIsolatedTokenIfMissing({ reason: "manual", preferredAccountId: acc.account.id });
  assert.equal(manualHeal.healed, true);
  assert.equal(fs.existsSync(paths.ideAgyTokenFilePath), true);

  // Disabled isolation strictly prevents healing
  await iso.disableIsolation();
  const afterDisable = await iso.healIsolatedTokenIfMissing({ reason: "watcher" });
  assert.equal(afterDisable.healed, false);
  assert.equal(afterDisable.skippedReason, "disabled");
  assert.equal(fs.existsSync(paths.ideAgyTokenFilePath), false);

  // UI & extension wiring checks
  const sidebarSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/webview/sidebarApp.ts"), "utf8");
  assert.ok(sidebarSrc.includes("resync-isolated-auth"));
  assert.ok(sidebarSrc.includes("立即恢复登录"));
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(sidebarSrc), false);

  const extSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/extension.ts"), "utf8");
  assert.ok(extSrc.includes("maybeHealIsolatedToken"));
  assert.ok(extSrc.includes("handleResyncIsolatedAuth"));
  assert.ok(extSrc.includes("scheduleStartupAuthRecheck"));
});

test("24. Quota refresh scheduling, authoritative bucket preservation & UI refresh animation wiring", async () => {
  const nowMs = Date.parse("2026-12-06T12:00:00Z");

  // 24A: mergeQuotaGroups keeps authoritative non-expired 5h bucket (99%) when runtime LS sends empty buckets (synthetic 100%)
  const existingWithBuckets = [
    {
      key: "gemini",
      displayName: "Gemini Models",
      fiveHourPercent: 99,
      fiveHourResetTime: "2026-12-06T16:55:00Z",
      weeklyPercent: 100,
      weeklyResetTime: "2026-12-13T10:00:00Z",
      buckets: [
        { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.9918, percentage: 99, resetTime: "2026-12-06T16:55:00Z" },
        { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 1, percentage: 100, resetTime: "2026-12-13T10:00:00Z" }
      ]
    }
  ];
  const syntheticLsIncoming = [
    {
      key: "gemini",
      displayName: "Gemini Models",
      fiveHourPercent: 100,
      fiveHourResetTime: "2026-12-06T16:54:00Z",
      buckets: []
    }
  ];
  const preserved = mod.mergeQuotaGroups(existingWithBuckets, syntheticLsIncoming, nowMs);
  assert.equal(preserved.length, 1);
  assert.equal(preserved[0].fiveHourPercent, 99);
  assert.equal(preserved[0].fiveHourResetTime, "2026-12-06T16:55:00Z");

  // Updates cleanly once resetTime is expired or incoming carries authoritative buckets
  const afterExpiryMs = Date.parse("2026-12-06T17:00:00Z");
  const updatedOnExpiry = mod.mergeQuotaGroups(existingWithBuckets, syntheticLsIncoming, afterExpiryMs);
  assert.equal(updatedOnExpiry[0].fiveHourPercent, 100);

  const realBucketIncoming = [
    {
      key: "gemini",
      displayName: "Gemini Models",
      fiveHourPercent: 88,
      fiveHourResetTime: "2026-12-06T16:55:00Z",
      buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.88, percentage: 88 }]
    }
  ];
  const updatedWithBucket = mod.mergeQuotaGroups(existingWithBuckets, realBucketIncoming, nowMs);
  assert.equal(updatedWithBucket[0].fiveHourPercent, 88);

  // 24B: computeNextQuotaRefreshDelayMs preserves elapsed time across focus switches and fires fast when overdue
  const delayRemaining = mod.computeNextQuotaRefreshDelayMs({
    intervalMinutes: 5,
    lastRefreshAtMs: nowMs - 4 * 60_000,
    nowMs,
    focused: true,
    jitterFactor: 1
  });
  assert.equal(delayRemaining, 60_000);

  const delayOverdueFocused = mod.computeNextQuotaRefreshDelayMs({
    intervalMinutes: 5,
    lastRefreshAtMs: nowMs - 6 * 60_000,
    nowMs,
    focused: true,
    jitterFactor: 1
  });
  assert.ok(delayOverdueFocused <= 2_000);

  const delayUnfocused = mod.computeNextQuotaRefreshDelayMs({
    intervalMinutes: 5,
    lastRefreshAtMs: nowMs,
    nowMs,
    focused: false,
    jitterFactor: 1
  });
  assert.equal(delayUnfocused, 15 * 60_000);

  // 24C: hasStaleOrExpiredAccountQuota detects missing timestamps, aged quotas, and passed reset boundaries while skipping disabled accounts
  assert.equal(
    mod.hasStaleOrExpiredAccountQuota(
      [{ isDisabled: true, quotaUpdatedAt: 0 }],
      nowMs,
      5 * 60_000
    ),
    false
  );
  assert.equal(
    mod.hasStaleOrExpiredAccountQuota(
      [{ isDisabled: false, quotaUpdatedAt: 0 }],
      nowMs,
      5 * 60_000
    ),
    true
  );
  assert.equal(
    mod.hasStaleOrExpiredAccountQuota(
      [
        {
          isDisabled: false,
          quotaUpdatedAt: nowMs - 60_000,
          quotaGroups: [
            {
              key: "gemini",
              displayName: "Gemini",
              fiveHourResetTime: "2026-12-06T11:59:30Z",
              buckets: []
            }
          ]
        }
      ],
      nowMs,
      5 * 60_000
    ),
    true
  );
  assert.equal(
    mod.hasStaleOrExpiredAccountQuota(
      [
        {
          isDisabled: false,
          quotaUpdatedAt: nowMs - 60_000,
          quotaGroups: [
            {
              key: "gemini",
              displayName: "Gemini",
              fiveHourResetTime: "2026-12-06T14:00:00Z",
              buckets: []
            }
          ]
        }
      ],
      nowMs,
      5 * 60_000
    ),
    false
  );

  // 24D: UI animation & refresh wiring assertions
  const sidebarSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/webview/sidebarApp.ts"), "utf8");
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(sidebarSrc), false);
  assert.ok(sidebarSrc.includes("createRefreshSvg"));
  assert.ok(sidebarSrc.includes("is-refreshing"));
  assert.ok(sidebarSrc.includes("is-spinning"));
  assert.ok(sidebarSrc.includes("update-refresh-settings"));

  const extSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/extension.ts"), "utf8");
  assert.ok(extSrc.includes("computeNextQuotaRefreshDelayMs"));
  assert.ok(extSrc.includes("hasStaleOrExpiredAccountQuota"));
  assert.ok(extSrc.includes("maybeRefreshCurrentAccountAfterTurn"));
  assert.ok(extSrc.includes("refreshingAllQuotas"));

  const composerSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/webview/composerInject.ts"), "utf8");
  assert.ok(composerSrc.includes("refreshingQuotas"));
});

test("25. Native G+C batch quota warmup: timer detection, model planning, LS lifecycle & cleanup", async () => {
  const nowMs = Date.parse("2026-12-06T12:00:00Z");

  // 25A: 100% idle Gemini rolling preview (updatedAt + 5h) vs locked-in (<1 or <4h57m)
  const rollingResetIso = new Date(nowMs + 5 * 3600 * 1000).toISOString();
  const lockedResetIso = new Date(nowMs + 4 * 3600 * 1000).toISOString();
  assert.equal(
    mod.isFiveHourTimerAlreadyStarted({
      remainingFraction: 1,
      percentage: 100,
      resetTime: rollingResetIso,
      referenceMs: nowMs,
      nowMs
    }),
    false
  );
  // 10 minutes after caching rolling preview, referenceMs (= quotaUpdatedAt) prevents false "started"
  assert.equal(
    mod.isFiveHourTimerAlreadyStarted({
      remainingFraction: 1,
      percentage: 100,
      resetTime: rollingResetIso,
      referenceMs: nowMs,
      nowMs: nowMs + 10 * 60_000
    }),
    false
  );
  assert.equal(
    mod.isFiveHourTimerAlreadyStarted({
      remainingFraction: 0.9918,
      percentage: 99,
      resetTime: rollingResetIso,
      referenceMs: nowMs,
      nowMs
    }),
    true
  );
  assert.equal(
    mod.isFiveHourTimerAlreadyStarted({
      remainingFraction: 1,
      percentage: 100,
      resetTime: lockedResetIso,
      referenceMs: nowMs,
      nowMs
    }),
    true
  );

  // 25B: getAccountWarmupStatus across idle Paid PRO, G-ticking/C-idle Paid PRO, and G-ticking PRO Trial
  const idlePaidPro = {
    tier: "PRO",
    isDisabled: false,
    isForbidden: false,
    quotaUpdatedAt: nowMs,
    models: [],
    quotaGroups: [
      {
        key: "gemini",
        displayName: "Gemini",
        fiveHourPercent: 100,
        fiveHourResetTime: rollingResetIso,
        buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 1, percentage: 100, resetTime: rollingResetIso }]
      },
      {
        key: "claude",
        displayName: "Claude",
        fiveHourPercent: 100,
        buckets: [{ bucketId: "3p-5h", window: "5h", remainingFraction: 1, percentage: 100 }]
      }
    ]
  };
  const stIdle = mod.getAccountWarmupStatus(idlePaidPro, nowMs);
  assert.equal(stIdle.needsGemini, true);
  assert.equal(stIdle.claudeSupported, true);
  assert.equal(stIdle.needsClaude, true);
  assert.equal(stIdle.needsAny, true);

  const partialPaidPro = {
    ...idlePaidPro,
    quotaGroups: [
      {
        key: "gemini",
        displayName: "Gemini",
        fiveHourPercent: 99,
        fiveHourResetTime: rollingResetIso,
        buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.9918, percentage: 99, resetTime: rollingResetIso }]
      },
      idlePaidPro.quotaGroups[1]
    ]
  };
  const stPartial = mod.getAccountWarmupStatus(partialPaidPro, nowMs);
  assert.equal(stPartial.needsGemini, false);
  assert.equal(stPartial.needsClaude, true);
  assert.equal(mod.accountNeedsQuotaWarmup(partialPaidPro, "gemini", nowMs), false);
  assert.equal(mod.accountNeedsQuotaWarmup(partialPaidPro, "claude", nowMs), true);

  const activeTrial = {
    tier: "PRO · Trial",
    isDisabled: false,
    isForbidden: false,
    quotaUpdatedAt: nowMs,
    models: [],
    quotaGroups: [partialPaidPro.quotaGroups[0]]
  };
  const stTrial = mod.getAccountWarmupStatus(activeTrial, nowMs);
  assert.equal(stTrial.claudeSupported, false);
  assert.equal(stTrial.needsGemini, false);
  assert.equal(stTrial.needsClaude, false);
  assert.equal(stTrial.needsAny, false);

  // 25C: planAccountWarmupModels picks lightest Gemini (Hydrogen) + Claude (Sonnet) and skips disabled
  const liveConfigs = [
    { label: "Gemini 4 Neon (High)", modelOrAlias: { model: "MODEL_NEON" }, quotaInfo: { remainingFraction: 1, resetTime: rollingResetIso } },
    { label: "Gemini 4 Carbon (High)", modelOrAlias: { model: "MODEL_CARBON" }, quotaInfo: { remainingFraction: 1, resetTime: rollingResetIso } },
    { label: "Gemini 4 Hydrogen", modelOrAlias: { model: "MODEL_HYDROGEN" }, quotaInfo: { remainingFraction: 1, resetTime: rollingResetIso } },
    { label: "Claude Opus 5.5 (High)", modelOrAlias: { model: "MODEL_OPUS" }, quotaInfo: { remainingFraction: 1 } },
    { label: "Claude Sonnet 5.5", modelOrAlias: { model: "MODEL_SONNET" }, quotaInfo: { remainingFraction: 1 } },
    { label: "Claude Sonnet Disabled", disabled: true, modelOrAlias: { model: "MODEL_DISABLED" } }
  ];
  const planBoth = mod.planAccountWarmupModels({
    clientModelConfigs: liveConfigs,
    storedAccount: idlePaidPro,
    mode: "gc",
    nowMs
  });
  assert.deepEqual(
    planBoth.targets.map((t) => ({ bucket: t.bucket, modelEnum: t.modelEnum })),
    [
      { bucket: "gemini", modelEnum: "MODEL_HYDROGEN" },
      { bucket: "claude", modelEnum: "MODEL_SONNET" }
    ]
  );

  // 25D: SessionService.warmupCurrentAccountViaNativeCascade runs pure IDE LS lifecycle & always cleans up temporary cascades
  const rpcCalls = [];
  const startedCascades = [];
  const deletedCascades = [];
  let shouldThrowOnSecondSend = false;

  const mockLsClient = {
    discoverAllIdeEndpoints: async () => [
      { pid: 8888, port: 49999, protocol: "http", csrfToken: "tok", persistentMode: true, isExtensionHostLs: true, commandLine: "agy.exe --hub" }
    ],
    callJsonRpc: async (method, body) => {
      rpcCalls.push({ method, body });
      if (method === "GetUserStatus") {
        return {
          userStatus: {
            email: "warmup@example.com",
            cascadeModelConfigData: { clientModelConfigs: liveConfigs }
          }
        };
      }
      if (method === "StartCascade") {
        startedCascades.push(body.cascadeId);
        return { cascadeId: body.cascadeId };
      }
      if (method === "SendUserCascadeMessage") {
        if (shouldThrowOnSecondSend && body.cascadeConfig?.plannerConfig?.planModel === "MODEL_SONNET") {
          throw new Error("simulated_claude_send_failure");
        }
        return {};
      }
      if (method === "GetCascadeTrajectorySteps") {
        return {
          steps: [
            { userInput: { userResponse: "Reply with 1 only." }, status: "DONE" },
            { plannerResponse: { response: "1" }, status: "DONE" }
          ]
        };
      }
      if (method === "DeleteCascadeTrajectory") {
        deletedCascades.push(body.cascadeId);
        return {};
      }
      return {};
    }
  };

  const warmupPaths = mod.resolveOnlyToolsPaths(path.join(testTmpRoot, "home-warmup"));
  const sessionSvc = new mod.SessionService(
    warmupPaths,
    mockLsClient,
    { isAvailable: () => false },
    createSilentOutput()
  );

  const warmResult = await sessionSvc.warmupCurrentAccountViaNativeCascade({
    expectedEmail: "warmup@example.com",
    storedAccount: idlePaidPro,
    mode: "gc",
    workspaceUris: ["file:///d:/repo"],
    pollIntervalMs: 5,
    stepTimeoutMs: 1000,
    nowMs
  });
  assert.deepEqual(warmResult.triggeredBuckets, ["gemini", "claude"]);
  assert.equal(startedCascades.length, 2);
  assert.deepEqual(deletedCascades, startedCascades);
  const sendCalls = rpcCalls.filter((c) => c.method === "SendUserCascadeMessage");
  assert.equal(sendCalls.length, 2);
  assert.equal(sendCalls[0].body.clientType, "CHAT_CLIENT_REQUEST_STREAM_CLIENT_TYPE_IDE");
  assert.equal(sendCalls[0].body.cascadeConfig.plannerConfig.planModel, "MODEL_HYDROGEN");
  assert.equal(sendCalls[1].body.cascadeConfig.plannerConfig.planModel, "MODEL_SONNET");

  // Cleanup still runs when an error occurs mid-flight
  startedCascades.length = 0;
  deletedCascades.length = 0;
  shouldThrowOnSecondSend = true;
  await assert.rejects(
    () =>
      sessionSvc.warmupCurrentAccountViaNativeCascade({
        expectedEmail: "warmup@example.com",
        storedAccount: idlePaidPro,
        mode: "gc",
        pollIntervalMs: 5,
        stepTimeoutMs: 1000,
        nowMs
      }),
    /simulated_claude_send_failure/
  );
  assert.equal(startedCascades.length, 2);
  assert.deepEqual(deletedCascades, startedCascades);

  // 25E: UI & extension wiring assertions (strictly zero innerHTML)
  const sidebarSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/webview/sidebarApp.ts"), "utf8");
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(sidebarSrc), false);
  assert.ok(sidebarSrc.includes("acc-select-chk"));
  assert.ok(sidebarSrc.includes("start-batch-warmup"));
  assert.ok(sidebarSrc.includes("prompt-batch-warmup"));
  assert.ok(sidebarSrc.includes("cancel-batch-warmup"));

  const extSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/extension.ts"), "utf8");
  assert.ok(extSrc.includes("runBatchAccountWarmup"));
  assert.ok(extSrc.includes("warmupCurrentAccountViaNativeCascade"));
});

test("26. Auth restriction diagnosis (VALIDATION_REQUIRED), login-gate reconnect & warmup delete retry", async () => {
  // 26A: parseAuthStatusDiagnosis catches proto3 ineligible / verificationRequired / hasValidAuth=false
  const rawIneligible = {
    authResult: {
      uiMessage:
        "Your current account is not eligible for Antigravity. Verify your account to continue.",
      ineligible: {
        verificationUrl:
          "https://accounts.google.com/v3/signin/continue?plt=abc&continue=https://developers.google.com"
      }
    }
  };
  const diagIneligible = mod.parseAuthStatusDiagnosis(rawIneligible);
  assert.equal(diagIneligible.unauthenticated, true);
  assert.equal(diagIneligible.authRestricted, true);
  assert.equal(diagIneligible.authFailureKind, "ineligible");
  assert.equal(
    diagIneligible.verificationUrl,
    "https://accounts.google.com/v3/signin/continue?plt=abc&continue=https://developers.google.com"
  );

  const diagVerifReq = mod.parseAuthStatusDiagnosis({
    hasValidAuth: false,
    failureCase: "verificationRequired",
    verificationUrl: "https://accounts.google.com/verify"
  });
  assert.equal(diagVerifReq.unauthenticated, true);
  assert.equal(diagVerifReq.authRestricted, true);
  assert.equal(diagVerifReq.authFailureKind, "verification-required");
  assert.equal(diagVerifReq.verificationUrl, "https://accounts.google.com/verify");

  const diagFalse = mod.parseAuthStatusDiagnosis({ hasValidAuth: false });
  assert.equal(diagFalse.unauthenticated, true);
  assert.equal(diagFalse.authRestricted, false);

  const diagOk = mod.parseAuthStatusDiagnosis({ authResult: { hasValidAuth: true } });
  assert.equal(diagOk.unauthenticated, false);
  assert.equal(diagOk.authRestricted, false);

  const diagSimple = mod.parseAuthStatusDiagnosis({ email: "ok@example.com" });
  assert.equal(diagSimple.unauthenticated, false);
  assert.equal(diagSimple.authRestricted, false);

  // 26B: parseCliLogAuthState, getStatus(), and switchAccountIsolated distinguish authRestricted vs authMissing
  const fakeHome = fs.mkdtempSync(path.join(testTmpRoot, "iso-restricted-"));
  const paths = mod.resolveOnlyToolsPaths(fakeHome);
  fs.mkdirSync(paths.ideAppDataDir, { recursive: true });
  const cliLogPath = path.join(paths.ideAppDataDir, "cli.log");

  const restrictedLog = [
    "Starting language server process with pid 7701",
    "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set",
    "[auth-status] ms=1038 reason=ineligible rpc=get_auth_status valid=false",
    '"reason": "VALIDATION_REQUIRED",',
    '"validation_url": "https://accounts.google.com/v3/signin/continue?plt=xyz\\u0026continue=x"'
  ].join("\n");
  const parsedRestricted = mod.parseCliLogAuthState(restrictedLog);
  assert.equal(parsedRestricted.unauthenticated, true);
  assert.equal(parsedRestricted.authFailureReason, "ineligible");
  assert.equal(
    parsedRestricted.verificationUrl,
    "https://accounts.google.com/v3/signin/continue?plt=xyz&continue=x"
  );

  const store = new mod.AccountStore(paths);
  const accBad = await store.upsertAccount({
    email: "restricted@example.com",
    accessToken: "ya29.restricted",
    refreshToken: "1//restricted",
    expiryTimestamp: Math.floor(Date.now() / 1000) + 3600,
    source: "oauth"
  });

  const prevEnv = process.env[mod.AGY_FORCE_FILE_ENV];
  try {
    process.env[mod.AGY_FORCE_FILE_ENV] = "true";
    let killCount = 0;
    const iso = new mod.Agy290IsolationService(paths, store, {
      getConfigServerArgs: () => ["--app_data_dir=antigravity-ide"],
      updateConfigServerArgs: async () => undefined,
      hasAgyExtension: () => true,
      executeReloadWindow: async () => undefined,
      queryHubProcesses: async () => [
        {
          pid: 901,
          parentPid: 10001,
          commandLine: "agy.exe --hub --app_data_dir=antigravity-ide",
          appDataDir: "antigravity-ide",
          isIsolated: true
        }
      ],
      killPid: async () => {
        killCount += 1;
      },
      triggerGetAuthStatus: async () => rawIneligible,
      now: () => 1_796_560_000_000,
      sleep: async () => undefined,
      currentProcessPid: 10001,
      env: process.env
    });

    await iso.setConfigEnabled(true);
    await iso.writeAccountToIsolatedTokenFile(accBad.account.id);
    fs.writeFileSync(cliLogPath, restrictedLog, "utf8");

    const statusRestricted = await iso.getStatus();
    assert.equal(statusRestricted.mode, "isolated-active");
    assert.equal(statusRestricted.tokenFilePresent, true);
    assert.equal(statusRestricted.authRestricted, true);
    assert.equal(statusRestricted.authMissing, false);
    assert.equal(
      statusRestricted.verificationUrl,
      "https://accounts.google.com/v3/signin/continue?plt=xyz&continue=x"
    );

    const swRestricted = await iso.switchAccountIsolated(accBad.account.id);
    assert.equal(swRestricted.method, "auth-restricted");
    assert.equal(swRestricted.authFailureKind, "ineligible");
    assert.equal(killCount, 0);
    assert.equal(
      swRestricted.verificationUrl,
      "https://accounts.google.com/v3/signin/continue?plt=abc&continue=https://developers.google.com"
    );

    // Genuine missing-token / reason=no_token still surfaces authMissing=true, authRestricted=false
    fs.writeFileSync(
      cliLogPath,
      [
        "Starting language server process with pid 7702",
        "[auth-status] reason=no_token rpc=get_auth_status valid=false"
      ].join("\n"),
      "utf8"
    );
    const statusMissing = await iso.getStatus();
    assert.equal(statusMissing.authMissing, true);
    assert.equal(statusMissing.authRestricted, false);
  } finally {
    if (prevEnv === undefined) delete process.env[mod.AGY_FORCE_FILE_ENV];
    else process.env[mod.AGY_FORCE_FILE_ENV] = prevEnv;
  }

  // 26C: Warmup waits for RUNNING steps to settle and retries DeleteCascadeTrajectory on file-in-use errors
  const nowMs = Date.parse("2026-12-06T12:00:00Z");
  const rollingIso = new Date(nowMs + 5 * 3600 * 1000).toISOString();
  let stepPollCount = 0;
  let deleteAttempts = 0;
  const mockWarmupLs = {
    discoverAllIdeEndpoints: async () => [
      { pid: 9901, port: 49998, protocol: "http", csrfToken: "t", persistentMode: true, isExtensionHostLs: true, commandLine: "agy.exe --hub" }
    ],
    callJsonRpc: async (method, body) => {
      if (method === "GetUserStatus") {
        return {
          userStatus: {
            email: "retry@example.com",
            cascadeModelConfigData: {
              clientModelConfigs: [
                { label: "Gemini 4 Hydrogen", modelOrAlias: { model: "MODEL_HYDROGEN" }, quotaInfo: { remainingFraction: 1, resetTime: rollingIso } }
              ]
            }
          }
        };
      }
      if (method === "StartCascade") {
        return { cascadeId: body.cascadeId };
      }
      if (method === "SendUserCascadeMessage") {
        return {};
      }
      if (method === "GetCascadeTrajectorySteps") {
        stepPollCount += 1;
        if (stepPollCount === 1) {
          return {
            steps: [
              { userInput: { userResponse: "Reply with 1 only." }, status: "DONE" },
              { plannerResponse: { response: "1" }, status: "RUNNING" }
            ]
          };
        }
        return {
          steps: [
            { userInput: { userResponse: "Reply with 1 only." }, status: "DONE" },
            { plannerResponse: { response: "1" }, status: "DONE" }
          ]
        };
      }
      if (method === "DeleteCascadeTrajectory") {
        deleteAttempts += 1;
        if (deleteAttempts === 1) {
          throw new Error("The process cannot access the file because it is being used by another process.");
        }
        return {};
      }
      return {};
    }
  };
  const retryPaths = mod.resolveOnlyToolsPaths(path.join(testTmpRoot, "home-warmup-retry"));
  const retrySessionSvc = new mod.SessionService(
    retryPaths,
    mockWarmupLs,
    { isAvailable: () => false },
    createSilentOutput()
  );
  const retryWarmupRes = await retrySessionSvc.warmupCurrentAccountViaNativeCascade({
    expectedEmail: "retry@example.com",
    mode: "gemini",
    forceSendWhenTicking: true,
    pollIntervalMs: 5,
    stepTimeoutMs: 1000,
    nowMs
  });
  assert.deepEqual(retryWarmupRes.triggeredBuckets, ["gemini"]);
  assert.equal(stepPollCount, 2);
  assert.equal(deleteAttempts, 2);

  // 26D: Source wiring & zero innerHTML checks
  const sidebarSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/webview/sidebarApp.ts"), "utf8");
  const composerSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/webview/composerInject.ts"), "utf8");
  const extSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/extension.ts"), "utf8");
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(sidebarSrc), false);
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(composerSrc), false);
  assert.ok(sidebarSrc.includes("authRestricted"));
  assert.ok(sidebarSrc.includes("open-external-url"));
  assert.ok(composerSrc.includes("isJetskiLoginGateVisible"));
  assert.ok(composerSrc.includes("loginGateVisible"));
  assert.ok(extSrc.includes("antigravity.reconnect"));
  assert.ok(extSrc.includes('"auth-restricted"'));
});

test("27. Warmup rejects 403 Terms of Service / empty error steps & marks account restricted", async () => {
  const nowMs = Date.parse("2026-12-06T12:00:00Z");
  const rollingIso = new Date(nowMs + 5 * 3600 * 1000).toISOString();

  // 27A: inspectWarmupStepOutcome & isAccountRestrictionErrorMessage
  const tosMsg =
    "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.";
  const errorSteps = [
    { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE", userInput: { userResponse: "hi" } },
    {
      type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
      status: "CORTEX_STEP_STATUS_DONE",
      errorMessage: { error: { userErrorMessage: tosMsg, errorCode: 403 } }
    }
  ];
  const errOutcome = mod.inspectWarmupStepOutcome(errorSteps);
  assert.equal(errOutcome.hasReply, false);
  assert.equal(errOutcome.anyActive, false);
  assert.ok(errOutcome.errorText?.includes("Terms of Service"));

  const restrTos = mod.isAccountRestrictionErrorMessage(errOutcome.errorText || "");
  assert.equal(restrTos.restricted, true);
  assert.equal(restrTos.kind, "tos-disabled");

  const okSteps = [
    { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "DONE", userInput: { userResponse: "hi" } },
    { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "DONE", plannerResponse: { response: "1" } }
  ];
  const okOutcome = mod.inspectWarmupStepOutcome(okSteps);
  assert.equal(okOutcome.hasReply, true);
  assert.equal(okOutcome.errorText, null);

  // 27B: warmupCurrentAccountViaNativeCascade throws on 403 ToS error step, stops before 2nd bucket, & cleans up
  let sendCount = 0;
  let deleteCount = 0;
  let stepMode = "error";
  const mockLs = {
    discoverAllIdeEndpoints: async () => [
      { pid: 9910, port: 49997, protocol: "http", csrfToken: "tok", persistentMode: true, isExtensionHostLs: true, commandLine: "agy.exe --hub" }
    ],
    callJsonRpc: async (method, body) => {
      if (method === "GetUserStatus") {
        return {
          userStatus: {
            email: "tosbanned@example.com",
            userTier: { name: "Google AI Pro" },
            cascadeModelConfigData: {
              clientModelConfigs: [
                { label: "Gemini 4 Hydrogen (Low)", modelOrAlias: { model: "MODEL_HYDROGEN" }, quotaInfo: { remainingFraction: 1, resetTime: rollingIso } },
                { label: "Claude Sonnet 5.5 (Low)", modelOrAlias: { model: "MODEL_SONNET" }, quotaInfo: { remainingFraction: 1 } }
              ]
            }
          }
        };
      }
      if (method === "StartCascade") return { cascadeId: body.cascadeId };
      if (method === "SendUserCascadeMessage") {
        sendCount += 1;
        return {};
      }
      if (method === "GetCascadeTrajectorySteps") {
        if (stepMode === "error") return { steps: errorSteps };
        return { steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", status: "RUNNING" }] };
      }
      if (method === "DeleteCascadeTrajectory") {
        deleteCount += 1;
        return {};
      }
      return {};
    }
  };

  const p27 = mod.resolveOnlyToolsPaths(path.join(testTmpRoot, "home-warmup-err"));
  const svc27 = new mod.SessionService(p27, mockLs, { isAvailable: () => false }, createSilentOutput());

  await assert.rejects(
    () =>
      svc27.warmupCurrentAccountViaNativeCascade({
        expectedEmail: "tosbanned@example.com",
        mode: "gc",
        forceSendWhenTicking: true,
        pollIntervalMs: 5,
        stepTimeoutMs: 200,
        nowMs
      }),
    /Terms of Service/i
  );
  assert.equal(sendCount, 1);
  assert.equal(deleteCount, 1);

  // 27C: warmupCurrentAccountViaNativeCascade rejects on timeout with no model reply (never false-positive!)
  sendCount = 0;
  deleteCount = 0;
  stepMode = "pending";
  await assert.rejects(
    () =>
      svc27.warmupCurrentAccountViaNativeCascade({
        expectedEmail: "tosbanned@example.com",
        mode: "gemini",
        forceSendWhenTicking: true,
        pollIntervalMs: 5,
        stepTimeoutMs: 35,
        nowMs
      }),
    /warmup_timeout/i
  );
  assert.equal(sendCount, 1);
  assert.equal(deleteCount, 1);

  // 27D: extension.ts persists restriction status from warmup failures
  const extSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/extension.ts"), "utf8");
  assert.ok(extSrc.includes("isAccountRestrictionErrorMessage"));
});

test("28. AccountStore downward & upward moveAccountInOrder with interleaved disabled/current + sidebar drag wiring", async () => {
  // 28A: Simulate realistic interleaved index.order (enabled + disabled + middle current account)
  const home = fs.mkdtempSync(path.join(testTmpRoot, "drag-order-"));
  const paths = mod.resolveOnlyToolsPaths(home);
  const store = new mod.AccountStore(paths);

  const a1 = (await store.upsertAccount({ email: "a1@example.com", source: "oauth" })).account;
  const d1 = (await store.upsertAccount({ email: "d1@example.com", source: "oauth" })).account;
  const aCur = (await store.upsertAccount({ email: "cur@example.com", source: "oauth", markCurrent: true })).account;
  const a2 = (await store.upsertAccount({ email: "a2@example.com", source: "oauth" })).account;
  const a3 = (await store.upsertAccount({ email: "a3@example.com", source: "oauth" })).account;
  const d2 = (await store.upsertAccount({ email: "d2@example.com", source: "oauth" })).account;

  store.setAccountDisabled(d1.id, true);
  store.setAccountDisabled(d2.id, true);
  store.reorderAccounts([a1.id, d1.id, aCur.id, a2.id, a3.id, d2.id]);

  // Initial visible order: [cur, a1, a2, a3, d1, d2]
  assert.deepEqual(
    store.getAccounts().map((a) => a.email),
    ["cur@example.com", "a1@example.com", "a2@example.com", "a3@example.com", "d1@example.com", "d2@example.com"]
  );

  // Move top non-current enabled account a1 downward AFTER adjacent a2
  store.moveAccountInOrder(a1.id, a2.id, "after");
  assert.deepEqual(
    store.getAccounts().map((a) => a.email),
    ["cur@example.com", "a2@example.com", "a1@example.com", "a3@example.com", "d1@example.com", "d2@example.com"]
  );

  // Move a2 downward AFTER last enabled account a3
  store.moveAccountInOrder(a2.id, a3.id, "after");
  assert.deepEqual(
    store.getAccounts().map((a) => a.email),
    ["cur@example.com", "a1@example.com", "a3@example.com", "a2@example.com", "d1@example.com", "d2@example.com"]
  );

  // Move a2 upward BEFORE a3
  store.moveAccountInOrder(a2.id, a3.id, "before");
  assert.deepEqual(
    store.getAccounts().map((a) => a.email),
    ["cur@example.com", "a1@example.com", "a2@example.com", "a3@example.com", "d1@example.com", "d2@example.com"]
  );

  // Move a3 upward onto pinned current account (places right after current, before a1)
  store.moveAccountInOrder(a3.id, aCur.id, "after");
  assert.deepEqual(
    store.getAccounts().map((a) => a.email),
    ["cur@example.com", "a3@example.com", "a1@example.com", "a2@example.com", "d1@example.com", "d2@example.com"]
  );

  // Move disabled d1 downward AFTER d2
  store.moveAccountInOrder(d1.id, d2.id, "after");
  assert.deepEqual(
    store.getAccounts().map((a) => a.email),
    ["cur@example.com", "a3@example.com", "a1@example.com", "a2@example.com", "d2@example.com", "d1@example.com"]
  );

  // 28B: Verify direction-aware, cross-group-clamped container drag logic & zero innerHTML in sidebarApp.ts
  const sidebarSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/webview/sidebarApp.ts"), "utf8");
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(sidebarSrc), false);
  assert.ok(sidebarSrc.includes("resolveAccountDropPlacement"));
  assert.ok(sidebarSrc.includes("activeDropTarget"));
  assert.ok(sidebarSrc.includes("pendingRenderAfterDrag"));
  assert.ok(sidebarSrc.includes("dataset.accId"));
});

test("29. Low-risk pacing: warmup cancellable cooldown, conservative refresh pacing & restricted account auto-skip", async () => {
  const nowMs = Date.parse("2026-12-07T02:00:00Z");

  // 29A: Restriction recognition ignores transient network errors and catches ToS / VALIDATION_REQUIRED / 403
  assert.equal(mod.isAccountRestrictedRecord({ isForbidden: true }), true);
  assert.equal(
    mod.isAccountRestrictedRecord({ quotaError: "VALIDATION_REQUIRED: Verify your account" }),
    true
  );
  assert.equal(
    mod.isAccountRestrictedRecord({
      forbiddenReason: "账号已被停用（违反服务条款 403 ToS）"
    }),
    true
  );
  assert.equal(mod.isAccountRestrictedRecord({ quotaError: "403 Forbidden" }), true);
  assert.equal(
    mod.isAccountRestrictedRecord({ quotaError: "cloudcode_request_timeout" }),
    false
  );
  assert.equal(mod.isAccountRestrictedRecord({ quotaError: "ECONNRESET" }), false);
  assert.equal(mod.isAccountRestrictedRecord({ quotaError: "HTTP 502" }), false);

  assert.equal(
    mod.isTosDisabledReasonText("账号已被停用（违反服务条款 403 ToS）"),
    true
  );
  assert.equal(
    mod.isTosDisabledReasonText("Your service has been disabled for violation of Terms of Service"),
    true
  );
  assert.equal(
    mod.isTosDisabledReasonText("需完成 Google 账号安全验证 (VALIDATION_REQUIRED)"),
    false
  );

  // 29B: filterAccountsForBatchRefresh cleanly splits active vs restricted vs disabled accounts
  const split = mod.filterAccountsForBatchRefresh([
    { id: "ok1", isDisabled: false, isForbidden: false },
    { id: "dis1", isDisabled: true, isForbidden: false },
    { id: "tos1", isDisabled: false, isForbidden: true, forbiddenReason: "403 ToS" },
    {
      id: "val1",
      isDisabled: false,
      isForbidden: false,
      quotaError: "VALIDATION_REQUIRED: Verify your account"
    },
    { id: "net1", isDisabled: false, isForbidden: false, quotaError: "cloudcode_request_timeout" }
  ]);
  assert.deepEqual(
    split.eligible.map((a) => a.id),
    ["ok1", "net1"]
  );
  assert.deepEqual(
    split.skippedRestricted.map((a) => a.id),
    ["tos1", "val1"]
  );
  assert.deepEqual(
    split.skippedDisabled.map((a) => a.id),
    ["dis1"]
  );

  // 29C: hasStaleOrExpiredAccountQuota skips restricted accounts so focus/boot checks never spin on them
  assert.equal(
    mod.hasStaleOrExpiredAccountQuota(
      [
        { isDisabled: false, isForbidden: true, quotaUpdatedAt: 0 },
        {
          isDisabled: false,
          quotaError: "VALIDATION_REQUIRED: Verify your account",
          quotaUpdatedAt: nowMs - 60 * 60_000
        }
      ],
      nowMs,
      15 * 60_000
    ),
    false
  );
  assert.equal(
    mod.hasStaleOrExpiredAccountQuota(
      [
        { isDisabled: false, isForbidden: true, quotaUpdatedAt: 0 },
        { isDisabled: false, isForbidden: false, quotaUpdatedAt: nowMs - 20 * 60_000 }
      ],
      nowMs,
      15 * 60_000
    ),
    true
  );

  // 29D: resolveQuotaRefreshPacing enforces conservative background vs manual pacing
  assert.deepEqual(mod.resolveQuotaRefreshPacing("background"), {
    concurrency: 1,
    delayBetweenAccountsMs: 400
  });
  assert.deepEqual(mod.resolveQuotaRefreshPacing("manual"), {
    concurrency: 2,
    delayBetweenAccountsMs: 200
  });
  assert.deepEqual(mod.resolveQuotaRefreshPacing("post-import"), {
    concurrency: 2,
    delayBetweenAccountsMs: 200
  });

  // 29E: normalizeWarmupCooldownSeconds & waitCancellableWarmupCooldown
  assert.equal(mod.normalizeWarmupCooldownSeconds(undefined, 5), 5);
  assert.equal(mod.normalizeWarmupCooldownSeconds(-3, 5), 0);
  assert.equal(mod.normalizeWarmupCooldownSeconds(999, 5), 120);
  assert.equal(mod.normalizeWarmupCooldownSeconds(12.6, 5), 13);

  const zeroWait = await mod.waitCancellableWarmupCooldown({
    cooldownSeconds: 0,
    shouldCancel: () => false
  });
  assert.deepEqual(zeroWait, { waitedMs: 0, cancelled: false });

  const ticks = [];
  let simulatedSteps = 0;
  const fullWait = await mod.waitCancellableWarmupCooldown({
    cooldownSeconds: 2,
    stepMs: 250,
    shouldCancel: () => false,
    onTick: (sec) => ticks.push(sec),
    sleep: async () => {
      simulatedSteps++;
    }
  });
  assert.deepEqual(fullWait, { waitedMs: 2000, cancelled: false });
  assert.equal(simulatedSteps, 8);
  assert.deepEqual(ticks, [2, 1]);

  let cancelAtStep = 0;
  const cancelledWait = await mod.waitCancellableWarmupCooldown({
    cooldownSeconds: 5,
    stepMs: 250,
    shouldCancel: () => cancelAtStep >= 3,
    sleep: async () => {
      cancelAtStep++;
    }
  });
  assert.equal(cancelledWait.cancelled, true);
  assert.equal(cancelledWait.waitedMs, 750);

  // 29F: Schema, controller wiring & Trusted Types DOM assertions
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.equal(
    pkg.contributes.configuration.properties["onlytools.backgroundRefreshIntervalMinutes"].default,
    15
  );
  assert.equal(
    pkg.contributes.configuration.properties["onlytools.warmupCooldownSeconds"].default,
    5
  );

  const extSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/extension.ts"), "utf8");
  assert.ok(extSrc.includes("filterAccountsForBatchRefresh"));
  assert.ok(extSrc.includes("resolveQuotaRefreshPacing"));
  assert.ok(extSrc.includes("waitCancellableWarmupCooldown"));
  assert.ok(extSrc.includes("isTosDisabledReasonText"));
  assert.ok(extSrc.includes("120_000"));

  const sidebarSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/webview/sidebarApp.ts"), "utf8");
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(sidebarSrc), false);
  assert.ok(sidebarSrc.includes("warmupCooldownSeconds"));
  assert.ok(sidebarSrc.includes("isClientAccountRestricted"));
});

test("30. Restricted account UI consistency, AccountStore forbiddenReason cleanup & native retest wiring", async () => {
  // 30A: AccountStore.updateQuotaSnapshot clears stale forbiddenReason when isForbidden becomes false or reason is empty
  const home = fs.mkdtempSync(path.join(testTmpRoot, "retest-clean-"));
  const paths = mod.resolveOnlyToolsPaths(home);
  const store = new mod.AccountStore(paths);
  const { account } = await store.upsertAccount({
    email: "retest-target@example.com",
    source: "oauth"
  });

  store.updateQuotaSnapshot(account.id, {
    isForbidden: true,
    forbiddenReason: "账号已被停用（违反服务条款 403 ToS）",
    quotaError: "账号已被停用（违反服务条款 403 ToS）"
  });
  let loaded = store.getAccountById(account.id);
  assert.equal(loaded?.isForbidden, true);
  assert.equal(loaded?.forbiddenReason, "账号已被停用（违反服务条款 403 ToS）");
  assert.equal(mod.isAccountRestrictedRecord(loaded), true);

  // Clearing with isForbidden: false and forbiddenReason: undefined must remove stale forbiddenReason
  store.updateQuotaSnapshot(account.id, {
    isForbidden: false,
    forbiddenReason: undefined,
    quotaError: undefined
  });
  loaded = store.getAccountById(account.id);
  assert.equal(loaded?.isForbidden, false);
  assert.equal(loaded?.forbiddenReason, undefined);
  assert.equal(loaded?.quotaError, undefined);
  assert.equal(mod.isAccountRestrictedRecord(loaded), false);

  // Also test clearing via empty string forbiddenReason
  store.updateQuotaSnapshot(account.id, {
    isForbidden: true,
    forbiddenReason: "需完成 Google 账号安全验证 (VALIDATION_REQUIRED)"
  });
  store.updateQuotaSnapshot(account.id, {
    isForbidden: false,
    forbiddenReason: "",
    quotaError: undefined
  });
  loaded = store.getAccountById(account.id);
  assert.equal(loaded?.forbiddenReason, undefined);
  assert.equal(mod.isAccountRestrictedRecord(loaded), false);

  // 30B: Controller native retest, ToS preservation & error cleanup wiring
  const extSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/extension.ts"), "utf8");
  assert.ok(extSrc.includes("handleRetestRestrictedAccount"));
  assert.ok(extSrc.includes("retest-restricted-account"));
  assert.ok(extSrc.includes("forceSendWhenTicking: true"));
  assert.ok(extSrc.includes("!isTosDisabledReasonText"));
  assert.ok(extSrc.includes("isAccountRestrictedRecord(a)"));

  // 30C: Sidebar UI consistency & Retest button wiring without unsafe DOM HTML APIs
  const sidebarSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/webview/sidebarApp.ts"), "utf8");
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(sidebarSrc), false);
  assert.ok(sidebarSrc.includes("if (acc.quotaError || accRestricted)"));
  assert.ok(sidebarSrc.includes("!accRestricted"));
  assert.ok(sidebarSrc.includes("retest-restricted-account"));
  assert.ok(sidebarSrc.includes('"复测"'));
});

test.after(() => {
  fs.rmSync(testTmpRoot, { recursive: true, force: true });
});
