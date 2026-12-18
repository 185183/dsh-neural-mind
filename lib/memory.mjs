// memory.mjs — 本地长期记忆半（无 API、无联网），挂在 dsh-neural-mind 仓库里
//
// 记忆存放在本地磁盘（目录由 config.memoryDir 决定）：
//   pages/        写入的「页面」（Markdown + frontmatter），相当于长期知识
//   raw/          自动捕获的会话摘要（JSONL，按月分文件）
//   pulse-brain/  神经元装配 + 突触召回库（shards/YYYY/YYYY-MM.jsonl、reinforce.jsonl、forgotten.jsonl）
//
// 工具：memory_write / memory_search / memory_list / memory_read / memory_sync /
//       memory_delete / memory_merge / memory_status
// 自动：每回合结束把用户/助手对话原文写进脉冲脑；每轮开头自动召回相关记忆并注入系统提示。

import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { PulseBrain } from './pulse-brain.mjs'

const FM = '---'

function safeSlug(text) {
  return String(text || 'note')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'note'
}

function nowIso() {
  return new Date().toISOString()
}

function strHash(text) {
  return createHash('sha1').update(String(text)).digest('hex').slice(0, 10)
}

/**
 * @param {object} ctx DSH 插件上下文
 * @param {object} config 归一化后的插件配置
 * @param {{brain: PulseBrain, getMood?: () => Record<string, number>}} deps
 */
export function applyMemory(ctx, config, deps = {}) {
  const log = (msg) => {
    try { ctx.logger?.info?.(`[neural-mind] ${msg}`) } catch { /* ignore */ }
  }

  const memoryDir = String(config.memoryDir)
  const pagesDir = join(memoryDir, 'pages')
  const rawDir = join(memoryDir, 'raw')
  const autoCapture = config.autoCapture !== false
  const captureMaxChars = Number(config.captureMaxChars ?? 1200)
  const maxResults = Number(config.maxResults ?? 8)
  const injectHints = config.injectHints !== false
  const syncProjectStateOnTurn = config.syncProjectState !== false
  const userLabel = String(config.userLabel || '用户')
  const assistantLabel = String(config.assistantLabel || '助手')
  const ignorePresets = Array.isArray(config.ignorePresets) ? config.ignorePresets.map(String) : []
  const getMood = typeof deps.getMood === 'function' ? deps.getMood : undefined

  mkdirSync(pagesDir, { recursive: true })
  mkdirSync(rawDir, { recursive: true })

  const brain = deps.brain || new PulseBrain(join(memoryDir, 'pulse-brain'))

  function readFileSafe(path, fallback = '') {
    try { return readFileSync(path, 'utf8') } catch { return fallback }
  }

  let rawCounter = null
  let pagesCache = { at: 0, pages: [] }
  let rawCountCache = { at: 0, count: 0 }
  const lastUser = new Map()
  const lastAssistant = new Map()
  let recentHits = []
  let recentHitsAt = 0

  // ---------- 存储读 ----------
  function loadPages() {
    try {
      if (Date.now() - pagesCache.at < 5000) return pagesCache.pages
      const files = readdirSync(pagesDir).filter((f) => f.endsWith('.md'))
      const pages = []
      for (const file of files) {
        const full = join(pagesDir, file)
        const st = statSync(full)
        const raw = readFileSafe(full)
        let title = file.replace(/\.md$/, '')
        let tags = ''
        let created = ''
        let cwd = ''
        let body = raw
        if (raw.startsWith(FM)) {
          const end = raw.indexOf('\n' + FM, FM.length)
          if (end > 0) {
            const head = raw.slice(FM.length, end)
            const closeNl = raw.indexOf('\n', end + 1)
            body = closeNl >= 0 ? raw.slice(closeNl + 1).replace(/^\n/, '') : raw.slice(end + FM.length + 3)
            const t = head.match(/title:\s*(.+)/)
            const g = head.match(/tags:\s*(.+)/)
            const c = head.match(/created:\s*(.+)/)
            const w = head.match(/cwd:\s*(.+)/)
            if (t) title = t[1].trim()
            if (g) tags = g[1].trim()
            if (c) created = c[1].trim()
            if (w) cwd = w[1].trim()
          }
        }
        pages.push({ id: file.replace(/\.md$/, ''), title, tags, created, cwd, updated: st.mtimeMs, path: full, text: body })
      }
      pagesCache = { at: Date.now(), pages }
      return pages
    } catch { return [] }
  }

  function listRawFiles() {
    try {
      return readdirSync(rawDir).filter((f) => f.endsWith('.jsonl')).sort().reverse()
    } catch { return [] }
  }

  function loadRaw(limitFiles = 2) {
    const records = []
    const files = listRawFiles().slice(0, limitFiles)
    for (const f of files) {
      const lines = readFileSafe(join(rawDir, f)).split('\n')
      for (const line of lines) {
        if (!line.trim()) continue
        try { records.push(JSON.parse(line)) } catch { /* skip */ }
      }
    }
    return records
  }

  function rawCount() {
    try {
      if (Date.now() - rawCountCache.at < 30000) return rawCountCache.count
      let count = 0
      for (const f of listRawFiles()) {
        for (const line of readFileSafe(join(rawDir, f)).split('\n')) {
          if (line.trim() && !line.includes('"kind":"page"')) count++
        }
      }
      rawCountCache = { at: Date.now(), count }
      return count
    } catch { return 0 }
  }

  // ---------- 写入 ----------
  function appendRaw(record) {
    try {
      if (!rawCounter) rawCounter = new Date().toISOString().slice(0, 7) + '.jsonl'
      appendFileSync(join(rawDir, rawCounter), JSON.stringify(record) + '\n')
      rawCountCache = { at: 0, count: 0 }
    } catch (e) { log('appendRaw failed: ' + (e?.message || e)) }
  }

  function writePage({ title, text, tags, kind = 'note', cwd }) {
    const id = safeSlug(title) + '-' + strHash(title + (text || '') + Date.now())
    const stamp = nowIso()
    const body = [
      FM,
      'title: ' + String(title || 'note').replace(/\n/g, ' '),
      'tags: ' + (Array.isArray(tags) ? tags.join(', ') : String(tags || '')),
      'created: ' + stamp,
      'kind: ' + kind,
      'cwd: ' + String(cwd || ''),
      FM,
      '',
      String(text || ''),
      '',
    ].join('\n')
    writeFileSync(join(pagesDir, id + '.md'), body, 'utf8')
    pagesCache = { at: 0, pages: [] }
    appendRaw({ kind: 'page', id, title: String(title || ''), text: String(text || '').slice(0, captureMaxChars), tags: Array.isArray(tags) ? tags : [], ts: stamp, cwd: String(cwd || '') })
    return { id, title, path: join(pagesDir, id + '.md') }
  }

  /** 把一页写进脉冲脑（页面的长期身份 id 为 page-<pageId>，分块时派生 page-<pageId>-bN）。 */
  function rememberPageInBrain(pageId, title, text, importance = 0.85) {
    try {
      brain.remember({ id: 'page-' + pageId, text: `${title}\n${text}`, kind: 'page', source: { type: 'page', id: pageId }, importance })
    } catch { /* 记忆失败不影响页面写入 */ }
  }

  /** 从脉冲脑遗忘一页的全部块（删除/合并原页面时调用）。 */
  function forgetPageFromBrain(pageId) {
    try {
      const ids = new Set(brain.idsBySource('page', pageId))
      ids.add('page-' + pageId)
      for (const id of brain.ids()) {
        if (id === 'page-' + pageId || id.startsWith('page-' + pageId + '-b')) ids.add(id)
      }
      let n = 0
      for (const id of ids) if (brain.forget(id)) n += 1
      return n
    } catch { return 0 }
  }

  // ---------- 项目状态实时同步（覆盖同一页面） ----------
  function projectStatePageId(cwd) {
    return 'project-state-' + createHash('sha1').update(String(cwd)).digest('hex').slice(0, 10)
  }

  function syncProjectState(cwd, reason) {
    try {
      if (!cwd) return null
      const progressPath = join(cwd, 'PROGRESS.md')
      const statePath = join(cwd, 'state.json')
      const todoPath = join(cwd, 'TODO.md')
      if (!existsSync(progressPath) && !existsSync(statePath)) return null
      const id = projectStatePageId(cwd)
      let progressTail = ''
      if (existsSync(progressPath)) {
        const tailLines = readFileSync(progressPath, 'utf8').replace(/^\uFEFF/, '').split('\n').filter((l) => l.trim())
        progressTail = tailLines.slice(-12).join('\n')
      }
      let state = {}
      try { if (existsSync(statePath)) state = JSON.parse(readFileSync(statePath, 'utf8')) } catch { /* ignore */ }
      let openTodos = 0
      if (existsSync(todoPath)) openTodos = readFileSync(todoPath, 'utf8').split('\n').filter((l) => /^- \[ \]/.test(l.trim())).length
      const stamp = nowIso()
      const title = '项目状态：' + String(cwd).split(/[\\/]/).filter(Boolean).pop()
      const body = [
        FM,
        'title: ' + title,
        'tags: auto, project-state',
        'created: ' + stamp,
        'updated: ' + stamp,
        'kind: project-state',
        'cwd: ' + cwd,
        'reason: ' + String(reason || ''),
        FM,
        '',
        '# ' + title,
        '',
        '- 更新时间：' + stamp,
        '- 当前目标：' + String(state.current_goal || ''),
        '- 下一步：' + String(state.next_step || ''),
        '- 未完成 TODO：' + openTodos + ' 项',
        '',
        '## PROGRESS 最近记录',
        '',
        progressTail || '（无）',
        '',
      ].join('\n')
      writeFileSync(join(pagesDir, id + '.md'), body, 'utf8')
      pagesCache = { at: 0, pages: [] }
      log('project state synced: ' + id)
      return { id, title, updated: stamp }
    } catch (e) { log('syncProjectState failed: ' + (e?.message || e)); return null }
  }

  // ---------- 搜索（页面 + raw 的兜底检索） ----------
  function tokenize(query) {
    const q = String(query || '').toLowerCase()
    const words = q.split(/[\s,，。;；:：!！?？()（）\[\]【】"'“”]+/).filter((w) => w.length >= 1)
    const out = new Set()
    for (const w of words) {
      if (w.length <= 2) out.add(w)
      else {
        out.add(w)
        for (let i = 0; i + 2 <= w.length; i++) out.add(w.slice(i, i + 2))
      }
    }
    return [...out].slice(0, 24)
  }

  function snippet(text, terms, maxLen = 160) {
    const lower = String(text || '').toLowerCase()
    let idx = -1
    for (const t of terms) {
      const i = lower.indexOf(t)
      if (i >= 0 && (idx < 0 || i < idx)) idx = i
    }
    if (idx < 0) return String(text || '').slice(0, maxLen)
    const start = Math.max(0, idx - 60)
    return (start > 0 ? '…' : '') + String(text || '').slice(start, start + maxLen) + '…'
  }

  function scoreRecord(record, terms, cwd) {
    const title = String(record.title || '').toLowerCase()
    const text = String(record.text || '').toLowerCase()
    let score = 0
    let hits = 0
    for (const t of terms) {
      if (title.includes(t)) { score += 3; hits++ }
      if (text.includes(t)) { score += 1; hits++ }
    }
    if (hits === 0) return 0
    if (cwd && record.cwd && String(record.cwd).toLowerCase() === String(cwd).toLowerCase()) score += 2
    return score
  }

  function search(query, limit = maxResults, cwd = '') {
    const terms = tokenize(query)
    if (!terms.length) return []
    const results = []
    for (const page of loadPages()) {
      const score = scoreRecord({ title: page.title, text: page.text, cwd: page.cwd || '' }, terms, cwd)
      if (score > 0) results.push({ id: page.id, kind: 'page', title: page.title, score, ts: page.updated, snippet: snippet(page.text, terms) })
    }
    for (const rec of loadRaw(2)) {
      if (rec.kind === 'page') continue
      const score = scoreRecord(rec, terms, cwd)
      if (score > 0) results.push({ id: 'raw:' + (rec.id || strHash(JSON.stringify(rec).slice(0, 200))), kind: 'memory', title: rec.title || String(rec.user || '').slice(0, 60) || '会话记录', score, ts: rec.ts, snippet: snippet((rec.user || '') + ' → ' + (rec.assistant || ''), terms) })
    }
    results.sort((a, b) => b.score - a.score || String(b.ts || '').localeCompare(String(a.ts || '')))
    return results.slice(0, limit)
  }

  // ---------- 会话事件：自动捕获 + 自动召回 ----------
  function messageText(message) {
    try {
      const blocks = Array.isArray(message?.content) ? message.content : []
      // 只取正式文本块：过滤 thinking / reasoning / tool_call 等块，
      // 也过滤系统注入的 <system-reminder> 上下文块，避免把它们当成对话记忆。
      return blocks
        .filter((b) => b && typeof b.text === 'string'
          && (b.type === undefined || b.type === 'text')
          && !b.text.includes('<system-reminder>'))
        .map((b) => b.text)
        .join('\n')
        .trim()
    } catch { return '' }
  }

  function isIgnoredSession(session) {
    if (!ignorePresets.length) return false
    const preset = String(session?.header?.agentPreset ?? '')
    return ignorePresets.some((p) => preset.startsWith(p))
  }

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return
    const sid = String(session.id)
    if (event.type === 'user/message') {
      const text = messageText(event.data?.message ?? event.data)
      if (!text) return
      lastUser.set(sid, text.slice(0, captureMaxChars))
      try {
        const cwd = String(session.header?.cwd || '')
        const hits = search(text.slice(0, 300), 3, cwd)
        if (hits.length) {
          recentHits = hits
          recentHitsAt = Date.now()
          log(`auto-recalled ${hits.length} memories for ${sid}`)
        }
      } catch { /* ignore */ }
      return
    }
    if (event.type === 'assistant/message') {
      const text = messageText(event.data?.message)
      if (text) lastAssistant.set(sid, text.slice(0, captureMaxChars))
      return
    }
    if (event.type === 'turn/end') {
      if (!autoCapture) return
      const user = lastUser.get(sid) || ''
      const assistant = lastAssistant.get(sid) || ''
      if (!user && !assistant) return
      if (!isIgnoredSession(session)) {
        try {
          const line = [
            user ? `${userLabel}：${user.slice(0, 600)}` : '',
            assistant ? `${assistantLabel}：${assistant.slice(0, 600)}` : '',
          ].filter(Boolean).join('\n')
          if (line.trim()) {
            brain.remember({
              text: line,
              kind: 'dialog',
              source: { type: 'dialog', channel: 'dsh', sessionId: sid },
              importance: 0.45,
            })
          }
        } catch { /* 记忆失败不影响会话 */ }
      }
      // raw 摘要只在正常完成的回合记录，避免压缩/中断的回合重复入库。
      if (event.data?.reason?.kind !== 'completed') { lastAssistant.delete(sid); return }
      if ((user + assistant).trim().length < 40) { lastAssistant.delete(sid); return }
      if (!isIgnoredSession(session)) {
        appendRaw({
          kind: 'turn',
          ts: nowIso(),
          sessionId: sid,
          cwd: String(session.header?.cwd || ''),
          user: user.slice(0, captureMaxChars),
          assistant: assistant.slice(0, captureMaxChars),
        })
        if (syncProjectStateOnTurn) {
          try { syncProjectState(String(session.header?.cwd || ''), 'turn-end') } catch { /* ignore */ }
        }
      }
      lastAssistant.delete(sid)
      return
    }
  })

  // ---------- 工具 ----------
  function currentSession(exec) {
    const sid = exec?.agent?.id
    return sid ? ctx.sessions.get(sid) : undefined
  }

  function cwdOf(session) {
    try {
      if (session?.header?.cwd) return session.header.cwd
      return ctx.workingDirectory?.get?.(session)
    } catch { return undefined }
  }

  ctx.tools.register({
    name: 'memory_search',
    description: '搜索本地长期记忆（无联网）：返回相关页面 / 会话记录（标题、得分、摘要），以及脉冲脑的神经元联想召回结果。需要历史决策、项目约定、之前做过什么时调用。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词（可用空格分隔多个词）' },
        limit: { type: 'number', description: '最多返回条数，默认 8' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    async execute(args, exec) {
      const session = currentSession(exec)
      const cwd = session ? cwdOf(session) : undefined
      const limit = Number(args.limit || maxResults)
      const hits = search(args.query, limit, cwd || '')
      // 脉冲召回（装配重叠 + 突触联想 + 字面锚点 + IDF 加权）；若情绪半启用，则带上当前心情做同心情偏置。
      let pulse = []
      try {
        let mood
        try { mood = getMood ? getMood() : undefined } catch { mood = undefined }
        pulse = brain.recall(args.query, { k: Math.min(limit, 5), mood })
      } catch { /* ignore */ }
      return { query: args.query, count: hits.length, memoryDir, results: hits, pulse }
    },
  })

  ctx.tools.register({
    name: 'memory_write',
    description: '把重要结论/决策/项目约定写入本地长期记忆（Markdown 页面，存本地磁盘，不联网），同时写进脉冲脑。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '页面标题（短）' },
        text: { type: 'string', description: '要记住的内容（可多行）' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选标签' },
      },
      required: ['title', 'text'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    async execute(args, exec) {
      const session = currentSession(exec)
      const cwd = session ? cwdOf(session) : undefined
      const r = writePage({ title: args.title, text: args.text, tags: args.tags || [], kind: 'note', cwd })
      rememberPageInBrain(r.id, args.title, args.text)
      return { ok: true, id: r.id, title: r.title, path: r.path, memoryDir }
    },
  })

  ctx.tools.register({
    name: 'memory_list',
    description: '列出本地记忆库的页面（标题、标签、时间）。',
    parameters: {
      type: 'object',
      properties: { limit: { type: 'number', description: '最多返回条数，默认 50' } },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    async execute(args) {
      const limit = Number(args?.limit || 50)
      const pages = loadPages().sort((a, b) => b.updated - a.updated).slice(0, limit)
      return { memoryDir, pages: pages.map((p) => ({ id: p.id, title: p.title, tags: p.tags, updated: new Date(p.updated).toISOString() })) }
    },
  })

  ctx.tools.register({
    name: 'memory_read',
    description: '按 id 读取一条本地记忆页面全文。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '页面 id（来自 memory_list / memory_search）' } },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    async execute(args) {
      const pages = loadPages()
      const page = pages.find((p) => p.id === String(args.id))
      if (!page) return { ok: false, error: '找不到该页面', id: args.id }
      return { ok: true, id: page.id, title: page.title, tags: page.tags, text: page.text, path: page.path }
    },
  })

  ctx.tools.register({
    name: 'memory_sync',
    description: '把当前项目的 PROGRESS.md / state.json / TODO.md 同步进记忆库（覆盖「项目状态」页面，保证搜索到的是最新进度）。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    async execute(_args, exec) {
      const session = currentSession(exec)
      const cwd = session ? cwdOf(session) : undefined
      if (!cwd) return { ok: false, error: '当前会话没有工作目录' }
      const r = syncProjectState(cwd, 'manual')
      if (!r) return { ok: false, error: '当前目录没有 PROGRESS.md / state.json，无需同步' }
      return { ok: true, ...r, memoryDir }
    },
  })

  ctx.tools.register({
    name: 'memory_delete',
    description: '按 id 删除一条本地记忆页面（不可恢复），并把它从脉冲脑中遗忘（写遗忘墓碑，不再参与召回）。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '页面 id（来自 memory_list / memory_search）' } },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    async execute(args) {
      const id = String(args.id || '').replace(/[\\/]/g, '')
      const path = join(pagesDir, id + '.md')
      if (!existsSync(path)) return { ok: false, error: '找不到该页面', id }
      unlinkSync(path)
      pagesCache = { at: 0, pages: [] }
      rawCountCache = { at: 0, count: 0 }
      const forgotten = forgetPageFromBrain(id)
      return { ok: true, deleted: id, forgottenInBrain: forgotten, memoryDir }
    },
  })

  ctx.tools.register({
    name: 'memory_merge',
    description: '把多个记忆页面合并成一个新页面（可保留或删除原页面；删除原页面时同时从脉冲脑遗忘它们）。',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: '要合并的页面 id 列表' },
        title: { type: 'string', description: '合并后的页面标题' },
        text: { type: 'string', description: '可选：自定义合并正文（不传则自动拼接）' },
        delete_originals: { type: 'boolean', description: '是否删除原页面，默认 false' },
      },
      required: ['ids', 'title'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    async execute(args, exec) {
      const ids = Array.isArray(args.ids) ? args.ids.map(String) : []
      if (!ids.length) return { ok: false, error: 'ids 不能为空' }
      const pages = loadPages()
      const picked = ids.map((id) => pages.find((p) => p.id === id)).filter(Boolean)
      if (!picked.length) return { ok: false, error: '没有找到可合并的页面', ids }
      const merged = args.text
        ? String(args.text)
        : picked.map((p) => '## ' + p.title + '\n\n' + p.text.trim()).join('\n\n---\n\n')
      const session = currentSession(exec)
      const cwd = session ? cwdOf(session) : undefined
      const r = writePage({ title: args.title, text: merged, tags: ['merged'], kind: 'merged', cwd })
      rememberPageInBrain(r.id, args.title, merged)
      const deleted = []
      if (args.delete_originals === true) {
        for (const p of picked) {
          try { unlinkSync(p.path); deleted.push(p.id); forgetPageFromBrain(p.id) } catch { /* ignore */ }
        }
        pagesCache = { at: 0, pages: [] }
      }
      return { ok: true, merged: r, sources: picked.map((p) => p.id), deleted, memoryDir }
    },
  })

  // 启动时把已有页面迁移进脉冲脑（只迁一次；脑里已有记忆则跳过）。
  function migratePagesIntoBrain() {
    try {
      if (brain.stats().memories > 0) return
      let n = 0
      for (const p of loadPages()) {
        const text = `${p.title}\n${String(p.text || '').slice(0, 900)}`.trim()
        if (text.length < 20) continue
        brain.remember({ text, kind: 'page', source: { type: 'page', id: p.id }, importance: 0.8 })
        n += 1
      }
      if (n) log(`pulse-brain migrated ${n} pages`)
    } catch (error) { log(`pulse-brain migrate failed: ${error?.message ?? error}`) }
  }
  migratePagesIntoBrain()

  ctx.tools.register({
    name: 'memory_status',
    description: '查看本地记忆库状态：目录、页面数、原始记录数、最近召回命中、脉冲脑统计（记忆条数/神经元/突触/强化/情绪记忆/累计放电/已遗忘）。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    async execute() {
      try { brain.syncIfChanged() } catch { /* ignore */ }
      return {
        ok: true,
        memoryDir,
        pagesDir,
        rawDir,
        pageCount: loadPages().length,
        rawCount: rawCount(),
        autoCapture,
        captureMaxChars,
        maxResults,
        recentHits: recentHits.map((h) => ({ title: h.title, score: h.score })),
        pulse: brain.stats(),
      }
    },
  })

  // ---------- 系统提示注入 ----------
  if (injectHints) {
    ctx.systemPrompt.context({
      name: 'local-memory/hints',
      order: 890,
      required: false,
      text: () => {
        let pagesCount = 0
        let raws = 0
        try { pagesCount = loadPages().length; raws = rawCount() } catch { /* ignore */ }
        const lines = [
          '## 长期记忆（neural-mind，本地离线）',
          `位置：${memoryDir}；页面 ${pagesCount} 个，会话记录 ${raws} 条。`,
          '需要历史决策/项目约定/之前做过什么时，先用 memory_search(关键词) 检索；重要结论用 memory_write 存成页面。',
        ]
        if (recentHits.length && Date.now() - recentHitsAt < 10 * 60 * 1000) {
          lines.push('本轮自动召回：')
          for (const hit of recentHits.slice(0, 3)) lines.push(`- [${hit.kind}] ${hit.title}（score ${hit.score}）：${hit.snippet}`)
        }
        return '\n\n' + lines.join('\n')
      },
    })
  }

  log(`loaded memory memoryDir=${memoryDir} autoCapture=${autoCapture} pulse=${JSON.stringify(brain.stats())}`)
  return { dispose() { /* 目前没有定时器需要清理 */ }, brain }
}
