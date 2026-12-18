// pulse-brain.mjs — 神经元装配 + 突触联想 + 脉冲召回（纯本地、无依赖）
//
// 设计目标：把记忆从「文本 + 关键词检索」升级成「神经元装配 + 突触联想 + 脉冲召回」，
// 存储层不压缩：每条记忆原文原样落盘（只追加，不重写、不摘要），长文本按 400 字分块，
// 保证全文任意位置都能被查到。
//
// 结构：
//   神经元池 N = 20000；每条记忆（块）编码成最多 128 个神经元的装配（单字 / 双字 / 英文词哈希去重）。
//   突触：同一装配内神经元两两连接；不同记忆通过共享神经元相连（联想通道）。
//   召回：查询编码成种子神经元 → 直接命中（装配重叠按 IDF 加权）
//         + 突触扩散联想（与命中节点共享 ≥3 个装配节点的记忆，低权重加入）
//         + 字面锚点（字 / 双字直接命中，权重更高）
//         → 按激活量排序。IDF 让高频字降权，避免全库点亮、排序拉平。
//   强化：被召回 / 重复写入会强化一条记忆的权重，越常用越容易被想起。
//   可选心情偏置：若调用方传入 mood（数值维度对象）且记录携带同名的 affect 数值维度，
//        心情越接近的记忆得分越高（mood-congruent recall）。
//   持久化：按月 JSONL 分片 (shards/YYYY/YYYY-MM.jsonl) + reinforce.jsonl 强化日志
//         + forgotten.jsonl 遗忘墓碑（forget 后重载时跳过）。

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const POOL = 20000 // 神经元池大小
export const MAX_ASSEMBLY = 128 // 每条记忆装配神经元上限
export const RECALL_K = 5 // 默认召回条数
export const CHUNK_SIZE = 400 // 长文本分块大小（保证全文都能进突触）

function md5Int(text, salt = 0) {
  const h = createHash('md5').update(String(salt) + '|' + String(text)).digest('hex')
  return parseInt(h.slice(0, 8), 16)
}

/**
 * 文本 → 神经元装配：全文单元（单字 / 双字 / 英文词）哈希去重后进池，
 * 上限 MAX_ASSEMBLY 个（超过则均匀抽样，保证覆盖全文，而不是只编码开头几个字）。
 * 注意：这是基于字符特征哈希的稀疏编码，不是语义 embedding。
 * @param {string} text
 * @returns {number[]} 神经元 id 列表（0 .. POOL-1）
 */
export function encode(text) {
  const s = String(text ?? '')
  const units = []
  for (const ch of s) units.push(ch)
  for (let i = 0; i < s.length - 1; i++) units.push(s.slice(i, i + 2))
  for (const w of s.match(/[A-Za-z0-9_]{2,}/g) ?? []) units.push(`w:${w.toLowerCase()}`)
  const set = new Set()
  for (const u of units) set.add(md5Int(u) % POOL)
  let ids = [...set]
  if (ids.length > MAX_ASSEMBLY) {
    const step = ids.length / MAX_ASSEMBLY
    const picked = []
    for (let i = 0; i < MAX_ASSEMBLY; i++) picked.push(ids[Math.floor(i * step)])
    ids = picked
  }
  return ids
}

function todayShardPath(shardDir, at = new Date(), prefix = '') {
  const y = String(at.getFullYear())
  const m = String(at.getMonth() + 1).padStart(2, '0')
  return join(shardDir, y, `${prefix ? `${prefix}-` : ''}${y}-${m}.jsonl`)
}

function isoNow(at = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`
}

export class PulseBrain {
  /**
   * @param {string} dir 库目录（分片 / 强化日志 / 遗忘墓碑都放这里）
   * @param {{shardPrefix?: string}} opts 分片前缀：多个进程共写同一库时各写各的分片文件，避免并发写同一文件交错
   */
  constructor(dir, opts = {}) {
    this.dir = dir
    this.shardDir = join(dir, 'shards')
    this.shardPrefix = String(opts.shardPrefix || '').replace(/[^\w-]/g, '').slice(0, 16)
    this.reinforceFile = join(dir, 'reinforce.jsonl')
    this.forgottenFile = join(dir, 'forgotten.jsonl')
    this.meta = [] // [{id,text,at,epoch,importance,assembly,source,affect,parent}]
    this.byId = new Map() // id -> rec
    this.inv = new Map() // neuron -> Set(memIndex)
    this.strength = new Map() // id -> weight
    this.affectByMem = new Map() // id -> affect
    this.forgotten = new Set() // 已遗忘的 id（重载时跳过）
    this.spikeCount = 0 // 累计放电次数
    this.lastMtime = 0 // 最近一次加载时的库文件 mtime（用于发现其他实例的新写入）
    this._load()
  }

  _load() {
    mkdirSync(this.shardDir, { recursive: true })
    this.forgotten.clear()
    if (existsSync(this.forgottenFile)) {
      for (const line of readFileSync(this.forgottenFile, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        try {
          const rec = JSON.parse(line)
          if (rec?.id) this.forgotten.add(String(rec.id))
        } catch { /* skip bad line */ }
      }
    }
    const walk = (d) => {
      for (const ent of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, ent.name)
        if (ent.isDirectory()) walk(p)
        else if (ent.name.endsWith('.jsonl')) {
          for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
            if (!line.trim()) continue
            try {
              const rec = JSON.parse(line)
              if (rec?.text && Array.isArray(rec.assembly) && rec.assembly.length) this._index(rec)
            } catch { /* skip bad line */ }
          }
        }
      }
    }
    walk(this.shardDir)
    if (existsSync(this.reinforceFile)) {
      for (const line of readFileSync(this.reinforceFile, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        try {
          const id = JSON.parse(line).id
          if (id) this.strength.set(id, (this.strength.get(id) ?? 0) + 1)
        } catch { /* skip */ }
      }
    }
    this.lastMtime = this._maxMtime()
  }

  /** 库文件最大 mtime（分片 + 强化日志 + 遗忘日志），用于发现其他实例/进程的新写入。 */
  _maxMtime() {
    let max = 0
    const walk = (d) => {
      try {
        for (const ent of readdirSync(d, { withFileTypes: true })) {
          const p = join(d, ent.name)
          if (ent.isDirectory()) walk(p)
          else if (ent.name.endsWith('.jsonl')) {
            try {
              const st = statSync(p)
              if (st.mtimeMs > max) max = st.mtimeMs
            } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
    }
    walk(this.shardDir)
    for (const file of [this.reinforceFile, this.forgottenFile]) {
      try {
        if (existsSync(file)) {
          const st = statSync(file)
          if (st.mtimeMs > max) max = st.mtimeMs
        }
      } catch { /* ignore */ }
    }
    return max
  }

  /** 其他实例/进程写了这个库时自动重载。 */
  syncIfChanged() {
    try {
      const mt = this._maxMtime()
      if (mt > this.lastMtime + 300) this.reload()
    } catch { /* ignore */ }
  }

  /** 重新从磁盘加载。 */
  reload() {
    this.meta = []
    this.byId.clear()
    this.inv.clear()
    this.strength.clear()
    this.affectByMem.clear()
    this._load()
  }

  _index(rec) {
    if (!rec?.id) return
    if (this.forgotten.has(String(rec.id))) return
    if (this.byId.has(rec.id)) return
    const idx = this.meta.length
    rec.assembly ??= encode(rec.text)
    this.meta.push(rec)
    this.byId.set(rec.id, rec)
    for (const n of rec.assembly) {
      if (!this.inv.has(n)) this.inv.set(n, new Set())
      this.inv.get(n).add(idx)
    }
    if (rec.affect && typeof rec.affect === 'object') this.affectByMem.set(rec.id, rec.affect)
  }

  /** 把长文本切成 ≤400 字的块（优先在句号 / 换行处断开） */
  _chunk(text) {
    const s = String(text ?? '')
    if (s.length <= CHUNK_SIZE + 100) return [s]
    const parts = []
    let buf = ''
    for (const piece of s.split(/(?<=[。！？；\n])/)) {
      buf += piece
      if (buf.length >= CHUNK_SIZE) {
        const t = buf.trim()
        if (t) parts.push(t)
        buf = ''
      }
    }
    const rest = buf.trim()
    if (rest) parts.push(rest)
    return parts.filter(Boolean).length ? parts.filter(Boolean) : [s]
  }

  /**
   * 写入一条记忆（原文不压缩）。长文本按 CHUNK_SIZE 分块，每块独立成装配。
   * 完全相同的文本已存在时只强化，不重复落盘。
   * @param {{text:string, kind?:string, source?:object, importance?:number, affect?:object, id?:string, at?:string}} input
   * @returns {{id:string, neurons:number, synapses:number, duplicate:boolean, blocks:number}}
   */
  remember(input) {
    const rawText = String(input?.text ?? '').trim()
    if (!rawText) return { id: '', neurons: 0, synapses: 0, duplicate: false, blocks: 0 }
    this.syncIfChanged()
    const chunks = this._chunk(rawText)
    const baseId = String(input.id ?? '')
    let totalNeurons = 0
    let totalSynapses = 0
    let firstId = ''
    let dup = false
    for (let ci = 0; ci < chunks.length; ci++) {
      const text = chunks[ci]
      const existing = this.meta.find((m) => m.text === text)
      if (existing) {
        this.reinforce(existing.id, 1)
        if (!firstId) firstId = existing.id
        dup = true
        continue
      }
      const now = new Date()
      const id = baseId
        ? (chunks.length > 1 ? `${baseId}-b${ci + 1}` : baseId)
        : `mem-${md5Int(text + String(now.getTime())).toString(16)}`
      if (this.byId.has(id) || this.forgotten.has(id)) continue
      const rec = {
        id,
        text,
        at: input.at ?? isoNow(now),
        epoch: Math.floor(now.getTime() / 1000),
        importance: input.importance ?? 0.5,
        assembly: encode(text),
        source: input.source ?? { type: 'dialog', channel: 'dsh' },
        schema: 'mem-v2',
        confidence: 0.7,
        evidence: 'recorded',
        status: 'active',
        rev: 1,
      }
      if (chunks.length > 1) rec.parent = baseId || firstId || id
      if (input.kind) rec.kind = input.kind
      if (input.affect) rec.affect = input.affect
      this._append(rec)
      this._index(rec)
      totalNeurons += rec.assembly.length
      totalSynapses += rec.assembly.length * (rec.assembly.length - 1)
      if (!firstId) firstId = id
    }
    // 自己刚写过 → 记下当前 mtime，避免下一次 recall 又把自己刚写的整库重载一遍。
    try { this.lastMtime = this._maxMtime() } catch { /* ignore */ }
    return { id: firstId, neurons: totalNeurons, synapses: totalSynapses, duplicate: dup, blocks: chunks.length }
  }

  _append(rec) {
    const file = todayShardPath(this.shardDir, new Date(), this.shardPrefix)
    mkdirSync(join(file, '..'), { recursive: true })
    appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8')
  }

  /** 强化：提升这条记忆的突触权重（用得多就更容易被召回） */
  reinforce(id, w = 1) {
    if (!this.byId.has(id)) return false
    this.strength.set(id, (this.strength.get(id) ?? 0) + w)
    try { appendFileSync(this.reinforceFile, JSON.stringify({ id, t: Date.now(), w }) + '\n', 'utf8') } catch { /* ignore */ }
    return true
  }

  /**
   * 遗忘一条记忆：写一条墓碑并重载索引，使它不再参与召回。
   * 只删逻辑索引（分片文件保持只追加，不在原文件上改写）。
   * @param {string} id
   * @returns {boolean} 是否存在并被遗忘
   */
  forget(id) {
    const key = String(id ?? '')
    if (!key || !this.byId.has(key)) return false
    mkdirSync(this.dir, { recursive: true })
    appendFileSync(this.forgottenFile, JSON.stringify({ id: key, t: Date.now() }) + '\n', 'utf8')
    this.reload()
    return true
  }

  /** 当前在库（未遗忘）的全部记录 id —— 便于调用方按来源批量遗忘。 */
  ids() {
    return this.meta.map((m) => m.id)
  }

  /** 按来源查找记忆 id：例如 source = { type: 'page', id: pageId } */
  idsBySource(type, id) {
    const out = []
    for (const m of this.meta) {
      if (m.source && m.source.type === type && String(m.source.id) === String(id)) out.push(m.id)
    }
    return out
  }

  /**
   * 脉冲召回：查询 → 种子神经元 → 直接命中（IDF 加权装配重叠）
   * + 突触扩散联想（共享 ≥3 个装配节点的记忆，低权重加入）+ 字面锚点 → 排序。
   * @param {string} query
   * @param {{k?:number, mood?:Record<string, number>, moodWeight?:number}} opts
   */
  recall(query, opts = {}) {
    const k = Math.max(1, opts.k ?? RECALL_K)
    const mood = opts.mood && typeof opts.mood === 'object' ? opts.mood : undefined
    const moodWeight = Number.isFinite(opts.moodWeight) ? opts.moodWeight : 2
    this.syncIfChanged() // 其他实例刚写过 → 先同步
    const seed = encode(query)
    if (!this.meta.length || !seed.length) return []
    const seedSet = new Set(seed)
    // 神经元 IDF：被很多记忆共享的高频节点电流弱，稀有节点电流强。
    const idf = (n) => {
      const df = this.inv.get(n)?.size ?? 0
      return Math.max(0.3, Math.log(1 + this.meta.length / (1 + df)))
    }
    // ① 直接命中：记忆装配与查询装配的交集，按 IDF 加权
    const scored = new Map() // idx -> { base, common }
    for (let i = 0; i < this.meta.length; i++) {
      const rec = this.meta[i]
      const common = []
      for (const n of rec.assembly) if (seedSet.has(n)) common.push(n)
      if (!common.length) continue
      let s = 0
      for (const n of common) s += idf(n)
      scored.set(i, { base: s, common })
    }
    // ② 突触扩散：命中节点的脉冲沿共享突触传到相联记忆；
    //    与「命中节点」共享 ≥3 个装配节点的记忆作为联想低权重加入（1~2 个节点的多为哈希碰撞，过滤掉）。
    if (scored.size) {
      const assoc = new Map() // idx -> weight
      for (const { common } of scored.values()) {
        for (const n of common) {
          const mems = this.inv.get(n)
          if (!mems) continue
          for (const j of mems) {
            if (scored.has(j)) continue
            const other = this.meta[j]
            let shared = 0
            for (const m of other.assembly) if (common.includes(m)) shared += 1
            if (shared >= 3) assoc.set(j, Math.max(assoc.get(j) ?? 0, shared * 0.4))
          }
        }
      }
      for (const [j, w] of assoc) scored.set(j, { base: w, common: [] })
    }
    // 字面匹配：查询词在记忆文本里出现，给可靠的基础分——脉冲联想，字面负责准头。
    // 中文连续串切成 2-gram（例如「记忆插件」→ 记忆 / 忆插 / 插件），否则整串匹配不到。
    const terms = []
    for (const raw of String(query).split(/\s+/)) {
      const t = raw.trim()
      if (t.length >= 2) terms.push(t)
      for (const seg of t.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
        for (let i = 0; i + 2 <= seg.length; i++) {
          const g = seg.slice(i, i + 2)
          if (!terms.includes(g)) terms.push(g)
        }
      }
    }
    const termList = terms.slice(0, 12) // 限制词数，防长查询把分数刷爆
    // 字面命中也算证据：装配没重叠但文本确实含查询词的记忆，同样进候选（权重较低）。
    if (termList.length) {
      for (let i = 0; i < this.meta.length; i++) {
        if (scored.has(i)) continue
        const text = String(this.meta[i].text)
        let lit = 0
        for (const t of termList) if (text.includes(t)) lit += 1
        if (lit > 0) scored.set(i, { base: lit * 1.5, common: [] })
      }
    }
    const out = []
    for (const [idx, { base, common }] of scored) {
      const rec = this.meta[idx]
      // 装配重叠分只作弱证据（哈希碰撞多），字面命中是强证据——字面分权重要高。
      let score = base * 0.4
      score += (this.strength.get(rec.id) ?? 0) * 0.5 // 强化过的记忆更容易想起
      let literal = 0
      const text = String(rec.text)
      for (const t of termList) if (text.includes(t)) literal += 1
      score += literal * 10
      // 可选心情偏置：mood 与 rec.affect 的同名数值维度越接近，加分越多（均值 × moodWeight）。
      if (mood && rec.affect && typeof rec.affect === 'object') {
        let sum = 0
        let cnt = 0
        for (const [dim, mv] of Object.entries(mood)) {
          const av = rec.affect[dim]
          if (typeof mv === 'number' && Number.isFinite(mv) && typeof av === 'number' && Number.isFinite(av)) {
            sum += 1 - Math.abs(Math.max(-1, Math.min(1, mv)) - Math.max(-1, Math.min(1, av)))
            cnt += 1
          }
        }
        if (cnt) score += (sum / cnt) * moodWeight
      }
      if (score > 0) out.push({ idx, rec, score, hits: common.length, literal })
    }
    out.sort((x, y) => y.score - x.score)
    this.spikeCount += seed.length
    return out.slice(0, k).map(({ rec, score, hits }) => ({
      id: rec.id,
      text: String(rec.text).slice(0, 600),
      at: rec.at,
      score: Number(score.toFixed(3)),
      hits,
      kind: rec.kind ?? null,
      parent: rec.parent ?? null,
    }))
  }

  stats() {
    let synapses = 0
    for (const m of this.meta) synapses += m.assembly.length * (m.assembly.length - 1)
    return {
      memories: this.meta.length,
      neurons: this.inv.size,
      synapses,
      strength: this.strength.size,
      affectMemories: this.affectByMem.size,
      forgotten: this.forgotten.size,
      spikeCount: this.spikeCount,
    }
  }
}
