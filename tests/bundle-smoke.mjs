/**
 * Bundle install smoke test:
 *   - installs this repo into a throwaway profile with `dsh plugin add <path>`
 *   - verifies the bundle layer shows up in `--dump-config`
 *   - boots web with a profile-level config override pointing Telegram at a mock
 *   - sends /status and expects the plugin's panel reply
 *
 *   node tests/bundle-smoke.mjs        (needs `dsh` on PATH or DSH_BIN set)
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startTelegramMock } from './mock-telegram.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const DSH_BIN = process.env.DSH_BIN || 'dsh'
const BUNDLE_SPEC = process.env.BUNDLE_SPEC || root
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const tg = await startTelegramMock({})
const tmp = await mkdtemp(path.join(os.tmpdir(), 'dsh-tg-lite-bundle-'))
const dshHome = path.join(tmp, 'dsh-home')
const project = path.join(tmp, 'project')
await mkdir(dshHome, { recursive: true })
await mkdir(project, { recursive: true })
const env = { ...process.env, DSH_HOME: dshHome, TG_BOT_TOKEN: 'TEST:token' }

// 1) install the bundle (link:) into a new profile
let installOut = ''
try {
  installOut = execFileSync(DSH_BIN, ['plugin', '--profile', 'web', 'add', BUNDLE_SPEC], { env, encoding: 'utf8', timeout: 300000 })
  check(`dsh plugin add ${BUNDLE_SPEC}`, true)
} catch (e) {
  check(`dsh plugin add ${BUNDLE_SPEC}`, false, String(e.stdout || e.message).slice(0, 300))
}

// 2) bundle layer is composed
let dump = ''
try {
  dump = execFileSync(DSH_BIN, ['--profile', 'web', '--dump-config'], { env, encoding: 'utf8', timeout: 90000 })
} catch (e) { dump = String(e.stdout || '') }
check('--dump-config 出现 dsh-telegram-lite 层', dump.includes('telegram-lite') && dump.includes('dsh-telegram-lite'))

const pkg = JSON.parse(await readFile(path.join(dshHome, 'profiles', 'web', 'package.json'), 'utf8'))
check('profile bundles 含 dsh-telegram-lite', (pkg?.dsh?.profile?.bundles || []).includes('dsh-telegram-lite'))

// 3) profile-level override: point api at mock, keep everything else default
await writeFile(path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), `
- id: telegram-lite
  config:
    apiBase: ${JSON.stringify(tg.url)}
    allowedUserIds: [777]
    defaultCwd: ${JSON.stringify(project)}
    panelTtlMs: 0
    longPollSec: 1
`, 'utf8')

const child = spawn(DSH_BIN, ['--profile', 'web', '--no-open', '--port', '3198'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
let stdout = ''
child.stdout.on('data', (d) => { stdout += d })
child.stderr.on('data', (d) => { stdout += d })
let exited = false
child.on('exit', () => { exited = true })
const deadline = Date.now() + 120000
while (Date.now() < deadline && !exited && !stdout.includes('poller 启动')) await sleep(250)
check('bundle 启动并轮询', stdout.includes('poller 启动'), stdout.slice(-200).replace(/\n/g, ' '))

try {
  tg.pushMessage({ chatId: 777, text: '/status' })
  let reply = null
  const t2 = Date.now() + 30000
  while (Date.now() < t2 && !reply) {
    reply = tg.calls().find((c) => c.method === 'sendMessage' && String(c.body.text || '').includes('dsh-telegram-lite'))
    if (!reply) await sleep(200)
  }
  check('安装后的 bundle 能回复 /status', !!reply, reply ? String(reply.body.text).slice(0, 60) : 'no reply')
} finally {
  child.kill('SIGTERM')
  await sleep(600)
  if (!exited) child.kill('SIGKILL')
  await tg.close()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length) {
  console.error('--- output tail ---\n' + stdout.slice(-2000))
  process.exit(1)
}
