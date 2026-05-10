import 'dotenv/config'
import express from 'express'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { CHAPTER_1, buildPrompt } from './story-data.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const STATE_FILE = path.join(__dirname, 'state.json')
const INJECT_SECRET = process.env.INJECT_SECRET || 'dev-secret'

const app = express()
app.use(express.json({ limit: '2mb' }))
app.use(express.static(path.join(__dirname, 'public')))

// ─── State ────────────────────────────────────────────────────────────────────

function defaultState() {
  return {
    currentChapter: 1,
    chapters: {
      1: {
        num: 1,
        title: CHAPTER_1.title,
        content: CHAPTER_1.content,
        options: structuredClone(CHAPTER_1.options),
        status: 'open',   // open | closed | generating | error
        winner: null,
        winnerStyle: null,
      }
    },
    // sessionId -> { chapterNum: { option, amount } }
    sessions: {}
  }
}

function loadState() {
  if (existsSync(STATE_FILE)) {
    try {
      const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
      // Restore chapter 1 content (not persisted to keep file small)
      if (raw.chapters[1]) raw.chapters[1].content = CHAPTER_1.content
      return raw
    } catch { /* fall through */ }
  }
  return defaultState()
}

function saveState(s) {
  // Don't save full chapter content — re-hydrate on load
  const toSave = JSON.parse(JSON.stringify(s))
  for (const ch of Object.values(toSave.chapters)) {
    if (ch.num === 1) delete ch.content  // static, re-added on load
  }
  writeFileSync(STATE_FILE, JSON.stringify(toSave, null, 2))
}

let state = loadState()

// ─── Helpers ──────────────────────────────────────────────────────────────────

function calcOdds(options) {
  const total = Object.values(options).reduce((s, o) => s + o.credits, 0)
  const result = {}
  for (const [k, o] of Object.entries(options)) {
    result[k] = total === 0 ? 33.3 : Math.round((o.credits / total) * 1000) / 10
  }
  return result
}

function parseGenerated(text, nextNum) {
  const optBlock = text.match(/---OPTIONS---\n([\s\S]*?)\n---END---/)
  const content = text.replace(/---OPTIONS---[\s\S]*?---END---/, '').trim()

  let title = `第${nextNum}章`
  const opts = {
    A: { text: '继续探索', credits: 0, count: 0 },
    B: { text: '谨慎行动', credits: 0, count: 0 },
    C: { text: '静待时机', credits: 0, count: 0 },
  }

  if (optBlock) {
    const block = optBlock[1]
    const t = block.match(/TITLE:\s*(.+)/)
    const a = block.match(/A:\s*(.+)/)
    const b = block.match(/B:\s*(.+)/)
    const c = block.match(/C:\s*(.+)/)
    if (t) title = `第${nextNum}章·${t[1].trim()}`
    if (a) opts.A.text = a[1].trim()
    if (b) opts.B.text = b[1].trim()
    if (c) opts.C.text = c[1].trim()
  }

  return { title, content, options: opts }
}

async function generateChapter(prevChapterNum, winner, nextNum) {
  const prevCh = state.chapters[prevChapterNum]
  const prompt = buildPrompt(prevCh, winner, nextNum)

  try {
    const msg = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 5000,
      messages: [{ role: 'user', content: prompt }]
    })

    const text = msg.content[0].text
    const parsed = parseGenerated(text, nextNum)

    state.chapters[nextNum] = {
      num: nextNum,
      title: parsed.title,
      content: parsed.content,
      options: parsed.options,
      status: 'open',
      winner: null,
      winnerStyle: null,
      sourceStyle: winner,  // which option of prev chapter won
    }
    saveState(state)
    console.log(`✓ Chapter ${nextNum} generated (${text.length} chars)`)
  } catch (err) {
    console.error('Generation error:', err.message)
    state.chapters[nextNum].status = 'error'
    state.chapters[nextNum].errorMsg = err.message
    saveState(state)
  }
}

// ─── Routes ───────────────────────────────────────────────────────────────────

// Public game state (no content, just metadata + options)
app.get('/api/state', (req, res) => {
  const ch = state.chapters[state.currentChapter]
  res.json({
    currentChapter: state.currentChapter,
    title: ch.title,
    status: ch.status,
    errorMsg: ch.errorMsg || null,
    options: ch.options,
    odds: calcOdds(ch.options),
    totalVoters: Object.values(ch.options).reduce((s, o) => s + o.count, 0),
    totalCredits: Object.values(ch.options).reduce((s, o) => s + o.credits, 0),
    winner: ch.winner,
    winnerStyle: ch.winnerStyle,
  })
})

// Chapter content (text)
app.get('/api/chapter/:num', (req, res) => {
  const num = parseInt(req.params.num)
  const ch = state.chapters[num]
  if (!ch) return res.status(404).json({ error: 'Not found' })
  res.json({ num: ch.num, title: ch.title, content: ch.content, status: ch.status })
})

// Submit vote
app.post('/api/vote', (req, res) => {
  const { sessionId, option, amount } = req.body
  if (!sessionId || !['A','B','C'].includes(option) || !amount)
    return res.status(400).json({ error: 'Invalid request' })

  const ch = state.chapters[state.currentChapter]
  if (!ch || ch.status !== 'open')
    return res.status(400).json({ error: '投票已关闭' })

  if (state.sessions[sessionId]?.[state.currentChapter])
    return res.status(400).json({ error: '本章已投过票' })

  const amt = Math.max(10, Math.min(500, parseInt(amount) || 100))
  ch.options[option].credits += amt
  ch.options[option].count += 1

  if (!state.sessions[sessionId]) state.sessions[sessionId] = {}
  state.sessions[sessionId][state.currentChapter] = { option, amount: amt }

  saveState(state)
  res.json({
    success: true,
    options: ch.options,
    odds: calcOdds(ch.options),
    totalVoters: Object.values(ch.options).reduce((s, o) => s + o.count, 0),
  })
})

// Check if session already voted this chapter
app.get('/api/my-vote', (req, res) => {
  const { sessionId } = req.query
  const ch = state.currentChapter
  const vote = state.sessions[sessionId]?.[ch] || null
  res.json({ vote })
})

// Close voting + trigger generation (dev/admin)
app.post('/api/close', async (req, res) => {
  const ch = state.chapters[state.currentChapter]
  if (!ch || ch.status !== 'open')
    return res.status(400).json({ error: '无法关闭' })

  // Winner = most credits; tie or zero → A
  let winner = 'A', max = -1
  for (const [k, o] of Object.entries(ch.options)) {
    if (o.credits > max) { max = o.credits; winner = k }
  }

  ch.status = 'closed'
  ch.winner = winner
  ch.winnerStyle = winner

  const nextNum = state.currentChapter + 1
  state.chapters[nextNum] = {
    num: nextNum,
    title: '生成中…',
    content: null,
    options: { A: { text:'…', credits:0, count:0 }, B: { text:'…', credits:0, count:0 }, C: { text:'…', credits:0, count:0 } },
    status: 'generating',
    winner: null,
    winnerStyle: null,
  }
  state.currentChapter = nextNum
  saveState(state)

  res.json({ success: true, winner, nextChapter: nextNum })
})

// Inject generated chapter content (used by Claude Code — no API key needed)
app.post('/api/inject', (req, res) => {
  const { num, text, secret } = req.body
  if (secret !== INJECT_SECRET) return res.status(403).json({ error: 'Forbidden' })
  if (!num || !text) return res.status(400).json({ error: 'Missing num or text' })

  const ch = state.chapters[num]
  if (!ch) return res.status(404).json({ error: 'Chapter not found' })
  if (ch.status !== 'generating') return res.status(400).json({ error: 'Chapter not in generating state' })

  const parsed = parseGenerated(text, num)
  ch.title = parsed.title
  ch.content = parsed.content
  ch.options = parsed.options
  ch.status = 'open'
  saveState(state)

  console.log(`✓ Chapter ${num} injected (${text.length} chars)`)
  res.json({ success: true, title: ch.title })
})

// Reset everything (dev only)
app.post('/api/reset', (req, res) => {
  state = defaultState()
  saveState(state)
  res.json({ success: true })
})

// ─── Start ────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000
app.listen(PORT, () => {
  console.log(`\n🎮  无限局 story server`)
  console.log(`    http://localhost:${PORT}\n`)
  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn('⚠  ANTHROPIC_API_KEY not set — chapter generation will fail')
  }
})
