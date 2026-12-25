# x2qq

> 把 X（Twitter）账号的新推文自动转发到 QQ 群或 QQ 私聊，成品是一张近似 QQ 原生的推文卡片。

<p align="left">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-blue.svg">
  <img alt="node" src="https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg">
  <img alt="dependencies" src="https://img.shields.io/badge/dependencies-0-success.svg">
  <a href="https://github.com/maxlglky/x2qq/actions/workflows/test.yml"><img alt="tests" src="https://github.com/maxlglky/x2qq/actions/workflows/test.yml/badge.svg"></a>
  <img alt="platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-lightgrey.svg">
</p>

想第一时间看到某个账号的更新，又不想一直刷 X？把它交给 x2qq：
默认每 5 分钟检查一次，有新推就发到你的群或私聊。

**卡片里会还原这些细节**（都按 X 客户端的样式来）：

| 元素 | 效果 |
| --- | --- |
| 头像 + 蓝 V | `# ![头像] **账号名** ![认证]`，只有真认证的账号才带徽章 |
| 转推横幅 | `## **⇄ 谁 已转帖**` + `> 转帖于 …` |
| 回复标记 | `**↩ 回复 谁**`，下面跟着被回复的原推（缩进引用块）；自己回自己时写 `**↩ 回复 自己**`；正文开头的 `@被回复人` 会和 X 一样去掉（译文同样处理） |
| 引用推文 | `## 原推作者` + 正文 + 配图，整块 `>` 缩进 |
| 配图 | 真实宽高、多图并排；也可以改成卡片外的图片消息（见 `imageMode`） |
| @提及 / #标签 | 正文里的 `@某人`、`#标签` 都变成可点击链接，点开分别跳 `https://x.com/某人` 和 `https://x.com/hashtag/标签`（主推 / 转帖 / 引用 / 回复都一样） |
| 图片人物标记 | 图下 `> X账号1 及另外4人` |
| 外链卡片 | fanicon / TikTok 这类链接预览：发预览图 + `> 来自 fanicon.net` |
| 视频 | 卡片里提示 `> 🎬 视频共 N 段`（超过 `maxVideos` 上限时提示 `仅转发前 M 段，见下 M 条消息`，近期已转发过时提示 `因 X 小时内已转发过此视频而不再重复发送，见上方聊天记录`），视频单独发消息（QQ 的 Markdown 放不下视频） |
| 编辑标记 | X 蓝标账号编辑推文后生成的新版本，页脚时间前会标注 `编辑于`（如 `编辑于2026-10-28，20:06`），一眼区分初版与编辑版 |
| 翻译 | 正文、引用、被回复原推都翻；用 X 自带翻译时标 `由X自动翻译`，接 Agent CLI / 大模型路由时按实际命中模型标 `由<模型名>翻译` |

**工程上的几个特点**：

- **零依赖**：只用 Node.js 内置模块，clone 下来直接跑，不需要 `npm install`
- **默认零第三方服务**：用自己账号的 cookie 直连 X 拉推、X 自带翻译，不需要 RSS 服务或付费 API；想用大模型或本地 Agent CLI（如 `agy` / `claude` / `codex` / `gemini`）做翻译与推广过滤时，支持单通道多模型路由与跨通道故障切换，按需配置即可
- **会听指令**：`/订阅`、`/退订`、`/最新`、`/转推 <推文id>`、`/翻译 开`、`/回复 关`、`/转贴 开` 都在聊天里完成
- **重大事故主动告警**：配置管理员私聊或运维群后，遇到 X Cookie 失效、代理/账号连续拉取失败、推文转发失败、无主动推送权限、素材库满、全部翻译路由崩溃、网关持续中断或致命异常时，第一时间在 QQ 给管理员发送告警（默认 Markdown，失败自动回退纯文本，带冷却折叠与恢复通知）
- **群聊、私聊同一套逻辑**

---

## 目录

- [效果](#效果)
- [部署](#部署)
  - [前置条件](#前置条件)
  - [五步跑起来](#五步跑起来)
  - [拿 X cookie](#拿-x-cookie)
  - [常驻与开机自启](#常驻与开机自启)
  - [用 AI Agent 部署](#用-ai-agent-部署)
  - [上线检查清单](#上线检查清单)
- [配置说明](#配置说明)
- [群聊与私聊](#群聊与私聊)
- [命令行工具](#命令行工具)
- [开发](#开发)
  - [目录结构](#目录结构)
  - [一次推送的完整流程](#一次推送的完整流程)
  - [想改某个地方](#想改某个地方)
  - [测试与调试技巧](#测试与调试技巧)
- [设计取舍](#设计取舍)
- [已知限制](#已知限制)
- [FAQ / 排错](#faq--排错)
- [合规与免责](#合规与免责)
- [License](#license)

---

## 效果

一条「转推 + 引用 + 配图 + 翻译」的卡片长这样（图片链接已省略）：

```
## **⇄ X账号A 已转帖**
> 转帖于 2026-10-28，20:06

# ![头像] **X账号A** ![认证]

这是示例推文的正文内容。

这里可能是多行文本，例如时间、地点等。详情见 [@X账号2](https://x.com/example_account2)，相关话题 [#示例标签](https://x.com/hashtag/示例标签)。

![推文配图 #600px #450px](…)
> X账号1 及另外4人

> ## X账号B
>
> 这是被引用 / 被转帖的推文的正文。
>
> ![引用配图 #520px #390px](…)
> 来自 fanicon.net
>
> 2026-10-27，21:46｜[查看原帖 ↗](…)

由X自动翻译
2026-10-28，20:06｜[查看原帖 ↗](…)
```

层级约定：

- 主推账号名用 `#`（最大字号 + 加粗），转推横幅和引用作者用 `##`；
- 被引用 / 被回复的内容整块用 `>` 缩进，块内的配图、人物标记、卡片来源也跟着缩进；
- 正文里的 `@某人` / `#标签` 是 Markdown 链接，点开分别跳个人主页和标签页，和 X 上一样；
- 卡片里的时间统一写成 `日期，时间`（全角逗号）：转推横幅、引用 / 回复块页脚、主推页脚都一样；
  时间取的是**推文本身的发布时间**，和 X 页面上显示的一致，转推不改变它；
  如果新检测出来的推文是作者编辑后的版本，页脚时间前会自动加上 `编辑于`（如 `编辑于2026-10-28，20:06｜[查看原帖 ↗](…)`）。

---

## 部署

有两条路：照下面的步骤手动来，或者把[提示词](#用-ai-agent-部署)丢给 AI Agent 让它代劳。

### 前置条件

| 需要 | 说明 |
| --- | --- |
| Node.js **22+** | <https://nodejs.org/>，装 LTS 版即可 |
| QQ 机器人 | 在 [q.qq.com](https://q.qq.com/) 创建，拿到 `AppID` / `AppSecret` |
| 能访问 X 的网络 | 国内需自备代理（下文以 `127.0.0.1:17899` 为例） |
| X 账号 cookie | 建议用小号，获取方式见[下文](#拿-x-cookie) |
| 「单聊」能力（可选） | 想在私聊里用，需要机器人后台开通该能力 |

> 群里使用前，群主还要在手机 QQ 里给机器人打开「**主动推送消息**」权限，
> 否则发送会报 `40034105 主动消息失败, 无权限`。

### 五步跑起来

```bash
# 1. 拿到代码
git clone https://github.com/maxlglky/x2qq.git
cd x2qq

# 2. 生成配置
cp config.example.json config.json      # Windows: copy config.example.json config.json

# 3. 填三处内容（用编辑器打开 config.json）
#    qq.appId / qq.appSecret  ->  QQ 机器人后台的凭据
#    net.xCookie              ->  你的 X cookie（见下节）
#    net.proxy                ->  代理地址，直连可留空

# 4. 自检
node src/main.js doctor        # 凭据 / 推文源 / 会话名单
node src/main.js xprobe        # 打印每个账号最新的 3 条推文

# 5. 常驻
node src/main.js run           # Windows 也可以直接双击 start.cmd
```

自检正常时输出大致如下：

```
[1/3] 检查 QQ 凭据 ... OK
[2/3] 检查推文源 ... OK，拿到 2 条候选推文
[3/3] 检查群名单 ... OK，1 个群
基础检查通过。
```

然后把机器人拉进群，**@ 机器人** 发 `/订阅 <账号key>`。它会先推一条该账号的最新推文，
既是确认订阅成功，也顺便让你看看卡片效果。

### 拿 X cookie

1. 浏览器登录 <https://x.com>（建议小号）
2. `F12` → **Application** → **Cookies** → `https://x.com`
3. 复制 **`auth_token`**，顺手把 **`ct0`** 也复制上（更稳）
4. 拼成一行填进配置：

```json
"net": { "xCookie": "auth_token=xxxxxxxx; ct0=yyyyyyyy" }
```

验证：

```bash
node src/main.js xprobe
```

```
cookie：auth_token 已读取 + ct0
queryId：UserTweets=… UserByScreenName=…
[example_account] 拉到 20 条，最新 3 条：
  2026-10-28T13:37:00.000Z  https://x.com/…
```

> cookie 会过期（几周到几个月不等）。过期后日志会出现 `X 拒绝了请求（401）`，
> 重新复制一次即可，其他配置不用动。

### 常驻与开机自启

| 方式 | 说明 |
| --- | --- |
| `node src/main.js run` | 前台运行，占着终端，`Ctrl+C` 停止 |
| `start.cmd`（Windows） | 带窗口运行，关窗即停；node 崩溃后 5 秒自动重启 |
| `stop.cmd`（Windows） | 按 PID 停止，并写入 `.stop` 标记，避免被自动重启拉起 |
| `autostart.vbs` | 静默启动，放进「启动」文件夹即可登录自启 |

如果要用本地代理拉 X：

```bat
rem 1. 用你的 Clash 订阅生成一份只监听本机 17899 的配置（不传路径时自动读取 Clash 当前激活订阅）
node scripts\prepare-local-proxy.mjs
rem 也可以显式指定订阅文件与端口：
rem node scripts\prepare-local-proxy.mjs C:\path\to\profile.yml 17899 17898

rem 2. 告诉 start.cmd 用哪个 clash 可执行文件（不设就用 ClashForWindows 的默认路径）
set CLASH_EXE=C:\path\to\clash-win64.exe
```

`start.cmd` 的处理顺序：每次启动都会先运行 `scripts\prepare-local-proxy.mjs`，自动把 Clash 当前激活的订阅同步到 `.proxy/config.yaml`（统一改写为仅监听本机的 `mixed-port: 17899` + `external-controller: 127.0.0.1:17898`，不动节点和规则）；若 `17899` 没在监听就用 `CLASH_EXE` 隐藏拉起并同步代理组节点选择，若已在运行且订阅有变化则通过本机 controller 热重载配置。也支持 `CLASH_PROFILE` / `PROXY_PORT` / `PROXY_CONTROLLER_PORT` 环境变量。

### 用 AI Agent 部署

不想自己敲命令？把下面**整段**复制给有终端权限的 AI Agent（Claude Code / Codex / Cursor 等），
它会自己 clone、向你索取凭据、自检并启动：

```text
请帮我部署 x2qq —— 一个用 Node.js 写的「X 推文转发到 QQ 群/私聊」的自托管服务。

仓库：https://github.com/maxlglky/x2qq
运行要求：Node.js 22+（项目零第三方依赖，不需要 npm install）

请按顺序执行，每步完成后简要汇报，遇到报错先诊断原因再继续：

1. 把仓库 clone 到本地一个合适目录并进入。
2. 阅读 README 的「部署」和「配置说明」两节，确认你理解了配置项含义。
3. 复制 config.example.json 为 config.json。
4. 向我索取以下信息，并只写入本地 config.json：
   - QQ 机器人 AppID、AppSecret
   - X 的 auth_token（以及可选的 ct0），用于拉取推文
   - 本机代理地址（如果访问 X 需要代理；直连就留空）
   注意：不要把这些值打印到对话里，也不要写进任何会被 git 提交的文件。
5. 依次运行 `node src/main.js doctor` 和 `node src/main.js xprobe` 做自检。
   如果报错，对照 README 的「FAQ / 排错」处理，常见的是：
   - `401` → cookie 过期或无效
   - `40034105` → 群没有开启「主动推送消息」权限
6. 自检通过后启动常驻：
   - Windows：运行 start.cmd
   - Linux / macOS：`node src/main.js run`（需要后台常驻就用 systemd / pm2）
7. 最后告诉我：
   - 怎么在 QQ 群里让它开始工作（@机器人 发 `/订阅 <账号key>`）
   - 怎么查看运行状态（`node src/main.js status`）
   - 日志在哪里（`logs/run-YYYY-MM-DD.log`）

约束：
- 不要提交 config.json、state*.json、logs/、.proxy/
- 不要修改 src/ 下的业务代码，除非是为了修复明显的环境兼容问题，改动前先说明。
```

> Agent 拿到凭据后，建议你自己再核对一遍 `config.json`；跑通后记得把它从任何备份或同步目录里排除。

### 上线检查清单

- [ ] `node src/main.js doctor` 三项全绿（凭据 / 推文源 / 群名单）
- [ ] `node src/main.js xprobe` 能拿到最新推文
- [ ] 群里 `/订阅` 有回复，并且收到了一条最新推文
- [ ] 群主已开启「主动推送消息」
- [ ] 私聊发 `/订阅` 也有回复（需要机器人后台开通「单聊」能力）
- [ ] 日志 `logs/run-日期.log` 里每 5 分钟有一条「本轮结束」记录
- [ ] 重启一次服务，历史推文不会被重复推送（`state.json` 记着已读）

---

## 配置说明

`config.json` 的结构参考 `config.example.json`：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `logLevel` | `info` | `debug` / `info` / `warn` / `error` |
| `watchGroups` | `true` | 是否开启 QQ 网关监听（接收群/私聊指令与进出群事件） |
| `stateFile` | `state.json` | 运行状态：会话、已读、开关、视频去重与健康数据 |
| `qq.appId` / `qq.appSecret` | — | QQ 机器人凭据 |
| `qq.apiBase` | `https://api.bot.qq.com` | OpenAPI 地址 |
| `qq.tokenBase` | `https://bots.qq.com` | 换取 access_token 的地址 |
| `net.proxy` | — | 拉取 X 和下载媒体的代理；直连留空 |
| `net.xCookie` | — | `auth_token=…; ct0=…` |
| `x.maxAgeHours` | `24` | 只处理这么多小时内的推文 |
| `x.includeReplies` | 按账号配置 | 账号级「回复」总闸（示例中为 `true`） |
| `x.includeRetweets` | 按账号配置 | 账号级「转推」总闸（示例中为 `true`） |
| `forward.intervalSec` | `300` | 基础轮询间隔 |
| `forward.intervalJitterSec` | `60` | 每轮额外随机增加 `0~N` 秒，降低风控概率 |
| `forward.accountStaggerSec` | `3` | 同一轮内账号之间随机错开 |
| `forward.maxPerRun` | `5` | 每轮最多推送几条 |
| `forward.maxPushAgeHours` | `6` | 超过这个小时数的推文不再补发（`0` 表示关闭） |
| `forward.maxImages` | `6` | 单条最多发几张图 |
| `forward.sendImages` | `true` | 关掉就只发文字卡片，完全不碰媒体 |
| `forward.originalImage` | `false` | 图片用 X 上的**原图**（`?name=orig`）而不是默认压缩版。实测同一张图：默认 `900×1200 / 234KB`，原图 `1536×2048 / 548KB`。代价是流量和发送耗时变高 |
| `forward.maxVideoMB` | `30` | 视频接受的最大体积（MB）。按「码率 × 时长」估算，挑装得下的最高画质。QQ 的软限是 30MB（超了会被降级成「文件」、不能直接播放），硬限 200MB |
| `forward.maxVideos` | `2` | 单条推文最多转发的视频段数（主推与引用 / 回复块共享同一上限）；`0` = 不限制。超出上限时仅转发前 N 段并在卡片提示 |
| `forward.videoDedupeHours` | `6` | 同一会话内，同一个视频在这个小时数内已转发过就不再重复发送（按会话隔离、持久化在 `state.json`，同一视频不同码率也会识别为同一条）；`0` = 关闭去重 |
| `forward.longUrlChars` | `25` | 正文里超过这么多字符的链接，改成 `[域名/…](原链接)` 这种跳转链接，避免整条 URL 把卡片撑爆；`0` = 不处理 |
| `forward.quote` | `true` | 引用推文是否一起渲染（关掉只保留主推） |
| `forward.verifiedBadge` | `true` | 蓝 V 徽章的**总开关**。只有账号真的认证才显示，主推头部 / 转帖内容 / 引用块 / 回复块用的是同一套判断（认证来源见[设计取舍](#设计取舍)） |
| `forward.imageMode` | `auto` | 图片放哪：`inline` 内嵌进卡片 / `message` 单独发图片消息 / `media` 图文同条（文字+首图一个气泡，纯文本） / `auto` 素材库宽裕时内嵌、快满了自动改成单独发（推荐） |
| `forward.mediaInlineUntil` | `92` | `auto` 模式的切换线：素材库少于这个张数才内嵌。到线时**先回收旧素材再判断**，腾得出空间就继续内嵌 |
| `forward.headerCacheHours` | `12` | 头像 / 徽章素材的缓存时长，过期后重新上传（防止素材被淘汰后链接失效） |
| `forward.avatarCacheHours` | `168` | 头像/徽章的素材复用时长（头像基本不变，缓存久一点省配额） |
| `forward.mediaCacheHours` | `6` | 内嵌图片素材缓存的有效期。超过就重新上传，避免复用已被回收的链接（群里表现是图片一直「加载中」）。`0` = 每次重传 |
| `forward.mediaPruneAt` | `90` | 素材库用量达到多少张时触发回收 |
| `forward.mediaKeep` | `60` | 回收时删到多少张为止（从最旧的开始删） |
| `forward.maxMarkdownChars` | `4000` | 单条 Markdown 上限。超出会**按行**截断并加 `…`，不会把 `![](…)` 切成半截 |
| `forward.maxChars` | `1200` | `style: "text"` 纯文本卡片的正文上限 |
| `forward.compact` | `true` | `style: "text"` 时用紧凑排版（不紧凑会带 `🕒`/`🔗` 前缀行） |
| `forward.arkTemplate` | `24` | `style: "ark"` 用的 Ark 模板号 |
| `forward.style` | `markdown` | `markdown` / `text` / `media` / `ark` |
| `forward.markdownImage` | — | 老配置项，等价于 `imageMode: "inline"`；新配置直接用 `imageMode`，不需要它 |
| `forward.perMinute` / `perDay` | `15` / `200` | 每个会话的发送频率限制 |
| `forward.timeZone` | `Asia/Shanghai` | 卡片时间使用的时区 |
| `translate.provider` | `x` | 翻译与推广判定走哪条路：`x` = X 自带翻译；`api` = 大模型 API 路由表（失败回退 `x`）；`cli` = 本地 Agent CLI 路由表（全部失败再依次走 `api` 路由表，仍不可用回退 `x`）；`auto` = 按顶层 `translate.routes` 跨通道路由 |
| `translate.routes` | `[]` | 可选的跨通道自定义模型路由表（每项写 `type: "cli" \| "api"` 及差异字段，分别继承 `translate.cli` / `translate.api` 默认项；非空且 `provider` 非 `x` 时按该顺序执行） |
| `translate.cli.displayName` | — | Agent CLI 模型显示名，翻译后会标成 `由<显示名>翻译`（留空则依次回退 `model` / `command`） |
| `translate.cli.preset` | `agy` | CLI 预设：`agy`（Antigravity CLI）/ `claude` / `codex` / `gemini` / `custom` |
| `translate.cli.command` | 随 `preset` | 可执行命令名或完整路径（如 `agy`、`claude`），直接复用本机已登录账号 |
| `translate.cli.model` | — | 传给 CLI 的 `--model` 参数（例如 `agy models` 列出的模型 ID） |
| `translate.cli.effort` | — | 思考/推理强度（`none` / `low` / `medium` / `high` / `xhigh` / `max`，供 `agy` / `claude` 的 `--effort` 使用；若 `agy` 的 `model` 本身已带档位后缀如 `gemini-helium-low`，会自动省略 `--effort` 避免冲突） |
| `translate.cli.args` | `[]` | 额外附加参数；`preset: "custom"` 时可用 `{{prompt}}` 占位（未写占位符则通过 stdin 传入） |
| `translate.cli.outputFormat` | `json`（`agy`/`claude`）或 `text` | 输出解析格式：`json` 提取 `response` / `result` 字段，`text` 直接读 stdout |
| `translate.cli.timeoutMs` | `90000` | 单次 CLI 调用超时（毫秒）；`json` 模式吐出完整结果即返回（不等退出清理），检测到交互式登录提示会立即中止降级 |
| `translate.cli.retries` | `1` | 瞬断重试次数（如代理 TLS 握手抖动导致静默认证偶发失败时，间隔 1s 自动重试；配额耗尽、模型不可用、找不到命令不重试；`0` = 不重试，上限 `3`） |
| `translate.cli.cooldownMs` | `180000` | 单条 CLI 路由失败后的独立冷却时长（毫秒，默认 3 分钟；若错误带配额重置倒计时会自动拉长至最多 30 分钟），只冷却故障路由，备用模型立即接管；`0` = 关闭冷却 |
| `translate.cli.timeoutCooldownMs` | `30000` | 单条 CLI 路由偶发超时后的独立短冷却时长（毫秒，留空自动取 `min(cooldownMs, 30000)`，上限不超过 `cooldownMs`），避免晚高峰单次超时连累后续几分钟的推文；`0` = 超时不冷却 |
| `translate.cli.useProxy` | `true` | 是否自动把 `net.proxy` 注入子进程的 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` |
| `translate.cli.proxy` | — | 单独为 CLI 指定代理（留空则按 `useProxy` 决定是否继承 `net.proxy`） |
| `translate.cli.routes` | `[]` | Agent CLI 多模型路由表：数组内每项只需写与父级不同的字段（如 `displayName` / `model` / `effort` / `preset` / `enabled: false`），按顺序故障切换 |
| `translate.api.displayName` | — | API 模型显示名，翻译后会标成 `由<显示名>翻译`（留空则回退 `model`） |
| `translate.api.model` | — | 模型名（OpenAI 兼容接口的 `model` 字段） |
| `translate.api.baseUrl` | — | OpenAI 兼容接口根地址，例如 `https://api.example.com/v1`（自动拼 `/chat/completions`） |
| `translate.api.apiKey` | — | 接口密钥，`Authorization: Bearer <key>` |
| `translate.api.timeoutMs` | `30000` | 单次 API 请求超时（毫秒） |
| `translate.api.retries` | `0` | 单条 API 路由的瞬态故障重试次数（4xx/配额错误不重试；`0` = 不重试，上限 `3`） |
| `translate.api.cooldownMs` | `180000` | 单条 API 路由失败后的独立冷却时长（毫秒，默认 3 分钟；`0` = 关闭冷却） |
| `translate.api.timeoutCooldownMs` | `30000` | 单条 API 路由偶发超时后的独立短冷却时长（毫秒，留空自动取 `min(cooldownMs, 30000)`，上限不超过 `cooldownMs`）；`0` = 超时不冷却 |
| `translate.api.routes` | `[]` | 大模型 API 多模型路由表：可切同端点不同模型，也可配不同 `baseUrl` / `apiKey` / `displayName` 按顺序自动故障切换 |
| `alert.enabled` | `true` | 是否开启重大事故 QQ 管理员告警（需同时配置 `alert.targets`） |
| `alert.targets` | `[]` | 接收告警的管理员 QQ 会话列表：私聊写 `"c2c:<openid>"`，群聊写 `"<group_openid>"`（可在 `state.json` 或 `node src/main.js groups` 查看；也兼容单字符串 `alert.target`） |
| `alert.cooldownMinutes` | `60` | 同类告警的冷却时长（分钟），冷却期内重复故障只计数折叠不刷屏；`0` = 不冷却 |
| `alert.fetchFailThreshold` | `3` | 全部账号或单个账号连续拉取失败达到多少轮后触发告警（避免偶发网络抖动误报） |
| `alert.gatewayFailThreshold` | `5` | QQ 网关事件监听连续重连失败多少次后触发告警 |
| `alert.notifyRecovery` | `true` | 已发出告警的故障恢复正常后，是否自动补发一条 `✅ 恢复：` 通知 |
| `accounts[]` | — | 账号列表，见下 |

翻译与推广判定示例（支持 Agent CLI 与大模型 API 各自多模型路由，或用顶层 `translate.routes` 自由混排，最终由 X 自动翻译兜底）：

```jsonc
"translate": {
  "provider": "cli",                      // "cli" | "api" | "auto" | "x"
  "cli": {
    "preset": "agy",                      // agy / claude / codex / gemini / custom
    "command": "agy",                     // 可执行文件名或绝对路径
    "outputFormat": "json",               // json / text
    "timeoutMs": 90000,
    "retries": 1,                         // 代理瞬断/静默认证偶发失败时自动重试（配额耗尽不重试）
    "cooldownMs": 180000,                 // 单条路由独立冷却，不阻塞其它备用模型
    "timeoutCooldownMs": 30000,           // 偶发超时仅短冷却 30 秒，避免连累后续推文
    "useProxy": true,                     // 自动继承 net.proxy 到子进程环境变量
    "proxy": "",                          // 留空则按 useProxy 决定
    "routes": [
      {
        "displayName": "主力模型",         // 卡片页脚显示：由主力模型翻译
        "model": "primary-cli-model",     // 可用 agy models 查看可用模型 ID
        "effort": "low"
      },
      {
        "displayName": "备用CLI模型",      // 主力模型配额用完或失败时自动路由到这里
        "model": "fallback-cli-model",
        "effort": "low"
      }
    ]
  },
  "api": {
    "baseUrl": "https://api.example.com/v1",
    "apiKey": "sk-xxxxxxxx",
    "timeoutMs": 30000,
    "retries": 0,
    "cooldownMs": 180000,
    "timeoutCooldownMs": 30000,
    "routes": [
      {
        "displayName": "备用API模型A",     // CLI 全部不可用时按顺序走 API 路由表
        "model": "api-model-a"
      },
      {
        "displayName": "备用API模型B",     // 支持覆盖 baseUrl / apiKey 切到另一家供应商
        "model": "api-model-b",
        "baseUrl": "https://api2.example.com/v1",
        "apiKey": "sk-yyyyyyyy"
      }
    ]
  }
}
```

如果需要在 Agent CLI 与大模型 API 之间交叉编排顺序（例如「CLI 模型 A → API 模型 B → CLI 模型 C → X 自动翻译」），可以直接配置顶层 `translate.routes`（并将 `provider` 设为 `"auto"` 或非 `"x"`）：

```jsonc
"translate": {
  "provider": "auto",
  "routes": [
    { "type": "cli", "displayName": "主力CLI", "model": "cli-model-a", "effort": "low" },
    { "type": "api", "displayName": "主力API", "model": "api-model-a" },
    { "type": "cli", "displayName": "兜底CLI", "model": "cli-model-b", "effort": "low" }
  ],
  "cli": { "preset": "agy", "command": "agy", "timeoutMs": 90000, "cooldownMs": 180000, "timeoutCooldownMs": 30000 },
  "api": { "baseUrl": "https://api.example.com/v1", "apiKey": "sk-xxxxxxxx", "timeoutMs": 30000 }
}
```

重大事故 QQ 管理员告警示例（把 `targets` 填成你的私聊 `c2c:<openid>` 或运维群 `<group_openid>`，配完可运行 `node src/main.js alert-test` 测试收信）：

```jsonc
"alert": {
  "enabled": true,
  "targets": [
    "c2c:你的私聊openid"                  // 也可填群 openid，支持配置多个管理员
  ],
  "cooldownMinutes": 60,                  // 同类事故 60 分钟内不重复刷屏
  "fetchFailThreshold": 3,                // 连续拉取失败 3 轮触发告警
  "gatewayFailThreshold": 5,              // 网关连续中断 5 次触发告警
  "notifyRecovery": true                  // 故障恢复后自动发一条恢复通知
}
```

会触发管理员告警的重大事故包括：
- **推文转发失败 / 缺主动消息权限（`40034105`）**：自动推送某条推文到群/私聊失败（含卡片与纯文本兜底双双失败未送达）时立即告警，附带账号、目标会话、推文 ID 与具体原因；
- **X Cookie 失效（`401` / `403`）**：立即提醒重新复制 `auth_token` / `ct0`；
- **全部账号或单账号连续多轮拉取失败**：达到 `fetchFailThreshold` 轮（如代理挂掉、网络中断或账号异常）后聚合告警，避免单轮抖动误报；
- **QQ 素材库满（`40035007`）**：提示运行 `node src/main.js media --clean` 回收；
- **全部翻译 / 推广模型路由不可用**：仅在所有配置的 CLI + API 路由全部挂掉并退回 X 翻译时告警（单模型切备用模型属于正常路由，不打扰）；
- **QQ 网关监听持续中断 / 轮询主循环异常 / 未捕获致命异常**：及时提醒排查。

单个账号的配置：

```jsonc
{
  "key": "xaccount1",                    // 群里用 /订阅 xaccount1
  "handle": "example_account",
  "displayName": "X账号1",               // 卡片上显示的账号名
  "provider": "xcookie",                // 目前有 xcookie / file(调试用)
  "userId": "0000000000000000000",      // 数字 ID，留空会自动查询
  "includeReplies": true,
  "includeRetweets": true,
  "maxAgeHours": 24
}
```

#### 再加一个账号

1. 在 `accounts` 数组里追加一项，`key` 取个好记的短名字（群里用它订阅），
   `handle` 填 X 的 `@` 后面的名字，`userId` 可以先留空；
2. 重启服务（配置只在启动时读一次）；
3. 在群里 @ 机器人发 `/订阅 <key>`，它会先推一条该账号的最新推文。

> `userId` 留空时第一次拉取会自动查询并写回 `state.json.xgraphql.json`，不影响使用；
> 想指定头像就用 `avatarUrl`，不填则用 X 上的头像。

---

## 群聊与私聊

群聊和私聊共用同一套指令和订阅逻辑，区别只有两点：要不要 @，以及权限限制。

- **群聊**：@ 机器人发指令；群主需要开启「主动推送消息」权限
- **私聊**：直接给机器人发消息，不用 @；没有「主动推送消息」这个概念

指令（群里 @ 机器人，私聊直接发）：

| 指令 | 作用 |
| --- | --- |
| `/订阅` | 查看本会话订阅状态 |
| `/订阅 <账号>` | 订阅，并立刻推一条该账号的最新推文 |
| `/退订 <账号>` | 取消订阅 |
| `/最新 [账号]` | 发一条最新推文：不带参数取本会话已订阅账号里最新的一条；带账号（如 `/最新 xaccount1`）则取该账号最新，**不需要先订阅** |
| `/转推 <推文id>` | 立刻把指定推文发出来（不看订阅、不看新旧）。id 就是链接里 `status/` 后面那串数字，也可以直接贴整条链接 |
| `/翻译 开` / `/翻译 关` | 是否翻译正文（正文 / 引用 / 被回复原推一起翻）；具体用 X 还是大模型由配置决定 |
| `/推广 开` / `/推广 关` | 是否转发推广内容。**关**掉后新推会先按 Agent CLI / 大模型路由表判断「是不是推广」，是就不推（复用 `translate` 路由配置） |
| `/回复 <账号> 开\|关` | 是否转发该账号的「回复」 |
| `/回复 开\|关` | 一次切换**本会话所有已订阅账号**的「回复」转发 |
| `/转贴 <账号> 开\|关` | 是否转发该账号的「转贴」 |
| `/转贴 开\|关` | 一次切换**本会话所有已订阅账号**的「转贴」转发 |

补充说明：

- 机器人被拉进群时**只登记、不推送**，必须发 `/订阅` 才会开始；
- 订阅时「回复」「转贴」默认开启，之后可以单独关掉；
- `/回复 开` / `/转贴 关` 这种不带账号的写法会作用到**本会话已订阅的全部账号**
  （没订阅的账号不受影响）；只发 `/回复` 或 `/转贴` 会列出**本会话已订阅账号**的当前状态，
  例如：

  ```
  ℹ️ 当前已订阅的「转贴」转发状态：
    ✅ yuna · 秋山由奈
    ✅ ami · 前島亜美_Official
    🔕 reo · 倉知玲鳳

  用法：/转贴 <账号> 开|关
        /转贴 开|关（批量）
  ```
- 所有开关都**按会话**保存，A 群关了不影响 B 群；
- `/转推` 不受订阅影响：没订阅的账号、超出补发时限的旧推文，都能手动转出来；
- 私聊消息不用 @ 也会响应，细节见下一节。

### 私聊（C2C）

**开启方式**

1. 在 QQ 里打开机器人资料卡（群聊里点头像，或从机器人列表进入），点「发消息」；
2. 如果发消息后毫无反应，先到 [QQ 机器人后台](https://q.qq.com/) 确认已开通「**单聊**」能力（部分主体需要申请）；
3. 直接发 `/订阅 <账号key>`，用法和群里一致。

**和群聊的差异**

| 项目 | 群聊 | 私聊 |
| --- | --- | --- |
| 触发方式 | 需要 @ 机器人 | 直接发消息 |
| 主动推送权限 | 群主在手机 QQ 里开启 | 无此概念，不需要设置 |
| 会话标识 | `group_openid` | `c2c:<user_openid>` |
| 发送接口 | `/v2/groups/{id}/messages` | `/v2/users/{id}/messages` |
| 回复措辞 | 「发到本群」 | 「发到这里」 |

**注意事项**

- 私聊会话会出现在 `node src/main.js groups` 的列表里，前缀是 `c2c:`；
- 私聊的订阅关系、翻译开关、回复 / 转贴开关都**独立保存**，不与群共享；
- 私聊推送同样受 `forward.perMinute` / `forward.perDay` 限制；
- 私聊完全没回应时，先看日志里有没有 `C2C_MESSAGE_CREATE`：
  没有说明平台没把事件推过来（通常是没有「单聊」能力）；有事件但发送失败，则是权限或密钥问题。

---

## 命令行工具

```bash
node src/main.js doctor            # 体检：凭据 / 推文源 / 会话名单
node src/main.js run               # 常驻：监听事件 + 轮询 + 推送
node src/main.js once              # 跑一轮
node src/main.js once --dry-run    # 跑一轮但只打印，不发送
node src/main.js once --seed       # 把现有推文全部标记为已读
node src/main.js status            # 健康状态：轮次 / 最后成功 / 连续失败
node src/main.js media             # 素材库状态：张数 / 缓存是否过期 / 回收阈值
node src/main.js media --clean     # 图片又发不出去时，把素材库回收到 mediaKeep 以下
node src/main.js xprobe            # 验证 X cookie，打印最新推文
node src/main.js groups            # 查看已登记会话与订阅关系
node src/main.js groups add <openid>       # 手动添加一个会话并开启推送
node src/main.js groups enable <openid>    # 打开某个会话的推送
node src/main.js groups disable <openid>   # 关掉某个会话的推送
node src/main.js groups remove <openid>    # 从名单里删掉
node src/main.js watch             # 只监听事件，自动登记机器人所在的群
# 手动试发（调样式、排查群权限）与告警测试
node src/main.js send-test --account <key> --id <推文id> --group <openid>
node src/main.js send-tweet <推文链接> [--group <openid>]
node src/main.js alert-test        # 向已配置的管理员 QQ 会话发送一条测试告警
```

> `groups add/disable/...` 改的是 `state.json`，而常驻进程内存里也有一份。
> **守护进程在跑的时候，命令行改的群状态会被它下一次保存覆盖**（程序会打一条 warn 提示）。
> 要改群设置，优先在群里发指令；必须用命令行时先停掉守护进程。

---

## 开发

### 目录结构

```
src/
├─ main.js      CLI 入口 + 指令处理（订阅 / 退订 / 最新 / 转推 / 翻译 / 回复 / 转贴）
├─ poller.js    轮询调度：拉取 → 过滤 → 去重 → 逐会话投递；翻译、人物标记、外链卡片都在这里汇总
├─ xgraphql.js  X 客户端：cookie、queryId 自动刷新、UserTweets / UserReplies / TweetResultByRestId、翻译
├─ tweet.js     推文对象规范化、去重键、行首 @ 剥离
├─ qq.js        QQ OpenAPI：token / 发送 / 素材上传 / 分片上传 / 媒体 / 素材回收
├─ gateway.js   WebSocket 网关：群事件 + 私聊事件
├─ format.js    Markdown 卡片渲染（转推 / 回复 / 引用 / 人物标记 / 卡片来源 / 视频提示 / 翻译标记 / 长链接折叠）
├─ fx.js        FxTwitter 详情：引用、真实图片尺寸、视频多档
├─ translate.js 翻译与推广判定：支持本地 Agent CLI、OpenAI 兼容 API、多模型路由与自动降级
├─ alert.js     重大事故 QQ 管理员告警（按事件冷却折叠、URL 脱敏与自动恢复通知）
├─ store.js     state.json：会话、已读、开关、健康状态
├─ http.js      请求封装（代理、超时、大小上限、瞬断自动重试）
├─ commands.js  指令关键词匹配、推文 id 解析
└─ util.js      日志（控制台 + 按天文件）、时间格式化、原子写

test/pipeline.test.js   单测（mock QQ 服务 + 本地推文源）
assets/verified.png     蓝 V 占位图
scripts/                代理准备、网关探测等开发脚本
```

### 一次推送的完整流程

```
Gateway(WS)                    Poller                       QQ OpenAPI
    │                            │                              │
    │  群消息 / 私聊消息          │                              │
    ├──► main.js onMessage ──► store 修改订阅/开关              │
    │                            │                              │
    │       每 300s + 抖动        │                              │
    │                            ├─ xgraphql: UserTweets        │
    │                            │  (+ UserRepliesTimeline)     │
    │                            ├─ 过滤：时间窗 / 回复 / 转贴    │
    │                            ├─ 去重：x:<id>、原推 id        │
    │                            ├─ fx: 详情（图 / 视频 / 引用） │
    │                            ├─ 翻译（按会话开关）            │
    │                            └──► qq.deliver ────────────────┤ 卡片
    │                                                            ├ 图片(素材)
    │                                                            └ 视频(分片)
```

几个关键点：

1. **每个账号每轮只拉一次**，结果在内存里复用给所有会话，避免重复请求 X；
2. **只推「这个账号自己发的」和他转推的**：`UserRepliesTimeline` 的会话模块里会混进
   别人发的父推（日志 `过滤掉 N 条别人的推文（会话父推）`），
   不滤掉的话，卡片头部会标成本账号、内容却是别人写的；
3. **能不能推**还要过三道闸门：账号级（`includeReplies/Retweets`）→ 会话级（`itemFlags`）
   → 时间窗（`maxAgeHours` / `maxPushAgeHours`）。**拿不到发布时间的推文直接跳过**
   （日志 `跳过 N 条没有发布时间的推文`）——宁可漏一条，也不把半年前的旧推当新推补发；
4. **失败不阻塞**：某个会话发送失败只记一条 `部分失败`，不影响其他会话；翻译失败则回落原文。

### 想改某个地方

| 想改 | 去哪 |
| --- | --- |
| 卡片样式（字号、间距、字段顺序） | `src/format.js` 的 `formatTweetMarkdown` |
| 新增一个指令 | `src/main.js` 的 `onMessage`（先 `normalizeCommand`，再分支） |
| 换数据源 | 新增 `src/xxx.js` 导出 `fetchXxx`，在 `src/poller.js` 的 `fetchRaw` 里加 `case`，输出同样的 item 结构即可 |
| 调整过滤 / 去重 | `src/poller.js` 的 `tickAccount` |
| 会话级开关 | `src/store.js`（`setItemFlag` / `getItemFlags` 是现成模板） |
| 发送行为（限频、媒体） | `src/qq.js` 的 `deliver` |

数据源接口约定：`fetchXxx(cfg, { request, meta, logger, stateFile })` 返回数组，每项形如

```js
{
  id: 'x:123',                      // 去重键
  link: 'https://x.com/u/status/123',
  text: '……',
  published: '2026-10-28T06:38:34.000Z',
  images: ['https://…'],
  isRetweet: false,
  isReply: false,
  replyTo: '',
  replyToStatusId: ''
}
```

之后由 `tweet.js` 的 `toTweet()` 统一成内部结构。

### 测试与调试技巧

```bash
node test/pipeline.test.js          # 99 个用例：渲染、过滤、去重、限频、素材回收、卡片元素、模型路由、告警、端到端
node src/main.js once --dry-run     # 真跑一轮但只打印，改样式时最常用
node src/main.js xprobe             # 只验证 X 侧
```

- 单测使用 `provider: "file"` + 本地 JSON 推文源，不碰网络；
- 调样式时先 `--dry-run` 看 Markdown，再用 `send-test --group <小群>` 看实际渲染，别直接发大群；
- X 改版导致 `queryId` 失效时，程序会自动重新抓取并写入 `state.json.xgraphql.json`，
  日志会打印 `已刷新 X 的 GraphQL queryId`；
- 抓不到（X 现在对未登录态只发 `x-web` 壳页，首页里已经没有 `responsive-web/client-web/*.js`）时，
  会退回 `src/xgraphql.js` 里的 `BUILTIN_QUERY_IDS` 兜底表，日志提示
  `改用内置兜底表`。这张表最近验证于 2026-11-30；
  X 真的轮换了 queryId 时会报 `X 可能已轮换 queryId`，届时更新这张表或在
  `config.net.xGraphqlIds` 里直接指定即可。

---

## 设计取舍

**为什么用 cookie 抓 X，而不是 RSS 或第三方 API？**

| 方案 | 延迟 | 成本 | 问题 |
| --- | --- | --- | --- |
| RSS（rss.app 等） | 不可控，实测出现过 **17 小时** | 免费 | 收录延迟、会回填旧推 |
| SocialData / twitterapi.io | 秒级 | 按条计费，实测约 **$3.6/天** | 免费额度很快耗尽（402） |
| 公共 RSSHub 实例 | — | — | Twitter 路由已全部关闭（404/503） |
| **X cookie + GraphQL（本方案）** | ≈ 轮询间隔 | 免费 | cookie 会过期，建议用小号 |

**为什么卡片里没有视频？** QQ 的 Markdown 不支持视频，所以视频单独作为消息发送，
卡片里只留一行提示。

**视频文件名为什么带昵称和时间？** QQ 里视频消息直接显示文件名，而 X 的原始文件名是
`_nkCj6IHB1G6TxvM.mp4` 这种看不出内容的串。所以统一命名成
`<发布者昵称> <日期> <时间>.mp4`，例如 `秋山由奈 2026-11-19 22-15.mp4`
（时间里的冒号换成 `-`，因为 Windows 文件名不允许 `:`；昵称里的非法字符也会被替换）；
引用推文里的视频用**引用作者**的昵称和那条原推的时间。

**为什么正文行首要插零宽空格？** QQ 会把行首的 `#` 当标题、`>` 当引用，
插一个不可见字符就能阻断语法，不影响阅读。

**蓝 V 是「真认证才画」的。** 主推头部、转帖内容、引用块、回复块走同一套判断，
认证状态有两个来源，任一说带标就算带标：

| 来源 | 字段 |
| --- | --- |
| X GraphQL | `is_blue_verified`、`verification.verified`、`verification.verified_type` |
| fxtwitter | `author.verification.verified`、`author.verification.type` |

> 为什么三个字段都要看：`is_blue_verified` 只代表「订阅了蓝标」，老式认证在
> `verified` 里，而 **Business / Government / Organization 这类机构徽章只在
> `verified_type`（或 fxtwitter 的 `type`）里有值，此时 `verified` 反而是 false**。
> 只看 `verified` 的话，像 `@heavenburnsred` 这种机构号就会掉标。

**日文推文里那种「分隔线」也要挡。** 很多人用 `￣￣￣￣` 或 `ーーーー` 做分隔，
Markdown 会把这种「纯横线的一行」当分隔线，还会顺手把**上一行**变成大字标题 ——
实测一条推文的第一行 `🪐AIMI ASIA TOUR 2026「STAR RISING」🪐` 就这么被放大了。
所以除了 ASCII 的 `---` / `===`，`￣ ー ― — ─ ━ ═ ≡` 这些也一并挡掉。

**`@提及` / `#标签` 是怎么变成链接的？** QQ 的 Markdown 支持 `[文字](链接)`，所以渲染前会把正文里的
实体改写成链接：

| 原文 | 渲染成 | 点开 |
| --- | --- | --- |
| `@某人` | `[@某人](https://x.com/某人)` | 个人主页 |
| `#标签` | `[#标签](https://x.com/hashtag/标签)` | 标签页 |

规则和 X 一致：

- 提及只认 1–15 位的 `A-Za-z0-9_` 用户名，前后不能紧贴字母数字（`中@文`、`@a@b` 都不算）；
- 标签**首字符不能是数字**，和 X 一致：`11月回#17公開されました` 里的 `#17公開されました`
  是普通文字，不是标签（X 的 entities 里也没有它）；
- 优先用 X 自己返回的 `entities.hashtags` 当标签清单（转推取被转推那条的），
  拿不到才退回正则；
- 标签允许中文/假名/数字/下划线，碰到空白、标点、emoji 就结束（`#ハロウィン🎃` 只链 `#ハロウィン`）；
- 邮箱（`foo@bar.com`）、URL 里的内容、以及 `##标题` 这类 Markdown 语法原样保留；
- 主推、转帖内容、引用块、被回复原推都走同一套处理，译文里的实体也会被改写。

**超长链接会折叠成「域名/…」。** 正文里超过 `forward.longUrlChars`（默认 25）个字符的链接，
渲染成 `[idol-afterschool.com/…](原链接)`：显示的是域名，点开还是原地址。
`t.co` 那种二三十个字符的短链不受影响；设成 `0` 就完全不处理。超长链接和 `@提及`、`#标签`
可以同时出现在一行里，互不干扰。链接里的**成对括号会保留**（维基百科那种
`…/前島亜美_(声優)` 不会被截断），中文标点（`。，`）不会被吞进链接。

**不带协议的裸链接也会变成可点击链接**：`twitch.tv/fmg_`、`example.com/path` 这类写法
（X 正文里很常见，客户端也会自动识别）会渲染成 `[twitch.tv/fmg_](https://twitch.tv/fmg_)`，
点开自动补上 `https://`。只认「域名 + 至少一段路径」，`Mr.Smith`、`e.g.`、`1.2.3`
这类普通文本不会被误判。

**「是不是转推 / 回复」以数据源为准。** GraphQL 给了 `retweeted_status_result` /
`in_reply_to_*` 就照它；只有本地 `file` 源这类没有结构化字段时，才退回看正文，而且只会认
行首的 `RT @用户: …`、`Replying to @…`。日文推文里常见的「RTお願いします！」
「RTした人の中から抽選で」是本人写的话，不会被当成转推。

**标签边界要按原文算，不能按译文算**：X 的译文经常把标签后面的空格吃掉 ——
原文是 `#早稲田祭 お疲れ様でした！`，译文变成 `#早稲田祭感谢大家的辛勤付出！`。
如果直接在译文上匹配，中日文都算「字母」，`#早稲田祭感谢大家的辛勤付出` 整句都会被当成标签。
所以渲染时先用**原文**（有空格、边界准确）取出标签列表，再按这个列表去译文里精确替换。
替换必须**一次匹配完成**（长标签排在前面优先）：如果按标签逐个 replace，
先换掉 `#愛美_星々の宴` 之后再换 `#愛美`，会命中刚生成的链接文字，
产出 `[[#愛美](…)_星々の宴](…)` 这种嵌套结构，QQ 里会显示成断行的一堆字符。

**大模型译文的标签会兜一层底。** LLM 有时会把标签里的字也改掉（`#夜行性自論` → `#夜行性自论`），
精确匹配就漏了，标签会变成没链接的纯文本。所以精确匹配之后再跑一次「兜底匹配」：
拿原文标签表去对齐，能对上就**显示回原文标签、链到原文标签页**；
译文把标签和后面的正文粘在一起时，也只链标签本身、剩下的字留在外面
（例如 `#夜行性自论とても` → `[#夜行性自論](…)とても`）。

**为什么 `#标签` 不翻译？** X 自己的翻译接口不翻标签 —— 实测换过 16 种
`translationSource`、8 种语言码、Android/iOS 的 UA，`#夢のポップスター公演` 都原样返回
（标签在它眼里是 entity，不进翻译）。X 客户端里能翻，走的是另一套没开放的后端。
默认（`translate.provider: "x"`）时标签保留原文；正文、引用、被回复原推都会翻。

**翻译可以选谁来翻，也支持多模型自动路由。** `translate.provider` 支持四个值：

| 值 | 行为 |
| --- | --- |
| `x`（默认） | 用 X 自带的翻译接口，页脚标 `由X自动翻译` |
| `api` | 按 `translate.api`（或其 `routes` 多模型路由表）依次调用 OpenAI 兼容 `/chat/completions`（DeepSeek、OpenAI、本地 vLLM 等），页脚按实际命中路由标 `由<模型显示名>翻译`；全部失败回退 `x` |
| `cli` | 按 `translate.cli`（或其 `routes` 多模型路由表）依次调用本机已登录的 Agent CLI（`agy`、`claude`、`codex`、`gemini` 或 `custom`），页脚按实际命中路由标 `由<显示名>翻译`；CLI 路由全部失败再依次走 `translate.api` 路由表，仍不可用回退 `x` |
| `auto` | 按顶层 `translate.routes` 跨通道自由混排（如 `CLI 模型 A → API 模型 B → CLI 模型 C`），全部不可用回退 `x` |

路由与容错细节：
- `cli` / `api` 模式下提示词要求保留 `@提及` / `#标签` / 链接 / emoji 不动，只翻译正文；`cli` 模式在独立空临时目录中非交互执行并禁用斜杠命令与工具调用（防止推文内容注入或读取本地配置），默认继承 `net.proxy`。
- **单路由独立冷却**：每条模型路由有独立的冷却计时（默认 3 分钟）；某条路由超时、限流或配额耗尽（如 `RESOURCE_EXHAUSTED` / `Third-party quota reached`）时**不再浪费重试**，只冷却该条路由并立刻切到下一条备用模型，不影响同通道其它模型。若报错自带 `Resets in ...` 重置倒计时，会自动拉长该路由冷却（上限封顶 30 分钟），配额恢复后自动切回主力模型。
- 正文、引用推文、被回复的那条原推走同一套路由路径（原推正文要先单独取一次，有 10 分钟缓存，同一轮不会重复请求）；全部路由失败仍会自动回退到 X 自动翻译，不会因为单个模型挂了就不翻译。

**推广内容可以过滤。** 会话发 `/推广 关` 后，每条新推在推送前会先按 Agent CLI / 大模型路由表判断
「是不是推广」，是的话就不推给这个会话：

| 情况 | 行为 |
| --- | --- |
| 默认（`/推广 开`） | 照常推，不做判定 |
| `/推广 关` | 推之前先判定；判定为推广就不推给这个会话，其它没关的会话照推 |
| 没人开过滤 | **完全不调模型**（这条推文在别的会话不需要判定，就不花钱） |
| 某条模型路由失败 / 冷却中 | 自动跳过并切换到路由表里的下一个备用模型（含 CLI 内备模与 API 备模）；全部失败则按非推广继续 |
| 没配模型 / 判定失败 | 按「不是推广」处理（fail-open），日志记录失败原因并按非推广放行 |

判定复用 `translate` 的完整路由配置（与翻译共享每条路由的独立冷却状态），提示词只让它回答 `PROMO` / `OK`：
带货、优惠码、抽奖引流、商业合作算推广；出演/活动/发售情报、日常分享不算。
**判定只看这条推文自己的正文**——引用的那条、被回复的那条原推都不参与，避免引用里是广告就误伤整条。
只作用于自动推送，`/转推`、`/最新` 这类手动指令不受影响。

**图片下面那行「某某 及另外 N 人」是哪来的？** X 的图片可以标记人物，
数据在 `extended_entities.media[].features.all.tags[]`（每个 tag 带 `name` / `screen_name` / `user_id`）。
fxtwitter 不返回这个字段，所以：

- 主推文 / 转帖内容：直接用 X GraphQL 时间线里的 `media[].features`（转推会看 `retweeted_status_result` 里的原推）；
- 引用推文 / 被回复的原推：fxtwitter 只有正文和图片，没有标记，所以额外查一次 GraphQL
  `TweetResultByRestId`（按 id 取单条），结果按 tweet id 缓存，一条推文只查一次。

渲染时按 X 的样式压成一行引用块放在图片下面：一个人就直接写名字，多个就写「第一个 及另外 N 人」。
引用块里的图片也走同一套逻辑，标记会出现在引用块内部。没有标记的推文不会多出这一行。

**带外链卡片的推文（比如 fanicon 的「New Post Available」）怎么处理？**
这类推文的媒体其实是 X 的链接预览卡片，fxtwitter 只返回 `twitter_card: "tweet"` 一个枚举值，
内容在 GraphQL 的 `card.legacy.binding_values` 里（`domain` / `title` / `photo_image_full_size_original` 等）。
所以没有自带图片时，会把卡片预览图当成图片发出去（同样走素材库或图片消息），
并在图片下面补一行 `> 来自 fanicon.net`，和 X 客户端的显示一致。

三种位置都支持：

- **转帖 / 主推文**：直接走主推文那套（自带图片优先，没有才用卡片图）；
- **引用推文 / 被回复的原推**：额外查一次 GraphQL 拿卡片，卡片图会出现在引用块内部，
  `来自 xxx` 也在块内（同样缩进）。

**但有一种情况要跳过卡片图**：推文自己带了引用推文。X 客户端这时只展示引用卡片，
正文里那个链接的预览图是不显示的；我们要是也补一张，卡片里就会多出一张 X 上没有的图。
所以取图顺序是「自带图片 → 引用推文 → 外链卡片」，有引用时不再补卡片图（卡片视频同理）。

**被引用的是「X 长文（Article）」怎么办？** 这类推文（`x.com/i/article/…`）的正文只有一条链接，
标题、摘要、封面都在 GraphQL 的 `article.article_results.result` 里
（`title` / `preview_text` / `cover_media.media_info.original_img_url`）。
所以引用块里会渲染成**加粗标题 + 摘要 + 封面图**，`查看原帖` 也指向长文地址 ——
和 X 上看到的一致，而不是干巴巴一个链接。

摘要最多展示 **200 字**。这里有个绕不过去的事实：**X 的接口只给 `preview_text`，拿不到长文全文**
（`article_results.result` 里只有 `title` / `preview_text` / `cover_media`；文章页是 SPA，
直接请求 `/i/article/<id>` 拿不到正文，`/i/api/2/articles/<id>` 之类的 REST 探针全是 404）。
也就是说：**只要引用的是长文，我们转发的就必然是节选**。

所以引用块里会固定补一行缩进的提示，字数是实际转发出去的长度：

```
> 长文仅节选前 113 字，全文见原帖    ← preview_text 本身就这么长（X 给的节选）
> 字数过多，仅转发前 200 字          ← preview_text 超过 200 字、被我们截断
```

卡片是**视频**的情况分两种：

| 卡片类型 | 处理 |
| --- | --- |
| `summary_large_image`（TikTok、fanicon 这类） | X 只给了封面图，没有视频地址 —— 发封面图 + `> 来自 tiktok.com` |
| `player`（带 `player_stream_url`，如 YouTube） | 有可下载的视频流，就把视频当普通视频发（`> 🎬 视频共 1 段`），`来自 xxx` 跟在卡片里，封面图只作为兜底 |

> 判断依据是卡片里有没有 `player_stream_url`；没有就只能发封面，
> 因为 X 本身没有把站点视频转存过来。

视频在三种位置都生效，走的是同一套逻辑（码率挑档、`maxVideoMB` 上限、超限降档、`maxVideos` 条数上限、`videoDedupeHours` 近期去重）：

- **转帖 / 主推文**与**引用推文 / 被回复原推**（含自带视频和外链 player 卡片视频）都会在卡片中留下提示，实际视频接在卡片后面单独发送，且主推与引用/回复块共享 `forward.maxVideos`（默认 `2`）的单条视频上限。
- 卡片里的视频提示分四种情况：
  - **1 段**：`> 🎬 视频共 1 段，见下条消息`
  - **多段（未超上限）**：`> 🎬 视频共 2 段，见下 2 条消息`
  - **超过 `maxVideos` 上限**：`> 🎬 视频共 16 段，仅转发前 2 段，见下 2 条消息`
  - **在 `videoDedupeHours`（默认 `6`）小时内已向该会话转发过**：不再重复下载和发送，提示改为
    `> 🎬 视频共 16 段，因 6 小时内已转发过此视频而不再重复发送，见上方聊天记录`
- **视频去重按会话隔离并持久化在 `state.json` 的 `sentVideos` 中**：A 群发过不会影响 B 群正常接收；重启进程后窗口内依然生效；同一 X 视频的不同清晰度/码率档位会归一化成同一个视频 ID（如 `xvid:ext_tw_video/<id>`），多个账号转推同一条视频或作者编辑带视频推文时都能精准识别不刷屏。

**为什么图片要传素材？** 官方文档说 Markdown 里的图片可以直接用公网 URL
（平台会下载转存），但**腾讯的服务器连不到 `pbs.twimg.com`** —— 实测：
同一张 Markdown 里放腾讯 COS 的公共图能正常显示，放 X 图床的图（带不带参数都一样）
就加载不出来。所以才要先把图传到「素材管理」，拿 `qqbot-media://` 引用。

**图片画质是怎么定的？** X 的图床支持 `?name=` 参数控制尺寸，默认返回的是压缩版
（实测同一张图：默认 `900×1200 / 234KB`，`?name=orig` 是 `1536×2048 / 548KB`）。
fxtwitter 给的链接本身就带 `name=orig`，但走 GraphQL 兜底时拿到的是不带参数的压缩版。
打开 `forward.originalImage` 后会统一改写成 `?name=orig`；原图超过平台 10MB 限制时，
自动退到 `4096x4096` → `large` → `medium` 再试。
上传到素材库的内容我们验证过是**字节一致的原图**（没有被平台二次压缩）。

素材库的关键限制（都来自[官方文档](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/material-management.html)）：

| 项目 | 限制 |
| --- | --- |
| 数量 | 单机器人 **100 张**，超了 `prepare` 直接 40035007 |
| 单张大小 | ≤ 10MB，格式 png / jpeg / gif / webp |
| 有效期 | **滑动过期**：每次被消息引用后顺延，连续 90 天没人引用才失效 |
| 查询 | 一页 20 条，翻页用 **`cursor`**（`offset/limit/page` 都没用） |
| 删除 | 删了只影响**新消息**能否再引用；**已发送的消息不受影响**（发送时平台已转存副本）✅ 已实测 |

所以回收策略很直接：到 `mediaPruneAt`（默认 90 张）就用 `cursor` 翻全库，
**从最旧的开始删**，删到 `mediaKeep`（默认 60 张）为止 —— 最近发的图一张都不动，
已发出去的图也不会因此消失。

至于卡片里放不放图，`imageMode` 三种：

| 值 | 效果 |
| --- | --- |
| `auto`（默认） | 素材库 < `mediaInlineUntil` 时内嵌；到线时先按 `mediaPruneAt` 回收旧素材再判断，腾得出空间就继续内嵌，只有真的回收不了才降级成单独发 |
| `inline` | 永远内嵌 |
| `message` | 永远单独发图片消息（不占配额） |
| `media` | 图文同条：文字 + 首图一条消息，其余图接着发。不占配额，但**正文只能是纯文本** |

> 想一次腾空素材库：`node src/main.js media --clean`。

---

## 已知限制

这些是平台本身的约束，不是 bug，写在这里免得反复排查：

| 限制 | 说明 |
| --- | --- |
| 素材库 **100 张** | QQ 的硬上限，超了连头像都传不上去（`40035007`）。本程序会自动回收最旧的，但**历史消息里的图会随回收失效** |
| `#标签` 不翻译 | 标签在 X 眼里是实体，翻译接口不翻；接大模型时也要求它逐字照抄。所以标签永远保留原文写法 |
| 被动回复最多 5 条 | `/最新`、`/转推` 走被动回复，卡片占 1 条，所以最多再跟 4 张图 / 视频。额度用完后视频**根本不会被下载上传**（日志一条 `被动回复条数已用完`），不会白耗流量 |
| 视频软限 30MB / 硬限 200MB | 超过 30MB 平台会把视频**降级成「文件」**（不能直接播放），超过 200MB 直接报错。程序按码率 × 时长估算挑档，`maxVideoMB` 可调 |
| 卡片里不能放视频 | QQ 的 Markdown 不支持视频，视频永远是单独一条消息 |
| 图片会被平台审核 | 违规的图发不出去（`40034006`）。这时卡片照发，配图位置换成一行 `> ⚠️ 共 N 张配图因内容违规无法发送`，不会整条降级成纯文本 |
| `pbs.twimg.com` 客户端连不上 | 必须经素材库转存；直连公网图片 URL 在 QQ 客户端里加载不出来 |
| cookie 会过期 | 几周到几个月不等，日志报 `401` 时重新复制一次 |
| 大模型翻译依赖外部接口 | 要能访问 `translate.api.baseUrl`；失败会自动回退 X 翻译，不影响推送 |

---

## FAQ / 排错

| 现象 | 原因 / 处理 |
| --- | --- |
| `X 拒绝了请求（401）` | cookie 过期，重新复制 `auth_token` |
| `40034105 主动消息失败, 无权限` | 群主没开「主动推送消息」 |
| `[handle] 本轮拉取失败` + `ECONNRESET` / `TLS` | 代理抖动。程序对 GET 会自动重试 2 次；只失败一轮会在下轮自己补上，连续失败才需要查网络 |
| 图片发不出来 | 检查代理是否可用；失败时会只发文字卡片 |
| 日志有 `40034006 消息内容违规` / 配图不见了 | 图片被平台审核拦了。卡片照常发，配图位置换成 `> ⚠️ 共 N 张配图因内容违规无法发送`；图片消息模式下会额外补一句说明，不会被静默吞掉 |
| 图片一直「加载中」/「加载失败」 | 该图片引用的素材已不在库里。程序发消息前会核对缓存、发现死链就重传；用 `node src/main.js media` 看库容 |
| 图片和头像突然全没了（日志有 `40035007`） | 素材库满 100 张。程序会自动回收旧素材再重传；想一次腾干净用 `node src/main.js media --clean` |
| 老消息里的图突然不见了 | 素材被回收了，平台限制，无法恢复 |
| 视频没发或变糊 | 看日志里的 `视频选档：1280x720 @2176kbps ≈ 7.8MB（上限 30MB）`。想换更高画质就调大 `maxVideoMB`，但超过 30MB 会变成文件；若卡片提示「因 N 小时内已转发过此视频而不再重复发送」，则是命中了 `forward.videoDedupeHours` 去重（设 `0` 可关闭）；超出 `forward.maxVideos` 的段数也不会转发 |
| 卡片里没有引用块 | 引用推文获取失败（X 限流或推文已删），日志会有 `准备引用推文失败` |
| 配了 Agent CLI / 大模型翻译，卡片却降级了 | 看日志里的 `Agent CLI 翻译失败，降级到大模型 API：…` 或 `大模型翻译失败，回退到 X 自动翻译：…`。CLI 常见问题是未登录（先在终端启动一次 `agy` 登录）、命令不在 PATH 或代理未通；API 则检查 `baseUrl` / `model` / `apiKey` |
| 翻译很慢或超时 | CLI 调大 `translate.cli.timeoutMs`（默认 90s；偶发超时默认仅短冷却 30s `timeoutCooldownMs`，其它错误冷却 3 分钟 `cooldownMs`），API 调大 `translate.api.timeoutMs`（默认 30s）。超时会自动走降级，不会卡住推送 |
| 重复推送 | 转推的转帖 id 与原推 id 已双向标记；若第二条卡片页脚带有「编辑于」，说明是蓝标作者编辑了原推生成新版本（并非发重）；若仍异常重复，检查 `state.json` 是否被外部改写 |
| `/订阅` 没反应 | 看日志有没有 `收到指令`；没有则是网关事件没进来（intents / 机器人能力） |
| 私聊发指令没反应 | 机器人后台没开「单聊」能力；看日志有没有 `C2C_MESSAGE_CREATE` |
| 服务好像停了 | `node src/main.js status` 看「上次轮询」是否在 10 分钟内 |
| 日志找不到 | `logs/run-YYYY-MM-DD.log`，按天分文件，跨天也会自动切换 |

---

## 合规与免责

> **实现声明**：这个项目是围绕个人使用场景摸索出来的实现，**不一定是最优方案**。
> 例如「用登录 cookie 抓 X」属于非官方手段，卡片样式也只能近似 QQ 原生卡片；
> 如果你的需求可以用官方 API 或 Webhook 满足，请优先选择官方方案。

- 本项目是个人自用的小工具，**与 X、腾讯均无关联**；
- 请自行确认使用方式符合 [X 服务条款](https://x.com/tos) 与 [QQ 机器人规范](https://q.qq.com/wiki/)；
- 抓取内容建议仅用于个人备份和小范围交流，不要用于商业分发；
- 使用小号、低频轮询、随机抖动都能降低风控概率，但**无法保证不会被限制**，请自行承担风险。

---

## License

[MIT](LICENSE) © 2026 Max凌光 (x2qq)

`assets/verified.png` 仅作蓝 V 徽章占位，如涉及商标问题请替换或删除。
