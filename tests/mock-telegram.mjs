/**
 * Minimal Telegram Bot API mock for local end-to-end tests.
 * Implements just the methods dsh-telegram-lite calls.
 */
import http from 'node:http'

/** 1x1 PNG —— 足够让 DSH 的附件准入做真实解码校验。 */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

export function startTelegramMock({ port = 0, botToken = 'TEST:token' } = {}) {
  const state = {
    updates: [],
    nextUpdateId: 1,
    nextMessageId: 1,
    calls: [],
    waiters: [],
  }

  function wake() {
    const w = state.waiters
    state.waiters = []
    for (const fn of w) fn()
  }

  function pushMessage({ chatId = 111, userId = 777, text, messageId }) {
    const id = messageId ?? state.nextMessageId++
    const update = {
      update_id: state.nextUpdateId++,
      message: {
        message_id: id,
        from: { id: userId, is_bot: false, first_name: 'Tester' },
        chat: { id: chatId, type: 'private', first_name: 'Tester' },
        date: Math.floor(Date.now() / 1000),
        text,
      },
    }
    state.updates.push(update)
    wake()
    return update
  }

  function pushPhoto({ chatId = 111, userId = 777, caption, messageId, mediaGroupId, photoId = 'photo_1' }) {
    const id = messageId ?? state.nextMessageId++
    const message = {
      message_id: id,
      from: { id: userId, is_bot: false, first_name: 'Tester' },
      chat: { id: chatId, type: 'private', first_name: 'Tester' },
      date: Math.floor(Date.now() / 1000),
      photo: [
        { file_id: `${photoId}_s`, file_unique_id: `${photoId}_s`, width: 90, height: 60, file_size: 500 },
        { file_id: `${photoId}_l`, file_unique_id: `${photoId}_l`, width: 800, height: 600, file_size: TINY_PNG.length },
      ],
    }
    if (caption !== undefined) message.caption = caption
    if (mediaGroupId !== undefined) message.media_group_id = mediaGroupId
    const update = { update_id: state.nextUpdateId++, message }
    state.updates.push(update)
    wake()
    return update
  }

  // 下载用的假文件：fileId → { path, buffer, mime }
  const filesById = new Map()

  function pushDocument({ chatId = 111, userId = 777, name = 'notes.md', content = '# notes\n', mime = 'text/markdown', caption, messageId, mediaGroupId }) {
    const id = messageId ?? state.nextMessageId++
    const fileId = `doc_${id}`
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
    filesById.set(fileId, { path: `files/${fileId}/${name}`, buffer, mime })
    const message = {
      message_id: id,
      from: { id: userId, is_bot: false, first_name: 'Tester' },
      chat: { id: chatId, type: 'private', first_name: 'Tester' },
      date: Math.floor(Date.now() / 1000),
      document: {
        file_id: fileId,
        file_unique_id: fileId,
        file_name: name,
        mime_type: mime,
        file_size: buffer.length,
      },
    }
    if (caption !== undefined) message.caption = caption
    if (mediaGroupId !== undefined) message.media_group_id = mediaGroupId
    const update = { update_id: state.nextUpdateId++, message }
    state.updates.push(update)
    wake()
    return update
  }

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const rawBuf = Buffer.concat(chunks)
      const raw = rawBuf.toString('utf8')
      const contentType = String(req.headers['content-type'] || '')
      const isMultipart = contentType.includes('multipart/form-data')
      const json = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      }
      try {
        if (req.url === '/_calls') return json(200, state.calls)
        if (req.url === '/_reset') {
          state.calls = []
          state.updates = []
          return json(200, { ok: true })
        }
        if (req.url === '/_push') {
          const body = JSON.parse(raw || '{}')
          const pushed = pushMessage(body)
          return json(200, pushed)
        }

        const fileMatch = new URL(req.url, 'http://x').pathname.match(/^\/file\/bot[^/]+\/(.+)$/)
        if (fileMatch) {
          const entry = [...filesById.values()].find((f) => f.path === fileMatch[1])
          const buf = entry ? entry.buffer : TINY_PNG
          res.writeHead(200, { 'content-type': entry ? entry.mime : 'image/png', 'content-length': buf.length })
          res.end(buf)
          return
        }

        const m = new URL(req.url, 'http://x').pathname.match(/^\/bot([^/]+)\/([A-Za-z0-9_]+)$/)
        if (!m) return json(404, { ok: false, error_code: 404, description: 'not found' })
        const method = m[2]
        const body = isMultipart
          ? { multipart: true, contentType, length: rawBuf.length, text: raw.slice(0, 4000) }
          : (raw ? JSON.parse(raw) : {})
        state.calls.push({ method, body, at: Date.now() })

        if (method === 'getFile') {
          const stored = filesById.get(body.file_id)
          return json(200, {
            ok: true,
            result: stored
              ? { file_id: body.file_id, file_size: stored.buffer.length, file_path: stored.path }
              : { file_id: body.file_id, file_size: TINY_PNG.length, file_path: 'photos/tiny.png' },
          })
        }
        if (method === 'getMe') {
          return json(200, { ok: true, result: { id: 999, is_bot: true, first_name: 'Mock', username: 'mock_bot' } })
        }
        if (method === 'getUpdates') {
          const offset = Number(body.offset || 0)
          state.updates = state.updates.filter((u) => u.update_id >= offset)
          if (!state.updates.length && Number(body.timeout || 0) > 0) {
            await new Promise((resolve) => {
              let done = false
              const finish = () => { if (!done) { done = true; resolve() } }
              state.waiters.push(finish)
              setTimeout(finish, Math.min(Number(body.timeout) * 1000, 800))
            })
          }
          const out = state.updates.filter((u) => u.update_id >= offset)
          return json(200, { ok: true, result: out })
        }
        if (method === 'sendMessage') {
          const id = state.nextMessageId++
          return json(200, {
            ok: true,
            result: { message_id: id, chat: { id: body.chat_id }, date: Math.floor(Date.now() / 1000), text: body.text },
          })
        }
        if (method === 'editMessageText') {
          return json(200, { ok: true, result: { message_id: body.message_id, text: body.text } })
        }
        if (method === 'deleteMessage' || method === 'setMessageReaction' || method === 'sendChatAction' || method === 'answerCallbackQuery') {
          return json(200, { ok: true, result: true })
        }
        return json(200, { ok: true, result: true })
      } catch (e) {
        json(500, { ok: false, error_code: 500, description: String(e && e.message) })
      }
    })
  })

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address()
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        state,
        pushMessage,
        pushPhoto,
        pushDocument,
        calls: () => state.calls,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}
