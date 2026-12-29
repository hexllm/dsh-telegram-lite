/**
 * Minimal OpenAI Chat Completions mock (streaming SSE + non-streaming).
 *
 * Behaviour:
 *  - last user text containing RUNTOOL and the request has tools → returns one
 *    tool_call (so the harness runs a real tool and the bridge can show progress)
 *  - otherwise prints "MOCK_FINAL: <last user text>"
 *  - after a tool result arrives, prints "MOCK_TOOL_DONE"
 */
import http from 'node:http'

function textOf(m) {
  if (!m) return ''
  if (typeof m.content === 'string') return m.content
  if (Array.isArray(m.content)) {
    return m.content.map((b) => (b && b.type === 'text' ? b.text : '')).join('\n')
  }
  return ''
}

function lastUserText(messages) {
  // The harness appends its own context user messages after the human input
  // (and sometimes before it): `Time sampled…`, `<system-reminder>…` etc.
  // Take the last contiguous run of user messages and pick the first human one.
  let last = -1
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].role === 'user') { last = i; break }
  }
  if (last === -1) return ''
  let start = last
  while (start > 0 && messages[start - 1] && messages[start - 1].role === 'user') start--
  const block = messages.slice(start, last + 1)
  const isContext = (t) => !t || t.startsWith('<system-reminder>') || /^Time sampled while preparing turn/.test(t)
  const human = block.find((m) => !isContext(textOf(m).trim()))
  return textOf(human || block[0]).trim()
}

function pickTool(tools) {
  const list = (tools || []).map((t) => t && t.function && t.function.name).filter(Boolean)
  if (!list.length) return null
  return list.find((n) => /bash|shell|exec|command/i.test(n)) || list[0]
}

function sse(res, chunks) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

function chunk(model, delta, finish = null) {
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  }
}

export function startLlmMock({ port = 0, logFile = null } = {}) {
  const requests = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(raw || '{}') } catch {}
      requests.push({ url: req.url, body })
      const model = body.model || 'mock-model'
      const messages = body.messages || []
      // 只有最近一条 assistant 之后的 tool 结果才算（否则后续回合会一直回 MOCK_TOOL_DONE）
      let lastAssistant = -1
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i] && messages[i].role === 'assistant') { lastAssistant = i; break }
      }
      const hasToolResult = messages.slice(lastAssistant + 1).some((m) => m && m.role === 'tool')
      const userText = lastUserText(messages)
      const toolName = pickTool(body.tools)

      let text = `MOCK_FINAL: ${userText.trim().slice(0, 80)}`
      let toolCall = null
      let toolArgs = '{}'
      if (hasToolResult) {
        const present = messages.some((m) => m && m.role === 'assistant' && Array.isArray(m.tool_calls)
          && m.tool_calls.some((c) => c && c.function && c.function.name === 'present'))
        text = present ? 'MOCK_PRESENT_DONE' : 'MOCK_TOOL_DONE'
      } else if (/RUNPRESENT/i.test(userText)) {
        const names = (body.tools || []).map((t) => t && t.function && t.function.name).filter(Boolean)
        if (names.includes('present')) {
          text = ''
          toolCall = 'present'
          toolArgs = JSON.stringify({ files: [{ path: 'report.md', description: '测试报告' }] })
        }
      } else if (/RUNTOOL/i.test(userText) && toolName) {
        text = ''
        toolCall = toolName
      }

      if (!body.stream) {
        const message = toolCall
          ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_mock_1', type: 'function', function: { name: toolCall, arguments: toolArgs } }] }
          : { role: 'assistant', content: text }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message, finish_reason: toolCall ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }))
        return
      }

      const usageChunk = {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [],
        usage: { prompt_tokens: 1200, completion_tokens: 60, total_tokens: 1260, prompt_tokens_details: { cached_tokens: 200 } },
      }

      if (toolCall) {
        sse(res, [
          chunk(model, { role: 'assistant', reasoning_content: 'mock reasoning before tool' }),
          chunk(model, { tool_calls: [{ index: 0, id: 'call_mock_1', type: 'function', function: { name: toolCall, arguments: toolArgs } }] }),
          chunk(model, {}, 'tool_calls'),
          usageChunk,
        ])
        return
      }

      // stream reasoning + text in pieces, then usage
      const mid = Math.ceil(text.length / 2)
      sse(res, [
        chunk(model, { role: 'assistant', reasoning_content: 'mock reasoning: ' }),
        chunk(model, { reasoning_content: `thinking about ${userText.slice(0, 20)}` }),
        chunk(model, { content: text.slice(0, mid) }),
        chunk(model, { content: text.slice(mid) }),
        chunk(model, {}, 'stop'),
        usageChunk,
      ])
    })
  })

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address()
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        requests,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}
