import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PulseBrain, encode, POOL, MAX_ASSEMBLY } from '../lib/pulse-brain.mjs'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'neural-mind-brain-'))
}

test('encode: deterministic, bounded assembly', () => {
  const a = encode('Project alpha ships on Friday')
  const b = encode('Project alpha ships on Friday')
  assert.deepEqual(a, b)
  assert.ok(a.length > 0)
  assert.ok(a.length <= MAX_ASSEMBLY)
  for (const id of a) {
    assert.ok(Number.isInteger(id) && id >= 0 && id < POOL)
  }
  assert.equal(encode('').length, 0)
})

test('remember + recall: finds the relevant memory, persists across restarts', () => {
  const dir = tempDir()
  try {
    const brain = new PulseBrain(join(dir, 'pulse-brain'))
    brain.remember({ text: '发布约定：每周五下午三点发版，负责人是小王。', kind: 'page' })
    brain.remember({ text: '数据库备份放在 /var/backups，保留 14 天。', kind: 'page' })
    brain.remember({ text: '会议纪要：下个迭代优先修登录页的加载性能。', kind: 'page' })
    const hits = brain.recall('什么时候发版', { k: 3 })
    assert.ok(hits.length >= 1)
    assert.match(hits[0].text, /发布约定/)
    assert.ok(brain.stats().memories === 3)
    assert.ok(brain.stats().neurons > 0)
    assert.ok(brain.stats().synapses > 0)

    // 新进程视角：重新从磁盘加载仍能召回
    const brain2 = new PulseBrain(join(dir, 'pulse-brain'))
    const hits2 = brain2.recall('备份保留多久', { k: 2 })
    assert.match(hits2[0].text, /数据库备份/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('duplicate text is reinforced instead of stored twice', () => {
  const dir = tempDir()
  try {
    const brain = new PulseBrain(join(dir, 'pulse-brain'))
    const first = brain.remember({ text: '每周一上午同步 roadmap。' })
    const second = brain.remember({ text: '每周一上午同步 roadmap。' })
    assert.equal(first.duplicate, false)
    assert.equal(second.duplicate, true)
    assert.equal(second.id, first.id)
    assert.equal(brain.stats().memories, 1)
    assert.equal(brain.strength.get(first.id), 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('long text is chunked; every chunk stays verbatim and searchable', () => {
  const dir = tempDir()
  try {
    const brain = new PulseBrain(join(dir, 'pulse-brain'))
    const filler = '这是一段很长的记录，用来验证分块。'.repeat(40)
    const special = '末尾的特殊标记是 blue-heron-42。'
    const text = filler + special
    const r = brain.remember({ text, id: 'long-note' })
    assert.ok(r.blocks > 1)
    assert.equal(brain.stats().memories, r.blocks)
    const hits = brain.recall('blue-heron-42', { k: 3 })
    assert.ok(hits.length >= 1)
    assert.ok(hits.some((h) => h.text.includes('blue-heron-42')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('forget writes a tombstone and removes the memory from recall (survives reload)', () => {
  const dir = tempDir()
  try {
    const brain = new PulseBrain(join(dir, 'pulse-brain'))
    const r = brain.remember({ text: '临时口令：amber-otter-7，用完即删。' })
    assert.ok(brain.recall('amber-otter-7', { k: 3 }).length >= 1)
    assert.equal(brain.forget(r.id), true)
    assert.equal(brain.forget(r.id), false)
    assert.equal(brain.recall('amber-otter-7', { k: 3 }).length, 0)
    const brain2 = new PulseBrain(join(dir, 'pulse-brain'))
    assert.equal(brain2.recall('amber-otter-7', { k: 3 }).length, 0)
    assert.equal(brain2.stats().forgotten, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('idsBySource finds records written with a source reference', () => {
  const dir = tempDir()
  try {
    const brain = new PulseBrain(join(dir, 'pulse-brain'))
    brain.remember({ id: 'page-abc', text: '第一块内容：部署脚本在 scripts/deploy.sh。', kind: 'page', source: { type: 'page', id: 'abc' } })
    brain.remember({ id: 'page-abc-b2', text: '第二块内容：部署后跑一遍 smoke test。', kind: 'page', source: { type: 'page', id: 'abc' } })
    brain.remember({ id: 'page-other', text: '别的页面。', kind: 'page', source: { type: 'page', id: 'other' } })
    assert.deepEqual(new Set(brain.idsBySource('page', 'abc')), new Set(['page-abc', 'page-abc-b2']))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('optional mood bias prefers memories whose affect snapshot matches the current mood', () => {
  const dir = tempDir()
  try {
    const brain = new PulseBrain(join(dir, 'pulse-brain'))
    brain.remember({ text: '项目进度：A 方案已完成评审，等待发布。', affect: { valence: 0.9, affection: 0.9 } })
    brain.remember({ text: '项目进度：B 方案已完成评审，等待发布。', affect: { valence: -0.9, affection: -0.9 } })
    const plain = brain.recall('项目进度', { k: 2 })
    assert.equal(plain.length, 2)
    const biased = brain.recall('项目进度', { k: 2, mood: { valence: 0.9, affection: 0.9 } })
    assert.match(biased[0].text, /A 方案/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
