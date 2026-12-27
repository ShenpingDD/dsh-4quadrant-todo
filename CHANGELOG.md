# 版本历史 / Changelog

本文件记录面向使用者的变化。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [2.4.0] — 2026-12-27

### 变更
- 适配 DeepSeek Harness 0.4.0-rc.1：`engines.dsh` 从 `^0.3.0-rc.2` 放宽为 `>=0.3.0-rc.2 <0.5.0-0`，同时覆盖 0.3 与 0.4。
- Timer 服务迁移到 `std:timer`（0.4.0 起 `timer` 服务键与 `ctx.timer` 已移除）：客户端 `inject` 里的 `'timer'` 改为 `'std:timer'`，`ctx.timer.interval(...)` 改为 `ctx.std.timer.interval(...)`；Host 侧 `ctx.get('timer')` 改为 `ctx.get('std:timer')`。`@deepseek-ai/cordis-plugin-timer` 仍随宿主提供，只是服务键变为 `std:timer`。
- 核对 0.4.0-rc.1 源码后确认无需改动的接口：`ctx.sessions.create/using`、`ctx.uiWorkspace.openSession`、`ctx.layout.selectPanel`、四个客户端插槽，以及 Host 的 `approval/request`、`user-questions/request`、`webServer`、`connection`。
- 离线测试脚本里的宿主替身同步改为 `std:timer`（`verify-api-v2` 63/63、`verify-host-rules` 41/41、`audit-static` 9/9、`verify-cli-resolution` 7/7）。

## [2.3.1] — 2026-12-26

### 变更
- 首次发布到 npm：`dsh plugin --profile web add dsh-4quadrant-todo`（此前只能从 GitHub 安装）。README 快速开始补充 npm 安装方式，并加上 npm 版本徽章。

## [2.3.0] — 2026-12-15

### 变更
- 适配 DeepSeek Harness 0.3.0-rc.2：`engines.dsh` 从 `>=0.2.2-rc.1 <0.3.0-0` 改为 `^0.3.0-rc.2`。功能代码没有破坏性改动——0.3.0 仍支持原来的客户端模块加载格式与 React 19，四个插槽（`sidebar.panellist`、`main`、`conversation.input.dock`、`shell.overlay`）在 0.3.0-rc.2 桌面端实测全部 active。

### 新增
- `lark-cli` 的查找顺序：`LARK_CLI` 环境变量 → 飞书官方连接器（`@deepseek-ai/dsh-feishu`）配置的 `binDir` → 连接器默认的 `@larksuite/cli` 包 `bin/` → PATH。装了飞书连接器后，本插件直接复用它自带的 lark-cli 与登录态，不必再单独全局安装。
- 新增 `tests/host-rules/verify-cli-resolution.mjs`（7/7 通过）。

### 修复
- 两处“安装 lark-cli”的提示把包名写成了不存在的 `@larksuite/lark-cli`，改为 `@larksuite/cli`，并提示可在「插件 → 连接器 → 飞书」安装连接器。

## [2.2.3] — 2026-11-24

### 安全
- 插件自己的 26 条 HTTP 路由现在会先过宿主的访问检查。宿主只把 `/api` 前缀的请求交给 `connection.requestRejection`（先看 `Host` / `Origin` 是否可信，再要一个已登录浏览器的会话），而这些路由是插件自己按 exact 路径注册在 `/plugins/dsh-4quadrant-todo` 下的，此前绕过了那道检查：同一个本机端口上，浏览器里任意一个网页都能读快照、建待办、触发同步。收录时维护者在描述里加了一句提醒，这条改动是把它去掉的前提。
- 检查分两道，都在 `wrap()` 里统一执行：
  - **同源检查**：`Host` 必须是本机回环（或宿主 `connection.trustedHosts` 里声明的名字），`Sec-Fetch-Site: cross-site` 直接拒，`Origin` 出现时必须与 `Host` 同源，`Origin: null` 与解析失败也拒；没有 `Origin` 的请求（命令行、同步脚本、桌面端代理）照常放行。
  - **宿主 gate**：只对带 Cookie 的请求执行，那是浏览器会话的特征；gate 判 401 / 403 就把同一个状态码返回去。同步脚本是 Node 进程、不带 Cookie，不受影响。
- 桌面端（`dsh-app://` 页面）跳过第二道，理由与市场里同类插件一致：还没在真实桌面端量过页面请求是否携带 gate 认得的那份会话，盲开会把面板自己锁在外面。第一道在桌面端同样生效。
- 新增用例 C23（跨站 Origin、跨端口 Origin、`Origin: null` 都 403，同源 Origin 放行）、C24（不带 Origin 的本机调用照常 200），`verify-host-rules` 41/41。

### 变更
- 仓库根新增 `screenshots.json` 与 `assets/screenshots/board-and-feishu-sync.png`（四象限面板 + 飞书同步），插件市场的详情页按它展示截图。

## [2.2.2] — 2026-11-21

### 修复
- 「自动 / 手动」标注在桌面端重载后会失真：之前靠内存里最近一次自动跑的时间去猜，宿主一重载就丢。现在 `scripts/feishu-sync.mjs` 接受 `--source auto|manual`，把触发来源随 `lastRunAt` 一起写进 `sync-state.json`，宿主定时器传 `auto`，面板按钮与命令行默认 `manual`，`/sync/status` 的 `autoSync.lastSource` 直接读文件，重启后也准。
- 新增用例 S22（脚本 `--source auto` 跑完，状态里 `lastSource=auto`），`verify-api-v2` 63/63。

## [2.2.1] — 2026-11-21

### 新增
- 策略段新增两行时间信息，让「到底什么时候同步过、下一次什么时候」不用猜：
  - **上次同步**：最近一次同步的绝对时间 + 相对时间（如「已过 12 分钟」），并标注是「自动」还是「手动」；
  - **下次自动同步**：按「上次同步 + 间隔」算出的计划时间 + 倒计时（如「还有 3 分钟」），真跑时徽标变「正在同步」。
  - 对话框开着时每 20 秒刷新一次状态，倒计时会自己走，不用关掉重开。
- `/sync/status` 的 `autoSync` 增加 `lastSyncAt`（含手动同步）与 `lastSource`（`auto` / `manual`）；`nextRunAt` 在从未同步过时按「现在 + 间隔」给出，避免显示空白。
- 新增用例 S21：断言 `lastSyncAt` 存在、`lastSource` 为 `manual`、`nextRunAt = lastSyncAt + 间隔`（`verify-api-v2` 62/62）。

## [2.2.0] — 2026-11-21

### 新增
- 面板「同步策略」段：把原先写死在脚本里的规则摆到界面上，并可直接修改——
  - **同步方向**：`双向同步`（默认）/ `只推送：本地 → 飞书` / `只拉取：飞书 → 本地`；
  - **两侧都改过时**：`以较新修改的一方为准`（默认）/ `以本地为准` / `以飞书为准`；
  - **自动同步间隔**：`关闭 / 每 5 / 15 / 30 / 60 分钟`；
  - 段末显示「当前生效：…」，改完点「保存策略」，下一轮同步（手动或自动）立即按新规则执行。
- `sync-config.json` 新增 `strategy` 字段（缺省 `{ conflict: 'newer', direction: 'both' }`，与 2.1.x 行为完全一致）；`/sync/status` 回显生效值。
- 新增用例 S17（策略存取）、S18（非法策略 400）、S19（只推送模式不拉取飞书独有任务）、S20（冲突策略选「以本地为准」时推本地），`verify-api-v2` 61/61。

### 说明
- 删除语义固定、不随策略变化：本地删除只移出对应清单，飞书任务保留；飞书侧移出或删除只解除对应关系。
- 单向模式下反向的变化不会写回，计入统计行的「跳过」，便于看出策略确实生效。

## [2.1.2] — 2026-11-21

### 修复
- 换象限不再"只改本地"：飞书没有"改清单"的接口，之前用 `task tasks patch` 传 `tasklists` 被飞书拒绝（`code 99992402`），任务实际没动。现在改成两步——`POST /task/v2/tasks/{guid}/add_tasklist` 加进目标清单，再 `POST /task/v2/tasks/{guid}/remove_tasklist` 移出原清单；任一步失败会整体报错，不会留下"两个清单都有"的中间态。
- 本地删除任务时只把任务移出对应清单（任务本身保留在飞书），不再错误调用「改清单」。
- 象限变化单独就能触发同步：以前只有标题/截止/完成变了才算变化，拖一下象限会被判为「未变化」跳过。现在本地换象限推送、飞书侧移动清单拉取，两条方向都能识别。
- 新增用例 S16：断言换象限时先 `add_tasklist` 再 `remove_tasklist`，且状态写回新象限（`verify-api-v2` 57/57）。

## [2.1.1] — 2026-11-21

### 修复
- 一轮同步里新建的飞书任务会被同一轮的第二阶段误判成「飞书侧已消失」而解除映射：表现为首次同步的统计里多出「跳过 N」，映射要等下一轮靠同名认领才恢复。现在新建任务会即时登记进本轮的任务表，第二阶段也只处理本轮开始前就存在的映射。

### 新增
- 面板「自动同步」：可选 `关闭 / 每 5 / 15 / 30 / 60 分钟`，选完随「保存映射」一起生效；宿主每分钟检查一次间隔，到点自动跑一轮真同步。身份过期或四个象限没配齐时静默跳过，不会写入半成品。
- `/sync/status` 新增 `autoSync`（enabled、intervalMinutes、nextRunAt、lastAt、lastResult）与 `host.base`；新增用例 S14、S15（`verify-api-v2` 56/56）。

## [2.1.0] — 2026-11-21

### 新增
- 面板右上角「飞书同步」：显示 `lark-cli` 安装状态与版本、飞书账号状态与缺失的授权范围，可直接生成一次性授权链接（含终端 ASCII 二维码），确认后自动检测并刷新。
- 四个象限到飞书任务清单的映射可以在面板里用下拉选择，支持「帮我创建四个清单」一键在飞书建好并写回映射。
- 「立即预演」「立即同步」直接调起同步脚本，并显示上次同步时间、已映射条数与 `sync.log` 尾部。
- 宿主新增 7 条 `/sync/*` 路由（总数 26 条），说明见 `docs/api-v2.md` 第 13 节。

### 修复
- 同步脚本不再把宿主地址固定为 `127.0.0.1:3080`：支持 `--api` 与 `DSH_TODO_API`，面板触发时由宿主按当前请求的 host 回填，桌面端随机端口可用。
- 数据目录回退改用系统家目录（此前用 `USERPROFILE`，在 macOS/Linux 上会得到相对路径 `.dsh`）。
- 同步脚本支持 `--data-dir`、`LARK_CLI` 环境变量与 `--list-tasklists`（列出清单名与 guid，省去手抄）。
- README 删掉从未生效的 `intervalMinutes` 说明，改为「脚本不管调度，用 DSH 自动化任务或系统计划任务定时执行」。

## [2.0.3] — 2026-11-21

### 新增
- `package.json` 声明 `engines.dsh`：`">=0.2.2-rc.1 <0.3.0-0"`。此前 README 写了版本门槛但包内没有声明，宿主无法在安装期拦下旧版本，只能等运行期报错。

### 修复
- POSIX 上宿主约束用例 C21 补上「数据目录也设只读」的判定：目录可写时，仅把文件设为只读仍可用 rename 覆盖，原用例在 macOS/Linux 上会漏判。

## [2.0.2] — 2026-11-21

### 修复
- 宿主套件在 macOS/Linux 上全绿（此前按 Windows 语义判定，跨平台会误报）。

## [2.0.1] — 2026-11-21

### 新增
- README 补 `--profile desktop` 用法与桌面端安装步骤。
- `tests/cdp-harness.mjs` 的浏览器路径、CDP 端口、宿主地址、宿主日志路径支持环境变量覆盖：`DSH_TEST_BROWSER`、`DSH_TEST_CDP_PORT`、`DSH_TEST_ORIGIN`、`DSH_WEB_LOG`。默认值仍保留最初开发机（Windows）的取值。
- 插件数据目录兼容 `HOME`，不再只认 `USERPROFILE`。

## [2.0.0] — 2026-11-21

### 新增
- 首次发布：DeepSeek Harness 侧栏的四象限待办中心（艾森豪威尔矩阵看板、拖拽换象限、提醒）。
- 与飞书 / Lark 任务清单双向同步（`/sync/*` 接口与 `scripts/feishu-sync.mjs`）。
- 把会话里尚未确认的事项一键转成待办。
- 自带宿主约束与 API 用例：`tests/host-rules/`（含 `audit-static.mjs`）、`tests/verify-api-v2.mjs`。
