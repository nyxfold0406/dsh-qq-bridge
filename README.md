# QQ 桥 · dsh-qq-bridge

**用手机 QQ 管理 DeepSeek Harness 的会话。**

人不在电脑前，也能知道哪个会话在跑、把新任务丢进指定工作区、把某一轮掐掉、
让需要审批的动作落到你的手机上。回答**逐段实时**发回聊天，长任务跑完自己回来报。

它不是"把模型接进 QQ"的聊天机器人。**它把 QQ 变成 DSH 的遥控器。**

---

## 一、它解决的问题

DSH 是桌面上的一台机器：会话、工作区、后台任务、待审批。人一离开键鼠，
这台机器就失联了——你看不见它在干什么，也没法给它派活。

现有做法有三条路，各缺一块：

| 做法 | 缺什么 |
|---|---|
| 每个 QQ 聊天各开一个持久 agent（多数同类） | 能记住上下文，但会话数量跟着聊天数涨，上下文越滚越大，群里说话也会长出会话 |
| 让 agent 自己刷消息、自己发 | 你在不在场都一样，出问题找不到人；风险面大 |
| 远程桌面 / SSH | 手机上调不了会话，只能看屏幕 |

这个插件走第四条：**在 QQ 里做会话管理**——列、接、开、挂、盯。

---

## 二、设计上我们做了什么

下面每条都是「问题 → 做法 → 你得到什么」。**不吹首创**，同类里有重叠；差别在组合和取舍。

### 1. 总机（Lily）+ 代际编号

**问题**：如果 QQ 永远绑在同一个会话上，那个会话的历史会无限膨胀，越聊越贵、越聊越迟钝。

**做法**：挂断不是"断开连接"，而是**开一个新的总机**。每个总机叫 `controlV0.N`，
N 递增；旧的那个归档。总机是个干活的普通会话，不是特殊角色——它只是被绑定的那个。

**你得到什么**：随时能"换一张白纸"，不用手动删会话；上下文成本可控。

### 2. 接线是持久化的，而且是**有主**的

**问题**：桥重启后不知道电话该接给谁；更麻烦的是，任意一个会话都能抢走这条线。

**做法**：
- 绑定写进 `state.json`，重启后照旧生效；绑定变更写 `bind.log`（谁、什么时候、从哪到哪）
- 只有**总机**、或**当前拿着电话的那个会话**有权改绑定或挂断（`mayRebind`）
- 每轮投递前从磁盘读一次绑定——多实例时不会各认一个会话

**你得到什么**：不会被某个会话"劫持"；出了问题有流水可查。

### 3. 会话没了，电话自动回总机

**问题**：在 GUI 里把会话删了或归档了，QQ 这边的消息就投进黑洞——不报错、不回复，你以为它死了。

**做法**：投递前确认会话还能接活（存在、未归档）；不能就回落到总机，并在 QQ 上说一句
「原来接的那个会话不在了，已经转回总控」。会话列表（`/会话`、`qq_list_sessions`）
本身也**不列已归档的会话**。

**你得到什么**：不会静默失联，也不会对着一堆归档会话挑错人。

### 4. 忙的时候说实话，并且你能选怎么排

**问题**：会话正在跑一轮，你的新消息要么被默默排队，要么把当前轮打断——你没得选。

**做法**：检测到忙碌就在 QQ 上回一句，并按当前模式说实话：`/排队` 时回
「手头那轮还没跑完，消息排着了」；`/插队` 时回「手头那轮还没跑完，消息插队了，打断它先回你」。
`/插队` 让下一条**直接塞给模型**（打断当前轮），`/排队` 恢复等它跑完。
这个选择存在 `state.json`，重启也记得。挂断类指令永远插队。

**你得到什么**：知道它在忙，不是坏了；急事能立刻打断，不急的就排队。

### 5. 回复逐段实时到手机

**问题**：一轮跑很久，模型中间说了"我先查一下""找到了"，手机上等半天只有最后一句。

**做法**：会话每输出一段 assistant 文本，桥就发一条到 QQ，和 GUI 里一样能看到过程。
中断/出错的回合补一句「（这轮被打断了）」/「（这轮出错了）」。

**你得到什么**：手机和电脑看到的是一回事；长任务不再是黑箱。

### 6. 群聊不建会话

**问题**：群里一句话就开一个会话，成本高、污染列表、还容易被群友带上歪路。

**做法**：群消息走另一条路——拼提示词、调一次模型、发回，**不建会话、不给工具**，
带限流（每人每分钟）和最小间隔。

**你得到什么**：群里能互动，但不会长出一堆垃圾会话。

### 7. 审批落到手机

**问题**：需要你点头的动作，人不在电脑前就卡在那里，而你以为它还在跑。

**做法**：审批和提问会转发成 QQ 消息；回「允许」/「拒绝」/编号即可。
超时、取消都走同一个出口，不留挂死的回调。

**你得到什么**：手机就能放行。

### 8. QQ 发来的文件会落盘

**问题**：QQ 发来的文档以前只以 `[CQ:file,…]` 占位符进入 prompt，模型拿不到文件，也没法读。

**做法**：收到 `file` 段时用 NapCat 的 `get_file` 换到本机路径，复制到绑定会话工作区的
`inbox\qq_files\`（取不到会话目录时退回桥的 `dataDir\inbox\qq_files`）；文件名清洗掉路径分隔符、
非法字符和 Windows 保留名，重名加 ` (2)` 不覆盖旧文件；复制后校验字节数，并与消息里声明的
`file_size` 比对。本地绝对路径写进 prompt，`[CQ:file,…]` 占位符不再进入正文。文件过期、太大
（默认上限 50 MB）或取不到时，在 QQ 回「文件暂无法接收（原因），可以改发图片或文本」。

**你得到什么**：手机上发来的 Word / PDF / 表格，电脑上的会话能直接用文件工具打开。

### 9. 上线自检：发出消息才算上线

**问题**：`get_login_info` 通只说明 NapCat 登录着，不等于消息真发得出去；人不在电脑前时，
桥「看着在线」却收不到消息最误事。

**做法**：桥启动后约 1.5 秒、以及 NapCat 掉线重连后，主动往主人 QQ 发一条
「QQ 桥自检：已上线，这条消息能正常发出。」（`selfCheckText` 可改）。只有这条（或任何一条回复）
真的发出成功，`/状态` 和 `qq_status` 才显示「已上线」；心跳失败立刻撤销，恢复后重新自检；
发送失败保持未上线并每分钟重试，日志和 `last-error.txt` 里都有记录。

**你得到什么**：晚上回来打开 DSH，手机 QQ 收到那条自检消息，才算桥真的通了；不用靠猜。

### 10. 形态：薄、零依赖、自带离线回归

- 约 5 千行、19 个模块，`src/bridge.js` 约 480 行装配
- 只用 Node 标准库，**零 npm 依赖**，不用装第三方运行时
- `node scripts/smoke.mjs` 在本地伪造一个 OneBot 服务端，把
  「收消息 → 路由 → 投递 → 回话」整条链跑一遍，不需要真号

**你得到什么**：改得动、看得懂、坏了能自己查。这一点对"长期自己用"比功能多更重要。

---

## 三、可选扩展：日程 / 待办

`/日程`、`/待办` 不在主包里——它们依赖「桌面待办小窗」的数据，属于选装。
想要的话装：

```powershell
dsh plugin add @nyxfold/dsh-qq-schedule
```

主包收到自己认不出来的 `/xxx` 时会广播一个 `qq/command` 事件，这个扩展插件接住
`/日程`、`/待办`。**不装它，主包完全不受影响**，那两个命令会当普通消息投给会话。

---

## 四、这个方向已经有更完整的实现

已经有几类现成做法：个人号协议端（OneBot / NapCat）、腾讯官方 Bot API、
以及把桌面分身、记忆、语音都做进去的整套角色。功能面都比这个插件宽得多。
如果你要的是开箱即用的全能，先用它们，不必自己拼。

这个插件的取舍只有一句：**做一根管子，不做一个人。**

| 它的选择 | 因此没有 |
|---|---|
| 只用 HTTP 上报，不碰 WebSocket | 中间消息的实时推送 |
| 一条线 + 一个总机，挂断换新 | 每个聊天各自的长期记忆 |
| 零 npm 依赖，约 4 千行 | 大量现成功能，很多要自己补 |
| 群聊不建会话，直接调一次模型 | 群里的成员画像和记忆 |
| 业务命令（日程/待办）拆成独立包 | 开箱即全，得自己多装一个 |

换来的是：改得动、看得懂、坏了能自己查。

代价也写在前面：**用的是个人号协议端，违反平台协议，有账号受限风险。**
官方 Bot 路线完全不碰个人号，这是它唯一的、但很硬的优点。

---

## 五、安装

前置：Windows、DSH、[NapCat](https://github.com/NapNeko/NapCatQQ)（OneBot v11 运行时）。

```powershell
# 方式 A：从 npm 装（推荐）
dsh plugin add @nyxfold/dsh-qq-bridge

# 方式 B：从源码拉
git clone https://github.com/nyxfold0406/dsh-qq-bridge.git

# 挂到 DSH profile（C:\Users\<you>\.dsh\profiles\<profile>\package.json）
#   dependencies:        "@nyxfold/dsh-qq-bridge": "link:<解压目录>"
#   dsh.profile.bundles: 加入 "@nyxfold/dsh-qq-bridge"

# 配自己的值
copy cordis.patch.example.yml cordis.patch.yml   # 至少改 allowUins

# 重启 DSH
```

NapCat 那边只有一处要配：HTTP 上报（post_url）指向 `http://127.0.0.1:6721/`。

### 关于 UAC

NapCat 要注入客户端进程（通常在 `Program Files` 下），**这一步必须管理员权限**。
常见做法是在 `.bat` 里自我提权，代价是每次登录弹一次 UAC。

本插件本身不需要提权。要免掉那次弹窗的是**启动方式**：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\windows-run-at-logon.ps1 `
  -TaskName NapCatQQ -Target "D:\path\to\start-napcat.bat" `
  -RemoveStartupLink "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\NapCatQQ.lnk"
```

设置一次（会弹一次 UAC），之后开机自动跑、不再弹。卸载加 `-Remove`。

---

## 六、在 QQ 上怎么用

**在会话里**：`/qq bind` 把当前会话接到 QQ。

**在 QQ 里**：

| 你说 | 它做什么 |
|---|---|
| `/状态` | 桥的体检：NapCat 在不在线、绑的哪个会话、你在不在电脑前、忙时插队还是排队 |
| `/会话` | 可接的会话列表（**不含已归档**），编号和「接 N」一致 |
| `/任务` 或 `/进度` | 所有会话的快照：谁在跑、跑了多久、几个后台任务、待办到哪 |
| `接 N` / `qq_bind_session` | 把第 N 个会话接到手机上 |
| `新 N` / `qq_call_workspace` | 在第 N 个工作区开一个新会话并接通 |
| `挂了` | 挂断，开一个新总机 |
| `/插队` / `/排队` | 会话忙时，下一条消息是打断当前轮还是排队 |
| `/模型 N` | 换模型（`/模型 恢复` 回默认） |
| `允许` / `拒绝` | 审批 |
| `/多条开始` … `/多条结束` | 攒几条消息，最后一次投给会话（`/结束` 仍兼容） |
| `我在电脑前了` | 纠正"你在手机上"的默认假设，之后不再提醒 |
| `/收图 开始` … `/收完了` | 批量收表情进库 |
| 发一个文件（Word / PDF / 表格等） | 落盘到绑定工作区的 `inbox\qq_files\`，把本地路径交给会话去读 |

八个工具：`qq_send_file`、`qq_status`、`qq_activity`、`qq_list_sessions`、
`qq_bind_session`、`qq_call_workspace`、`qq_workspaces`、`qq_hangup`。

> 文字不是工具。QQ 发起的回合，回复会自动逐段发到 QQ；要发文件用 `qq_send_file`。

---

## 七、配置

默认值在 `src/config.js` 的 `DEFAULTS`，**深合并**：只写要改的键。完整示例见
[`cordis.patch.example.yml`](./cordis.patch.example.yml)。

| 键 | 默认 | 说明 |
|---|---|---|
| `napcatUrl` | `http://127.0.0.1:3000` | NapCat 的 HTTP 地址 |
| `listenPort` | `6721` | 入站端口，必须等于 post_url |
| `allowUins` | `[]` | 白名单；**空 = 谁都不理** |
| `ingressToken` | `''` | 入站令牌；设了以后 post_url 要写成 `/<token>` |
| `dataDir` | `~/.dsh/qq` | state / bind.log / bridge.log |
| `switchboardDir` | `Switchboard` | 总机的工作目录名 |
| `maxChars` | `600` | 单条上限，超了分段 |
| `maxFileBytes` | `52428800` | 收到的 QQ 文件大小上限（50 MB） |
| `fileTimeoutMs` | `30000` | 向 NapCat `get_file` 取文件路径的超时（毫秒） |
| `selfCheckText` | `QQ 桥自检：已上线，这条消息能正常发出。` | 上线自检时主动发给主人 QQ 的那句话 |
| `logLevel` | `info` | 同时写 `dataDir/bridge.log`（2MB 滚动） |
| `group.*` | 关闭 | 群聊白名单、模型、人设、限流 |

`/日程` `/待办` 的配置在扩展包 `@nyxfold/dsh-qq-schedule` 里（`todoAppDir`、`scheduleDays`）。

---

## 八、排查

| 症状 | 先看什么 |
|---|---|
| 发不出消息 | `/状态`；NapCat 是否登录 |
| 收不到消息 | post_url 是否指向 `127.0.0.1:6721`；`allowUins` 是否为空 |
| 回了但很慢 | 会话是否在忙：`/任务` |
| 语音没转文字 | `pythonPath` 指向的解释器有没有 faster-whisper |
| 群里不回 | `group.allowGroups`、`requireMention`、`maxPerMinute` |
| 日程/待办没反应 | 是否装了 `@nyxfold/dsh-qq-schedule`，`todoAppDir` 是否指对 |
| 发的文件读不到 | `bridge.log` 里有没有 `QQ file received` / `file intake failed`；文件是否已过期（QQ 的临时文件会过期） |
| `上线自检` 显示未通过/等待 | `bridge.log` 里搜「上线自检」；发送失败时 `last-error.txt` 有 `selfcheck`；NapCat 是否真的登录着 |

排障文件：`state.json`、`bind.log`、`bridge.log`、`last-error.txt`。

---

## 九、开发与测试

```
index.js            入口（只做装配）
src/bridge.js       装配 + 启动/健康检查/上线自检
src/inbound.js      入站分发：群/白名单/收图/语音/控制词/扩展命令/投递
src/session.js      接线、投递、列会话、开总机、挂断
src/state.js        state.json、审计、绑定权限
src/group.js        群聊
src/media.js        表情/聊天记录/语音/图片/文件落盘
src/model.js        /模型 切换 + 本地窗口预警
src/napcat.js       出站客户端
src/prompts.js      审批/提问转发
src/activity.js     会话活动快照
src/replies.js      回复逐段回传
src/command.js      /qq 命令
src/tools.js        八个工具
src/config.js       默认值 + 深合并
src/log.js          分级日志
src/text.js         纯函数
src/http.js / util.js
```

```powershell
node --check index.js && node --check src/*.js
node scripts/smoke.mjs
node scripts/test-file-intake.mjs
```

冒烟和文件回归都用临时目录，不碰线上状态、不连真号。
架构见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)，真机回归清单见 [`docs/REGRESSION.md`](./docs/REGRESSION.md)。

---

## 十、安全设计

- **入站只认 JSON**：带 `Origin` 头的请求直接拒（网页 `fetch` 到 127.0.0.1 会被挡），
  `content-type` 不是 JSON 的也拒。NapCat 不受影响。
- **可选共享令牌**：配了 `ingressToken`，入站路径必须带它；否则本机任何进程都能冒充你说话。
- **白名单之外静默丢弃**：连"你不在名单里"都不回，不给探测信号。
- **审批词只认**允许 / 同意 / 可以 / 确认 / 允许执行，和拒绝 / 不同意 / 禁止 / 取消。
  不再接受 `1`、`ok`、`y` 这类随手词。
- **只有 QQ 发起的回合才镜像回聊天**：你在电脑前直接跟这个会话说的话，不会出现在手机上。
- **出站黑名单**：`.credentials.yaml`、`.ssh`、`.env`、`*.key`、`.dsh/qq/` 一律拒发。
- **表情收割不抓内网**：只接受公网 http(s)，读之前先看大小，超 8MB 直接丢。
- **收文件只落盘不执行**：只从 NapCat 给出的本机路径复制到工作区 `inbox\qq_files\`，文件名清洗
  防目录穿越，大小受 `maxFileBytes` 限制；不会自动打开或执行收到的文件。

## 十一、边界与许可

- 个人自用工具，与腾讯、DeepSeek 官方**没有任何关系**，不提供绕过风控的能力
- 只转发 NapCat 已经产生的消息，不修改客户端、不伪造协议
- 只认白名单里的号，其他人静默丢弃；凭据类文件拒绝发送
- 使用前请自行确认平台服务条款；账号风险自负
- MIT，见 [LICENSE](./LICENSE)
