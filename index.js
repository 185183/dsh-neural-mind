// dsh-neural-mind — 用心跳与神经元记住事情的 DSH 插件（记忆 + 情绪/驱力，纯本地、无联网）
//
// 两半：
//   1) 记忆半（lib/memory.mjs + lib/pulse-brain.mjs）：Markdown 页面 + 原文不压缩的神经元记忆脑，
//      提供 memory_search / memory_write / memory_list / memory_read / memory_sync /
//      memory_delete / memory_merge / memory_status 工具；
//   2) 情绪半（lib/affect.mjs）：模拟的多维情绪 / 驱力 / 需求刻度，提供 affect_status / affect_event 工具，
//      每轮把当前状态与长期记忆提示注册到 DSH 系统提示（由 DSH 作为运行时上下文下发给模型）；
//      情绪事件也会写入同一个脉冲脑（带心情快照），召回时可按心情偏置。
//
// 两半互相独立：一半失败不影响另一半；共用同一个 memoryDir 下的 pulse-brain 库。
// 所有数据只存在本机磁盘，没有任何网络请求。默认值与可配置项见 README。

import { mkdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { PulseBrain } from './lib/pulse-brain.mjs'
import { applyMemory } from './lib/memory.mjs'
import { applyAffect } from './lib/affect.mjs'

export const name = 'neural-mind'
export const inject = ['tools', 'systemPrompt', 'sessions', 'workingDirectory']

/**
 * 解析数据目录：显式 config.memoryDir（支持 ~ 开头）优先；
 * 否则 <DSH_HOME>/neural-memory（若设置了 DSH_HOME），再否则 ~/.dsh-neural-memory。
 * @param {{memoryDir?: string}} config
 * @returns {string}
 */
export function resolveMemoryDir(config = {}) {
  let raw = typeof config.memoryDir === 'string' ? config.memoryDir.trim() : ''
  if (!raw) {
    const dshHome = process.env.DSH_HOME
    raw = dshHome ? join(dshHome, 'neural-memory') : join(homedir(), '.dsh-neural-memory')
  } else if (raw === '~') {
    raw = homedir()
  } else if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    raw = join(homedir(), raw.slice(2))
  }
  return isAbsolute(raw) ? raw : join(process.cwd(), raw)
}

export async function apply(ctx, rawConfig = {}) {
  if (!rawConfig || rawConfig.enabled === false) return
  const config = { ...rawConfig }
  const memoryEnabled = config.memoryEnabled !== false
  const affectEnabled = config.affectEnabled !== false
  if (!memoryEnabled && !affectEnabled) return
  config.memoryDir = resolveMemoryDir(config)
  mkdirSync(config.memoryDir, { recursive: true })

  const brainDir = join(config.memoryDir, 'pulse-brain')
  if (!existsSync(brainDir)) mkdirSync(brainDir, { recursive: true })
  const brain = new PulseBrain(brainDir, { shardPrefix: config.shardPrefix })

  const disposes = []
  let affect = null
  let memory = null

  if (affectEnabled) {
    try {
      affect = applyAffect(ctx, config, { brain, memoryDir: config.memoryDir })
      disposes.push(() => affect.dispose())
    } catch (error) {
      try { ctx.logger?.warn?.(`[neural-mind] 情绪半加载失败：${error?.message ?? error}`) } catch { /* ignore */ }
    }
  }
  if (memoryEnabled) {
    try {
      memory = applyMemory(ctx, config, { brain, getMood: affect?.getMood })
      disposes.push(() => memory.dispose())
    } catch (error) {
      try { ctx.logger?.warn?.(`[neural-mind] 记忆半加载失败：${error?.message ?? error}`) } catch { /* ignore */ }
    }
  }

  return () => {
    for (const dispose of disposes.reverse()) {
      try { dispose() } catch { /* ignore */ }
    }
  }
}

export default { name, inject, apply }
