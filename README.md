# dsh-telegram-lite

把 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）接入 Telegram 的**单文件、零依赖**插件。

Telegram 私聊 = 一个真实的 DSH 会话；消息交给 agent 跑，工具活动与最终回复实时回传；同一会话在 Web UI 里同步可见。

```
Telegram 私聊 ⇄ dsh-telegram-lite（DSH 进程内）⇄ ctx.agents（真实 agent 会话）⇄ Web UI
```

- 只有一个 `index.js`，不 import 任何第三方包，不用构建

## 特性

- **长轮询**：`getUpdates` 长轮询，不需要公网地址 / webhook / 域名
- **会话绑定**：每个允许的私聊绑定一个 DSH 会话，状态落盘；DSH / 插件重启后下一条消息自动恢复
- **最终回复**：Markdown → Telegram HTML，HTML 被拒自动回退纯文本，长消息分片
- **思考过程**：`🧠 思考中` 消息实时显示模型思考（流式）和工具调用；回合结束后变成 `🧠 思考过程`，**保留不删除**
- **图片**：photo（取最大尺寸档）和图片 document（png / jpeg / webp / gif，≤20MB）下载后经 DSH `attachments` 存成 image block 交给会话；相册（media_group_id）1.2s 内攒成一条多图消息
- **文件**：用户发来的 document（≤20MB）经 DSH `attachments` 存成 file block，模型拿到只读副本路径；agent 用 `present` 工具声明的交付文件（`deliverables/presented`）在回合结束后自动作为文档发回；`/file <路径>` 可手动发送
- **页脚**：回复末尾一行 —— `deepseek-v4.1-flash max 31.8k（48.2%）1.6% 150/s`（模型 思考强度 本轮用量（缓存命中%）上下文占用% tok/s）
- **不点表情**：`reactions` 默认 `false`（要 👀→👍 表态可以自己打开）
- **命令菜单**：启动时 `setMyCommands` 注册（Telegram 菜单 / 打 `/` 直接列命令和参数提示）；`/new` `/threads` `/open` `/stop` `/status` `/file` `/del` `/help`，面板消息默认 5 分钟后撤回
- **白名单**：`allowedUserIds` 之外的私聊一律无视（首次会回一条带对方 id 的提示，方便配置）
- **权限预设**：给 TG 会话强制套 `permissionPreset`（默认 `danger-full-access`）。TG 上没法点 Web UI 的审批弹窗，不套的话 `approval: ask` 的预设会让回合卡住

## 安装

### 1. 准备 bot 和你的 id

1. [@BotFather](https://t.me/BotFather) → `/newbot` → 记下 token（`123456:ABC...`）
2. 给 [@userinfobot](https://t.me/userinfobot) 发消息 → 记下你的数字 id

### 2. 装进 DSH

```sh
# GitHub（推荐）
dsh plugin --profile web add github:hexllm/dsh-telegram-lite

# 或本地目录 / tarball
dsh plugin --profile web add /path/to/dsh-telegram-lite
```

装完自动挂载（组合包自带 `cordis.patch.yml`）。先验证：

```sh
dsh --profile web --dump-config | grep -A8 telegram-lite
```

### 3. 填 token（别写进 yaml）

写到 `$DSH_HOME/.env`（默认 `~/.dsh/.env`）：

```sh
TG_BOT_TOKEN=123456:ABC...
```

> ⚠️ 变量名**不要用 `DSH_` 前缀**：DSH 把 `DSH_*` 当作 bootstrap 专用变量，`$DSH_HOME/.env` 里写了会被拒绝加载。
> 也可以用 `TG_BOT_TOKEN_FILE=/path/to/token`（文件内容即 token），或写进插件 config 的 `botToken`。

### 4. 改默认配置（白名单 / 工作目录）

组合包里的 `cordis.patch.yml` 预填了占位 `allowedUserIds: [123456789]`、`permissionPreset: danger-full-access`。
要改时，在 `$DSH_HOME/profiles/web/cordis.patch.yml` 里**整块重述**（patch 的 config 是整块替换，不是深合并）：

```yaml
- id: telegram-lite
  config:
    allowedUserIds: [123456789]
    defaultCwd: /root/projects
    permissionPreset: danger-full-access
```

### 5. 启动

```sh
dsh web
```

给 bot 发一条消息即可。日志里会出现 `[telegram-lite] 已挂载…` 和 `poller 启动`。

## 命令

| 命令 | 作用 |
|---|---|
| 直接发文本 | 交给当前会话执行（回合进行中再发会排队并提示） |
| `/new [目录]` | 新建会话；可指定工作目录（`~` 会展开） |
| `/threads` | 最近会话列表（最多 `threadsLimit` 条） |
| `/open <序号>` | 切回 `/threads` 里的会话 |
| `/stop` | 中断当前回合 |
| `/file <路径>` | 把会话目录里的文件发给你（≤50MB，绝对路径也行） |
| `/del [序号]` | 删除当前会话，或 `/threads` 里的第 N 个会话（连 DSH 磁盘会话文件一起清） |
| `/status` | 会话 id / 状态 / 目录 / 默认模型 |
| `/help`（或 `/start`） | 命令说明 |

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `apiBase` | `https://api.telegram.org` | Bot API 根地址（自建反代 / mock 用） |
| `botToken` | 空 | 不填则读 `TG_BOT_TOKEN` / `TG_BOT_TOKEN_FILE` / `botTokenFile` |
| `botTokenFile` | 空 | 存放 token 的文件（整文件内容即 token） |
| `allowedUserIds` | `[]`（= 拒绝所有人） | 允许驱动的 Telegram 用户 id，数组或逗号字符串 |
| `defaultCwd` | 启动 `dsh` 时的 cwd | 新会话默认工作目录 |
| `permissionPreset` | 空（继承 DSH 设置） | 给 TG 会话套的权限预设：`read-only` / `workspace-write` / `danger-full-access` |
| `titlePrefix` | `Telegram` | 会话标题前缀：`Telegram · <chatId>` |
| `longPollSec` | `25` | `getUpdates` 长轮询秒数 |
| `httpTimeoutMs` | `45000` | 普通 API 请求超时 |
| `panelTtlMs` | `300000` | 命令面板自动撤回（毫秒，`0` 关闭） |
| `progressDelayMs` | `800` | 回合开始后多久才开始显示思考/进度消息 |
| `progressIntervalMs` | `3000` | 思考/进度消息最短编辑间隔 |
| `threadsLimit` | `8` | `/threads` 列出的条数 |
| `reactions` | `false` | 收到消息加 👀、完成后换 👍（默认关，什么都不点） |
| `reactionDone` | `👍` | `reactions` 打开时，回复完成后换成这个表情（空字符串 = 不换） |
| `thinking` | `true` | 显示并保留 `🧠 思考过程` 消息 |
| `footer` | `true` | 回复末尾附页脚（模型 · 上下文占用 · tok/s） |
| `notifyUnauthorized` | `true` | 未授权私聊回一条带其 id 的提示 |
| `debug` | `false` | 打事件级调试日志（也可 `TG_DEBUG=1`） |

环境变量：`TG_BOT_TOKEN`、`TG_BOT_TOKEN_FILE`、`TG_ALLOWED_IDS`（逗号分隔）、`TG_DEBUG`。

状态文件：`$DSH_HOME/telegram-lite/state.json`（`offset` + 每 chat 的当前会话与历史）。

## 限制（v1）

- 只做**私聊**：文字 + 图片 + 文件（语音/视频/贴纸只回提示）；群聊、forum topic 不支持
- **不画审批按钮**：需要审批的权限预设（`workspace-write` 的 `ask`）会让回合停在 Web UI 等审批 —— 想要全程手机闭环就用 `danger-full-access`
- 不做 `/model` 切换（用 DSH 默认模型；可在 Web UI 改）
- 同一会话只能有一个 writer：如果同一个会话在 Web UI 里正开着，TG 侧 resume 会失败并提示，再发一条会自动新建会话
- 不做代理配置（用 DSH 自己的 `HTTPS_PROXY`）；不重试 429 之外的发送错误（429 会自动等 `retry_after`）

## 安全

- `allowedUserIds` 之外的私聊不会进 agent（`allowedUserIds` 为空 = 所有人拒绝）
- `danger-full-access` = TG 侧发一句话就能让 agent 在本机执行命令 / 改文件。**token 谁拿到谁就是这个权限**，别把 token 贴到聊天里、别提交进 git
- 会话日志、`state.json` 都在 `$DSH_HOME` 下

## 开发与测试

```sh
npm test                 # 单元测试（渲染、分片、工具行归并）
npm run test:e2e         # 真 DSH 进程 + mock Telegram + mock LLM（含重启恢复）
npm run test:bundle      # `dsh plugin add` 安装组合包并 /status 冒烟

# 指定别的 dsh 版本跑 e2e
DSH_BIN=/path/to/dsh node tests/e2e.mjs
```

## License

MIT
