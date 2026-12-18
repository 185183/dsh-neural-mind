# dsh-neural-mind

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）用的**本地离线长期记忆 + 模拟情绪/驱力**插件。

GitHub：[185183/dsh-neural-mind](https://github.com/185183/dsh-neural-mind) · npm：`dsh-neural-mind`

- **记忆**：把每条内容编码成一组「神经元」的稀疏装配，靠装配重叠、突触扩散联想、字面锚点与强化来召回；原文不压缩、不改写、只追加地存在本机磁盘上。
- **情绪**：一个可解释的模拟内部状态机——多维情绪、驱力、需求刻度，随会话事件与时间变化，每轮注入系统提示；情绪事件也写进同一个「脉冲脑」，召回时偏好心情相近的记忆。
- **纯本地**：没有任何网络请求、不调用外部 API、不需要 API Key。全部数据都在你自己指定的目录里。

> 说明：情绪/需求只是给角色或陪伴型 agent 用的**工程近似**（模拟数值），不是真实感受或生理测量，也不驱动任何实际行为。

---

## 快速开始

环境：DSH `0.3.0-rc.4` 及以上（`engines.dsh: ^0.3.0-rc.4`）、Node.js ≥ 20。插件没有运行时第三方依赖。

### 安装

- **发布到 npm 之后**：在 DSH 的插件管理（`plugin_manager` 的 `install_bundle`，或插件市场）中按包名安装 `dsh-neural-mind`。
- **从本地目录试用（未发布也可）**：把本目录放到任意位置，用 DSH 插件管理把本地目录安装进 desktop profile，或手动在 profile 的 `package.json` 里加依赖 `"dsh-neural-mind": "link:<本目录绝对路径>"`、在 `dsh.profile.bundles` 里加上 `"dsh-neural-mind"`，然后重载 / 重启 DSH。
- 不要和已经提供同名工具（`memory_*` / `affect_*`）的插件同时启用。

装好后不用做任何配置就能用：数据目录默认在 `$DSH_HOME/neural-memory`（没设置 `DSH_HOME` 时是 `~/.dsh-neural-memory`）。

### 自带工具（给模型调用）

| 工具 | 作用 |
|---|---|
| `memory_write` | 写一条 Markdown 记忆页（标题/正文/标签），同时写入脉冲脑 |
| `memory_search` | 关键词检索页面 + 会话摘要，并返回脉冲脑的联想召回结果 |
| `memory_list` / `memory_read` | 列出 / 读取记忆页 |
| `memory_sync` | 把当前工作区的 `PROGRESS.md` / `state.json` / `TODO.md` 同步成「项目状态」页 |
| `memory_merge` | 合并多个记忆页（可选删除原页并从脉冲脑遗忘） |
| `memory_delete` | 删除记忆页，并在脉冲脑里写入遗忘墓碑 |
| `memory_status` | 查看目录、计数、最近召回命中、脉冲脑统计 |
| `affect_status` | 查看当前模拟情绪、各维度数值、需求刻度与一句文字描述 |
| `affect_event` | 记录一个情绪/需求事件（如 被夸、争吵、休息、饿了），按反应表更新状态 |

### 自动行为

- **按回合捕获**：`turn/end` 时把这一轮的用户消息与助手回答（截取到 `captureMaxChars`，默认 1200 字/方）写进脉冲脑；正常完成的回合另外写一条 raw 摘要（`raw/YYYY-MM.jsonl`），供页面外的兜底检索。
- **自动召回**：每收到用户消息时先检索一次，命中的前 3 条会在之后 10 分钟内附在系统提示的「长期记忆」块里。
- **项目状态**：回合结束时如果当前工作目录里有 `PROGRESS.md` 或 `state.json`，自动同步成「项目状态」页（可用 `syncProjectState: false` 关闭）。
- **情绪演化**：用户来信让社交/兴趣/效价小幅上升，助手回信让社交略降，回合结束积累疲劳；每次查询状态或注入提示时按经过秒数推进需求、让情绪回到基线。

---

## 配置

在 profile 里覆盖该 bundle 的 `config`（注意：匹配到的 override 会**整块替换**原 config，不是逐字段合并——需要把要保留的项一起写上）。全部字段都可省略。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` 时什么都不注册 |
| `memoryEnabled` | `true` | 只开情绪半时设 `false` |
| `affectEnabled` | `true` | 只开记忆半时设 `false` |
| `memoryDir` | `$DSH_HOME/neural-memory` 或 `~/.dsh-neural-memory` | 数据目录（支持 `~`；相对路径按进程 cwd 解析） |
| `autoCapture` | `true` | 是否把每回合对话写入脉冲脑与 raw |
| `captureMaxChars` | `1200` | 单条捕获的最大字符数 |
| `maxResults` | `8` | `memory_search` 默认返回条数 |
| `injectHints` | `true` | 是否注入「长期记忆」与「此刻状态」两段系统提示 |
| `syncProjectState` | `true` | 回合结束时是否自动同步 PROGRESS/state/TODO |
| `userLabel` / `assistantLabel` | `用户` / `助手` | 写进脉冲脑的对话前缀 |
| `ignorePresets` | `[]` | 不捕获这些 `agentPreset` 前缀的会话（如 `['chat']`）；只影响捕获，不影响工具 |
| `shardPrefix` | 无 | 多个进程共写同一库时给各自分片文件加的前缀，避免交错写同一文件 |
| `affectStateFile` | `<memoryDir>/affect-state.json` | 情绪状态存档路径 |
| `affect.reactions` | 见下 | 覆盖 / 追加事件反应表，键是事件名，值是 `{维度或驱动或需求: 增量}` |

示例：

```yaml
- insert:
    - id: neural-mind
      name: dsh-neural-mind
      config:
        memoryDir: '~/neural-mind-data'
        captureMaxChars: 1200
        maxResults: 8
        autoCapture: true
        injectHints: true
        syncProjectState: true
        userLabel: '用户'
        assistantLabel: '助手'
        affect:
          reactions:
            喝咖啡: { energy: 0.2, valence: 0.04 }
            长跑: { energy: -0.2, fatigue: 0.05, arousal: 0.1 }
```

### 情绪引擎默认值

- **情绪/关系维度**：`valence` 效价、`arousal` 唤醒、`control` 控制感、`fatigue` 疲劳、`social` 社交（-1..1）；`affection` 亲近、`passion` 热情（0..1）。
  默认值：`valence 0, arousal 0, control 0, fatigue 0.2, social 0.3, affection 0.35, passion 0.1`。
- **驱力**：`energy` 精力 0.85、`interest` 兴趣 0.5、`boredom` 无聊 0.2（0..1）。
- **需求**（0..100）：`hunger` 饿 25、`thirst` 渴 20、`sleep` 困 25、`fatigue` 累 15、`pain` 疼 0、`bladder` 尿意 10、`desire` 欲望 35。
- **默认命名情绪**（按顺序匹配，首条命中即名字，最后「平静」兜底）：
  兴奋 → 开心 → 亲近 → 安心 → 委屈 → 生气 → 烦躁 → 低落 → 疲惫 → 平静。规则在 `lib/affect.mjs` 的 `DEFAULT_EMOTIONS`，可直接改。
- **默认事件反应表**（`intensity` 1~5，实际系数是 `intensity / 2`）：

| 事件 | 增量 |
|---|---|
| 被夸 | valence +0.08, control +0.05 |
| 被批评 | valence −0.08, control −0.05 |
| 被冷落 | valence −0.10, social −0.06, control −0.05 |
| 想念 | social +0.10, valence +0.03, affection +0.03 |
| 争吵 | valence −0.15, arousal +0.20, social −0.10, control −0.08 |
| 开心 | valence +0.10, arousal +0.08 |
| 安慰 | social +0.08, valence +0.06, arousal −0.05 |
| 感谢 | valence +0.08, affection +0.04 |
| 亲近 | affection +0.08, social +0.06, valence +0.04 |
| 互动 | social +0.08, interest +0.04, valence +0.03 |
| 休息 | fatigue −0.20, energy +0.10, arousal −0.05 |
| 饿了 / 渴了 / 困了 | hunger / thirst / sleep 各 +15 |
| 其他未知事件 | valence +0.03×系数, arousal +0.02×系数（温和正向兜底） |

情绪事件会以 `情绪事件：<类型>（备注）；强度 <n>` 的原文写入脉冲脑，附带当时全部维度、命名情绪与需求快照（`kind: 'affect'`）。

---

## 工作原理（给好奇的你）

### 记忆：神经元装配 + 突触 + 脉冲

- **编码** `encode(text)`：把文本拆成单字、相邻双字、英文/数字词，各自做 MD5 后映射进 20000 个神经元的池；去重、上限 128 个（超过则均匀抽样覆盖全文）。这是**基于字符特征的稀疏哈希编码，不是语义 embedding**。
- **写入** `PulseBrain.remember()`：按 400 字句子边界把长文分块，每块一条记录，原文逐字落盘；相同文本再次写入只做强化不重复存。
- **召回** `PulseBrain.recall(query, {k, mood})`：
  1. 直接命中：查询装配与每条记忆装配的交集，按 IDF 加权（高频共现的节点权重低）；
  2. 突触扩散：与命中节点共享 ≥3 个装配节点的其他记忆，以较低权重作为联想加入；
  3. 字面锚点：查询整词与中文 2-gram 是否出现在原文里，命中给较高分（汉字哈希碰撞较多，字面负责准度）；
  4. 强化：被重复写入 / 命中的记忆权重更高；
  5. 可选心情偏置：传入 `mood` 时，记忆的 `affect` 数值快照与当前心情越接近、分数越高（默认最多 +2 分，均值口径）。
- **落盘布局**（都在 `memoryDir` 下）：

```
pages/<id>.md                      Markdown + frontmatter 的知识页
raw/YYYY-MM.jsonl                  按回合的会话摘要（kind: turn / page）
pulse-brain/shards/YYYY/YYYY-MM.jsonl   脉冲脑原文分片（只追加）
pulse-brain/reinforce.jsonl        强化日志
pulse-brain/forgotten.jsonl        遗忘墓碑
affect-state.json                  情绪/驱力状态
```

- 别的实例/进程写了同一个库时，`syncIfChanged()` 通过 mtime 发现并自动重载。
- `memory_delete` / `memory_merge(delete_originals: true)` 会写遗忘墓碑并重载索引，被遗忘的条目不再被召回。

### 目录结构

```
index.js            统一入口：合并记忆半与情绪半、解析配置、共享同一个 PulseBrain
lib/pulse-brain.mjs 神经元装配编码 / 写入 / 召回 / 遗忘（也可单独 import 当库用）
lib/memory.mjs      记忆半：页面/raw/项目状态/工具/系统提示
lib/affect.mjs      情绪半：情绪与驱力状态机、工具、系统提示
cordis.patch.yml    DSH bundle 补丁
locale/*.json       插件管理器的中英文标题与描述
icon.svg            插件图标
test/               node:test 自动化测试（15 项）
```

单独使用记忆库：

```js
import { PulseBrain } from 'dsh-neural-mind/pulse-brain'
const brain = new PulseBrain('/path/to/store/pulse-brain')
brain.remember({ text: '部署脚本在 scripts/deploy.sh', kind: 'note' })
console.log(brain.recall('部署脚本在哪', { k: 3 }))
```

---

## 隐私与数据

- 插件**完全离线**：没有 `fetch`、没有 socket、没有遥测；数据只落在 `memoryDir`（及情绪存档 `affectStateFile`）里。
- 默认会捕获对话：`autoCapture: true` 时，每回合的用户/助手文本（截断到 `captureMaxChars`）会写进本机 JSONL。若你的会话内容不适合落盘，请设 `autoCapture: false`，或用 `ignorePresets` 排除特定预设的会话。
- 没有任何加密或访问控制；数据目录受你本机账户权限保护。分享、备份或提交仓库前，请确认没有把本机数据目录一起带上。
- **遗忘不等于擦除**：`memory_delete` / `forget` 是写墓碑让记忆不再参与召回，原始分片 JSONL 与 raw 文件仍在磁盘上（只追加存储）。要彻底清除请手动删除对应文件或整个数据目录。

## 已知限制

- 检索靠字符特征哈希 + 字面匹配，不懂同义词：换个说法（「什么时候上线」vs「发版时间」）可能召回不到，必要时用 `memory_search` 多试几个关键词或直接 `memory_write` 补一条。
- 哈希碰撞会产生噪声：靠 IDF、字面加权与 ≥3 共享节点的阈值压制，但排序不是语义级别的精确。
- 召回结果里的 `text` 截断为 600 字符；完整原文请用 `memory_read` 或直接看磁盘。
- 自动捕获依赖 DSH 的 `session/event` 事件（`user/message`、`assistant/message`、`turn/end`），在 DSH `0.3.0-rc.4` 的插件 API 上编写；更老或未来的大版本未验证。
- 工具描述与系统提示为中文；未做多语言 i18n（仅插件管理器的标题/描述有中英文）。
- 这是一个单机单用户插件，不做多租户隔离；多个 DSH 进程同时写同一库时请为各自配置不同的 `shardPrefix`。

## 测试

```bash
node --test
```

15 项测试覆盖：编码确定性、写入/召回/重启持久化、去重强化、长文分块、遗忘墓碑、按来源查找、心情偏置、十个工具的注册与调用、记忆写入→检索→删除/合并、情绪默认状态与事件反应、自定义反应表、会话事件捕获与中性标签、raw 摘要、项目状态同步、开关项、默认数据目录解析。

### 在真实 DSH 里的装载记录

另外在**隔离的真实 DSH `0.3.0-rc.4` web 实例**（独立 `DSH_HOME`、独立端口、独立数据目录，不接触日常使用中的 profile 与数据）里做过一次装载冒烟测试：

- 用 `dsh plugin --profile web add link:<本仓库>` 安装成功，组合配置里出现 `id: neural-mind` 的条目，宿主启动后 `neural-memory/` 数据目录（`pages`、`raw`、`pulse-brain/shards`）与 `affect-state.json` 自动生成；
- 模型请求的工具表里出现本插件提供的全部 10 个工具（`memory_*` 与 `affect_*`）；
- 用本地脚本化的假模型（不是真 LLM）驱动了一轮真实工具调用：`memory_write` → `memory_search`（按口令命中刚写入的页面）→ `affect_event(被夸)` → `affect_status`（情绪变为「开心」，效价上升）；
- 系统提示注入块确实出现在发给模型的输入里（DSH 把它放在用户侧的运行时上下文 `<system-reminder>` 中，而不是 system role 文本）；
- 重启宿主（新进程、新端口、同一 `DSH_HOME`）后，之前的页面、脉冲分片与情绪状态仍然存在，`memory_search` / `affect_status` 能读回。

说明：这次冒烟用的是脚本化的假模型，只能证明「装载、工具调用链路、注入、落盘与重启持久化正常」，不代表真实 LLM 上的回答质量或所有版本 DSH 的兼容性。

<a id="sponsor"></a>

## ☕ 支持作者 / Sponsor

`dsh-neural-mind` 是业余时间维护的开源项目。如果它帮到了你、让你想请作者喝杯奶茶，欢迎**随意打赏**——这只是纯粹的心意支持，不附带额外权益、付费功能或更新承诺；插件本身依然完全开源、免费使用。

- **爱发电**：[afdian.com/a/wmcyywq](https://afdian.com/a/wmcyywq)（5 元/月 或自选金额）
- **微信赞赏码**（扫码随意打赏）：

  ![微信赞赏码](./assets/sponsor/wechat-praise.png)

谢谢每一份心意 ♡

## License

[MIT](./LICENSE) © 2026 wmcyywq

## English summary

`dsh-neural-mind` is an offline plugin for DeepSeek Harness that combines a local long-term memory (sparse neuron-assembly encoding over character features, synaptic spreading recall, verbatim append-only storage, MD5-based hashing — **not** a semantic embedding model) with a simulated affect/drive state machine (7 emotion/relationship dims, 3 drives, 7 need gauges). All data stays on local disk; there are no network calls and no API keys. Every default (thresholds, event reactions, labels, data dir) is configurable; see the tables above. MIT licensed.
