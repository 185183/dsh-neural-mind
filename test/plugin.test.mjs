import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { homedir } from 'node:os'
import { join } from 'node:path'
import plugin, { resolveMemoryDir } from '../index.js'

function tempDir(prefix = 'neural-mind-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeCtx() {
  const tools = new Map()
  const prompts = []
  const handlers = new Map()
  const sessions = new Map()
  const logs = []
  const ctx = {
    logger: { info: (m) => logs.push(String(m)), warn: (m) => logs.push('WARN ' + m) },
    tools: { register(def) { tools.set(def.name, def) } },
    systemPrompt: { context(def) { prompts.push(def) } },
    sessions: { get(id) { return sessions.get(id) } },
    workingDirectory: { get(session) { return session?.header?.cwd } },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
  }
  function emit(type, session, data) {
    for (const fn of handlers.get('session/event') ?? []) fn(session, { type, data })
  }
  return { ctx, tools, prompts, sessions, emit, logs }
}

const EXPECTED_TOOLS = [
  'memory_search', 'memory_write', 'memory_list', 'memory_read', 'memory_sync',
  'memory_delete', 'memory_merge', 'memory_status', 'affect_status', 'affect_event',
]

test('unified plugin registers memory + affect tools and system-prompt blocks', async () => {
  const dir = tempDir()
  try {
    const h = makeCtx()
    const dispose = await plugin.apply(h.ctx, { memoryDir: dir })
    assert.equal(typeof dispose, 'function')
    for (const name of EXPECTED_TOOLS) assert.ok(h.tools.has(name), `missing tool ${name}`)
    assert.deepEqual(new Set(h.prompts.map((p) => p.name)), new Set(['local-memory/hints', 'neural-mind/affect-state']))
    // 默认值是中性的（不包含任何私人称呼）
    assert.match(h.prompts.find((p) => p.name === 'neural-mind/affect-state').text(), /模拟情绪与驱力/)
    assert.ok(!h.logs.some((l) => /WARN/.test(l)), 'no load warnings expected: ' + h.logs.join(' | '))
    dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('memory tools: write → search (page + pulse) → read/list/status → delete also forgets in pulse', async () => {
  const dir = tempDir()
  try {
    const h = makeCtx()
    const dispose = await plugin.apply(h.ctx, { memoryDir: dir })
    const t = (name) => h.tools.get(name)

    const w = await t('memory_write').execute({ title: '发布计划', text: '每周五下午三点发布，负责人是小王。', tags: ['计划'] })
    assert.equal(w.ok, true)
    assert.ok(existsSync(w.path))
    assert.ok(w.path.startsWith(dir))

    const s = await t('memory_search').execute({ query: '什么时候发布' })
    assert.ok(s.results.some((r) => r.title === '发布计划'))
    assert.ok(s.pulse.length >= 1)
    assert.ok(s.pulse.some((p) => p.text.includes('小王')))

    const list = await t('memory_list').execute({})
    assert.ok(list.pages.some((p) => p.id === w.id))
    const rd = await t('memory_read').execute({ id: w.id })
    assert.equal(rd.ok, true)
    assert.match(rd.text, /负责人是小王/)

    const st = await t('memory_status').execute()
    assert.equal(st.ok, true)
    assert.ok(st.pageCount >= 1)
    assert.ok(st.pulse.memories >= 1)

    const del = await t('memory_delete').execute({ id: w.id })
    assert.equal(del.ok, true)
    assert.ok(del.forgottenInBrain >= 1)
    const after = await t('memory_search').execute({ query: '负责人小王发布' })
    assert.ok(!after.results.some((r) => r.title === '发布计划'))
    assert.ok(!after.pulse.some((p) => p.text.includes('负责人是小王')))
    dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('memory_merge creates a merged page and forgets deleted originals in pulse', async () => {
  const dir = tempDir()
  try {
    const h = makeCtx()
    const dispose = await plugin.apply(h.ctx, { memoryDir: dir })
    const w = (a) => h.tools.get('memory_write').execute(a)
    const a = await w({ title: '部署脚本', text: '部署脚本放在 scripts/deploy.sh，使用前先跑测试。' })
    const b = await w({ title: '回滚脚本', text: '回滚时执行 scripts/rollback.sh，并通知值班同学。' })
    const m = await h.tools.get('memory_merge').execute({ ids: [a.id, b.id], title: '运维手册合集', delete_originals: true })
    assert.equal(m.ok, true)
    assert.deepEqual(m.deleted.sort(), [a.id, b.id].sort())
    const list = await h.tools.get('memory_list').execute({})
    const ids = list.pages.map((p) => p.id)
    assert.ok(!ids.includes(a.id))
    assert.ok(!ids.includes(b.id))
    assert.ok(ids.includes(m.merged.id))
    const s = await h.tools.get('memory_search').execute({ query: 'rollback 回滚' })
    assert.ok(s.pulse.some((p) => p.text.includes('运维手册合集')))
    assert.ok(!s.pulse.some((p) => p.text.startsWith('部署脚本') || p.text.startsWith('回滚脚本')))
    dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('affect half: neutral default state, event updates dims and writes an affect memory into pulse', async () => {
  const dir = tempDir()
  try {
    const h = makeCtx()
    const dispose = await plugin.apply(h.ctx, { memoryDir: dir })
    const before = await h.tools.get('affect_status').execute()
    assert.equal(before.emotion, '平静')
    assert.equal(before.dims.valence, 0)
    assert.equal(before.dims.affection, 0.35)
    // 公开默认只暴露 7 个中性维度
    assert.deepEqual(Object.keys(before.dims).sort(), ['affection', 'arousal', 'control', 'fatigue', 'passion', 'social', 'valence'])

    const ev = await h.tools.get('affect_event').execute({ type: '被夸', intensity: 4 })
    assert.equal(ev.type, '被夸')
    assert.ok(ev.applied.valence > 0.1)
    assert.ok(ev.now.dims.valence > 0.1)

    const s = await h.tools.get('memory_search').execute({ query: '被夸' })
    assert.ok(s.pulse.some((p) => p.kind === 'affect' && p.text.includes('情绪事件：被夸')))

    // 已知事件/未知事件都可执行；反应表可由配置覆盖
    const unknown = await h.tools.get('affect_event').execute({ type: '自定义事件', intensity: 2 })
    assert.ok(unknown.applied.valence > 0)

    dispose()
    const stateFile = join(dir, 'affect-state.json')
    assert.ok(existsSync(stateFile))
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.ok(saved.valence > 0)

    // 重启后状态保留
    const h2 = makeCtx()
    const dispose2 = await plugin.apply(h2.ctx, { memoryDir: dir })
    const after = await h2.tools.get('affect_status').execute()
    assert.ok(after.dims.valence > 0.1)
    dispose2()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('affect.reactions config can add custom events', async () => {
  const dir = tempDir()
  try {
    const h = makeCtx()
    const dispose = await plugin.apply(h.ctx, { memoryDir: dir, affect: { reactions: { 喝咖啡: { energy: 0.2, valence: 0.04 } } } })
    const ev = await h.tools.get('affect_event').execute({ type: '喝咖啡', intensity: 5 })
    assert.ok(ev.applied.energy > 0.85 - 0.01)
    dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('session events: user + assistant messages are captured with neutral labels, affect reacts, raw summary saved', async () => {
  const dir = tempDir()
  try {
    const h = makeCtx()
    const workdir = join(dir, 'workspace')
    mkdirSync(workdir, { recursive: true })
    writeFileSync(join(workdir, 'PROGRESS.md'), '- [2026-01-01 10:00] 完成：初始化仓库；证据：commit abc\n', 'utf8')
    writeFileSync(join(workdir, 'state.json'), JSON.stringify({ current_goal: '发布 v1.0', next_step: '写发布说明' }), 'utf8')
    writeFileSync(join(workdir, 'TODO.md'), '- [ ] 写发布说明\n- [x] 初始化仓库\n', 'utf8')
    const dispose = await plugin.apply(h.ctx, { memoryDir: dir })
    const session = { id: 'sess-1', header: { cwd: workdir, agentPreset: 'standard' } }
    h.sessions.set('sess-1', session)

    const beforeStatus = await h.tools.get('memory_status').execute()
    const beforeSocial = (await h.tools.get('affect_status').execute()).dims.social
    h.emit('user/message', session, { content: [{ type: 'text', text: '请记住：发布窗口是本周五下午三点，发布说明由产品同步。' }] })
    const midSocial = (await h.tools.get('affect_status').execute()).dims.social
    assert.ok(midSocial > beforeSocial)

    // 系统注入块应被忽略
    h.emit('user/message', session, { content: [{ type: 'text', text: '<system-reminder>不应入库</system-reminder>' }] })

    h.emit('assistant/message', session, { message: { content: [{ type: 'text', text: '好的，已经记下发布时间与负责人，并会在周五上午提醒你检查发布清单。' }] } })
    h.emit('turn/end', session, { reason: { kind: 'completed' } })

    const st = await h.tools.get('memory_status').execute()
    assert.ok(st.pulse.memories > beforeStatus.pulse.memories)

    const s = await h.tools.get('memory_search').execute({ query: '发布窗口 周五 下午' })
    const captured = s.pulse.find((p) => p.text.includes('发布窗口'))
    assert.ok(captured, 'captured dialog should be recallable from pulse')
    assert.match(captured.text, /^用户：/)
    assert.match(captured.text, /助手：/)
    assert.ok(!JSON.stringify(s).includes('不应入库'))

    // raw 回合摘要
    const rawFile = join(dir, 'raw', new Date().toISOString().slice(0, 7) + '.jsonl')
    assert.ok(existsSync(rawFile))
    const raw = readFileSync(rawFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    const turn = raw.find((r) => r.kind === 'turn')
    assert.ok(turn)
    assert.match(turn.user, /发布窗口/)
    assert.match(turn.assistant, /好的/)
    assert.ok(!turn.user.includes('不应入库'))

    // 项目状态同步页面
    const pages = (await h.tools.get('memory_list').execute({})).pages
    assert.ok(pages.some((p) => p.id.startsWith('project-state-')))

    const sync = await h.tools.get('memory_sync').execute({}, { agent: { id: 'sess-1' } })
    assert.equal(sync.ok, true)
    assert.ok(sync.id.startsWith('project-state-'))

    // 情绪事件 + 回合结束 → 疲劳上升
    const af = await h.tools.get('affect_status').execute()
    assert.ok(af.dims.fatigue > 0.2)
    dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('switches: memoryEnabled=false leaves only affect tools; enabled=false installs nothing', async () => {
  const dir = tempDir()
  try {
    const h = makeCtx()
    const dispose = await plugin.apply(h.ctx, { memoryDir: dir, memoryEnabled: false })
    assert.deepEqual([...h.tools.keys()].sort(), ['affect_event', 'affect_status'])
    dispose()
    assert.equal(await plugin.apply(h.ctx, { memoryDir: dir, enabled: false }), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveMemoryDir: explicit path, ~ expansion, DSH_HOME fallback', () => {
  assert.equal(resolveMemoryDir({ memoryDir: join(tmpdir(), 'nm-explicit') }), join(tmpdir(), 'nm-explicit'))
  assert.equal(resolveMemoryDir({ memoryDir: '~/nm-test-dir' }), join(homedir(), 'nm-test-dir'))
  const old = process.env.DSH_HOME
  const fake = tempDir('dsh-home-')
  try {
    process.env.DSH_HOME = fake
    assert.equal(resolveMemoryDir({}), join(fake, 'neural-memory'))
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(fake, { recursive: true, force: true })
  }
})
