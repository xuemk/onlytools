# OnlyTools

专为 **Antigravity IDE（2.5.5+ / 2.9.0 / VS Code 架构）** 打造的多账号管理与无感热切换扩展——开箱默认简体中文、与 **Antigravity 2.0** 账号隔离互不干扰，并辅以历史会话查看/导出 Markdown 与 IDE 专属实时用量监控。

---

## 核心特性

### 1. 多账号集中管理 & 隔离无感热切换（主打核心）

* **与 Antigravity 2.0 彻底隔离 + 凭据自愈**
  * 插件独立保管账号库与加密 OAuth 凭证于 `~/.onlytools/` 与宿主 `SecretStorage`，**绝不修改**桌面端 `~/.antigravity_tools/accounts.json` 或 Antigravity 2.0 的 `Antigravity2AccountManager/vault.json`。
  * **IDE 2.9.0 隔离模式安装即默认开启**：仅在 IDE 扩展宿主进程内注入独立凭证存储策略（`~/.gemini/jetski-standalone-oauth-token`）与独立数据目录 `--app_data_dir=antigravity-ide`，实机下与 2.0 的系统凭据及各自后台进程（`agy.exe --hub` vs `language_server.exe`）完全分离——**任意一端切号都不会踢掉另一端或打断当前对话**。
  * **内置隔离凭据自愈**：针对 2.0 后台刷新 Token 时可能顺带清理 `~/.gemini/jetski-standalone-oauth-token` 的边界场景，插件在 IDE 启动、文件监听 `fs.watch`、窗口聚焦及后台巡检时自动从宿主 `SecretStorage` 补回凭证并热同步；若后台处于 `no_token`，面板也会提示 **「立即恢复登录」**。
  * **随时可开可关**：点击侧边栏右上角 **`● 已隔离 / 待重载 / 共享 / 待同步`** 徽标，或在 **「增强」** Tab 顶部开关卡片、账号页 `⚙` 抽屉中即可一键切换并记住选择。
* **多方式一键纳入全部账号**
  * 支持 **Google OAuth 浏览器登录添加**、粘贴 **`Refresh Token (1//...)`**、捕获当前 IDE 登录账号；
  * 支持从本机 **桌面端 Antigravity-Manager / Antigravity 2.0 账号库** 单向只读一键批量导入，也支持通过配置 `onlytools.autoImportOnStartupOnce` 在启动时自动导入一次并自动重置开关。
* **不重启窗口、不断对话的原位热切号**
  * **IDE 2.9.0**：优先直接写入隔离凭证并触发认证热同步（同时刷新对话模型选择器与配额快照），必要时仅无感重启 IDE 自身的 `agy.exe --hub` 子进程（不重载 IDE 窗口）。
  * **IDE 2.5.5**：走原生宿主协同热切与自动回滚链路，切号全程不断电。
* **双窗口配额看清 & 自动化管理**
  * 清晰区分 **`ULTRA` / `PRO` / `PRO · 试用` / `FREE`** 订阅等级与 AI Credits，双栏展示 **Gemini (`G 5H / G 周`)** 与 **Claude (`C 5H / C 周`)** 剩余百分比及重置倒计时；
  * **G + C 满额批量唤醒计时**：支持直接在账号卡片勾选（或未勾选点「唤醒」后从列表多选，默认自动预选未开始计时的账号），后台逐个原位切号并通过 **Antigravity IDE 原生客户端通道**发起极短对话（自动跳过已在倒计时的桶及无 Claude 权限账号、完成后自动清理临时测试会话并切回原使用账号）；
  * 支持后台定时自动刷新（`⚙` 抽屉可直接切换开关与 1–30 分钟间隔，切窗不会重置倒计时；启动过期补刷 + 对话后自动静默刷新当前号），手动刷新带按钮旋转动画、实时进度 `x/y` 与完成提示；
  * 支持 **按等级筛选、按 Claude/Gemini 额度排序、拖动自定义排序、备注短标签、一键禁用/启用**，以及在额度低于设定阈值时 **自动无感热切至备选账号**。

### 2. 会话查看、导出 Markdown 与辅助增强

* **历史会话预览与结构化 Markdown 导出**
  * **「会话」Tab** 支持按当前工作区 / 仅 IDE / 全部范围浏览与全文检索历史对话，支持在侧边栏直接点击查看会话详细内容与上下文/步骤分布，一键执行 **会话分支（ForkConversation）**、安全删除 IDE 会话或 **导出为格式化的 Markdown 文档**（含思考过程与工具调用明细，不误删 2.0 数据）。
* **IDE 专属实时监控与用量大看板**
  * **「监控」Tab**（及独立大看板）仅统计 IDE 自身本地会话，渐进式异步加载概览、热力图、请求/错误事件、额度统计与费用分布；支持通过 Electron CDP 在 IDE 对话输入框底部挂载 **上下文环、速率、缓存命中与 G/C 双栏配额胶囊**。
* **行为规则与旧版界面补丁（按需开启）**
  * 可选无损管理 `~/.gemini/GEMINI.md` 阶段汇报与并行检索规则区块；旧版 2.5.5 客户端按需提供 Cascade 界面增强补丁。

---

## 📥 最新版本下载

* **当前版本**：`v1.0.0`
* **仓库地址**：[https://github.com/xuemk/onlytools](https://github.com/xuemk/onlytools)
* **直接下载 VSIX 安装包**：[`onlytools-1.0.0.vsix`](./onlytools-1.0.0.vsix)（或前往 [Releases](https://github.com/xuemk/onlytools/releases) 下载）

---

## 新用户安装与配置指南

### 方式一：AI 一键自动安装配置（推荐 · 最少人工操作）

把下方整段提示词复制发送给 **Antigravity 2.0**（或任意带本机终端执行权限的 AI 编程助手），即可全自动完成下载/安装、隔离配置、账号导入、永久启动参数写入并打开 IDE：

````markdown
请帮我在本机 Windows 环境中自动安装并配置 Antigravity IDE 插件 `OnlyTools`（仓库：https://github.com/xuemk/onlytools ）：

1. 定位安装包与安全边界（严禁误操作 Antigravity 2.0）：
   - 先在我的下载目录、桌面或当前工作区查找最新的 `onlytools-*.vsix`；若本机没有，请从 GitHub 仓库 https://github.com/xuemk/onlytools 拉取或下载 `onlytools-1.0.0.vsix`（也可从仓库源码执行 `npm install && npm run typecheck && npm run build && npx --yes @vscode/vsce package --no-dependencies` 构建）；
   - 自动定位本机 `Antigravity IDE` 的安装目录（包含 `Antigravity IDE.exe` 与 `bin\antigravity-ide.cmd`），注意必须严格区分于 Antigravity 2.0（`%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe`），全程严禁终止或重启 Antigravity 2.0 进程。

2. 关闭旧 IDE 窗口并干净安装插件：
   - 若当前有正在运行的 `Antigravity IDE.exe` 进程，仅关闭 `Antigravity IDE.exe`；
   - 使用 `antigravity-ide.cmd --install-extension "<vsix完整路径>" --force` 安装插件；
   - 执行 `antigravity-ide.cmd --list-extensions --show-versions` 确认 `onlytools.onlytools` 已安装成功；若 `~/.antigravity-ide/extensions` 下存在未被 `extensions.json` 引用的旧版残留目录，将其清理。

3. 写入首次免重载隔离配置与一次性账号自动导入（UTF-8 无 BOM）：
   - 确保 `%USERPROFILE%\.onlytools\ide-isolation.json` 存在且 `"enabled": true`；
   - 读取 `%APPDATA%\Antigravity IDE\User\settings.json`（保留我原有的所有配置项），确保包含：
     - `"antigravity.serverArgs"` 数组中包含 `"--app_data_dir=antigravity-ide"`
     - `"onlytools.composerOverlayEnabled": true`
     - 若检测到本机存在 `%USERPROFILE%\.antigravity_tools\accounts` 或 `%LOCALAPPDATA%\Antigravity2AccountManager\vault.json`，一并设置 `"onlytools.autoImportOnStartupOnce": true`（若本机无现有账号库则无需开启此项）；
   - 使用 UTF-8 无 BOM 编码写回 `settings.json`。

4. 永久配置快捷方式启动参数（免手工改属性）：
   - 通过 PowerShell `WScript.Shell` 扫描用户桌面、公共桌面、开始菜单（用户/系统）及任务栏固定栏中所有指向 `Antigravity IDE.exe` 的 `.lnk` 快捷方式；
   - 若快捷方式的 `Arguments` 中未包含 `--remote-debugging-port=`，则在末尾追加 `--remote-debugging-port=0` 并保存（已有则跳过）。

5. 独立拉起 Antigravity IDE 并做启动后自检：
   - 必须使用 WMI `Invoke-CimMethod -ClassName Win32_Process -MethodName Create` 执行 `"<Antigravity IDE.exe路径>" --remote-debugging-port=0`（不要用 `Start-Process`，避免进程随终端回收或继承当前宿主环境变量）；
   - 等待约 10 秒后，只读检查并向我汇报：
     1) `Antigravity IDE.exe` 是否存活、`%APPDATA%\Antigravity IDE\DevToolsActivePort` 是否已生成新端口；
     2) `agy.exe --hub` 进程参数是否已带上 `--app_data_dir=antigravity-ide`；
     3) `settings.json` 中的 `onlytools.autoImportOnStartupOnce` 是否已自动执行并回写为 `false`，以及当前 `.onlytools` 已就绪的账号数量。
````

### 方式二：纯手动安装配置（仅需 3 步）

`OnlyTools v1.0.0` 安装后已**默认显示简体中文**并**默认开启 IDE 2.9.0 独立账号隔离**：

1. **安装扩展并重载一次窗口**
   * 打开 Antigravity IDE → 点击左侧扩展面板 → 右上角 `...` → **从 VSIX 安装 (Install from VSIX...)** → 选择 `onlytools-1.0.0.vsix`。
   * 首次安装后点击右下角提示的 **「立即重载窗口 (生效隔离)」**，重载完成即显示绿色 **`● 已隔离`**。
2. **添加或导入账号并切换**
   * 打开左侧活动栏的 **OnlyTools** 面板：
     * **迁移已有账号**：本机装过桌面版 `Antigravity-Manager` 或 `Antigravity 2.0 账号管理器`，直接点工具栏 **「导入」** 即可单向只读导入；
     * **添加新账号**：点击工具栏 **`+`** → 选择 **「Google OAuth 浏览器登录添加」** 或粘贴 `Refresh Token`。
   * 在账号列表点击任意账号右侧 **「切换」** 即可无感生效。
3. **（可选）开启对话输入框内嵌监控**
   * 切到 **「增强」** Tab → 点击 **「复制启动参数」**（`--remote-debugging-port=0`）；
   * 右键 Antigravity IDE 快捷方式 → **属性** → 在 **「目标(T)」** 末尾加一个**空格**并粘贴 `--remote-debugging-port=0` → 保存后完全关闭并重开一次 IDE 即可永久生效。

---

## 常见问题排查（FAQ）

1. **顶栏右上角显示橙色 `● 待重载`、`● 共享` 或 `● 待同步`，不是绿色 `● 已隔离`？**
   * 刚安装完插件还未重载窗口，或此前主动关闭过隔离，又或后台隔离凭据需要重新同步。直接**点击右上角该徽标**（或前往 **「增强」** Tab 顶部「IDE 2.9.0 独立账号隔离」卡片）按提示点击 **「立即重载窗口生效」** / **「立即恢复登录」** 即可。

2. **首次开启隔离后，IDE 内提示未登录或对话认证异常？**
   * 开启隔离后，IDE 不再读取与 2.0 共用的 Windows 凭据管理器，而是独立读取 `~/.gemini/jetski-standalone-oauth-token`。在 OnlyTools「账号」列表里导入或添加账号后，对要使用的账号点击一次 **「切换」** 即可自动写入并完成热同步。

3. **对话输入框底部没有内嵌胶囊，或显示“输入框监控待激活”？**
   * 说明当前打开的 IDE 窗口启动时未携带 `--remote-debugging-port=0`。
   * **常见原因**：Windows **任务栏固定图标是一份独立快捷方式拷贝**，只修改桌面快捷方式不会自动同步到任务栏旧图标。请先右键任务栏图标选择 **「从任务栏取消固定」**，再把已加好 `--remote-debugging-port=0` 的桌面快捷方式重新拖到任务栏固定，随后完全关闭所有 IDE 窗口重新打开即可（可在「增强」Tab 点 **「重新检测」** 确认）。

4. **同时运行 Antigravity 2.0 和 Antigravity IDE，两边互相切号会顶号吗？**
   * 只要面板右上角显示绿色 **`● 已隔离`**，两者的数据目录（`~/.gemini/antigravity-ide` vs `~/.gemini/antigravity`）、进程树及账号加密存储彼此独立，任意一端热切都不会踢掉另一端的活跃对话。
   * **特殊边界（已内置自动自愈）**：`antigravity2-manager` 本身只读写 Windows 凭据管理器 `gemini:antigravity`，但 Antigravity 2.0 官方后台 `language_server.exe`（`compositeTokenStorage`）在重启刷新 Token 时可能会顺带清理 `~/.gemini/jetski-standalone-oauth-token`。为此 **OnlyTools 已内置启动校验 + 文件监听 + 窗口聚焦自愈机制**：发现隔离凭证被外部清理后，会立刻从宿主 `SecretStorage` 自动补回并热同步；若后台一度进入 `no_token`，面板也会提示 **「立即恢复登录」**，一键点击即可恢复。
   * 注意：若两端恰好登录同一个 Google 账号，配额本身在云端共享，且避免在另一端对该账号点官方 `Sign Out`（管理器/OnlyTools 切号仅替换本地凭证，不会吊销云端 Token）。

5. **账号卡片提示 `invalid_grant` / `403` / 额度获取失败？**
   * 该账号的 Refresh Token 已失效或需重新授权。点击该账号卡片右下角的 **「重登」** 按钮完成一次 OAuth 登录即可原地恢复；失效的非当前账号可在工具栏 `⚙` 抽屉中一键清理。

6. **如何关闭隔离，恢复与 Antigravity 2.0 共用系统凭据？**
   * 点击面板右上角 **`● 已隔离`** 徽标（或在 **「增强」** Tab 顶部关闭「IDE 2.9.0 独立账号隔离」开关）→ 确认关闭 → **「立即重载窗口」** 即可。关闭状态会被持久化记住，下次启动不会强制重新开启。

---

## 本地构建、测试与打包

```powershell
npm install
npm run typecheck
npm run build
npm test
vsce package --no-dependencies -o onlytools-1.0.0.vsix
```

---

## 致谢 / Acknowledgements

* 感谢 [LINUX DO](https://linux.do/) 社区佬友们的建议、测试与支持！
* Special thanks to the [LINUX DO](https://linux.do/) community for feedback and support.

---

## 📜 开源协议

本项目基于 [MIT License](./LICENSE) 完全开源。
