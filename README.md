# Deep Connect Pro

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

多台 DSH **登录同一个 DeepSeek 账号、安装 Deep Connect（v5.5.5+）** 就自动登录同一个 Deep Connect——不需要密钥、口令或邀请链接：

- **登录即账号** —— DeepConnect 没有独立的密钥或口令：只要各设备的 DSH 登录同一个 DeepSeek 账号并安装本插件，就会自动进入同一个 DeepConnect；在 DSH 里登录、切换或退出账号时，DeepConnect 实时跟随。
- **同账号自动互联** —— 设备用账号在本机推导出的加解密密钥自行发现彼此（同一线协议即可，不要求版本号逐位相同）；第一台在线且带 `cloudflared` 的设备自动托管一个公网中继站，其余设备自动加入，不再需要手动生成或粘贴邀请链接。
- **会话索引互见** —— 每台机器把本地会话的索引（标题、时间、消息数、最近几句提问、任务计数）
  加密广播给同账号设备。
- **完整对话可读** —— 对端一出现，索引里的每条会话正文都会被自动拉下来，点开即读、离线可看；记得空间默认 **1 GB**，超出时自动清理最早缓存。
- **任务状态一致** —— todo / goal / 团队任务本身就是会话日志里的事件，跟着会话一起同步，
  索引行上直接显示「待办 N / 完成 N / 目标 / 团队 N」。
- **远程协助** —— 在 B 机控制 A 机开着的对话：发消息、插话，或远程给出命令；接收端可一键关闭远程协助。
- **接续到本机对话** —— 在对端会话行点「接续」（或打开对话后点「接续到本机」），A 的完整对话会连同事件日志复制成 B 上的一条新会话，并**直接打开 B 的本机对话页**：远程设备的对话就显示在你的对话框里，可以用 B 的模型和工具接着干；A 上那条原样保留。也可以选择「接续并执行」在本机自动接着跑原任务。
- **设备栏** —— 自动识别并显示每台设备的型号、系统与添加日期。
- **中继只见密文** —— 发现与中继都只看到频道哈希和密文；密钥由每台设备从同一个账号在本机推导，从不上传。

```
  A 机 (DSH)                                    B 机 (DSH)
  ┌──────────────┐                              ┌──────────────┐
  │ deep-connect │◀── 同源 /api ── 浏览器        │ deep-connect │◀── 同源 /api ── 浏览器
  │  Host 半     │                              │  Host 半     │
  └──────┬───────┘                              └──────┬───────┘
         │ WSS（密文）                                    │ WSS（密文）
         └──────────────► dsh-connect-relay ◄────────────┘
                    云端，零依赖单文件
              只见 channel 哈希与不透明密文
```

浏览器**永远只连本机**：面板读写本地 Host 的同源路由，本地 Host 再走中继去另一台机器。
所以浏览器侧不需要新认证、不跨源、不接触 channel。

---

## 快速开始

### 1. 在每台机器上装插件（一行命令）

已经装好本仓库的机器上不需要这一步；**新机器**直接运行。

首选（jsDelivr CDN，国内实测可达）：

```bash
curl -fsSL https://cdn.jsdelivr.net/gh/zengpu987-ctrl/dsh-deep-connect@v5.5.5/install.sh | bash
```

备选（任选其一，都是同一个脚本）：

```bash
# 同上，但不带版本号（会取 main 上的最新安装器）
curl -fsSL https://cdn.jsdelivr.net/gh/zengpu987-ctrl/dsh-deep-connect@main/install.sh | bash
# GitHub 镜像
curl -fsSL https://gh-proxy.com/https://raw.githubusercontent.com/zengpu987-ctrl/dsh-deep-connect/main/install.sh | bash
# GitHub 直连（国内时通时断，带重试）
curl -fsSL --retry 5 --retry-all-errors https://raw.githubusercontent.com/zengpu987-ctrl/dsh-deep-connect/main/install.sh | bash
```

安装器只要求 `curl` + `tar` +（`node` 或 `python3` 之一，用来改 profile 的 JSON）。
macOS 自带 `python3`，因此没装 Node 的机器也能直接跑。

脚本内部的仓库下载也按实测顺序做了多路回退（codeload → ghproxy.net → gh-proxy.com → github.com）。

脚本会：优先从镜像下载仓库到 `~/.dsh/plugins/dsh-deep-connect` → 链接进 DSH 的
`desktop` profile → 写依赖、bundle 列表和 Loader 配置行。
**改任何文件前都会备份**，重复运行是幂等的。装完**完全退出并重开 Harness**。

每个 Release 还附带一个预编译包 `dsh-deep-connect.tgz`（由 [`.github/workflows/release-tarball.yml`](.github/workflows/release-tarball.yml) 打包，文件名不带版本号）。插件市场用它做免构建安装：

```sh
dsh plugin --profile web add "https://github.com/zengpu987-ctrl/dsh-deep-connect/releases/latest/download/dsh-deep-connect.tgz"
```

新版本发 Release 时该资产会被同名覆盖，所以这条链接永远指向最新版，市场条目不需要跟着改。

想连中继地址一起写进去（这样面板里不用再填）：

```bash
# 注意：变量要放在 bash 前面（管道左侧只作用于 curl），或者先 export。
curl -fsSL https://cdn.jsdelivr.net/gh/zengpu987-ctrl/dsh-deep-connect@v5.5.5/install.sh \
  | RELAY_URL=http://172.20.10.12:8790 bash
```

等价写法：`export RELAY_URL=http://172.20.10.12:8790; curl ... | bash`。

非默认 profile（如 `web`）加 `PROFILE=web`；DSH 装在别处加 `DSH_HOME=/path/to/.dsh`。

### 2. 同账号自动登录（v5.5）

装好并打开 Harness 后，每台机器在 DSH 里登录**同一个 DeepSeek 账号**并安装 **Deep Connect v5.5.5+**：

1. **账号就是登录凭据** —— DeepConnect 直接使用当前登录的 DeepSeek 账号，在本机推导加解密密钥（PBKDF2-HMAC-SHA-256）和频道哈希，从不上传；不需要你输入任何密钥、口令或邀请链接。旧版本配置里残留的 `secret` 会被忽略并自动清除。
2. **自动发现与选主** —— 同一账号、同一线协议的设备通过加密公告发现彼此；第一台有公网入口（`cloudflared`）的设备自动托管中继，其余设备自动加入。插件版本号不参与分房：协议兼容（v5.5.0+）的不同插件小版本也在同一个房间。
3. **实时跟随 DSH 登录状态** —— 在 DSH 里登录、切换或退出 DeepSeek 账号（桌面端或终端 CLI 写入同一凭据库都算），DeepConnect 会自动重新推导密钥并加入/退出房间，无需重启 Harness，也无需手动点「重新连接」。

> 没有 `cloudflared` 的设备仍可加入别人的公网中继；若所有设备都没有公网入口，自动互联会提示无法托管中继。可以在 Loader 行的 `relayUrl` 里固定一个自建中继（见 [relay/DEPLOY.md](relay/DEPLOY.md)）——它只决定传输端点，房间与密钥仍由 DeepSeek 账号决定。
>
> 默认发现服务是 `https://ntfy.sh`；可在 Loader 配置的 `discoveryUrl` 指向自建兼容服务。

> v5.5.0 起，面板里的「共享口令 / 访问令牌 / 邀请链接」入口已移除；手动邀请链接与口令模式退役，不再作为登录方式。自建中继只通过 Loader 配置或服务端部署接入。

---

## v5.5.5 · Insik：点「接续」，把远程对话直接接到本机对话框

- **对端会话行新增「接续」**：在 DeepConnect 设备栏选中另一台设备，远端会话行上的「接续」按钮会把这台设备上的完整对话（全部事件日志）复制成本机的一条新会话，并**直接切换到本机 DSH 的对话页**——远程设备的对话立刻显示在你的对话框中，可以直接继续输入、用本机模型和工具接着工作。原会话仍保留在远端设备上。
- **阅读器底部**：「接续到本机」只复制并打开本机对话；「接续并执行」在复制并打开后，还会在本机自动启动一轮执行，把原任务接着跑下去。任务列表里的「接力到本机」同样会落到本机对话页。
- **在选定的本机工作区继续**：可在阅读器底部选择本机工作区（或默认目录），新会话会挂到所选工作区。
- **回退提示**：如果当前宿主版本无法自动切换会话，仍会在面板保留「已接续为本机会话 …」的提示，可以从会话列表里打开；列表视图现在也会显示这类状态提示。
- **版本/协议**：`5.5.5`（代号 Insik）/ protocol `4`；最低版本仍为 `5.5.0`，已有的 5.5.x 设备无需重新登录，升级后即可使用「接续」。

---

## v5.5.0 · Ink：登录就是 DeepSeek 账号，不再需要任何密钥

- **只用账号登录**：移除共享口令、访问密钥、邀请令牌作为登录方式；`establishKey` 只接受当前 DSH 登录的 DeepSeek 账号，旧配置里的 `secret` 自动删除。两台设备只要在 DSH 登录同一个账号并安装本插件，就会进入同一个 DeepConnect。
- **跟随 DSH 登录状态**：监听 `deepseekAccount.watch`（含身份变化）与 `deepseek-account/signed-out`、`deepseek-account/session-expired`、`credentials/record-updated`（例如终端 CLI 登录写入共享凭据库），登录、退出、切换账号会自动重新推导密钥并重启发现与中继——无需重启 Harness，也无需输入任何密钥。
- **同账号不再看版本号**：发现频道按「账号频道 + 线协议」划分，不再把插件版本写进频道名或过滤条件；同一协议的不同插件构建可以互通，不同协议仍被隔离。
- **未登录就是未登录**：面板不再显示密钥指纹、口令、令牌、邀请链接输入；未登录 DeepSeek 账号时显示明确的登录提示，登录后自动出现同账号设备。
- **Ink 视觉**：面板加入一层不拦截指针事件的淡墨晕染与笔锋细线（全部取自 DSH 主题 token，浅/深色自动适配）。
- **版本/协议**：`5.5.0`（代号 Ink）/ protocol `4`；最低版本 `5.5.0`。旧版口令/邀请令牌不再能代替账号登录。

---

## v5.0.0：同账号自动互联、远程协助与 1 GB 记忆空间

这轮把"配对"从人工邀请改成同账号自动完成，同时把面板收成 DSH 的原生风格：

- **同账号自动互联**：登录同一个 DeepSeek 账号 + 同一版本即可发现；账号密钥推导、信道哈希、端到端密文不变。版本进入发现频道名与公告载荷，旧版本不会误配。
- **自动中继选主**：发现公告里带上可托管的公网中继站；按站点启动时间做稳定选主，掉线后重新选主。手动中继站保留为高级后备。
- **设备栏**：自动识别设备型号/系统（macOS `hw.model` + 芯片、Linux DMI、Windows WMI/CPU，失败回退 CPU），并显示每台设备的添加日期；添加日期落在本地 `peers.json`，不随对端改名丢失。
- **远程协助**：远端阅读器就是控制台——可以发消息、插话（steer）或发命令；设置里新增「允许远程协助」，关闭后接收端拒绝所有远端输入。
- **对话接手到本机工作区**：远端对话可复制到本机**指定的工作区**并立即"接手并继续"；新会话的 cwd 就是该工作区路径，且会 `attachSession` 到工作区，从而出现在对应工作区的会话列表里。远端原会话不动。
- **记忆共享升级**：共享对话正文的本地缓存上限默认 **1 GiB**；面板实时显示已用/上限，超出时按最旧写入时间自动淘汰。
- **界面**：移除 4.1–4.3 的磨砂玻璃/流动色场/星球主题，改用 DSH 原生 token、扁平卡片与常规圆角；设备型号、添加日期、记忆用量和自动发现状态直接显示在侧栏与详情里。
- **版本/协议**：`5.0.0` / protocol `4`；低于 `5.0.0` 的旧客户端会被封停或被中继站拒绝，避免新旧语义混用。
- **验证**：`tools/deep-connect-e2e.mjs` 增加工作区接手、设备型号/添加日期、1 GiB 记忆空间与远程协助标志检查；新增 `tools/discovery-check.mjs`（本地假 ntfy，同账号发现/错密钥/跨版本隔离）。

---

## v4.3.0：星球主题

Deep Connect 面板换成深空蓝紫的星球主题：

- **星空底**：两层视差星点（径向渐变，不依赖图片/画布），缓慢闪烁。
- **星云与行星**：右上大行星带环、左下小行星、右下迷你行星，各自按不同周期漂浮；
  所有颜色仍取自 `--dsw-*` 主题 token，浅色/深色跟随应用。
- **不挡操作**：整层 `pointer-events:none`、`aria-hidden="true"`，设备栏、会话、按钮完全可点。
- **减弱动态**：`prefers-reduced-motion` 下所有漂浮与闪烁停止。

配套的 DSH 开机动画是独立插件，见工作区 `dsh-cosmos-launch`（安装到 profile 后生效）：
启动时星点从中心爆开、星云成形、行星落位，约 4.2 秒后自动进入界面；右下角可「跳过」，
设置里可关闭或立即重播，减弱动态时缩短为不到 1 秒。

---

## v4.2.0：互联更稳、加入后不再掉出、界面更灵动

稳定性（这轮主要工作）：

- **中继站看护（watchdog）**：主持人每 20 秒检查本机中继；进程崩了/被杀了，就**在同一端口、用同一个邀请令牌**原地重启。
  隧道指向的端口没变，所以**邀请链接对其它设备仍然有效**，不需要重新加入。日志里会看到
  「同一端口重启（邀请链接不变）」。
- **加入方永不自动退出**：成员关系只由「退出中继站」清除。链路断了会一直重试；
  如果断开超过 90 秒，Host 会主动 `nudge()` 一次，跳过 60 秒的指数退避，立刻重连。
- **成员持久化**：加入方的地址/令牌/角色写进配置，插件更新、DSH 重启自动重连；
  主持人重启时先尝试接续 detach 进程，接不上就自动重建（v4.0.4 起）。
- 顺带修了 e2e 里手机下发命令的偶发失败：测试在切换记忆共享后会等 A 重新连上再下发，
  不再靠运气；这也验证了「切换设置引起的短暂断线会自动恢复」。

界面（灵动版）：

- **流动色场**：两层模糊光斑在背景里缓慢漂移（20s 往返），像极光一样铺在磨砂玻璃下面。
- **入场节奏**：会话行、设备项、任务卡、阅读器气泡逐条上浮淡入（35ms 递进）。
- **呼吸在线灯**：已连接的绿点带柔和的呼吸光环。
- **弹性控件**：页签、开关用回弹曲线；按钮按下缩到 97%；设备项悬停右移 2px。
- **输入聚焦光晕**：编辑器聚焦时边框与光晕一起亮起。
- 全部动画在 `prefers-reduced-motion` 下关闭；颜色仍只来自主题 token。

测试：relay 40、station **20**（新增看护重启：杀进程后同端口同令牌恢复）、e2e 116、client 112。

---

## v4.1.0：磨砂玻璃界面 + 会话搜索 + 全功能核查

界面重做（全部走主题 token，无硬编码颜色）：

- **磨砂玻璃材质**：设备栏、会话行、任务卡、阅读器气泡、设置卡、输入框、命令卡统一
  `backdrop-filter: blur() saturate()` 叠在分层渐变底色上，带内高光与柔和投影；
  不支持模糊的环境自动退回不透明底色。
- **圆润圆角**：设备栏 24px、卡片 20px、输入框/按钮/标签 14–999px；
  按钮改胶囊形并加了抬起动效；滚动条改成细圆角。
- **层次与动效**：顶部栏半透明悬浮、设备项选中用品牌色渐变、对话/轨迹页签是胶囊分段控件；
  `prefers-reduced-motion` 下全部过渡关闭。
- **会话搜索**：主区新增搜索框，按标题、提示词、任务正文、会话 id 过滤（本地即时，不发网络请求）；
  设备栏每个设备多了「待办数量」小徽章，一眼看出哪台还有活。
- **配色自适应**：浅色/深色都沿用 DSH 的 `--dsw-*` 变量，切换主题不用改插件。

功能核查（本版全绿）：relay 40、station 17、e2e 116、client 112。上一轮修好的投递、插话、
发布命令（v4.0.5）与 v4.0.4 的实时/调用行/自动重建都在回归覆盖内。

---

## v4.0.5：跨机指令真的能落地——接力在本机跑、插话被服从、命令带工作区与模型强度

v4.0.4 及以前，**从另一台机器发过来的任何输入都进不了对端**。根因是一行签名：

```js
async prompt(request, signal) { signal.throwIfAborted(); /* … */ }
```

Host 的 Remote 方法由传输层补第二个参数 `AbortSignal`，而插件是**进程内直调**：
`sessionController.prompt(request)` 少传了 signal，于是在 `throwIfAborted` 处必抛
`TypeError: Cannot read properties of undefined (reading 'throwIfAborted')`，
被 `servePrompt` / `serveTask` 的 catch 吞成 `accepted:false` 回给发送方。
插话、发布命令、手机下发共用这条路径，因此全部失效——而 e2e 一直全绿，
是因为测试桩的 `prompt` 不看第二个参数（4.0.5 起桩会抛同样的 TypeError，回归跑得出来）。

同版把三件事按使用方的语义补齐：

- **接力到本机 = 在本机把任务跑一遍。** 继承完事件日志后立刻向新本机会话投递一条
  「接力到本机，请把它完整跑一遍」的指令（附原任务正文），由本机的模型和工具真正执行；
  阅读器里的「继承到本机」仍是纯复制。回执带 `ran` / `task` / `runError`。
- **插话必须被听。** 仍走 `steer`，但对端回执带回**实际生效的投递方式**：只有真的进了
  运行中的那一轮才显示「已插话」，否则显示「已排队」，不再把排队冒充成插话。
- **发布命令带工作区与模型强度。** 对端的工作区列表与默认目录随索引广播；命令卡多了
  「对端工作区 / 模型强度 / 思考强度」三个下拉（默认取**本机**当前模型）。对端用
  `create({ workspaceId })` 落进指定工作区，再 `selectModel(…)` 装上本机选的模型强度，
  最后才投递任务；模型不可路由会明确失败，不静默降级。

兼容性：线协议仍是 v3，新增字段是**附加**的。4.0.4 的对端会忽略
`workspaces` / `model` / `workspaceId`，命令仍按它自己的默认目录与默认模型执行；
但 4.0.4 作为**接收方**依旧拒收一切输入（根因在接收方），所以两端都要升到 4.0.5。
对端偏旧时，失败信息会直接点明「对端插件低于 4.0.5」。

验证：`relay-smoke` 40 项、`client-check` 109 项、`deep-connect-e2e` 116 项，全过。

---

## v4.0.4：五项承诺的核实与补齐

逐条对照 4.0.x 的实现与测试，这一版补了三处真实缺口：

| 承诺 | 现状 | 证据 |
|---|---|---|
| 点检查更新直接装 | ✅ | 面板按钮 → `update-install`；下载 codeload（4.6 MB 实测）→ `tar` 解包 → 覆盖 `plugin/`；面板提示重启。客户端测试断言按钮发的是 `update-install` 而不是命令文本。 |
| 对话/轨迹分开 | ✅ | 阅读器两页签；`tool/call` 现在单独成行并标注「调用」（此前会落进普通 turn 的兜底标签）。 |
| 实时看进程 + 插话 | ✅ | 远程阅读器每 2.5 秒**强制拉一次新副本**（`fresh:true` 跳过缓存比较，此前受索引 15 秒节流影响并不实时）；插话走 `steer`，测试覆盖。 |
| 微信扫码管理 | ✅ | 令牌手机页（设备/任务/下发命令）＋可选隧道＋设置里的二维码；e2e 覆盖手机页 200、错令牌 404、手机下发命令在对方执行；QR src 断言覆盖。 |
| 默认留在中继站 | ✅（有边界） | 加入方持久化并自动重连；托管方用 detach 进程 + `station.json` 接续；**本轮新增**：接续失败时自动重建中继站，不再需要手点。**边界**：整机重启会杀掉 detach 进程，Cloudflare 快速隧道域名随之改变，托管方需要把新链接再发一次；要彻底免维护，需具名隧道或 VPS 中继。`退出中继站` 可永久退出。 |

---

## v4.0.3：v4.0.2 以下版本「窗口封死」

两条路一起封：

- **面板封死。** 运行的插件版本若低于 `MIN_VERSION`（4.0.2），客户端只渲染一屏
  「此版本已封停」＋升级命令，设备栏、会话、设置全部不出现；Host 端也只放行
  `list` / `update-check` / `update-install`，其它动作一律 `badRequest`。
- **中继站封死。** 中继新增 `--require-version <semver>`：中继站默认以
  `--require-version 4.0.2` 启动，握手和 HTTP 信箱都会检查 `ver` 参数
  （`x-dsh-connect-version` 头同样接受）。**没有上报版本**或低于下限的客户端
  直接吃 `426 version-refused`，邮件箱路径也拒绝。

客户端现在每次连接都会带 `ver=<PLUGIN_VERSION>`（WebSocket 查询参数与 HTTP 头各一份）。
版本号收敛到 [`plugin/host/version.js`](plugin/host/version.js) 一处：`PLUGIN_VERSION` 与
`MIN_VERSION` 同源，避免面板 / 中继 / 更新检查三处漂移。

> 手工用 `relay/install.sh` 起的中继不强制版本（那是自建部署的自由）；只有面板生成的
> 中继站会带上版本门槛。

---

## v4.0.2：更新检查不再被单个 CDN 的缓存骗到

4.0.1 的链路是「第一个成功即采用」。实测发现 jsDelivr 的包版本列表会滞后几分钟：
刚发 v4.0.1 后它仍返回 v4.0.0，先采用它就会让用户看不到新版本。

4.0.2 改成**所有来源都问一遍、取最高版本**：jsDelivr 包 API、GitHub tags、
raw.githubusercontent 的 `plugin/package.json`、curl、fetch 各自独立尝试，
任何一个成功都计入候选，最后按 semver 取最大值；`transport` 字段记录本次哪些来源成功。
全部失败仍是 10 分钟后重试，成功后 6 小时再查。

实测（本机代理环境）：`transport=jsdelivr+github+raw+curl+fetch`，`latest=4.0.1`。

---

## v4.0.1：修复自动检查更新

原来的检查更新用 `fetch` 直连 GitHub，而 DSH 宿主进程常带 `NODE_USE_ENV_PROXY=1`：
Node 会把 fetch 交给代理，代理到 `api.github.com` 的 TLS 经常被重置（`ECONNRESET`），
于是「检查更新」一直失败；GitHub 匿名 API 每小时 60 次的限流也会让 403 长期挂着。

4.0.1 把检查改成**多传输链**（[net.js](plugin/net.js)）：

1. **jsDelivr 包 API**（CDN，无匿名限流，列出同一批 tag）——首选；
2. **`node:https` 直连 GitHub tags**（绕过 fetch 的代理逻辑）；
3. **curl**（机器确实需要代理时兜底）；
4. `fetch`（最后）。

另外三处修正：

- **失败不再压 6 小时**：检查失败后 10 分钟重试；成功才推到 6 小时后。
- **每 30 分钟巡检一次**：`ctx.interval` 周期性调用，面板轮询自然看到新版本。
- **下载也走同一套**：`httpsDownload` 直连 codeload，失败依次退 ghproxy / gh-proxy，最后 curl；
  全部失败才报错，并把每条路线的错误一起显示。

实测（本机，GitHub API 已被限流 403）：检查经 jsDelivr 返回 `latest=4.0.0`，`transport=jsdelivr`；
`codeload` 直连下载 4.6 MB 成功。

---

## v4.0.0：一键自更新、对话/轨迹分栏、实时跟随与插话、微信扫码、默认留在中继站

- **检查更新直接装。** 「检查并更新」不再显示一条 curl：Host 下载对应 tag 的仓库包、
  用 `tar` 解到临时目录，再把 `plugin/`（以及 `relay/`）覆盖到正在运行的位置；
  面板提示「已更新到 vX，重启 Harness 后生效」。失败会明说原因，不会静默。
- **对话与轨迹分栏。** 阅读器顶部两个页签：**对话**（用户/助手的正文）与
  **轨迹**（工具调用、工具结果、系统/开发者事件）。`tool/call` 现在单独成一条轨迹，
  带工具名和参数，不再只藏在助手正文里。
- **实时跟随 + 插话。** 打开发往对端的会话时每 2.5 秒刷新一次，顶部显示「实时」；
  输入框的「插话」走 `steer`，直接进入对端正跑着的那一轮，「发送」则排队下一轮。
- **微信扫码手机管理。** 设置里开启「手机管理」后，本机启动一个带令牌的手机页面
  （设备列表、任务清单、给设备下发命令），有 cloudflared 时额外开一条隧道并显示二维码；
  微信扫一扫即可打开。令牌在路径里，错令牌一律 404。
- **默认留在中继站，可退出。** 加入过的中继站写入配置，重启/更新后自动重连；
  托管端的中继与隧道是 detach 进程并落盘 `station.json`，重启后自动接续（`adoptStation`）。
  想离开点「退出中继站」，退出后下次启动不再自动加入。**只有整机重启（断电/重启系统）
  会杀掉 detached 进程**，那时托管端需要重新生成一次链接——这是 Cloudflare 快速隧道的
  固有限制，不是配置丢失。

> 协议未变（仍是 v3 线协议），4.0.0 与 3.x 可以滚动升级、混跑。

---

## v3.0.2：任务面板、任务内容与接力、记忆共享开关

- **左侧设备栏。** 面板左边是设备列表（本机 + 每台对端，带在线灯、会话数、记忆共享状态），
  点某台设备就只看它的任务与会话；默认是「全部设备」总览。设置仍在右上角，管互联配置。
- **任务内容而不只是轨迹。** 索引里现在带任务正文（待办条目、团队任务、目标文案，每会话最多 12 条），
  设备详情直接列出任务清单；阅读器顶部也显示这条会话的任务内容，正文照旧是完整对话。
- **任务接力。** 每条对端任务/会话旁有「接力到本机」：把完整事件日志复制成本机一条新会话
  （同一套继承机制），随后自动切到本机设备、可以继续干；原会话留在对端。
- **记忆共享开关。** 设备栏上的开关控制本机是否把对话正文共享给中继站：关掉后只广播标题与
  任务计数，对端拉正文/继承都会被明确拒绝（`memory-sharing-off`），开关状态随索引广播。
- **更新不断联。** 中继站的中继与隧道改为 detach 启动并落盘 `station.json`：插件升级/重启后
  新进程直接接续同一个地址与邀请令牌（`adoptStation`），已加入的设备不用重新加入。
- **图标真的换了。** 侧边栏图标以前是 `client.js` 里内联的地球+链接，不是 `icon.svg`；
  现在两处都是「一台电脑—锁—另一台电脑」。

> 注意：v3.0.2 未改协议（仍是 v3），所以 3.0.0 / 3.0.1 / 3.0.2 之间可以滚动升级、混跑。

---

## v3.0.0 Pro（发布补丁 v3.0.1）：一键中继站、旧版失效、自动检查更新

- **中继站取代旧互联方式。** 不再需要在两台机器上填同一个中继地址、也不再靠账号或口令
  推出共享密钥：一台设备生成中继站，另一台粘贴链接加入。邀请令牌就是密钥输入。
- **3.0.0 Pro 以下全部失效。** 协议升到 v3：频道/密钥的域分隔符、AAD 里的版本号都变了，
  v2 客户端连帧都解不开；中继站还要求升级请求带 `proto=3`，旧客户端直接吃 `426 Upgrade Required`。
  旧版不是"被劝退"，而是**在协议层被拒绝**。
- **插件内自动检查更新。** Host 每 6 小时（面板首开也会查一次）向 GitHub 要最新 release，
  面板顶部出现「有新版本 vX」时，设置里会给出可直接复制的升级命令。
- **图标改成两台电脑相连**（`plugin/icon.svg`）。

---

## v2.0.0：出现彼此设备后立即全文同步，并且可继承

v2 把「点开才拉」变成「一出现就同步」：

- **自动全文同步**：只要对端出现在设备列表里，本机就把它索引里的**每一条会话正文**
  排队拉下来（`autoSyncHistory`，默认开），存进 `~/.dsh/deep-connect/remote/<设备>/`。
  列表行的 `hasCopy` 就是「这条正文已经在本机了」；离线也能照常阅读。
  一条只按 `(eventCount, updatedAt)` 变化过的会话才会重拉，稳定语料不产生流量。
- **打开即读**：阅读器先读本地副本，只有副本过期才发一次网络请求。
- **继承到本机**：阅读对端会话时，右下角的 **「继承到本机」** 会把那条会话的
  **原始事件日志**（不是摘要）经中继加密搬过来，用本机的 `sessionPersistence`
  落成一条**新的本地会话**，然后就能用本机的模型和工具接着干。原会话仍留在对端，
  两边各自追加，不会分叉。
- **接管仍在**：输入框发送 / 插话仍然是把消息交给拥有会话的那台机器执行
  （`sessionController.prompt`），适合「让那台机器继续跑」。

> 「继承」写的是真会话：新会话出现在普通会话列表里，可 resume、可改名、可继续。
> 单条上限 12 MB（中继单帧 16 MB），超了会明确拒绝而不是悄悄截断。
> 本机没挂载 `sessionPersistence` 的部署会直接说明无法继承。

发版检查：`node tools/station-smoke.mjs` 真起一个中继站（relay 子进程 + cloudflared 隧道）并验证令牌、`proto=3` 门禁与邀请链接往返；`node tools/deep-connect-e2e.mjs` 覆盖了自动全文同步、缓存优先读取、
继承落地等路径（116 项），`relay-smoke`（40 项）与 `client-check`（112 项）不变。


---

## 面板里能看到什么

| 区域 | 内容 |
|---|---|
| 顶部 | 本机名、连接状态灯、中继地址、DeepSeek 账号登录状态、重新连接 / 设置 |
| 设置 | DeepSeek 账号登录说明（自动跟随 DSH）、设备名、远程协助、自动同步索引、保存（无口令/令牌/邀请链接输入） |
| 设备 | 每台对端：名字、设备 id、在线徽标、最后在线时间、会话数 |
| 会话 | 「本机」与每台对端一组：标题、相对时间、会话 id、事件数、cwd、任务标签、最后一句提问预览 |
| 阅读 | 点开任一条：完整正文（先读本机副本），工具调用可折叠、报错的工具红色显示；底部可继续对话、选择本机工作区点「接续到本机」/「接续并执行」；对端会话行有「接续」 |

## 继续一条对话意味着什么

在 B 机点开 A 机的会话，输入文字按发送：

1. B 机的 Host 把这句话加密后交给中继；
2. A 机的 Host 收到并解密，通过 DSH 自己的 `ctx.sessionController.prompt(...)` 投喂给本地 Agent
   —— 和你在 A 机键盘上打字走的是同一条路；
3. 真正执行的是 A 机，工具调用落在 A 机的磁盘和权限里；
4. B 机刷新后看到新内容。

对端离线时输入框会禁用，并说明原因；不会静默失败，也不会假装成功。

**接续（复制到本机）** 与上面的「继续发消息」不同：点对端会话行的「接续」或阅读器的「接续到本机」后，A 的完整对话会被复制成 B 的一条普通本机会话，并自动打开 B 的对话页；之后你在 B 的对话框里说的每句话都由 B 的本机模型和工具执行，A 上的原会话保持不变。

## 数据放在哪

```
~/.dsh/deep-connect/
  config.json                中继地址、令牌、开关（不保存用户密钥）
  identity.json              本机 deviceId 与设备名
  peers.json                 对方设备名单
  index/<deviceId>.json      对方的会话索引
  remote/<deviceId>/<id>.json  对方会话的本地副本（只读，自动同步而来，不注册进本机会话列表）
  outbox.json                中继断开时暂存待发信封
```

写入一律「临时文件 + 原子重命名」。对端会话副本**不注册进会话存储**，所以既不会混进
你的会话列表，也不会被误 resume；只有你主动点「继承到本机」时，才会通过
`sessionPersistence.create/append/flush` 写出一条新的**本机会话**，那条和普通会话一样
出现在列表里、可以 resume。

---

## 实现要点

**它不自己解析会话文件。** 磁盘上的 `session.vN.jsonl.zstd` 是多个独立 zstd 帧首尾相接
（实测一个 199,882 字节的文件里 149 帧、解出 646,403 字节），带校验和与崩溃尾巴恢复。
插件一律走 `ctx.sessionQuery`（没有则退回 `ctx.sessionPersistence`），把逐帧、校验、
历史格式迁移都交给唯一正确的那个实现。

**索引很轻。** 一次 `list()` 拿全部 header，再用 `stat()` 的变更令牌判断哪条会话真的变了，
只重读变化的那条，折叠出标题、事件数、最近三句提问与任务计数。所以一个稳定的语料库
几乎不花代价。

**请求/响应先验证链路。** 中继重启后，旧 TCP 连接不会自己报错，socket 仍显示可写，
写进去的帧静默消失。所以发请求前先做一次 ping/pong 往返——完成了往返才算链路活着；
心跳发现对端不回 pong 时**强制拆掉 socket**（`close()` 在死连接上永远等不到握手完成，
重连路径就不会触发）。

**中继是敌意但有用的。** 它会丢、会重、会乱序、会扣着不发；但它改不了内容
（AAD 绑定收发双方），也读不出来。

## 已验证 / 未验证

| 部分 | 状态 |
|---|---|
| 中继 `relay/relay.cjs` | ✅ 端到端验证，40 项检查（真实 WebSocket 帧、掩码、分片、长度三种编码、离线信箱与重连排空、半开连接离场、上限与淘汰、长轮询、频道隔离、令牌门、重启后落盘恢复） |
| Host 半 + 客户端半 + 中继的联通 | ✅ 端到端验证，116 项检查：两台真实插件实例各自持有会话语料，经真实中继互通（密钥一致、索引过线、任务折叠、完整历史、**设备一出现就自动全文同步**、**缓存优先读取**、**继承成本机会话且事件逐条重排**、无法伪造未抓取的会话、接管投喂、陌生账号进不来、篡改/换收件人被拒、设置往返） |
| 浏览器半渲染 | ✅ 112 项离线检查（把 `client.js` 当文本 eval，用桩 React 渲染面板，断言真机载荷下的输出）＋ 真机 GUI 无头 Chrome 打开面板逐项核对 |
| `deep-connect/relay/cloudflare` | ⚠️ **未运行过**（本机 `workers.dev` 被污染且没有账号）。按官方 API 写，首次 `wrangler deploy` 才是真测试 |
| `deep-connect/relay/deno` | ⚠️ **未运行过**。同上，协议与 `relay.cjs` 一致 |

跑测试：

```bash
node tools/relay-smoke.mjs        # 中继（40 项）
node tools/station-smoke.mjs      # 一键中继站：真起 relay + cloudflared + 接续 + 看护（20 项）
node tools/deep-connect-e2e.mjs   # 两台机器 + 中继（116 项）
node tools/client-check.mjs       # 浏览器半（112 项）
node ../tools/browser/check-connect.mjs   # 真机 GUI：面板真的渲染出来（需 GUI 在 19387 运行）
```

---

## 浏览器半重写（2026-10-15）

**症状**：点左侧「Deep Connect」主区域空白。控制台：

```
Error: Minified React error #31 … args[]=object with keys {title}
slot entry crashed in 'main'
```

**根因**：元素层是 `span(className, ...children)`，但调用点写的是
`span('dc_factValue', value, { title })`——`{title}` 被当成 **children** 交给 React。
真实 React 拒绝「对象作为子节点」并抛 error #31；槽位对抛错的 entry 的处理是**退出该 entry**，
于是 `main` 槽位里这个面板整个消失，只剩空主区域。
离线的 `client-check` 用桩 React，不做子节点校验，所以 70/70 通过却掩盖了真机崩溃——
这类差异只有真机（或严格桩）能发现。

**重写要点**：

1. **尾参数 props bag 是一等公民**：`element(tag, className, ...rest)` 若最后一个参数是朴素对象，
   就把它当 props（`{ title }` 变成属性），之前的参数才是 children。
2. **children 过白名单**：`renderable()` 丢掉 React 渲染不了的对象并 `console.warn`——
   即便将来再有人写错，也不会把对象交给 React，error #31 这一类从结构上不可能再现。
3. **注册永不抛出**：`apply()` 包 try/catch，失败也占住 `main` 槽位；
   面板渲染失败走 React **error boundary**（`PanelBoundary`）——只有 boundary 能接住
   React 渲染期抛出的异常，普通 `try` 包住 render 调用接不住（这正是上一版「已经 try 过了却还是空白」的原因）。
4. 离线桩没有类组件，`PanelBoundary` 只在有 `React.Component` 时构造，其余情况由 `PanelShell` 兜底。

**验证**：`client-check` 80/80（重写后新增 10 项：props bag 进 props 不进 children、className 合并、
bag 之前的 children 全部保留、child 位上的对象被丢弃、渲染失败被兜住并显示原因）；
`relay-smoke`、`deep-connect-e2e` 全过；真机 GUI 无头 Chrome 实测面板
（`[data-dc="panel"]` 1160×900，标题、本机/中继/指纹、本机 34 会话分组、任务 chips 全部就位，
控制台不再出现 `slot entry crashed in 'main'`）。

> Host 半与中继**未重写**：Host 的 `POST /api/deep-connect/api {action:"list"}` 实测返回完整视图，
> 中继与端到端各有真实 WebSocket 测试且全过。它们不在这条故障链上，重写只会引入新风险。

---

## 手动安装（不想跑脚本）

1. 把本目录链接进 profile：
   ```bash
   ln -s /绝对路径/dsh-deep-connect/plugin \
     ~/.dsh/profiles/desktop/node_modules/@local/dsh-deep-connect
   ```
2. 在 `~/.dsh/profiles/desktop/package.json` 里加依赖
   `"@local/dsh-deep-connect": "link:/绝对路径/dsh-deep-connect/plugin"`，
   并把 `@local/dsh-deep-connect` 加进 `dsh.profile.bundles`。
3. 在 `~/.dsh/profiles/desktop/cordis.patch.yml` 末尾追加：
   ```yaml
   - insert:
       - id: deep-connect
         name: '@local/dsh-deep-connect'
         config:
           root: !!js dshHomePath('deep-connect')
           relayUrl: !!js process.env.DSH_DEEP_CONNECT_RELAY ?? ''
           secret: !!js process.env.DSH_DEEP_CONNECT_SECRET ?? ''
           indexIntervalMs: 15000
   ```
4. 重启 Harness。

---

## 仓库结构

| 路径 | 作用 |
|---|---|
| `plugin/` | 插件本体：`index.js`（Host 半）、`client.js`（浏览器半）、`host/`（加密、存储、会话读取、中继客户端、继承写入 `inherit.js`）、`cordis.patch.yml`、`package.json` |
| `relay/` | 中继端：`relay.cjs`（零依赖单文件，已验证）、`install.sh`、`DEPLOY.md`、`cloudflare/`、`deno/`（云端版，未运行验证） |
| `install.sh` / `uninstall.sh` | 装/卸。支持本地 checkout 与 `curl \| bash` 远程安装，幂等并备份 |
| `tools/` | 三套测试：`relay-smoke.mjs`、`deep-connect-e2e.mjs`、`client-check.mjs` |
| `DESIGN.md` | 设计依据：为什么是这个形状、中继契约、密码学、数据流、磁盘布局 |

跑测试（只需要 Node ≥ 22，无依赖）：

```bash
node tools/relay-smoke.mjs
node tools/station-smoke.mjs
node tools/deep-connect-e2e.mjs
node tools/client-check.mjs
```

## 卸载

```bash
./uninstall.sh          # 移除配置行与链接，保留 ~/.dsh/deep-connect 数据
./uninstall.sh --purge  # 连数据、中继状态和下载的源码一起删
```

远程安装（`curl | bash`）后本仓库位于 `~/.dsh/plugins/dsh-deep-connect`，
卸载脚本也可以在仓库里跑 `./uninstall.sh`。

## 许可证

[MIT](LICENSE)。

---

## 论文

本仓库附带一篇 Nature 格式的技术论文（英文 18 页，另有中文版），记录设计、协议、密码学、威胁模型、实测数据与故障目录：

- 英文：`paper/DeepConnect-Nature-EN.pdf`
- 中文：`paper/DeepConnect-Nature-ZH.pdf`
- 源文件：`paper/`（`src/` 为中英文正文与元数据，`measure.mjs` 采集数据，`make_figures.py` 出图，47 篇参考文献）

复现：

```bash
node paper/measure.mjs          # 采集真实测量数据 -> paper/data/metrics.json
python3 paper/make_figures.py   # 生成中英文图表 -> paper/assets/
python3 paper/build.py          # 生成 HTML -> paper/build/
node paper/render.mjs           # 渲染 PDF
```

论文中的每个数字都来自 `paper/data/metrics.json`，构建脚本在占位符缺失时会失败，因此正文与图表不会漂移。

---

## 与既有方案的关系

写这个插件之前先查过生态，有两类现成东西值得说明：

- **`dsh-session-sync`（Apache-2.0）** 已经能做跨设备会话同步，走的是 **git 镜像 + 三方合并**。
  它适合「事后对齐」，但需要一个两台机器都够得着的 git remote，没有在线状态、没有实时，
  也看不到对方此刻在不开着哪条会话。Deep Connect 走的是常驻中继，要的是「现在就能看见、
  点开就能读、还能把消息递过去」。
- **`@dshfly/remote-connector`、`onebox-dsh-bridge`（MIT）** 已经把「PC 主动外连的中继 +
  端到端加密 + 扫码配对」这套架构在**手机遥控电脑**上做成了产品，也解决过 DSH 的浏览器鉴权围栏。
  Deep Connect 和它们的差别是目标：这里要的是**同账号两台电脑之间的会话/任务对等同步**，
  而不是单机遥控。

## 已知边界

- **没有前向保密**：密钥由账号 id 派生（v5.5.0 起不再有口令/邀请令牌模式），靠的是「只有同账号推导得出」。
  要做到「中继被攻破也解不开历史」，需要一次带外配对生成设备密钥，属于二期。
- **中继能看到元数据**：在线设备数、设备名、信封大小与时间。这些是路由必需的。
- **不做冲突合并**：一条会话只有一台机器写，所以不存在需要合并的分叉。真正的双向协同编辑
  不在范围内。
- **附件不同步**：对话里的图片/文件引用会出现在正文里，但字节不搬运。
- **接管是「远程投喂」而非「搬迁」**：会话留在原机器上执行。在一台机器上迁移整条会话
  需要独占租约，属于二期。
