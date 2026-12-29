/**
 * dsh-telegram-lite — 把 DeepSeek Harness（DSH）接入 Telegram 的单文件插件。
 *
 * 运行在 DSH 宿主进程里：用一个 Bot Token 做 getUpdates 长轮询（无需公网地址 /
 * webhook），每个私聊绑定一个 DSH 会话；消息交给真实 agent 跑，工具活动和最终
 * 回复实时回传到聊天。同一会话在 Web UI 里同步可见。
 *
 *   设计约束（改代码前先读）:
 *   - 不 import 任何 @deepseek-ai/* 运行时包：只用 ctx 服务 + Node 内置模块，
 *     这样 0.2.x 和 0.4.x 都能加载。
 *   - `inject` 只写必须的 `agents`。其余服务（agentPresets / agentDefaultModel /
 *     permissionPresets / sessionTitle）在用到时才通过 ctx.get() 懒取：apply()
 *     执行时它们可能还没挂载，写进 inject 又会让老版本因缺服务永远不激活。
 *   - 不要 await 插件加载器（会死锁启动）：启动流程放进 ctx.effect 的异步循环里。
 *   - Telegram 请求走宿主 fetch；代理直接由 DSH 的 HTTPS_PROXY / $DSH_HOME/.env
 *     全局 dispatcher 处理，插件自己不读代理配置。
 */

import { randomUUID } from 'node:crypto'
import { promises as fsp, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'telegram-lite'
export const inject = ['agents']

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

const DEFAULTS = {
  /** Bot API 根地址（自建反代 / 本地 mock 时改这里）。 */
  apiBase: 'https://api.telegram.org',
  /** Bot Token；留空则依次读 TG_BOT_TOKEN 环境变量 / botTokenFile。 */
  botToken: '',
  /** 存放 token 的文件（整文件内容即 token）。 */
  botTokenFile: '',
  /** 允许驱动的 Telegram 用户 id（数字，必填；空 = 拒绝所有人）。 */
  allowedUserIds: [],
  /** 新会话的默认工作目录；留空 = 启动 dsh 时的当前目录。 */
  defaultCwd: '',
  /** 给 TG 会话强制套用的权限预设（如 danger-full-access）；留空 = 继承 DSH 默认。 */
  permissionPreset: '',
  /** 会话标题前缀（用于 Web UI 识别 + 恢复）。 */
  titlePrefix: 'Telegram',
  /** getUpdates 长轮询秒数。 */
  longPollSec: 25,
  /** 普通 API 请求超时毫秒。 */
  httpTimeoutMs: 45000,
  /** 命令面板（/help /status /threads）自动撤回延迟毫秒；0 = 不撤回。 */
  panelTtlMs: 300000,
  /** 回合开始后至少等这么久才创建进度消息（短回合不闪进度条）。 */
  progressDelayMs: 800,
  /** 进度消息最短编辑间隔。 */
  progressIntervalMs: 3000,
  /** /threads 列出的条数。 */
  threadsLimit: 8,
  /** 收到消息时给原消息加 👀、结束后换 👍；默认全关（什么都不点）。 */
  reactions: false,
  /** reactions 开启时，回复完成后把触发消息的 reaction 换成这个（空字符串 = 不换）。 */
  reactionDone: '👍',
  /** 是否显示并保留「🧠 思考过程」消息（进行中实时显示，结束后不删除）。 */
  thinking: true,
  /** 回复末尾是否附页脚（模型 · 上下文占用 · tok/s）。 */
  footer: true,
  /** 未授权私聊是否回一条带其 id 的提示（方便配置白名单）。 */
  notifyUnauthorized: true,
  /** 调试日志。 */
  debug: false,
}

function normalizeConfig(raw) {
  const c = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
  const ids = []
  const pushId = (v) => {
    const n = Number(v)
    if (Number.isFinite(n)) ids.push(n)
  }
  if (Array.isArray(c.allowedUserIds)) c.allowedUserIds.forEach(pushId)
  else if (typeof c.allowedUserIds === 'string') c.allowedUserIds.split(/[,\s]+/).forEach(pushId)
  if (!ids.length && process.env.TG_ALLOWED_IDS) {
    process.env.TG_ALLOWED_IDS.split(/[,\s]+/).forEach(pushId)
  }
  c.allowedUserIds = [...new Set(ids)]
  const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback)
  c.longPollSec = Math.max(0, num(c.longPollSec, DEFAULTS.longPollSec))
  c.httpTimeoutMs = Math.max(1000, num(c.httpTimeoutMs, DEFAULTS.httpTimeoutMs))
  c.panelTtlMs = Math.max(0, num(c.panelTtlMs, DEFAULTS.panelTtlMs))
  c.progressDelayMs = Math.max(0, num(c.progressDelayMs, DEFAULTS.progressDelayMs))
  c.progressIntervalMs = Math.max(200, num(c.progressIntervalMs, DEFAULTS.progressIntervalMs))
  c.threadsLimit = Math.max(1, num(c.threadsLimit, DEFAULTS.threadsLimit))
  c.apiBase = String(c.apiBase || DEFAULTS.apiBase).replace(/\/+$/, '')
  c.reactionDone = String(c.reactionDone == null ? '' : c.reactionDone).trim()
  return c
}

function resolveBotToken(cfg) {
  const clean = (v) => String(v == null ? '' : v).trim()
  if (clean(cfg.botToken)) return clean(cfg.botToken)
  if (clean(process.env.TG_BOT_TOKEN)) return clean(process.env.TG_BOT_TOKEN)
  const file = clean(cfg.botTokenFile) || clean(process.env.TG_BOT_TOKEN_FILE)
  if (file) {
    try {
      const txt = clean(readFileSync(file, 'utf8'))
      if (txt) return txt
    } catch (e) {
      console.error(`[telegram-lite] 读取 token 文件失败（${file}）：${e.message}`)
    }
  }
  return ''
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (t.unref) t.unref() })
const shortId = (id) => String(id || '').slice(0, 8)


function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function makeLogger(debug) {
  const fmt = (a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a) } catch { return String(a) } })())
  const emit = (stream, prefix, args) => {
    try { console[stream](`[telegram-lite]${prefix}`, ...args.map(fmt)) } catch {}
  }
  return {
    info: (...a) => emit('log', '', a),
    warn: (...a) => emit('error', ' ⚠', a),
    debug: (...a) => { if (debug) emit('log', ' ·', a) },
  }
}

// ---------------------------------------------------------------------------
// Markdown → Telegram HTML（只输出 Bot API 支持的安全标签）
// 支持：围栏代码、行内代码、标题、引用、有序/无序列表、表格(→<pre>)、
//       粗体、斜体、删除线、链接。HTML 被 Telegram 拒绝时上层回退纯文本。
// ---------------------------------------------------------------------------

export function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

/** 行内 Markdown → Telegram HTML。 */
export function renderInline(md) {
  const codes = []
  const links = []
  let text = String(md == null ? '' : md)

  // 图片没有 Telegram 对应物：退化成普通链接
  text = text.replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (_m, alt, url) => `[${alt || 'image'}](${url})`)

  // 先抽走行内代码，避免里面的 * _ ` 被后续规则误吃
  text = text.replace(/`([^`\n]+)`/g, (_m, code) => {
    codes.push(code)
    return `\u0000C${codes.length - 1}\u0000`
  })

  // 再抽走链接
  text = text.replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|tg:\/\/|mailto:)[^\s)]+)\)/g, (_m, label, url) => {
    links.push([label, url])
    return `\u0001L${links.length - 1}\u0001`
  })

  let html = escapeHtml(text)

  html = html.replace(/\*\*(?!\s)([^*\n]+?)\*\*/g, '<b>$1</b>')
  html = html.replace(/(^|[\s(])__(?!\s)([^_\n]+?)__(?=$|[\s).,;:!?])/g, '$1<b>$2</b>')
  html = html.replace(/~~(?!\s)([^~\n]+?)~~/g, '<s>$1</s>')
  html = html.replace(/(^|[\s(])\*(?![*\s])([^*\n]+?)\*(?=$|[\s).,;:!?])/g, '$1<i>$2</i>')
  html = html.replace(/(^|[\s(])_(?![_\s])([^_\n]+?)_(?=$|[\s).,;:!?])/g, '$1<i>$2</i>')

  html = html.replace(/\u0001L(\d+)\u0001/g, (_m, i) => {
    const entry = links[Number(i)]
    if (!entry) return ''
    return `<a href="${escapeHtml(entry[1])}">${escapeHtml(entry[0])}</a>`
  })
  html = html.replace(/\u0000C(\d+)\u0000/g, (_m, i) => `<code>${escapeHtml(codes[Number(i)] || '')}</code>`)

  return html
}

/** 块级 Markdown → Telegram HTML。 */
export function renderMarkdown(markdown) {
  const lines = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }

    // 围栏代码块
    const fence = line.match(/^\s*```([A-Za-z0-9_+-]*)\s*$/)
    if (fence) {
      const code = []
      i++
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { code.push(lines[i]); i++ }
      if (i < lines.length) i++
      const lang = (fence[1] || '').replace(/[^A-Za-z0-9_+-]/g, '')
      blocks.push(lang
        ? `<pre><code class="language-${lang}">${escapeHtml(code.join('\n'))}</code></pre>`
        : `<pre>${escapeHtml(code.join('\n'))}</pre>`)
      continue
    }

    // 标题
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/)
    if (heading) {
      blocks.push(`<b>${renderInline(heading[1])}</b>`)
      i++
      continue
    }

    // 引用
    if (/^\s{0,3}>\s?/.test(line)) {
      const quote = []
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s{0,3}>\s?/, ''))
        i++
      }
      blocks.push(`<blockquote>${quote.map(renderInline).join('\n')}</blockquote>`)
      continue
    }

    // 表格 → 等宽块（Telegram 没有表格标签，<pre> 保留列对齐）
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
      const rows = []
      while (i < lines.length && lines[i].includes('|')) { rows.push(lines[i]); i++ }
      blocks.push(`<pre>${escapeHtml(rows.join('\n'))}</pre>`)
      continue
    }

    // 分隔线
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push('———')
      i++
      continue
    }

    // 列表
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
      const items = []
      while (i < lines.length && /^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i])) {
        const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/)
        if (!m) break
        const marker = /^\d/.test(m[2]) ? m[2].replace(')', '.') : '•'
        items.push(`${m[1]}${marker} ${renderInline(m[3])}`)
        i++
      }
      blocks.push(items.join('\n'))
      continue
    }

    // 段落
    const para = [line.replace(/\s+$/, '')]
    i++
    while (i < lines.length && lines[i].trim() && !/^\s*```/.test(lines[i]) && !/^\s{0,3}#{1,6}\s+/.test(lines[i])
      && !/^\s{0,3}>\s?/.test(lines[i]) && !/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i])
      && !/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])) {
      para.push(lines[i].replace(/\s+$/, ''))
      i++
    }
    blocks.push(renderInline(para.join('\n')))
  }

  return blocks.join('\n\n')
}

/** 按长度切分纯文本，优先在换行处切。 */
export function splitMessage(text, limit = 3800) {
  const s = String(text == null ? '' : text)
  if (s.length <= limit) return [s]
  const chunks = []
  let rest = s
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit)
    if (cut < limit * 0.5) cut = limit
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest.length) chunks.push(rest)
  return chunks
}

// ---------------------------------------------------------------------------
// 回合展示策略（纯函数，便于测试）
// ---------------------------------------------------------------------------

/** S = 一闪而过的小回合；M = 普通；L = 长回合（结束时保留一行里程碑）。 */
export function classifyTurn(toolCount, durationMs) {
  const tools = toolCount || 0
  const ms = durationMs || 0
  if (tools > 15 || ms > 5 * 60_000) return 'L'
  if (tools < 2 && ms < 20_000) return 'S'
  return 'M'
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000))
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  const r = s % 60
  if (m < 60) return r ? `${m} 分 ${r} 秒` : `${m} 分`
  const h = Math.floor(m / 60)
  const rm = m % 60
  return rm ? `${h} 小时 ${rm} 分` : `${h} 小时`
}

/** 把连续同名工具折叠成 `bash ×3`，返回最多 maxLines 行。 */
export function mergeRecentTools(recent, maxLines = 3) {
  const runs = []
  for (const t of recent || []) {
    const name = String((t && t.name) || 'tool')
    const hint = String((t && t.hint) || '')
    const last = runs[runs.length - 1]
    if (last && last.name === name) {
      last.count++
      if (hint) last.hint = hint
    } else {
      runs.push({ name, count: 1, hint })
    }
  }
  return runs.slice(-maxLines).map((r) => (r.count > 1 ? `${r.name} ×${r.count}` : `${r.name}${r.hint ? ` ${r.hint}` : ''}`))
}

export function clipTail(text, max = 3200) {
  const s = String(text == null ? '' : text)
  if (s.length <= max) return s
  return '…' + s.slice(s.length - max + 1)
}

/** 1200 → 1.2k，1000000 → 1M。 */
export function fmtCount(n) {
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n >= 1e6) return `${n % 1e6 === 0 ? n / 1e6 : (n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${n >= 1e5 ? Math.round(n / 1e3) : (n / 1e3).toFixed(1)}k`
  return String(Math.round(n))
}

/** 思考过程消息：进行中实时显示，结束后变最终形态（不删除）。 */
export function thinkingText({ active, reasoning, toolCount, recentTools, durationMs }) {
  const head = active
    ? `🧠 思考中 · 工具 ${toolCount || 0} 次`
    : `🧠 思考过程 · 工具 ${toolCount || 0} 次 · ${fmtDuration(durationMs || 0)}`
  const lines = [head]
  const body = clipTail(String(reasoning == null ? '' : reasoning).replace(/\s+$/, ''))
  if (body) lines.push('', body)
  const tools = mergeRecentTools(recentTools || [], 3)
  if (tools.length) lines.push('', ...tools.map((t) => `· ${t.slice(0, 80)}`))
  return lines.join('\n')
}

/** 缓存命中率：0-100 百分比文本。 */
export function fmtHitPct(part, whole) {
  if (!whole) return ''
  const v = (part / whole) * 100
  if (v >= 99.995) return '100%'
  const s = v.toFixed(1)
  return s.endsWith('.0') ? `${s.slice(0, -2)}%` : `${s}%`
}

/**
 * 页脚（单行紧凑）：
 *   deepseek-v4.1-flash max 31.8k（48.2%）1.6% 150/s
 * 依次是：模型 · 思考强度 · 本轮用量（缓存命中%）· 上下文占用% · 生成速度
 */
export function footerText({ model, effort, contextTokens, contextWindow, tps, usage }) {
  const parts = []
  if (model) parts.push(String(model))
  if (effort) parts.push(String(effort))
  if (usage && usage.totalTokens) {
    let tok = fmtCount(usage.totalTokens)
    const prompt = usage.promptTokens != null
      ? usage.promptTokens
      : (usage.inputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0)
    if (prompt && usage.cacheReported) tok += `（${fmtHitPct(usage.cacheReadTokens || 0, prompt)}）`
    parts.push(tok)
  }
  let out = parts.join(' ')
  if (contextTokens) {
    // 上下文占用显示为窗口百分比（没有窗口信息才退回 token 数）
    let ctx = fmtCount(contextTokens)
    if (contextWindow) {
      const pct = (contextTokens / contextWindow) * 100
      ctx = pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`
    }
    // 紧跟缓存命中括号后面时不加空格：31.8k（48.2%）1.6%
    out += out && !out.endsWith('）') ? ` ${ctx}` : ctx
  }
  if (tps) out += `${out ? ' ' : ''}${tps >= 100 ? Math.round(tps) : tps.toFixed(1)}/s`
  return out
}

/** 从 tool/call 的参数 JSON 里挑一个短提示（命令 / 路径 / 查询）。 */
export function toolHint(argsJson) {
  let hint = ''
  try {
    const a = JSON.parse(argsJson)
    const cand = a.command || a.cmd || a.file_path || a.path || a.pattern || a.query || a.url || a.skill || a.objective || ''
    if (typeof cand === 'string') hint = cand
  } catch {}
  return hint.replace(/\s+/g, ' ').trim().slice(0, 56)
}

// ---------------------------------------------------------------------------
// 插件主体
// ---------------------------------------------------------------------------

export async function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const log = makeLogger(!!cfg.debug || process.env.TG_DEBUG === '1')

  const token = resolveBotToken(cfg)
  if (!token) {
    log.warn('未找到 Bot Token，插件未启动。请在 $DSH_HOME/.env 写 TG_BOT_TOKEN=<token>，'
      + '或在本插件 config 里写 botToken。')
    return
  }
  if (!cfg.allowedUserIds.length) {
    log.warn('allowedUserIds 为空，插件未启动（默认拒绝所有人）。'
      + '请在插件 config 写 allowedUserIds: [<你的 Telegram 数字 id>]。')
    return
  }

  const stateFile = path.join(dshHome(), 'telegram-lite', 'state.json')
  const defaultCwd = cfg.defaultCwd ? path.resolve(cfg.defaultCwd) : process.cwd()

  // ---- 状态落盘 --------------------------------------------------------

  const store = {
    data: { version: 1, offset: 0, chats: {} },
    _chain: Promise.resolve(),
    async load() {
      try {
        const text = await fsp.readFile(stateFile, 'utf8')
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed === 'object') {
          this.data = {
            version: 1,
            offset: Number(parsed.offset) || 0,
            chats: parsed.chats && typeof parsed.chats === 'object' ? parsed.chats : {},
          }
        }
      } catch (e) {
        if (e && e.code !== 'ENOENT') log.warn('读取状态文件失败：', e.message)
      }
    },
    save() {
      const body = JSON.stringify(this.data)
      this._chain = this._chain.catch(() => {}).then(async () => {
        await fsp.mkdir(path.dirname(stateFile), { recursive: true })
        const tmp = `${stateFile}.tmp`
        await fsp.writeFile(tmp, body, 'utf8')
        await fsp.rename(tmp, stateFile)
      }).catch((e) => log.warn('写状态文件失败：', e.message))
      return this._chain
    },
    chat(chatId) {
      const key = String(chatId)
      let chat = this.data.chats[key]
      if (!chat || typeof chat !== 'object') {
        chat = { current: null, cwd: defaultCwd, history: [] }
        this.data.chats[key] = chat
      }
      if (!Array.isArray(chat.history)) chat.history = []
      if (!chat.cwd) chat.cwd = defaultCwd
      return chat
    },
  }

  function recordSession(chatId, { id, cwd, label }) {
    if (!id) return
    const chat = store.chat(chatId)
    const prev = chat.history.find((x) => x && x.id === id)
    const entry = {
      id,
      cwd: cwd || chat.cwd || defaultCwd,
      label: label || (prev && prev.label) || '',
      at: (prev && prev.at) || Date.now(),
    }
    chat.history = chat.history.filter((x) => x && x.id !== id)
    chat.history.push(entry)
    chat.history = chat.history.slice(-20)
    chat.current = id
    void store.save()
  }

  // ---- Telegram API ----------------------------------------------------

  async function tg(method, params, options = {}) {
    const url = `${cfg.apiBase}/bot${token}/${method}`
    const timeout = options.timeoutMs ?? cfg.httpTimeoutMs
    let attempt = 0
    for (;;) {
      let res
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(params ?? {}),
          signal: AbortSignal.timeout(timeout),
        })
      } catch (e) {
        const cause = e && e.cause ? (e.cause.code || e.cause.message) : ''
        throw new Error(`telegram ${method}: ${e && e.name}${cause ? ` (${cause})` : ''}: ${e && e.message}`)
      }
      let json = null
      try { json = await res.json() } catch {}
      if (json && json.ok === true) return json.result
      const code = (json && json.error_code) || res.status
      const desc = (json && json.description) || `HTTP ${res.status}`
      if (code === 429 && attempt < 2) {
        attempt++
        const wait = Number((json && json.parameters && json.parameters.retry_after) || 1)
        await sleep(Math.min(30, Math.max(1, wait)) * 1000)
        continue
      }
      const err = new Error(`telegram ${method}: ${desc}`)
      err.code = code
      throw err
    }
  }

  async function sendPlain(chatId, text, extra = {}) {
    return tg('sendMessage', { chat_id: chatId, text: String(text), ...extra })
  }

  async function sendRich(chatId, markdown, extra = {}) {
    const chunks = splitMessage(String(markdown ?? ''))
    let last = null
    for (const chunk of chunks) {
      const html = renderMarkdown(chunk)
      try {
        last = await tg('sendMessage', {
          chat_id: chatId,
          text: html,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
          ...extra,
        })
      } catch (e) {
        if (e.code === 400) {
          // Telegram 拒绝 HTML（标签没闭合等）：回退纯文本，绝不让回复丢失
          last = await tg('sendMessage', { chat_id: chatId, text: chunk, link_preview_options: { is_disabled: true }, ...extra })
        } else {
          throw e
        }
      }
    }
    return last
  }

  const panelTimers = new Set()
  function scheduleDelete(chatId, messageId, delayMs) {
    if (!messageId || !(delayMs > 0)) return
    const timer = setTimeout(() => {
      panelTimers.delete(timer)
      tg('deleteMessage', { chat_id: chatId, message_id: messageId }).catch(() => {})
    }, delayMs)
    if (timer.unref) timer.unref()
    panelTimers.add(timer)
  }

  async function sendPanel(chatId, markdown) {
    const msg = await sendRich(chatId, markdown)
    if (msg && msg.message_id) scheduleDelete(chatId, msg.message_id, cfg.panelTtlMs)
    return msg
  }

  async function reactAck(chatId, messageId) {
    if (!cfg.reactions) return
    try {
      await tg('setMessageReaction', {
        chat_id: chatId,
        message_id: messageId,
        reaction: [{ type: 'emoji', emoji: '👀' }],
      })
    } catch {}
  }

  // ---- DSH 会话管理 ----------------------------------------------------

  const live = new Map()        // sessionId → entry
  const chatLive = new Map()    // chatId → sessionId
  let botUsername = ''
  let defaultModelLabel = ''
  let defaultEffort = ''

  /** 懒取一个服务；启动早期可能还没挂载，轮询等一会儿。 */
  async function service(name, waitMs = 4000) {
    const deadline = Date.now() + waitMs
    for (;;) {
      let svc
      try { svc = ctx.get(name) } catch { svc = undefined }
      if (svc) return svc
      if (Date.now() >= deadline) return undefined
      await sleep(150)
    }
  }

  async function defaultSelection() {
    const adm = ctx.get('agentDefaultModel') || await service('agentDefaultModel')
    const sel = adm && typeof adm.currentSelection === 'function' ? adm.currentSelection() : null
    if (!sel || !sel.provider || !sel.model) {
      throw new Error('无法解析 DSH 默认模型（agentDefaultModel.currentSelection() 为空）')
    }
    if (!defaultModelLabel) defaultModelLabel = sel.model
    if (!defaultEffort && sel.reasoningEffort) defaultEffort = String(sel.reasoningEffort)
    return sel
  }

  function agentOptionsFrom(sel) {
    const out = { provider: sel.provider, model: sel.model }
    if (sel.reasoningEffort) out.reasoningEffort = sel.reasoningEffort
    return out
  }

  /**
   * 从默认 Agent 预设组合出 setup 回调。
   * 0.3+：presets.resolve(id) + presets.mount(agentCtx, id)；
   * 0.2.x：presets.mount(agentCtx)。
   */
  async function composeSetup() {
    const presets = await service('agentPresets')
    if (!presets) return {}
    if (typeof presets.resolve === 'function') {
      try {
        const resolved = await presets.resolve(undefined)
        if (resolved && resolved.id) {
          return {
            agentPreset: resolved.id,
            setup: async (agentCtx) => { await presets.mount(agentCtx, resolved.id) },
          }
        }
      } catch (e) {
        log.debug('presets.resolve 失败，退回无 preset 参数挂载：', e && e.message)
      }
    }
    if (typeof presets.mount === 'function') {
      return { setup: async (agentCtx) => { await presets.mount(agentCtx) } }
    }
    return {}
  }

  async function afterAttach(handle, chatId) {
    // 权限预设：让 TG 侧会话免审批（默认继承 DSH 设置）
    if (cfg.permissionPreset) {
      try {
        const pp = await service('permissionPresets', 1500)
        if (pp && typeof pp.set === 'function') {
          const names = Array.isArray(pp.names) ? pp.names : []
          if (!names.length || names.includes(cfg.permissionPreset)) {
            pp.set(handle.agent.session, cfg.permissionPreset)
          } else {
            log.warn(`未知权限预设 "${cfg.permissionPreset}"（可用：${names.join(', ')}）`)
          }
        }
      } catch (e) {
        log.debug('设置权限预设失败：', e && e.message)
      }
    }
    // 标题：Web UI 侧一眼认出是哪个聊天
    try {
      const st = await service('sessionTitle', 1500)
      if (st && typeof st.rename === 'function') {
        st.rename(handle.agent.session, `${cfg.titlePrefix} · ${chatId}`)
      }
    } catch (e) {
      log.debug('设置会话标题失败：', e && e.message)
    }
  }

  async function createAgent(chatId, cwd) {
    const sel = await defaultSelection()
    const composition = await composeSetup()
    const sessionId = randomUUID()
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd, ...(composition.agentPreset ? { agentPreset: composition.agentPreset } : {}) },
      agentOptions: agentOptionsFrom(sel),
      ...(composition.setup ? { setup: composition.setup } : {}),
    })
    await afterAttach(handle, chatId)
    log.info('created session', shortId(sessionId), 'for chat', chatId, 'cwd', cwd)
    return handle
  }

  async function resumeAgent(chatId, sessionId) {
    const sel = await defaultSelection()
    const composition = await composeSetup()
    const handle = await ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: agentOptionsFrom(sel),
      ...(composition.setup ? { setup: composition.setup } : {}),
    })
    await afterAttach(handle, chatId)
    log.info('resumed session', shortId(sessionId), 'for chat', chatId)
    return handle
  }

  function attachEntry(chatId, sessionId, handle) {
    const old = chatLive.get(chatId)
    if (old && old !== sessionId) {
      const prev = live.get(old)
      if (prev) void disposeEntry(prev)
    }
    const entry = {
      chatId,
      sessionId,
      handle,
      agent: handle.agent,
      cwd: store.chat(chatId).cwd,
      label: '',
      turnActive: false,
      turnStartedAt: 0,
      toolCount: 0,
      recentTools: [],
      parts: [],
      lastText: '',
      progressMsgId: 0,
      progressTimer: null,
      lastProgressEdit: 0,
      typingTimer: null,
      pendingMsgId: 0,
      turnMsgId: 0,
      reasonings: [],
      liveReasoning: '',
      streamFirst: 0,
      streamLast: 0,
      contextTokens: 0,
      contextWindow: 0,
      tps: 0,
      model: '',
      effort: '',
      decodeMs: 0,
      decodeTokens: 0,
      turnUsage: null,
      deliverables: [],
    }
    live.set(sessionId, entry)
    chatLive.set(chatId, sessionId)
    return entry
  }

  async function disposeEntry(entry) {
    if (!entry) return
    chatLive.delete(entry.chatId)
    live.delete(entry.sessionId)
    stopTyping(entry)
    if (entry.progressTimer) { clearTimeout(entry.progressTimer); entry.progressTimer = null }
    try { await entry.handle.dispose() } catch {}
  }

  async function detachChat(chatId) {
    const id = chatLive.get(chatId)
    const entry = id ? live.get(id) : null
    if (entry) await disposeEntry(entry)
    else chatLive.delete(chatId)
  }

  /**
   * 确保聊天有可用的 live 会话；优先恢复上次会话，恢复失败则新建。
   * 返回 { entry, notice }；notice 是要告诉用户的一句提示（可空）。
   */
  async function ensureSession(chatId) {
    const liveId = chatLive.get(chatId)
    if (liveId && live.has(liveId)) return { entry: live.get(liveId), notice: '' }

    const chat = store.chat(chatId)
    let notice = ''
    if (chat.current) {
      try {
        const handle = await resumeAgent(chatId, chat.current)
        return { entry: attachEntry(chatId, chat.current, handle), notice: '' }
      } catch (e) {
        log.debug('resume failed：', e && e.message)
        notice = `⚠️ 无法恢复上次会话（${shortId(chat.current)}）：${e && e.message}。已新建会话。`
        chat.current = null
        void store.save()
      }
    }
    const cwd = chat.cwd || defaultCwd
    const handle = await createAgent(chatId, cwd)
    const entry = attachEntry(chatId, handle.agent.id ?? handle.agent.session?.id, handle)
    recordSession(chatId, { id: entry.sessionId, cwd, label: entry.label })
    return { entry, notice }
  }

  // ---- 回合事件 --------------------------------------------------------

  function startTyping(entry) {
    if (entry.typingTimer) return
    const ping = () => { tg('sendChatAction', { chat_id: entry.chatId, action: 'typing' }).catch(() => {}) }
    ping()
    entry.typingTimer = setInterval(ping, 4200)
    if (entry.typingTimer.unref) entry.typingTimer.unref()
  }
  function stopTyping(entry) {
    if (entry.typingTimer) { clearInterval(entry.typingTimer); entry.typingTimer = null }
  }

  function scheduleProgress(entry) {
    if (cfg.thinking === false) return
    if (entry.progressTimer || !entry.turnActive) return
    const now = Date.now()
    const target = entry.progressMsgId
      ? entry.lastProgressEdit + cfg.progressIntervalMs
      : entry.turnStartedAt + cfg.progressDelayMs
    const delay = Math.max(30, target - now)
    entry.progressTimer = setTimeout(() => {
      entry.progressTimer = null
      if (!entry.turnActive) return
      const t = Date.now()
      const due = entry.progressMsgId
        ? entry.lastProgressEdit + cfg.progressIntervalMs
        : entry.turnStartedAt + cfg.progressDelayMs
      if (t < due) { scheduleProgress(entry); return }
      void writeProgress(entry)
    }, delay)
    if (entry.progressTimer.unref) entry.progressTimer.unref()
  }

  async function writeProgress(entry) {
    if (!entry.turnActive) return
    const text = thinkingText({
      active: true,
      reasoning: entry.liveReasoning || entry.reasonings.join('\n\n'),
      toolCount: entry.toolCount,
      recentTools: entry.recentTools,
    })
    try {
      if (!entry.progressMsgId) {
        const msg = await tg('sendMessage', { chat_id: entry.chatId, text })
        entry.progressMsgId = (msg && msg.message_id) || 0
      } else {
        await tg('editMessageText', { chat_id: entry.chatId, message_id: entry.progressMsgId, text })
      }
      entry.lastProgressEdit = Date.now()
    } catch (e) {
      log.debug('progress update failed：', e && e.message)
      if (entry.progressMsgId && e.code === 400) entry.progressMsgId = 0
    }
  }

  function applyUsage(entry, usage) {
    if (!usage || typeof usage !== 'object') return
    const prompt = (Number(usage.inputTokens) || 0) + (Number(usage.cacheReadTokens) || 0) + (Number(usage.cacheWriteTokens) || 0)
    if (prompt > 0) entry.contextTokens = prompt
  }

  /** 实时帧：思考增量 + usage（tok/s、上下文占用）。 */
  function onStreamFrame(entry, frame) {
    if (!frame || typeof frame !== 'object') return
    log.debug('stream', frame.type, frame.chunk && frame.chunk.type, entry.sessionId.slice(0, 8))
    if (frame.type === 'start') {
      entry.streamFirst = 0
      entry.streamLast = 0
      return
    }
    if (frame.type !== 'chunk') return
    if (typeof frame.time === 'number') {
      if (!entry.streamFirst) entry.streamFirst = frame.time
      entry.streamLast = frame.time
    }
    const chunk = frame.chunk
    if (!chunk || typeof chunk !== 'object') return
    if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text) {
      entry.liveReasoning += chunk.text
      scheduleProgress(entry)
    } else if (chunk.type === 'usage') {
      applyUsage(entry, chunk.usage)
    }
  }

  function snapshotTurnEnd(entry, data) {
    const reason = (data && data.reason) || {}
    const snap = {
      chatId: entry.chatId,
      sessionId: entry.sessionId,
      kind: reason.kind || 'unknown',
      error: reason.error,
      answer: entry.lastText || entry.parts.join('\n\n'),
      toolCount: entry.toolCount,
      durationMs: Date.now() - (entry.turnStartedAt || Date.now()),
      progressMsgId: entry.progressMsgId,
      label: entry.label,
      msgId: entry.turnMsgId,
      reasoning: entry.reasonings.length ? entry.reasonings.join('\n\n') : entry.liveReasoning,
      recentTools: entry.recentTools.slice(),
      model: entry.model || defaultModelLabel,
      effort: entry.effort || defaultEffort,
      contextTokens: entry.contextTokens,
      contextWindow: entry.contextWindow,
      tps: entry.tps,
      usage: (() => {
        const u = entry.turnUsage || { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheReported: false }
        const prompt = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens
        return { ...u, promptTokens: prompt, totalTokens: prompt + u.outputTokens }
      })(),
      deliverables: entry.deliverables.slice(),
      cwd: entry.cwd || store.chat(entry.chatId).cwd || defaultCwd,
    }
    entry.turnActive = false
    entry.progressMsgId = 0
    entry.turnMsgId = 0
    if (entry.progressTimer) { clearTimeout(entry.progressTimer); entry.progressTimer = null }
    return snap
  }

  async function finalizeTurn(snap) {
    const { chatId, kind, toolCount, durationMs, progressMsgId, answer } = snap

    // 思考过程：结束不删；没有进行中气泡（例如极短回合）但有思考内容时也补发一条
    if (cfg.thinking !== false && (progressMsgId || snap.reasoning)) {
      const text = thinkingText({
        active: false,
        reasoning: snap.reasoning,
        toolCount,
        recentTools: snap.recentTools,
        durationMs,
      })
      try {
        if (progressMsgId) {
          await tg('editMessageText', { chat_id: chatId, message_id: progressMsgId, text })
        } else {
          await tg('sendMessage', { chat_id: chatId, text })
        }
      } catch {}
    }

    let body
    if (kind === 'completed') {
      body = answer || '（本轮没有文本输出）'
      if (cfg.footer !== false) {
        const footer = footerText(snap)
        if (footer) body += '\n\n———\n' + footer.split('\n').map((line) => `\`${line}\``).join('\n')
      }
    } else if (kind === 'error') {
      const message = (snap.error && snap.error.message)
        || (() => { try { return JSON.stringify(snap.error ?? {}).slice(0, 300) } catch { return '' } })()
      body = `⚠️ **本轮出错：** ${message}` + (answer ? `\n\n${answer}` : '')
    } else if (kind === 'aborted') {
      body = '⏹️ **已中断。**' + (answer ? `\n\n${answer}` : '')
    } else {
      body = `ℹ️ 回合结束（${kind}）` + (answer ? `\n\n${answer}` : '')
    }

    try {
      await sendRich(chatId, body)
    } catch (e) {
      log.warn('发送最终回复失败：', e && e.message)
    }

    // present 工具声明的交付文件 → 作为文档发到聊天
    if (kind === 'completed' && Array.isArray(snap.deliverables) && snap.deliverables.length) {
      for (const d of snap.deliverables) {
        const full = path.resolve(snap.cwd || defaultCwd, d.path)
        try {
          await sendFileToChat(chatId, full, d.description || '')
        } catch (e) {
          log.warn('发送交付文件失败：', full, e && e.message)
          try { await sendPlain(chatId, `⚠️ 发送文件失败（${path.basename(full)}）：${e && e.message}`) } catch {}
        }
      }
    }

    if (kind === 'completed' && cfg.reactions && cfg.reactionDone && snap.msgId) {
      try {
        await tg('setMessageReaction', {
          chat_id: chatId,
          message_id: snap.msgId,
          reaction: [{ type: 'emoji', emoji: cfg.reactionDone }],
        })
      } catch {}
    }

    if (snap.sessionId) recordSession(chatId, { id: snap.sessionId, cwd: store.chat(chatId).cwd, label: snap.label })
  }

  function onSessionEvent(entry, ev) {
    switch (ev.type) {
      case 'turn/start': {
        entry.turnActive = true
        entry.turnStartedAt = Date.now()
        entry.toolCount = 0
        entry.recentTools = []
        entry.parts = []
        entry.lastText = ''
        entry.progressMsgId = 0
        entry.lastProgressEdit = 0
        entry.turnMsgId = entry.pendingMsgId || 0
        entry.pendingMsgId = 0
        entry.reasonings = []
        entry.liveReasoning = ''
        entry.streamFirst = 0
        entry.streamLast = 0
        entry.tps = 0
        entry.effort = ''
        entry.decodeMs = 0
        entry.decodeTokens = 0
        entry.turnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheReported: false }
        entry.deliverables = []
        startTyping(entry)
        break
      }
      case 'deliverables/presented': {
        const files = (ev.data && Array.isArray(ev.data.files)) ? ev.data.files : []
        for (const f of files) {
          if (!f || typeof f.path !== 'string' || !f.path) continue
          if (!entry.deliverables.some((d) => d.path === f.path)) {
            entry.deliverables.push({ path: f.path, description: f.description || '' })
          }
        }
        break
      }
      case 'request/header': {
        const header = (ev.data && (ev.data.header || ev.data)) || {}
        const cfg = header.config || {}
        if (cfg.model) entry.model = String(cfg.model)
        if (cfg.reasoningEffort) entry.effort = String(cfg.reasoningEffort)
        break
      }
      case 'request/context': {
        const d = ev.data || {}
        if (d.contextWindow) entry.contextWindow = Number(d.contextWindow) || entry.contextWindow
        if (d.model) entry.model = String(d.model)
        break
      }
      case 'tool/call': {
        if (!entry.turnActive) break
        entry.toolCount++
        const name = (ev.data && ev.data.name) || 'tool'
        const hint = toolHint((ev.data && ev.data.arguments) || '')
        entry.recentTools.push(hint ? `${name} ${hint}` : name)
        if (entry.recentTools.length > 3) entry.recentTools.shift()
        scheduleProgress(entry)
        break
      }
      case 'assistant/message': {
        const msg = ev.data && ev.data.message
        if (msg && Array.isArray(msg.content)) {
          const blocksOf = (type) => msg.content
            .filter((b) => b && b.type === type && typeof b.text === 'string')
            .map((b) => b.text)
            .join('\n')
            .trim()
          const text = blocksOf('text')
          if (text) {
            entry.parts.push(text)
            entry.lastText = text
          }
          const reasoning = blocksOf('reasoning')
          if (reasoning) entry.reasonings.push(reasoning)
        }
        const usage = ev.data && ev.data.usage
        if (usage) {
          applyUsage(entry, usage)
          const u = entry.turnUsage || (entry.turnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheReported: false })
          u.inputTokens += Number(usage.inputTokens) || 0
          u.outputTokens += Number(usage.outputTokens) || 0
          if (usage.cacheReadTokens != null) {
            u.cacheReadTokens += Number(usage.cacheReadTokens) || 0
            u.cacheReported = true
          }
          if (usage.cacheWriteTokens != null) u.cacheWriteTokens += Number(usage.cacheWriteTokens) || 0
          const outTok = Number(usage.outputTokens) || 0
          if (outTok > 0) {
            const spanMs = entry.streamFirst && entry.streamLast >= entry.streamFirst ? entry.streamLast - entry.streamFirst : 0
            // 极短流（<0.25s）用 0.25s 兜底，避免除出天文数字
            entry.decodeMs += Math.max(250, spanMs)
            entry.decodeTokens += outTok
            entry.tps = entry.decodeTokens / (entry.decodeMs / 1000)
          }
        }
        break
      }
      case 'turn/end': {
        const snap = snapshotTurnEnd(entry, ev.data)
        stopTyping(entry)
        void finalizeTurn(snap)
        break
      }
    }
  }

  // ---- 命令 ------------------------------------------------------------

  function helpText(chatId) {
    const chat = store.chat(chatId)
    const model = (() => { try { const adm = ctx.get('agentDefaultModel'); const s = adm && adm.currentSelection(); return s ? `${s.provider}/${s.model}` : '未知' } catch { return '未知' } })()
    return [
      '🦈 **DSH Telegram Bridge**',
      '',
      '直接发消息 = 交给 DeepSeek Harness 当前会话执行。',
      '',
      '**会话**',
      '`/new [目录]` — 新建会话，可指定工作目录',
      '`/threads` — 最近会话列表',
      '`/open 序号` — 切回列表里的会话',
      '`/stop` — 中断当前回合',
      '`/file <路径>` — 把文件发给你（相对当前工作目录）',
      '`/del [序号]` — 删除当前会话，或 `/threads` 里第 N 个会话（连 DSH 会话文件一起清）',
      '',
      '**信息**',
      '`/status` — 当前会话 / 模型 / 目录',
      '`/help` — 本说明',
      '',
      `工作目录：\`${chat.cwd || defaultCwd}\``,
      `默认模型：\`${model}\``,
      cfg.panelTtlMs > 0 ? `_面板消息 ${Math.round(cfg.panelTtlMs / 60000)} 分钟后自动撤回_` : '',
    ].filter((x) => x !== '').join('\n')
  }

  async function cmdStatus(chatId) {
    const chat = store.chat(chatId)
    const sid = chatLive.get(chatId) || chat.current
    const entry = sid ? live.get(sid) : null
    const model = (() => { try { const adm = ctx.get('agentDefaultModel'); const s = adm && adm.currentSelection(); return s ? `${s.provider}/${s.model}` : '未知' } catch { return '未知' } })()
    const lines = [
      `🤖 @${botUsername || 'bot'} · dsh-telegram-lite`,
      `会话：\`${sid ? shortId(sid) : '无'}\`${entry ? '' : sid ? '（未加载，下条消息自动恢复）' : ''}`,
      `状态：${entry && entry.turnActive ? `回合进行中 · 工具 ${entry.toolCount} 次` : '空闲'}`,
      `目录：\`${chat.cwd || defaultCwd}\``,
      `默认模型：\`${model}\``,
    ]
    await sendPanel(chatId, lines.join('\n'))
  }

  async function cmdThreads(chatId) {
    const chat = store.chat(chatId)
    const hist = (chat.history || []).slice().sort((a, b) => (a.at || 0) - (b.at || 0))
    if (!hist.length) {
      await sendPanel(chatId, '本聊天还没有会话记录。发一条消息或 `/new` 就会创建。')
      return
    }
    const newest = hist.reverse().slice(0, cfg.threadsLimit)
    const lines = ['🗂 **最近会话**（`/open 序号` 切换）', '']
    newest.forEach((e, i) => {
      const d = new Date(e.at || 0)
      const when = Number.isNaN(d.getTime()) ? '' : ` · ${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      const label = String(e.label || '(无标题)').replace(/\s+/g, ' ').slice(0, 40)
      const cur = e.id === chat.current ? '✅ ' : ''
      lines.push(`${i + 1}. ${cur}\`${shortId(e.id)}\`${when} · ${label}`)
    })
    await sendPanel(chatId, lines.join('\n'))
  }

  async function cmdOpen(chatId, argText) {
    const n = Number(String(argText || '').trim())
    const chat = store.chat(chatId)
    const hist = (chat.history || []).slice().sort((a, b) => (a.at || 0) - (b.at || 0)).reverse().slice(0, cfg.threadsLimit)
    if (!Number.isFinite(n) || n < 1 || !argText.trim()) {
      await sendPanel(chatId, '用法：`/open 序号`（先用 `/threads` 看列表）')
      return
    }
    const target = hist[n - 1]
    if (!target) {
      await sendPanel(chatId, '没有这个序号，先用 `/threads` 看列表。')
      return
    }
    if (target.id === chatLive.get(chatId)) {
      await sendPanel(chatId, `这已经是当前会话 \`${shortId(target.id)}\`。`)
      return
    }
    await detachChat(chatId)
    chat.current = target.id
    if (target.cwd) chat.cwd = target.cwd
    try {
      const handle = await resumeAgent(chatId, target.id)
      const entry = attachEntry(chatId, target.id, handle)
      entry.label = target.label || ''
      void store.save()
      await sendPanel(chatId, `✅ 已切换到会话 \`${shortId(target.id)}\`\n目录：\`${chat.cwd}\``)
    } catch (e) {
      chat.current = null
      void store.save()
      await sendPanel(chatId, `⚠️ 恢复会话失败：${e && e.message}`)
    }
  }

  async function cmdNew(chatId, argText) {
    const chat = store.chat(chatId)
    let dir = chat.cwd || defaultCwd
    if (argText && argText.trim()) {
      const raw = argText.trim().replace(/^~(?=\/|$)/, os.homedir())
      const candidate = path.resolve(raw)
      try {
        const st = await fsp.stat(candidate)
        if (!st.isDirectory()) throw new Error('不是目录')
        dir = candidate
      } catch (e) {
        await sendPanel(chatId, `⚠️ 目录不可用：\`${argText.trim()}\`\n${e.message}`)
        return
      }
    }
    await detachChat(chatId)
    chat.cwd = dir
    chat.current = null
    try {
      const handle = await createAgent(chatId, dir)
      const entry = attachEntry(chatId, handle.agent.id ?? handle.agent.session?.id, handle)
      recordSession(chatId, { id: entry.sessionId, cwd: dir, label: '' })
      await sendPanel(chatId, `✨ 新会话已创建：\`${shortId(entry.sessionId)}\`\n目录：\`${dir}\``)
    } catch (e) {
      await sendPanel(chatId, `⚠️ 创建会话失败：${e && e.message}`)
    }
  }

  // DSH 会话落盘路径的编码规则（复刻 dsh-session-persistence-jsonl 的 encodeSegment/projectKey）
  function encodeSegment(raw) {
    if (raw === '.') return '~002E'
    if (raw === '..') return '~002E~002E'
    let out = ''
    for (let i = 0; i < raw.length; i++) {
      const code = raw.charCodeAt(i)
      const ch = String.fromCharCode(code)
      out += ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch) ? ch : '~' + code.toString(16).toUpperCase().padStart(4, '0')
    }
    return out
  }

  function projectKey(cwd) {
    let readable = ''
    let sepRun = false
    for (let i = 0; i < cwd.length; i++) {
      const code = cwd.charCodeAt(i)
      const ch = String.fromCharCode(code)
      if (ch === '/' || ch === '\\' || ch === ':') {
        if (!sepRun) readable += '-'
        sepRun = true
      } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
        readable += ch
        sepRun = false
      } else {
        readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
        sepRun = false
      }
    }
    const slug = readable.replace(/^-+/, '') || 'root'
    return `--${slug.slice(0, 251)}--`
  }

  /** 删 DSH 落盘的会话目录 + 投影缓存；返回是否真删到了目录。 */
  async function removeSessionFiles(sessionId, cwd) {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    let dirGone = false
    if (cwd) {
      const dir = path.join(home, 'sessions', projectKey(cwd), encodeSegment(sessionId))
      try {
        await fsp.stat(dir)
        await fsp.rm(dir, { recursive: true, force: true })
        dirGone = true
      } catch {}
    }
    try {
      await fsp.rm(path.join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`), { force: true })
    } catch {}
    return dirGone
  }

  async function cmdDel(chatId, argText) {
    const chat = store.chat(chatId)
    const arg = (argText || '').trim()
    const hist = (chat.history || []).slice().sort((a, b) => (a.at || 0) - (b.at || 0)).reverse().slice(0, cfg.threadsLimit)
    let target = null
    if (arg) {
      const n = Number(arg)
      if (!Number.isInteger(n) || n < 1 || !hist[n - 1]) {
        await sendPanel(chatId, '用法：`/del` 删除当前会话；`/del <序号>` 删除 `/threads` 里的第 N 个会话')
        return
      }
      target = hist[n - 1]
    } else if (chat.current) {
      target = chat.history.find((x) => x && x.id === chat.current) || { id: chat.current, cwd: chat.cwd, label: '' }
    }
    if (!target || !target.id) {
      await sendPanel(chatId, '当前没有会话可删。')
      return
    }
    const sid = target.id
    const entry = live.get(sid)
    if (entry) {
      if (entry.turnActive) {
        await sendPanel(chatId, '当前回合还在跑，先 `/stop` 再删。')
        return
      }
      await disposeEntry(entry)
    } else {
      let held = null
      try { held = ctx.agents.get ? ctx.agents.get(sid) : null } catch {}
      if (held) {
        await sendPanel(chatId, '这个会话在 Web UI 里开着，先关掉再删。')
        return
      }
    }

    const isCurrent = chat.current === sid
    chat.history = (chat.history || []).filter((x) => x && x.id !== sid)
    if (isCurrent) chat.current = ''
    await store.save()

    const dirGone = await removeSessionFiles(sid, target.cwd || chat.cwd)
    const label = String(target.label || '').replace(/\s+/g, ' ').slice(0, 40)
    await sendPanel(
      chatId,
      `🗑️ 已删除会话 \`${shortId(sid)}\`${label ? `（${label}）` : ''}${dirGone ? '，DSH 会话文件已清理' : '（磁盘上没找到会话文件）'}${isCurrent ? '。下一条消息会新建会话' : ''}`,
    )
  }

  async function cmdFile(chatId, argText) {
    const raw = (argText || '').trim()
    if (!raw) {
      await sendPanel(chatId, '用法：`/file <路径>`（相对当前会话目录，绝对路径也行）')
      return
    }
    const base = store.chat(chatId).cwd || defaultCwd
    const expanded = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw
    const full = path.resolve(base, expanded)
    try {
      await sendFileToChat(chatId, full, '')
    } catch (e) {
      await sendPanel(chatId, `⚠️ 发送失败：${e && e.message}`)
    }
  }

  async function handleCommand(chatId, cmd, argText) {
    switch (cmd) {
      case 'start':
      case 'help':
        await sendPanel(chatId, helpText(chatId))
        return
      case 'status':
        await cmdStatus(chatId)
        return
      case 'new':
        await cmdNew(chatId, argText)
        return
      case 'threads':
        await cmdThreads(chatId)
        return
      case 'open':
        await cmdOpen(chatId, argText)
        return
      case 'file':
        await cmdFile(chatId, argText)
        return
      case 'del':
      case 'delete':
        await cmdDel(chatId, argText)
        return
      case 'stop': {
        const sid = chatLive.get(chatId)
        const entry = sid ? live.get(sid) : null
        if (!entry || !entry.agent) {
          await sendPanel(chatId, '当前没有活动会话。')
          return
        }
        try {
          entry.agent.cancel({ kind: 'user' })
          await sendPanel(chatId, '⏹️ 已请求中断当前回合。')
        } catch (e) {
          await sendPanel(chatId, `⚠️ 中断失败：${e && e.message}`)
        }
        return
      }
      default:
        await sendPanel(chatId, `未知命令 \`/${cmd}\`，看看 \`/help\`。`)
    }
  }

  /** 拉 Telegram 文件（getFile + /file/bot<token>/...），返回字节。 */
  async function tgDownload(fileId) {
    const info = await tg('getFile', { file_id: fileId })
    const filePath = info && info.file_path
    if (!filePath) throw new Error('getFile 没有返回 file_path')
    const url = `${cfg.apiBase}/file/bot${token}/${filePath}`
    const res = await fetch(url, { signal: AbortSignal.timeout(cfg.httpTimeoutMs) })
    if (!res.ok) throw new Error(`下载文件失败：HTTP ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  }

  /** multipart 上传（sendDocument 等用；tg() 只发 JSON）。 */
  async function tgUpload(method, fields, fileField, fileName, fileBytes, mime) {
    const form = new FormData()
    for (const [k, v] of Object.entries(fields || {})) {
      if (v !== undefined && v !== null && v !== '') form.append(k, String(v))
    }
    form.append(fileField, new Blob([fileBytes], { type: mime || 'application/octet-stream' }), fileName)
    const url = `${cfg.apiBase}/bot${token}/${method}`
    let res
    try {
      res = await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(cfg.httpTimeoutMs) })
    } catch (e) {
      const cause = e && e.cause ? (e.cause.code || e.cause.message) : ''
      throw new Error(`telegram ${method}: ${e && e.name}${cause ? ` (${cause})` : ''}: ${e && e.message}`)
    }
    let json = null
    try { json = await res.json() } catch {}
    if (json && json.ok === true) return json.result
    const code = (json && json.error_code) || res.status
    const desc = (json && json.description) || `HTTP ${res.status}`
    const err = new Error(`telegram ${method}: ${desc}`)
    err.code = code
    throw err
  }

  const MIME_BY_EXT = {
    '.md': 'text/markdown', '.markdown': 'text/markdown', '.txt': 'text/plain', '.log': 'text/plain',
    '.json': 'application/json', '.csv': 'text/csv', '.html': 'text/html', '.htm': 'text/html',
    '.xml': 'application/xml', '.yaml': 'application/yaml', '.yml': 'application/yaml',
    '.pdf': 'application/pdf', '.zip': 'application/zip', '.gz': 'application/gzip',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
    '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/plain', '.py': 'text/x-python', '.sh': 'text/x-shellscript',
  }

  /** 把本机文件当文档发给 Telegram（≤50MB）。 */
  async function sendFileToChat(chatId, filePath, caption) {
    let st
    try { st = await fsp.stat(filePath) } catch { throw new Error('文件不存在') }
    if (!st.isFile()) throw new Error('不是普通文件')
    if (st.size > 50 * 1024 * 1024) throw new Error('文件超过 50MB（Bot 上传上限）')
    const bytes = await fsp.readFile(filePath)
    const fileName = path.basename(filePath)
    const mime = MIME_BY_EXT[path.extname(fileName).toLowerCase()] || 'application/octet-stream'
    return tgUpload('sendDocument', {
      chat_id: chatId,
      caption: caption ? String(caption).slice(0, 900) : undefined,
    }, 'document', fileName, bytes, mime)
  }

  // ---- 入站消息 --------------------------------------------------------

  const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
  const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }

  /** 按 magic bytes 认图片格式（Telegram 的 mime 声明不一定可信）。 */
  function sniffImageType(buf) {
    if (!buf || buf.length < 12) return ''
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
    if (buf.slice(0, 4).toString('latin1') === 'GIF8') return 'image/gif'
    if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
    return ''
  }

  /** 从 Telegram 消息里挑出图片引用：photo 取最大尺寸档，document 只要图片 mime。 */
  function imageRefsOf(msg) {
    const out = []
    if (Array.isArray(msg.photo) && msg.photo.length) {
      let best = msg.photo[0]
      for (const p of msg.photo) {
        const area = (p.width || 0) * (p.height || 0)
        const bestArea = (best.width || 0) * (best.height || 0)
        if (area > bestArea || (area === bestArea && (p.file_size || 0) > (best.file_size || 0))) best = p
      }
      if (best && best.file_id) out.push({ fileId: best.file_id, mediaHint: 'image/jpeg', size: best.file_size || 0 })
    }
    const doc = msg.document
    if (doc && typeof doc.mime_type === 'string' && doc.mime_type.startsWith('image/') && doc.file_id) {
      out.push({
        fileId: doc.file_id,
        mediaHint: doc.mime_type,
        size: doc.file_size || 0,
        name: doc.file_name || '',
      })
    }
    return out
  }

  /** 文档类附件：非图片 mime 的 document（图片走 imageRefsOf）。 */
  function fileRefsOf(msg) {
    const doc = msg.document
    if (!doc || !doc.file_id) return []
    if (typeof doc.mime_type === 'string' && doc.mime_type.startsWith('image/')) return []
    return [{ fileId: doc.file_id, name: doc.file_name || '', size: doc.file_size || 0, mediaHint: doc.mime_type || '' }]
  }

  function makeUserMessage(text) {
    return {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }
  }

  /** 下载图片/文件并交给 DSH 的 attachments 服务，返回可 followup 的 user message。 */
  async function admitUserContent(text, prepared) {
    const attachments = ctx.get('attachments')
    if (!attachments || typeof attachments.admitPromptContent !== 'function') {
      throw new Error('当前 DSH 环境没有 attachments 服务，无法接收附件')
    }
    const parts = []
    if (text) parts.push({ type: 'text', text })
    for (const it of prepared) {
      if (it.kind === 'image') {
        parts.push({ type: 'image', mediaType: it.mediaType, data: it.base64, name: it.name })
      } else {
        if (typeof attachments.admitEncodedFile !== 'function') throw new Error('当前 DSH 版本不支持文件附件')
        const ref = await attachments.admitEncodedFile({ data: it.base64, name: it.name })
        parts.push({ type: 'file', attachment: ref })
      }
    }
    const admitted = await attachments.admitPromptContent(parts)
    return {
      id: randomUUID(),
      role: 'user',
      content: Array.from(admitted),
      source: { kind: 'user' },
    }
  }

  async function downloadImage(img, messageId) {
    if (img.size && img.size > 20 * 1024 * 1024) throw new Error('图片超过 20MB（Telegram bot 下载上限）')
    const buf = await tgDownload(img.fileId)
    let mediaType = sniffImageType(buf)
    if (!mediaType && IMAGE_MEDIA_TYPES.includes(img.mediaHint || '')) mediaType = img.mediaHint
    if (!mediaType) throw new Error('只支持 png / jpeg / webp / gif 图片')
    const name = img.name || `telegram-${messageId || 'image'}-${Date.now()}.${IMAGE_EXT[mediaType]}`
    return { kind: 'image', mediaType, base64: buf.toString('base64'), name }
  }

  async function downloadFileItem(item, messageId) {
    if (item.size && item.size > 20 * 1024 * 1024) throw new Error('文件超过 20MB（Telegram bot 下载上限）')
    const buf = await tgDownload(item.fileId)
    const rawName = String(item.name || '').trim() || `telegram-${messageId || 'file'}-${Date.now()}.bin`
    const name = rawName.replace(/[\\/]/g, '_').slice(0, 200)
    return { kind: 'file', base64: buf.toString('base64'), name }
  }

  async function handleIncomingMedia(chatId, msg, items, caption) {
    const text = (caption != null ? caption : (typeof msg.caption === 'string' ? msg.caption.trim() : '')).trim()
    try {
      const prepared = []
      for (const it of items) {
        prepared.push(it.kind === 'image' ? await downloadImage(it, msg.message_id) : await downloadFileItem(it, msg.message_id))
      }
      log.debug('附件已下载', prepared.map((p) => `${p.kind}:${p.name}:${p.base64.length}`).join(','), 'caption=', JSON.stringify(text))

      const chatState = store.chat(chatId)
      let entry
      try {
        const res = await ensureSession(chatId)
        entry = res.entry
        if (res.notice) void sendPlain(chatId, res.notice).catch(() => {})
      } catch (e) {
        await sendPanel(chatId, `⚠️ 无法准备 DSH 会话：${e && e.message}`)
        return
      }

      const fallbackLabel = prepared.some((p) => p.kind === 'file') ? '[文件]' : '[图片]'
      const label = (text || fallbackLabel).replace(/\s+/g, ' ').slice(0, 60)
      recordSession(chatId, { id: entry.sessionId, cwd: chatState.cwd, label })

      let message
      try {
        message = await admitUserContent(text, prepared)
      } catch (e) {
        log.warn('附件准入失败：', e && e.message)
        await sendPanel(chatId, `⚠️ 附件接收失败：${e && e.message}`)
        return
      }

      if (msg.message_id) {
        void reactAck(chatId, msg.message_id)
        entry.pendingMsgId = msg.message_id
      }
      entry.label = label

      const queued = entry.turnActive
      entry.agent.followup(message)
      if (queued) sendPlain(chatId, '⏳ 已排队，当前回合结束后处理。').catch(() => {})
    } catch (e) {
      log.warn('附件消息处理失败：', e && e.message)
      await sendPanel(chatId, `⚠️ 附件接收失败：${e && e.message}`)
    }
  }

  // 相册（media_group_id）会被 Telegram 拆成多条 update，攒 1.2s 合成一条消息
  const albums = new Map()
  function queueAlbum(chatId, msg, items) {
    const key = `${chatId}:${msg.media_group_id}`
    let a = albums.get(key)
    if (!a) {
      a = { chatId, msg, items: [], text: '' }
      albums.set(key, a)
    }
    a.items.push(...items)
    const cap = typeof msg.caption === 'string' ? msg.caption.trim() : ''
    if (cap && !a.text) a.text = cap
    if (a.timer) clearTimeout(a.timer)
    a.timer = setTimeout(() => {
      albums.delete(key)
      void handleIncomingMedia(a.chatId, a.msg, a.items, a.text).catch((e) => log.warn('相册处理失败：', e && e.message))
    }, 1200)
  }

  async function handleMessage(msg) {
    const from = msg.from || {}
    const chat = msg.chat || {}
    if (chat.type !== 'private') return   // v1 只做私聊

    if (!cfg.allowedUserIds.includes(from.id)) {
      if (cfg.notifyUnauthorized && !unauthorizedNotified.has(chat.id)) {
        unauthorizedNotified.add(chat.id)
        sendPlain(chat.id, `⛔ 未授权。你的 Telegram 用户 ID 是 ${from.id}；把它加入 dsh-telegram-lite 的 allowedUserIds 后重试。`).catch(() => {})
      }
      return
    }

    const chatId = chat.id
    const text = typeof msg.text === 'string' ? msg.text.trim() : ''
    const items = [
      ...imageRefsOf(msg).map((r) => ({ kind: 'image', ...r })),
      ...fileRefsOf(msg).map((r) => ({ kind: 'file', ...r })),
    ]
    if (items.length) {
      if (msg.media_group_id) queueAlbum(chatId, msg, items)
      else await handleIncomingMedia(chatId, msg, items)
      return
    }
    if (!text) {
      if (msg.voice || msg.audio || msg.video || msg.sticker) {
        sendPanel(chatId, '暂只支持文本、图片和文件消息。').catch(() => {})
      }
      return
    }

    const cmdMatch = text.match(/^\/([A-Za-z0-9_]+)(?:@\S+)?(?:\s+([\s\S]+))?$/)
    if (cmdMatch) {
      const cmd = cmdMatch[1].toLowerCase()
      const arg = (cmdMatch[2] || '').trim()
      await handleCommand(chatId, cmd, arg)
      return
    }

    // 普通消息 → 交给会话
    const chatState = store.chat(chatId)
    let entry
    try {
      const res = await ensureSession(chatId)
      entry = res.entry
      if (res.notice) void sendPlain(chatId, res.notice).catch(() => {})
    } catch (e) {
      await sendPanel(chatId, `⚠️ 无法准备 DSH 会话：${e && e.message}`)
      return
    }

    if (msg.message_id) {
      void reactAck(chatId, msg.message_id)
      entry.pendingMsgId = msg.message_id
    }

    entry.label = text.replace(/\s+/g, ' ').slice(0, 60)
    recordSession(chatId, { id: entry.sessionId, cwd: chatState.cwd, label: entry.label })

    const queued = entry.turnActive
    entry.agent.followup(makeUserMessage(text))
    if (queued) sendPlain(chatId, '⏳ 已排队，当前回合结束后处理。').catch(() => {})
  }

  const unauthorizedNotified = new Set()

  // ---- 轮询循环 --------------------------------------------------------

  let stopped = false
  let offset = store.data.offset
  let failures = 0

  await store.load()
  offset = store.data.offset

  ctx.on('session/event', (session, ev) => {
    if (!session || !ev) return
    const entry = live.get(session.id)
    if (!entry) return
    log.debug('event', ev.type, ev.data && ev.data.reason ? JSON.stringify(ev.data.reason).slice(0, 200) : '')
    try { onSessionEvent(entry, ev) } catch (e) { log.warn('处理会话事件出错：', e && e.message) }
  })

  // 实时流（思考增量 / usage）；0.2.x 与 0.4.x 同签名
  ctx.on('agent/assistant-stream', (payload) => {
    try {
      const agentId = payload && payload.agent && payload.agent.id
      const frame = payload && payload.frame
      if (!agentId || !frame) return
      const entry = live.get(agentId)
      if (!entry) { log.debug('stream for unknown agent', agentId); return }
      onStreamFrame(entry, frame)
    } catch {}
  })

  /** Telegram 命令菜单（输入框旁的 ≡ 菜单 + 打 / 时的补全提示）。 */
  const BOT_COMMANDS = [
    { command: 'new', description: '新建会话，可指定目录：/new [目录]' },
    { command: 'threads', description: '最近会话列表' },
    { command: 'open', description: '切回某个会话：/open <序号>' },
    { command: 'stop', description: '中断当前回合' },
    { command: 'status', description: '当前会话 / 模型 / 目录' },
    { command: 'file', description: '把会话目录里的文件发给你：/file <路径>' },
    { command: 'del', description: '删除会话：/del 删当前，/del <序号> 删第 N 个' },
    { command: 'help', description: '命令说明' },
  ]

  async function syncMenu() {
    try {
      await tg('setMyCommands', { commands: BOT_COMMANDS }, { timeoutMs: 15000 })
      log.debug('已同步命令菜单 setMyCommands')
    } catch (e) {
      log.debug('setMyCommands 失败：', e && e.message)
    }
  }

  async function pollLoop() {
    log.info(`poller 启动（长轮询 ${cfg.longPollSec}s，apiBase=${cfg.apiBase}）`)
    // 拿一次 bot 用户名（/status 用）；失败不阻塞
    try {
      const me = await tg('getMe', {}, { timeoutMs: 15000 })
      if (me && me.username) botUsername = me.username
    } catch (e) {
      log.debug('getMe 失败：', e && e.message)
    }
    void syncMenu()
    while (!stopped) {
      try {
        const updates = await tg('getUpdates', {
          offset,
          timeout: cfg.longPollSec,
          allowed_updates: ['message'],
        }, { timeoutMs: (cfg.longPollSec + 20) * 1000 })
        failures = 0
        for (const update of updates || []) {
          if (update && typeof update.update_id === 'number' && update.update_id >= offset) {
            offset = update.update_id + 1
          }
          try {
            if (update && update.message) await handleMessage(update.message)
          } catch (e) {
            log.warn('处理消息失败：', (e && e.stack) || String(e))
            const chatId = update && update.message && update.message.chat && update.message.chat.id
            if (chatId) sendPlain(chatId, `⚠️ 处理消息出错：${e && e.message}`).catch(() => {})
          }
        }
        if (updates && updates.length) {
          store.data.offset = offset
          void store.save()
        }
      } catch (e) {
        if (stopped) break
        failures++
        const msg = (e && e.message) || String(e)
        log.warn(`轮询失败（连续 ${failures} 次）：${msg}`)
        if (failures === 5) {
          log.warn('持续失败：检查本机到 api.telegram.org 的网络。'
            + '需要代理时把 HTTPS_PROXY=http://127.0.0.1:7890 写进 $DSH_HOME/.env 后重启 dsh。')
        }
        const delay = Math.min(30000, 2000 * 2 ** Math.min(failures - 1, 4))
        await sleep(delay)
      }
    }
    log.info('poller 已停止')
  }

  ctx.effect(() => {
    void pollLoop()
    return () => {
      stopped = true
      for (const timer of panelTimers) clearTimeout(timer)
      panelTimers.clear()
      for (const entry of [...live.values()]) void disposeEntry(entry)
    }
  })

  log.info(`已挂载（白名单 ${cfg.allowedUserIds.length} 人，默认目录 ${defaultCwd}）`)
}
