import test from 'node:test'
import assert from 'node:assert/strict'
import {
  escapeHtml,
  renderInline,
  renderMarkdown,
  splitMessage,
  classifyTurn,
  mergeRecentTools,
  thinkingText,
  footerText,
  fmtCount,
  clipTail,
  toolHint,
} from '../index.js'

test('escapeHtml escapes the three Telegram HTML entities', () => {
  assert.equal(escapeHtml('a & b < c > d'), 'a &amp; b &lt; c &gt; d')
})

test('renderInline: bold, italic, code, strike, links', () => {
  assert.equal(renderInline('**bold**'), '<b>bold</b>')
  assert.equal(renderInline('*italic*'), '<i>italic</i>')
  assert.equal(renderInline('~~gone~~'), '<s>gone</s>')
  assert.equal(renderInline('use `a<b` now'), 'use <code>a&lt;b</code> now')
  assert.equal(
    renderInline('see [docs](https://example.com/a?b=1&c=2)'),
    'see <a href="https://example.com/a?b=1&amp;c=2">docs</a>',
  )
  // no cross-talk between markers
  assert.equal(renderInline('`**not bold**`'), '<code>**not bold**</code>')
  assert.equal(renderInline('a < b & c'), 'a &lt; b &amp; c')
})

test('renderMarkdown: fenced code, heading, quote, list, table', () => {
  const md = [
    '## 标题',
    '',
    '```js',
    'const a = 1 < 2',
    '```',
    '',
    '> 引用 **粗**',
    '',
    '- one',
    '- two',
    '',
    '| a | b |',
    '| --- | --- |',
    '| 1 | 2 |',
  ].join('\n')
  const html = renderMarkdown(md)
  assert.match(html, /<b>标题<\/b>/)
  assert.match(html, /<pre><code class="language-js">const a = 1 &lt; 2<\/code><\/pre>/)
  assert.match(html, /<blockquote>引用 <b>粗<\/b><\/blockquote>/)
  assert.match(html, /• one\n• two/)
  assert.match(html, /<pre>\| a \| b \|\n\| --- \| --- \|\n\| 1 \| 2 \|<\/pre>/)
})

test('renderMarkdown leaves plain text intact and escapes html', () => {
  assert.equal(renderMarkdown('hello <script> & co'), 'hello &lt;script&gt; &amp; co')
})

test('splitMessage keeps short text whole and splits long text on newlines', () => {
  assert.deepEqual(splitMessage('short'), ['short'])
  const line = 'x'.repeat(99)
  const text = Array.from({ length: 100 }, () => line).join('\n') // ~10k chars
  const chunks = splitMessage(text, 3800)
  assert.ok(chunks.length >= 3)
  for (const c of chunks) assert.ok(c.length <= 3800)
  assert.equal(chunks.join('\n'), text)
})

test('classifyTurn tiers', () => {
  assert.equal(classifyTurn(0, 5000), 'S')
  assert.equal(classifyTurn(3, 5000), 'M')
  assert.equal(classifyTurn(16, 5000), 'L')
  assert.equal(classifyTurn(1, 6 * 60_000), 'L')
})

test('mergeRecentTools folds repeated tools and keeps last N runs', () => {
  const lines = mergeRecentTools([
    { name: 'read', hint: 'a.js' },
    { name: 'read', hint: 'b.js' },
    { name: 'bash', hint: 'ls' },
    { name: 'grep', hint: 'foo' },
    { name: 'bash', hint: 'pwd' },
  ], 3)
  assert.deepEqual(lines, ['bash ls', 'grep foo', 'bash pwd'])
})

test('thinkingText: 进行中/结束后两种表头 + 思考正文 + 工具行', () => {
  const live = thinkingText({ active: true, reasoning: '先看看目录', toolCount: 2, recentTools: [{ name: 'bash', hint: 'ls' }] })
  assert.match(live, /^🧠 思考中 · 工具 2 次/)
  assert.match(live, /先看看目录/)
  assert.match(live, /· bash ls/)
  const done = thinkingText({ active: false, reasoning: '想好了', toolCount: 1, recentTools: [], durationMs: 65000 })
  assert.match(done, /^🧠 思考过程 · 工具 1 次 · 1 分 5 秒/)
  assert.ok(done.includes('想好了'))
})

test('clipTail keeps the tail and marks truncation', () => {
  assert.equal(clipTail('abc', 10), 'abc')
  assert.equal(clipTail('0123456789', 5), '…6789')
  assert.equal(clipTail('0123456789', 5).length, 5)
})

test('fmtCount / footerText 页脚格式', () => {
  assert.equal(fmtCount(999), '999')
  assert.equal(fmtCount(1200), '1.2k')
  assert.equal(fmtCount(18830), '18.8k')
  assert.equal(fmtCount(131072), '131k')
  assert.equal(fmtCount(1000000), '1M')
  assert.equal(
    footerText({
      model: 'deepseek-v4.1-flash', effort: 'max', tps: 150,
      contextTokens: 15900, contextWindow: 1000000,
      usage: {
        inputTokens: 16213, cacheReadTokens: 15087, cacheWriteTokens: 0, outputTokens: 500,
        cacheReported: true, promptTokens: 31300, totalTokens: 31800,
      },
    }),
    'deepseek-v4.1-flash max 31.8k（48.2%）1.6% 150/s',
  )
  assert.equal(
    footerText({ contextTokens: 512, contextWindow: 131072, tps: 42.36 }),
    '0.4% 42.4/s',
  )
  assert.equal(
    footerText({ contextTokens: 512, tps: 42.36 }),
    '512 42.4/s',
  )
  assert.equal(
    footerText({ model: 'm', usage: { inputTokens: 900, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, cacheReported: false, promptTokens: 900, totalTokens: 1000 } }),
    'm 1.0k',
  )
  assert.equal(footerText({ model: 'm' }), 'm')
  assert.equal(footerText({}), '')
})

test('toolHint extracts a short hint from argument JSON', () => {
  assert.equal(toolHint('{"command":"ls -la /tmp"}'), 'ls -la /tmp')
  assert.equal(toolHint('{"file_path":"/root/a.js"}'), '/root/a.js')
  assert.equal(toolHint('not json'), '')
  assert.equal(toolHint('{"command":"' + 'x'.repeat(100) + '"}').length, 56)
})
