/**
 * End-to-end test: real DSH web profile + dsh-telegram-lite + mock Telegram + mock LLM.
 *
 *   node tests/e2e.mjs
 *
 * Requires `dsh` on PATH (tested with @deepseek-ai/dsh 0.4.0-rc.2).
 * Everything stays on 127.0.0.1; no real Telegram / LLM credentials needed.
 */
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, readdir as fsReaddir, stat as fsStat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startTelegramMock } from './mock-telegram.mjs'
import { startLlmMock } from './mock-llm.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const pluginEntry = path.join(root, 'index.js')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

async function waitFor(fn, { timeoutMs = 60000, intervalMs = 200, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      last = await fn()
      if (last) return last
    } catch (e) { last = e }
    await sleep(intervalMs)
  }
  throw new Error(`timeout waiting for ${label}${last instanceof Error ? `: ${last.message}` : ''}`)
}

const tg = await startTelegramMock({})
const llm = await startLlmMock({})
const tmp = await mkdtemp(path.join(os.tmpdir(), 'dsh-tg-lite-e2e-'))
const dshHome = path.join(tmp, 'dsh-home')
const project = path.join(tmp, 'project')
await mkdir(dshHome, { recursive: true })
await mkdir(project, { recursive: true })
const patchFile = path.join(tmp, 'patch.yml')
const renderPatch = () => `
- id: llm-pi-ai
  config:
    providers:
      mockllm:
        apiKeyEnv: MOCK_LLM_KEY
        api: openai-completions
        baseURL: ${llm.url}
        models:
          - id: mock-model
            input: [text, image]
            reasoningEfforts:
              low: low
              high: high
              max: max
- id: agent-default-model
  config:
    provider: mockllm
    model: mock-model
    reasoningEffort: max
- insert:
    - id: telegram-lite
      name: ${JSON.stringify(pluginEntry)}
      config:
        apiBase: ${JSON.stringify(tg.url)}
        allowedUserIds: [777]
        defaultCwd: ${JSON.stringify(project)}
        permissionPreset: danger-full-access
        panelTtlMs: 0
        progressDelayMs: 0
        progressIntervalMs: 250
        longPollSec: 1
`
await writeFile(patchFile, renderPatch(), 'utf8')

const port = 3197
const DSH_BIN = process.env.DSH_BIN || 'dsh'
const childEnv = {
  ...process.env,
  DSH_HOME: dshHome,
  TG_BOT_TOKEN: 'TEST:token',
  MOCK_LLM_KEY: 'mock-key',
  TG_DEBUG: '1',
}
let child = null
let stdout = ''
let stderr = ''
let exited = null

async function startDsh() {
  stdout = ''
  stderr = ''
  exited = null
  child = spawn(DSH_BIN, ['--profile', 'web', '--patch', patchFile, '--no-open', '--port', String(port)], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => { stdout += d })
  child.stderr.on('data', (d) => { stderr += d })
  child.on('exit', (code, signal) => { exited = { code, signal } })
  const deadline = Date.now() + 150000
  while (Date.now() < deadline) {
    if (exited) break
    if (stdout.includes('已挂载') && stdout.includes('poller 启动')) break
    await sleep(250)
  }
  return stdout.includes('已挂载') && stdout.includes('poller 启动')
}

async function stopDsh() {
  if (!child || exited) return
  child.kill('SIGTERM')
  const deadline = Date.now() + 15000
  while (Date.now() < deadline && !exited) await sleep(200)
  if (!exited) child.kill('SIGKILL')
}

if (!(await startDsh())) {
  console.error('--- dsh stdout ---\n' + stdout.slice(-4000))
  console.error('--- dsh stderr ---\n' + stderr.slice(-4000))
}
check('DSH 启动并挂载 telegram-lite', stdout.includes('已挂载') && stdout.includes('poller 启动'))

const outbound = (pred = () => true) => tg.calls().filter((c) => c.method === 'sendMessage' && pred(String(c.body.text || '')))
const edits = () => tg.calls().filter((c) => c.method === 'editMessageText')

try {
  // 1) plain message → session + answer
  const firstPush = tg.pushMessage({ chatId: 777, text: '你好，测试一下' })
  const first = await waitFor(() => outbound((t) => t.includes('MOCK_FINAL: 你好，测试一下'))[0], { timeoutMs: 90000, label: 'first answer' })
  check('普通消息收到最终回复', !!first, first && JSON.stringify(first.body.text).slice(0, 80))
  check('默认不点任何表态（reactions 关）', !tg.calls().some((c) => c.method === 'setMessageReaction'))
  const firstText = String(first.body.text)
  check('页脚单行紧凑格式', /mock-model max 1\.3k（16\.7%）0\.1% 240\/s/.test(firstText), firstText.split('<code>').pop().slice(0, 120))

  // 1b) 启动时注册了命令菜单（setMyCommands）
  const menuCall = tg.calls().find((c) => c.method === 'setMyCommands')
  const menuCmds = (menuCall && menuCall.body.commands) || []
  check('启动时注册命令菜单（含参数提示）', menuCmds.some((c) => c.command === 'file' && c.description.includes('/file <路径>')) && menuCmds.length >= 6,
    menuCmds.map((c) => c.command).join(','))

  // 2) /status → 面板回复
  tg.pushMessage({ chatId: 777, text: '/status' })
  const st = await waitFor(() => outbound((t) => t.includes('dsh-telegram-lite') && t.includes('空闲'))[0], { timeoutMs: 20000, label: '/status panel' })
  check('/status 面板', !!st)

  // 3) tool call → progress message appears, tool result triggers final answer
  tg.pushMessage({ chatId: 777, text: 'RUNTOOL please' })
  const toolDone = await waitFor(() => outbound((t) => t.includes('MOCK_TOOL_DONE'))[0], { timeoutMs: 90000, label: 'tool answer' })
  check('工具回合完成并回复', !!toolDone)
  const thinkCalls = tg.calls().filter((c) => ['sendMessage', 'editMessageText'].includes(c.method) && String(c.body.text || '').includes('🧠'))
  const finalThinks = thinkCalls.map((c) => String(c.body.text)).filter((t) => t.includes('🧠 思考过程'))
  const finalThink = finalThinks[finalThinks.length - 1]
  check('思考过程结束后保留（不删除）', !!finalThink && finalThink.includes('mock reasoning'),
    finalThink ? finalThink.split('\n')[0] : `🧠 calls=${thinkCalls.length}`)
  check('全程没有 deleteMessage（进度不删）', !tg.calls().some((c) => c.method === 'deleteMessage'))
  check('思考消息里有工具记录', !!finalThink && /· tool/.test(finalThink), finalThink ? finalThink.split('\n').slice(-1)[0] : '')

  // 3b) 图片消息 → 下载 → DSH image block → 模型看到 image_url → 回复
  tg.pushPhoto({ chatId: 777, userId: 777, caption: '看这张图' })
  const imgReply = await waitFor(() => outbound((t) => t.includes('MOCK_FINAL: 看这张图'))[0], { timeoutMs: 90000, label: 'image answer' })
  check('图片消息收到并回复', !!imgReply)
  const imgReachedModel = llm.requests.some((r) => JSON.stringify((r.body || {}).messages || []).includes('image_url'))
  check('图片作为 image 内容传到模型', imgReachedModel)

  // 3c) 相册：同一 media_group_id 的两张图合并成一条多图消息
  const reqBeforeAlbum = llm.requests.length
  tg.pushPhoto({ chatId: 777, userId: 777, photoId: 'album_a', mediaGroupId: 'grp1', caption: '相册' })
  tg.pushPhoto({ chatId: 777, userId: 777, photoId: 'album_b', mediaGroupId: 'grp1' })
  const albumReply = await waitFor(() => outbound((t) => t.includes('MOCK_FINAL: 相册'))[0], { timeoutMs: 90000, label: 'album answer' })
  check('相册合并成一次回复', !!albumReply)
  const albumReqs = llm.requests.length - reqBeforeAlbum
  const albumImgs = (JSON.stringify((llm.requests.at(-1) || {}).body?.messages || []).match(/image_url/g) || []).length
  check('相册只请求一次且两张图都进模型', albumReqs === 1 && albumImgs >= 2, `reqs=${albumReqs} image_url=${albumImgs}`)

  // 3d) 收文件：发 notes.md → 模型收到只读 handle 文本
  tg.pushDocument({ chatId: 777, userId: 777, name: 'notes.md', content: '# Notes\n\nfile body\n', mime: 'text/markdown', caption: '看看这个' })
  const fileReply = await waitFor(() => outbound((t) => t.includes('MOCK_FINAL:') && t.includes('notes.md'))[0], { timeoutMs: 90000, label: 'file answer' })
  const fileReqStr = JSON.stringify((llm.requests.at(-1) || {}).body?.messages || [])
  check('收到的文件交给模型（带只读 handle 路径）', !!fileReply && fileReqStr.includes('notes.md') && fileReqStr.includes('read-only copy saved at'), fileReply ? String(fileReply.body.text).slice(0, 90) : '')

  // 3e) 发文件：present 工具 → sendDocument 到聊天
  await writeFile(path.join(project, 'report.md'), '# Report\n\nfrom agent\n', 'utf8')
  tg.pushMessage({ chatId: 777, text: 'RUNPRESENT 写个报告发我' })
  const presentReply = await waitFor(() => outbound((t) => t.includes('MOCK_PRESENT_DONE'))[0], { timeoutMs: 90000, label: 'present answer' })
  const docCall = tg.calls().find((c) => c.method === 'sendDocument')
  check('present 的文件作为文档发到聊天', !!presentReply && !!docCall && String(docCall.body.text || '').includes('report.md') && String(docCall.body.text || '').includes('777'), docCall ? `multipart len=${docCall.body.length}` : 'no sendDocument')

  // 3f) /file 命令把会话目录里的文件发出来
  tg.pushMessage({ chatId: 777, text: '/file report.md' })
  const docCalls = await waitFor(() => { const l = tg.calls().filter((c) => c.method === 'sendDocument'); return l.length >= 2 ? l : null }, { timeoutMs: 30000, label: '/file sendDocument' })
  check('/file 命令发送文件', docCalls.length >= 2, `sendDocument=${docCalls.length}`)

  // 3g) /del 删除当前会话（连 DSH 会话文件一起清）
  const stateBeforeDel = JSON.parse(await readFile(path.join(dshHome, 'telegram-lite', 'state.json'), 'utf8'))
  const chatBeforeDel = stateBeforeDel.chats['777']
  const sidToDel = chatBeforeDel.current
  const histBeforeDel = chatBeforeDel.history.length
  tg.pushMessage({ chatId: 777, text: '/del' })
  const delReply = await waitFor(() => outbound((t) => t.includes('已删除会话'))[0], { timeoutMs: 30000, label: '/del reply' })
  const stateAfterDel = JSON.parse(await readFile(path.join(dshHome, 'telegram-lite', 'state.json'), 'utf8'))
  const chatAfterDel = stateAfterDel.chats['777']
  let delDirExists = false
  for (const pd of await fsReaddir(path.join(dshHome, 'sessions')).catch(() => [])) {
    try { await fsStat(path.join(dshHome, 'sessions', pd, sidToDel)); delDirExists = true } catch {}
  }
  check('/del 删除当前会话 + DSH 会话文件',
    !!delReply && chatAfterDel.current === '' && chatAfterDel.history.length === histBeforeDel - 1 && !delDirExists,
    `cur=${JSON.stringify(chatAfterDel.current)} hist=${chatAfterDel.history.length}/${histBeforeDel} dir=${delDirExists}`)

  // 3h) 删掉后继续聊 → 自动新建会话
  tg.pushMessage({ chatId: 777, text: '删完再聊' })
  const afterDelReply = await waitFor(() => outbound((t) => t.includes('MOCK_FINAL: 删完再聊'))[0], { timeoutMs: 90000, label: 'chat after del' })
  const stateAfterNew = JSON.parse(await readFile(path.join(dshHome, 'telegram-lite', 'state.json'), 'utf8'))
  const newSid = stateAfterNew.chats['777'].current
  check('删除后下一条消息新建会话', !!afterDelReply && !!newSid && newSid !== sidToDel, `new=${String(newSid).slice(0, 8)} old=${String(sidToDel).slice(0, 8)}`)

  // 4) state file persisted
  const state = JSON.parse(await readFile(path.join(dshHome, 'telegram-lite', 'state.json'), 'utf8'))
  const chat = state.chats['777']
  check('会话状态已持久化', !!(chat && chat.current && chat.history && chat.history.length >= 1))

  // 5) /new → new session; old one kept in history
  const before = chat.current
  tg.pushMessage({ chatId: 777, text: '/new' })
  const created = await waitFor(() => outbound((t) => t.includes('新会话已创建'))[0], { timeoutMs: 30000, label: '/new panel' })
  const state2 = JSON.parse(await readFile(path.join(dshHome, 'telegram-lite', 'state.json'), 'utf8'))
  const chat2 = state2.chats['777']
  check('/new 创建新会话', !!created && chat2.current !== before && chat2.history.length >= 2)

  // 6) model reply after /new uses the new session
  tg.pushMessage({ chatId: 777, text: '第二轮' })
  const second = await waitFor(() => outbound((t) => t.includes('MOCK_FINAL: 第二轮'))[0], { timeoutMs: 60000, label: 'second answer' })
  check('/new 后继续对话', !!second)

  // 7) permission preset applied (session log contains permission/preset event)
  const { readdir } = await import('node:fs/promises')
  const { zstdDecompressSync } = await import('node:zlib')
  const listFiles = async (dir) => {
    const out = []
    for (const ent of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) out.push(...await listFiles(p))
      else out.push(p)
    }
    return out
  }
  const files = (await listFiles(path.join(dshHome, 'sessions'))).filter((f) => f.endsWith('.jsonl') || f.endsWith('.jsonl.zstd'))
  let presetFound = false
  for (const f of files) {
    try {
      const buf = await readFile(f)
      const txt = f.endsWith('.zstd') ? zstdDecompressSync(buf).toString('utf8') : buf.toString('utf8')
      if (txt.includes('permission/preset') && txt.includes('danger-full-access')) presetFound = true
    } catch {}
  }
  check('权限预设写入会话', presetFound, `session files: ${files.length}`)

  // 8) restart DSH → next message resumes the same session (no new session created)
  const stateBeforeRestart = JSON.parse(await readFile(path.join(dshHome, 'telegram-lite', 'state.json'), 'utf8'))
  const sidBefore = stateBeforeRestart.chats['777'].current
  const histBefore = stateBeforeRestart.chats['777'].history.length
  await stopDsh()
  const restarted = await startDsh()
  check('DSH 可重启', restarted)
  tg.pushMessage({ chatId: 777, text: '重启后还在吗' })
  const afterRestart = await waitFor(() => outbound((t) => t.includes('MOCK_FINAL: 重启后还在吗'))[0], { timeoutMs: 90000, label: 'post-restart answer' })
  const stateAfter = JSON.parse(await readFile(path.join(dshHome, 'telegram-lite', 'state.json'), 'utf8'))
  const chatAfter = stateAfter.chats['777']
  check('重启后自动恢复原会话', !!afterRestart && chatAfter.current === sidBefore && chatAfter.history.length === histBefore,
    `same=${chatAfter.current === sidBefore} hist=${chatAfter.history.length}/${histBefore}`)
} catch (e) {
  check('e2e 流程', false, e && e.message)
  console.error('--- TG calls ---\n' + JSON.stringify(tg.calls().map((c) => [c.method, c.body.text || c.body.action || '']), null, 1).slice(0, 4000))
  console.error('--- last sendMessages ---\n' + JSON.stringify(outbound().slice(-6).map((c) => String(c.body.text).slice(0, 120)), null, 1))
  console.error('--- last LLM user content ---\n' + JSON.stringify((llm.requests.at(-1) || {}).body?.messages?.filter((m) => m.role === 'user').map((m) => m.content)).slice(0, 1200))
  console.error('--- LLM requests: ' + llm.requests.length + ' ---\n' + JSON.stringify(llm.requests.slice(-2)).slice(0, 3000))
} finally {
  await stopDsh()
  await tg.close()
  await llm.close()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length) {
  console.error('--- dsh stdout (tail) ---\n' + stdout.slice(-3000))
  console.error('--- dsh stderr (tail) ---\n' + stderr.slice(-2000))
  process.exit(1)
}
