// affect.mjs — 模拟情绪 + 驱力 + 需求刻度（纯本地、无依赖）
//
// 这是一个给「角色 / 陪伴型 agent」用的模拟内部状态机：
//   - 7 个情绪/关系维度：valence 效价、arousal 唤醒、control 控制感、fatigue 疲劳、social 社交、
//     affection 亲近、passion 热情（0..1 或 -1..1 的连续量）；
//   - 3 个驱力：energy 精力、interest 兴趣、boredom 无聊；
//   - 7 个需求刻度（0..100）：hunger/thirst/sleep/fatigue/pain/bladder/desire。
// 这些数值是工程近似（证据等级 C），不是真实感受或生理测量。
//
// 驱动方式：
//   1) 会话事件：用户来信 → 社交/兴趣小幅上升；助手回信 → 社交略降；回合结束 → 疲劳累积；
//   2) affect_event 工具：显式记录一个事件（被夸、争吵、休息……），按反应表更新数值；
//   3) 时间推进：每轮/每次查询时按经过的秒数推进需求、让情绪缓慢回归基线；
//   4) 情绪事件同时写入脉冲记忆库（带当时的心情快照），供之后按心情偏置召回。
//
// 所有阈值与反应表都是可读、可改的默认值；反应表可用配置项 affect.reactions 覆盖。

import fs from 'node:fs'
import path from 'node:path'

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
const round3 = (v) => Math.round(v * 1000) / 1000
const num = (v, fallback = 0) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

export const DIM_KEYS = ['valence', 'arousal', 'control', 'fatigue', 'social', 'affection', 'passion']
export const DRIVE_KEYS = ['energy', 'interest', 'boredom']
export const NEED_KEYS = ['hunger', 'thirst', 'sleep', 'fatigue', 'pain', 'bladder', 'desire']

export const DIM_LABELS = {
  valence: '效价', arousal: '唤醒', control: '控制感', fatigue: '疲劳', social: '社交',
  affection: '亲近', passion: '热情',
}
export const DRIVE_LABELS = { energy: '精力', interest: '兴趣', boredom: '无聊' }
export const NEED_LABELS = {
  hunger: '饿', thirst: '渴', sleep: '困', fatigue: '累',
  pain: '疼', bladder: '尿意', desire: '欲望',
}

export const DEFAULT_DIMS = { valence: 0, arousal: 0, control: 0, fatigue: 0.2, social: 0.3, affection: 0.35, passion: 0.1 }
export const DEFAULT_DRIVES = { energy: 0.85, interest: 0.5, boredom: 0.2 }
export const DEFAULT_NEEDS = { hunger: 25, thirst: 20, sleep: 25, fatigue: 15, pain: 0, bladder: 10, desire: 35 }

/**
 * 默认命名情绪：按顺序匹配，第一条命中的名字即当前情绪；最后一条「平静」兜底。
 * 这是刻意保守的通用默认值——想更贴合自己的角色，直接改这张表即可。
 */
export const DEFAULT_EMOTIONS = [
  ['兴奋', (s) => s.valence > 0.2 && s.arousal > 0.3],
  ['开心', (s) => s.valence > 0.2 && s.arousal <= 0.3 && s.fatigue < 0.55],
  ['亲近', (s) => s.affection > 0.55 && s.valence > 0 && s.control > -0.2],
  ['安心', (s) => s.valence > 0.1 && s.arousal < 0.15 && s.control > -0.1],
  ['委屈', (s) => s.valence < -0.15 && s.arousal > 0.25 && s.control < -0.15],
  ['生气', (s) => s.valence < -0.15 && s.arousal > 0.25 && s.control > 0.15],
  ['烦躁', (s) => s.valence < -0.1 && s.arousal > 0.1 && s.fatigue > 0.5],
  ['低落', (s) => s.valence <= -0.15],
  ['疲惫', (s) => s.fatigue > 0.55 && Math.abs(s.valence) < 0.25 && s.arousal < 0.1],
  ['平静', () => true],
]

/** 默认事件反应表：dim/drive 加 delta（× intensity/2），need 加 delta（× intensity/2，0..100）。 */
export const DEFAULT_REACTIONS = {
  被夸: { valence: 0.08, control: 0.05 },
  被批评: { valence: -0.08, control: -0.05 },
  被冷落: { valence: -0.10, social: -0.06, control: -0.05 },
  想念: { social: 0.10, valence: 0.03, affection: 0.03 },
  争吵: { valence: -0.15, arousal: 0.20, social: -0.10, control: -0.08 },
  开心: { valence: 0.10, arousal: 0.08 },
  安慰: { social: 0.08, valence: 0.06, arousal: -0.05 },
  感谢: { valence: 0.08, affection: 0.04 },
  亲近: { affection: 0.08, social: 0.06, valence: 0.04 },
  互动: { social: 0.08, interest: 0.04, valence: 0.03 },
  休息: { fatigue: -0.20, energy: 0.10, arousal: -0.05 },
  饿了: { hunger: 15 },
  渴了: { thirst: 15 },
  困了: { sleep: 15 },
}

function defaultState() {
  return {
    version: 1,
    updatedAt: null,
    ...DEFAULT_DIMS,
    ...DEFAULT_DRIVES,
    needs: { ...DEFAULT_NEEDS },
  }
}

/**
 * @param {object} ctx DSH 插件上下文
 * @param {object} config 归一化后的插件配置
 * @param {{brain: import('./pulse-brain.mjs').PulseBrain, memoryDir: string}} deps
 */
export function applyAffect(ctx, config, deps = {}) {
  const memoryDir = deps.memoryDir
  const brain = deps.brain || null
  const stateFile = config.affectStateFile || path.join(memoryDir, 'affect-state.json')
  fs.mkdirSync(path.dirname(stateFile), { recursive: true })

  const reactionOverrides = (config.affect && typeof config.affect === 'object' && config.affect.reactions) || {}
  const REACTIONS = { ...DEFAULT_REACTIONS, ...reactionOverrides }
  const EMOTIONS = DEFAULT_EMOTIONS

  const state = loadState()
  let lastAdvance = Date.now()
  let saveTimer = null

  function loadState() {
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      const merged = { ...defaultState(), ...raw }
      merged.needs = { ...DEFAULT_NEEDS, ...(raw.needs || {}) }
      return merged
    } catch {
      return defaultState()
    }
  }

  function saveState() {
    if (saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      flushState()
    }, 400)
  }

  function flushState() {
    state.updatedAt = new Date().toISOString()
    try {
      fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))
    } catch { /* 写入失败不影响内存状态 */ }
  }

  /** 按经过的秒数推进：需求上涨、疲劳积累、情绪向基线回落、亲近/热情缓慢退火。 */
  function advance(dtSec) {
    const dt = clamp(dtSec, 0, 600)
    if (dt <= 0) return
    const needRates = { hunger: 0.00022, thirst: 0.00028, sleep: 0.00016, fatigue: 0.00014, desire: 0.00010 }
    for (const [key, rate] of Object.entries(needRates)) {
      if (typeof state.needs[key] === 'number') state.needs[key] = clamp(state.needs[key] + rate * dt, 0, 100)
    }
    // 疲劳/能量
    state.fatigue = clamp(state.fatigue + 0.000004 * dt, 0, 1)
    state.energy = clamp(state.energy - 0.000003 * dt, 0, 1)
    // 情绪向基线缓慢回落（半衰约 40 分钟）
    const pull = Math.min(1, dt / 2400)
    state.valence += (0 - state.valence) * pull
    state.arousal += (0 - state.arousal) * pull
    state.control += (0 - state.control) * pull
    state.social += (0.3 - state.social) * pull
    state.boredom = clamp(state.boredom + 0.000006 * dt, 0, 1)
    state.interest = clamp(state.interest + (0.5 - state.interest) * pull, 0, 1)
    // 亲近/热情缓慢退火（30 分钟尺度）
    const pullSlow = Math.min(1, dt / 1800)
    state.affection = clamp(state.affection + (0.35 - state.affection) * pullSlow, 0, 1)
    state.passion = clamp(state.passion + (0.08 - state.passion) * pullSlow, 0, 1)
    lastAdvance = Date.now()
    saveState()
  }

  function emotionOf() {
    for (const [name, cond] of EMOTIONS) {
      try {
        if (cond(state)) return name
      } catch { /* 条件异常则继续下一个 */ }
    }
    return '平静'
  }

  function getMood() {
    const out = {}
    for (const key of DIM_KEYS) out[key] = round3(num(state[key]))
    return out
  }

  function snapshot() {
    const dims = {}
    for (const key of DIM_KEYS) dims[key] = round3(num(state[key]))
    const drives = {}
    for (const key of DRIVE_KEYS) drives[key] = round3(num(state[key]))
    return {
      emotion: emotionOf(),
      dims,
      drives,
      needs: Object.fromEntries(NEED_KEYS.map((k) => [k, Math.round(num(state.needs[k]))])),
      updatedAt: state.updatedAt,
    }
  }

  function describe() {
    const snap = snapshot()
    const d = snap.dims
    const notes = []
    if (d.passion >= 0.5) notes.push('兴致很高')
    else if (d.passion >= 0.25) notes.push('心里有点热')
    if (d.affection >= 0.6) notes.push('感到亲近')
    if (d.social >= 0.55) notes.push('想和人说话')
    else if (d.social <= -0.3) notes.push('想安静一会儿')
    if (d.fatigue >= 0.55) notes.push('有些疲惫')
    if (d.control <= -0.25) notes.push('有点使不上劲')
    return notes.length ? `情绪「${snap.emotion}」，${notes.join('、')}` : `情绪「${snap.emotion}」`
  }

  function textOf(message) {
    try {
      const blocks = Array.isArray(message?.content) ? message.content : []
      return blocks
        .filter((b) => b && typeof b.text === 'string' && (b.type === undefined || b.type === 'text'))
        .map((b) => b.text)
        .join('\n')
        .trim()
    } catch { return '' }
  }

  // ── 会话事件驱动（去抖：一回合内多条事件只存一次盘） ─────────────────────
  ctx.on('session/event', (session, event) => {
    if (!session || !event) return
    advance((Date.now() - lastAdvance) / 1000)
    if (event.type === 'user/message') {
      const text = textOf(event.data?.message ?? event.data)
      if (!text) return
      state.social = clamp(state.social + 0.12, -1, 1)
      state.interest = clamp(state.interest + 0.04, 0, 1)
      state.valence = clamp(state.valence + 0.02, -1, 1)
      state.boredom = clamp(state.boredom - 0.05, 0, 1)
      saveState()
      return
    }
    if (event.type === 'assistant/message') {
      state.social = clamp(state.social - 0.05, -1, 1)
      saveState()
      return
    }
    if (event.type === 'turn/end') {
      state.fatigue = clamp(state.fatigue + 0.03, 0, 1)
      state.energy = clamp(state.energy - 0.02, 0, 1)
      state.passion = clamp(state.passion * 0.985, 0, 1)
      state.needs.desire = clamp(state.needs.desire + 2, 0, 100)
      saveState()
    }
  })

  // ── 工具 ────────────────────────────────────────────────────────────────
  ctx.tools.register({
    name: 'affect_status',
    description: '查看当前的模拟情绪与驱力状态：七维情绪/关系（效价、唤醒、控制感、疲劳、社交、亲近、热情）、驱力（精力、兴趣、无聊）与需求刻度（0~100）。这是插件维护的工程近似，不是真实感受或生理测量。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    async execute() {
      advance((Date.now() - lastAdvance) / 1000)
      return { ...snapshot(), description: describe() }
    },
  })

  ctx.tools.register({
    name: 'affect_event',
    description: '记录一件影响情绪/需求的事件：type 取默认事件名（被夸/被批评/被冷落/想念/争吵/开心/安慰/感谢/亲近/互动/休息/饿了/渴了/困了），也可用配置 affect.reactions 自定义；intensity 1~5，默认 2。未知事件按轻微正向处理。',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', description: '事件类型（如 被夸/争吵/休息/饿了）' },
        intensity: { type: 'number', description: '强度 1~5，默认 2' },
        note: { type: 'string', description: '可选备注' },
      },
      required: ['type'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    async execute(args) {
      advance((Date.now() - lastAdvance) / 1000)
      const type = String(args?.type || '').trim()
      const rawIntensity = Number(args?.intensity) || 2
      const intensity = clamp(rawIntensity, 1, 5) / 2
      const reaction = REACTIONS[type]
      const applied = {}
      if (reaction) {
        for (const [key, delta] of Object.entries(reaction)) {
          if (key in state.needs) {
            state.needs[key] = clamp(state.needs[key] + Number(delta) * intensity, 0, 100)
            applied[key] = Math.round(state.needs[key])
          } else if (key in state) {
            state[key] = clamp(state[key] + Number(delta) * intensity, -1, 1)
            applied[key] = round3(state[key])
          }
        }
      } else {
        // 未知事件：温和地记一笔好感受，避免模型因没有匹配而反复重试
        state.valence = clamp(state.valence + 0.03 * intensity, -1, 1)
        state.arousal = clamp(state.arousal + 0.02 * intensity, -1, 1)
        applied.valence = round3(state.valence)
      }
      saveState()
      // 情绪事件写进脉冲记忆库（带当时的情绪快照，之后召回时可按心情偏置）。
      try {
        if (brain) {
          brain.remember({
            text: `情绪事件：${type}${args?.note ? `（${args.note}）` : ''}；强度 ${rawIntensity}`,
            kind: 'affect',
            source: { type: 'affect', event: type },
            importance: 0.6,
            affect: { ...getMood(), emotion: emotionOf(), needs: { ...state.needs } },
          })
        }
      } catch { /* 记忆失败不影响情绪 */ }
      return {
        type,
        intensity: rawIntensity,
        note: args?.note ?? null,
        applied,
        now: { ...snapshot(), description: describe() },
      }
    },
  })

  // ── 系统提示注入（每轮实时） ───────────────────────────────────────────
  if (config.injectHints !== false) {
    ctx.systemPrompt.context({
      name: 'neural-mind/affect-state',
      order: 900,
      required: false,
      text: () => {
        advance((Date.now() - lastAdvance) / 1000)
        const snap = snapshot()
        const d = snap.dims
        const needLine = NEED_KEYS.map((k) => `${NEED_LABELS[k]} ${snap.needs[k]}`).join(' · ')
        const driveLine = DRIVE_KEYS.map((k) => `${DRIVE_LABELS[k]} ${snap.drives[k]}`).join(' · ')
        return [
          '## 此刻状态（neural-mind · 模拟情绪与驱力）',
          `- 情绪：${snap.emotion}`,
          `- 核心：${DIM_LABELS.valence} ${d.valence} · ${DIM_LABELS.arousal} ${d.arousal} · ${DIM_LABELS.control} ${d.control} · ${DIM_LABELS.fatigue} ${d.fatigue} · ${DIM_LABELS.social} ${d.social}`,
          `- 关系：${DIM_LABELS.affection} ${d.affection} · ${DIM_LABELS.passion} ${d.passion}`,
          `- 驱力：${driveLine}`,
          `- 需求：${needLine}`,
          '- 以上是插件维护的模拟内部状态（工程近似，不是真实感受或生理测量），仅作角色表达的内部参考，不必把数字逐项复述给用户。',
          '- 需要更新时可用 affect_event 记录事件（被夸/争吵/休息/饿了……），用 affect_status 查看完整状态。',
        ].join('\n')
      },
    })
  }

  return {
    dispose() {
      if (saveTimer) {
        clearTimeout(saveTimer)
        saveTimer = null
      }
      flushState()
    },
    getMood,
    snapshot,
    emotionOf,
  }
}
