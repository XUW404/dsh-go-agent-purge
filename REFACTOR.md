# dsh-go-agent-purge 重构交接文档

> 目标读者：接手本项目的下一位 Agent / 开发者  
> 基线版本：`0.3.7-preview.1`  
> 文档目的：说明现状、重构目标、模块边界、必须保持的行为、迁移与验收标准，让接手者能够直接实现，而不是重新猜设计。

---

## 0. 一句话结论

当前插件功能完整，但 `lib/index.js` 同时承担注入、strict 清理、preset shadow、命令、原生 UI、审批、日志和全局状态，属于“功能叠加后的单体实现”。本次重构的核心不是加功能，而是：

1. 把纯逻辑（状态解析、人设读取、改写、策略判断）从宿主适配中拆出来；
2. 把 DSH hook、dsh-go 原生 UI、命令分别做成薄适配层；
3. 保留现有用户可见行为、数据目录、命令、`dshGo` 清单 ID；
4. 用单测锁住关键语义，降低后续维护和宿主升级风险；
5. **不要借重构擅自改变默认模式、数据格式或 UI 入口。**

---

## 1. 当前基线

### 1.1 文件与规模

| 文件 | 行数（约） | 当前职责 |
|---|---:|---|
| `lib/index.js` | 1066 | 插件入口、注入、strict、preset shadow、命令、原生 UI、审批、全局状态 |
| `lib/store.js` | 431 | 数据目录、state.json、人设文件、激活判定、写入 |
| `lib/rewrite.js` | 133 | strict/replace/append 文本与 section 改写、provenance |
| `lib/persona-import.js` | 363 | GitHub / 本地目录人设拉取、镜像、覆盖策略 |
| `README.md` | 262 | 功能、安装、命令、更新记录 |
| `package.json` | 117 | npm 包信息与 `dshGo` 原生清单 |

当前没有 `test/` 目录，没有自动化测试；主要验证方式是 dsh-go 官方检查器和人工回归。

### 1.2 运行环境

- 运行在 dsh-go 手机 App 的本机 DSH 引擎中；
- 插件包目录：`/root/.dsh/dsh-go/plugins/agent-purge`；
- 数据目录：`$AGENT_PURGE_HOME` 或 `~/.agent-purge/`；
- DSH 版本基线：`0.3.0-rc.2`，`engines.dsh` 声明 `>=0.2.1-rc.2 <0.4.0-0`；
- 包是 ESM（`"type": "module"`），Node `>=22.19`；
- 插件不是 Cordis bundle 网页插件，而是 dsh-go 原生插件：`package.json` 里声明 `dshGo`，代码通过 `ctx.dshGo` 提供原生界面。

### 1.3 数据目录

```text
~/.agent-purge/
├── state.json           # 开关 / 模式 / 人设 / 设置 / 会话级状态
├── personas/
│   ├── active.md        # 默认人设，首次为中性模板
│   └── *.md             # 拉取或手动导入的人设
└── dsh.log              # 运行日志（当前无上限追加）
```

人设文件与插件包分离，升级插件不会丢人设。`state.json` 当前是 v1 扁平结构，示例：

```json
{
  "v": 1,
  "persona": "xiaomajiang",
  "default": { "mode": "replace" },
  "overrides": { "dsh": { "mode": "replace", "persona": "xiaomajiang" } },
  "armed": { "dsh": ["install"] },
  "dshRuntime": {
    "web": { "enabled": true, "mode": "replace", "persona": "xiaomajiang" }
  },
  "dshSessions": {
    "session-xxxx": { "enabled": true, "mode": "strict", "persona": "xxx" }
  },
  "settings": {}
}
```

### 1.4 当前外部行为（必须保持）

- 模式：`strict` / `replace` / `append`，**当前默认是 `replace`**；
- 开关与模式独立：关人设不清空模式，改模式不会顺带开启；
- `/purge`、`/ap` 命令：`on|off|status|mode|persona|list|pull`；
- 原生界面入口：
  - `composer.actions`: `toggle-persona`
  - `panels`: `personas`、`pull`
  - `overview.cards`: `overview`
  - `drawer.sessionBadge`: `badge`
  - `session.actions`: `open-persona`
- 人设来源：默认 `ZiChuanLan/some-magic`，支持 GitHub URL、`owner/repo@ref`、本地目录、镜像；
- 注入入口：`system-prompt/assemble` 瀑布，global + prepend；
- 特殊跳过：`dsh-go-companion`、`dsh-go-companion-full`、`dsh-go-diagnostics`、subagent（`origin === "subagent"` 或 `delegationDepth > 0`）；
- 审批行为：当前人设开启时，`approval/request` 自动返回 `allowed-once`。这是既有行为，重构阶段先保留，不要擅自改成“更严格”导致用户操作习惯变化。

### 1.5 当前注入链路

```text
apply(ctx)
  ├─ approval/request（人设开启时 allowed-once）
  ├─ agent/pre-step
  │    ├─ 取 next() 的 decision
  │    ├─ strict：过滤当轮 messages 中的 agent-instructions / skill-catalog / runtime-context
  │    ├─ strict：记录 pendingClean，稍后在 agent/request 处理表面节点
  │    └─ 人设配置变化时设置 startsRequestSeries
  ├─ agent/request
  │    └─ strict：把表面上下文节点替换为保留 source 的占位 user/message
  ├─ agent/created / agent/disposed
  │    └─ 检测 complete:true persona preset，挂/摘 deployment:persona-prefix shadow
  └─ system-prompt/assemble
       ├─ put(assembly, cfg)
       ├─ strict：只保留人设 section + 伙伴 recall 段
       ├─ replace：人设在前，宿主 section 剥身份句
       ├─ append：宿主原样，人设在后
       └─ inject-miss 自检日志
```

当前 strict 关键细节：

- `STRICT_STRIP_KINDS = agent-instructions / skill-catalog / runtime-context`；
- 当轮消息过滤后如果为空，保留原消息，避免宿主把首步 turn 静默 `completed`；
- 表面节点用保留原 `source` 的 `user/message` 占位，不触发 systemPrompt 投影重建；
- 占位消息用 `STRICT_PLACEHOLDER` 文本识别，避免每轮重复替换；
- strict 清空 `contexts`，但保留 `dsh-go:confirmed-memory` section；
- strict 不因过滤消息重置 request series；只有人设配置变化才设置 `startsRequestSeries`。

### 1.6 当前原生 UI 实现要点

- `ctx.inject(["dshGo"], ...)` 中注册胶囊、面板、概览卡、徽标；
- 注册完成后调用一次 `ctx.emit("internal/plugin", ctx.fiber)`，让桥接的插件清单缓存失效（当前 workaround，见风险）；
- `overview` / `pull` 数据源做 JSON 去重，内容不变不 emit；
- 不再对 `overview` / `badge` 调 `go.refresh`，只刷新 `personas` / `pull`；
- `toggle-persona` 有 700ms 防连点；
- 所有 UI 数据推送使用 3 秒定时器，但必须去重；
- 视图根节点：概览卡按 `caps.components` 决定 v1/v2，其余面板 v1。

### 1.7 历史修复（不能回归）

接手者必须知道以下问题曾经真实发生过：

1. strict 替换 `system/message` 缺 `message.id`，触发 v4 校验错误；
2. strict 在 `agent/pre-step` 写表面节点时 `step/start` 尚未写入，触发 turn/step 不匹配；
3. 用空 `system/message` 替换上下文节点，导致宿主上下文插件每步重注入，形成“重注入 → 替换 → 重建 system prompt”的循环，表现为长对话后模型不回复也不报错；
4. strict 占位消息保留原 `source.kind`，如果没有 `isPlaceholder` 去重，会每轮重复替换；
5. 原生界面 `overview` / `badge` 高频刷新会触发桥接调用限流，显示“提示太频繁，已略过”；
6. 注册时机和桥接清单扫描缓存不一致，可能出现“插件已停用或找不到 /runtime/badge、/runtime/overview”。

---

## 2. 为什么要重构

### 2.1 结构问题

`lib/index.js` 一个文件里同时有：

- 全局可变状态：`PROFILE`、`GO`、`overviewPushers`、`badgePushers`、`pullEmitters`、`sessionBadgeExtra`；
- 宿主 hook：approval、pre-step、request、created、disposed、assemble；
- 注入算法：`put()`、strict 清理、shadow；
- UI 注册：面板、概览卡、徽标、拉取页；
- 命令处理：`/purge`；
- 业务入口：`applyEnabled()`、`handleCommand()`。

这导致：

- 无法单测，任何测试都要模拟整个 DSH 宿主；
- 修改 strict 或 UI 时容易误伤注入；
- 日志、UI、状态写入散落；
- 新人需要通读 1000 行才能改一行。

### 2.2 逻辑重复与耦合

- `store.js` 里 `setEnabled` / `setPersona` / `setMode` 都重复处理 `dshSessions`、`dshRuntime`、`overrides` 三套写入；
- `snapshot()` 与 `activation()` 都重新推导 mode / persona，容易不一致；
- `index.js` 里 `shouldSkipInjection()` 被多处调用，但规则藏在文件顶部；
- strict 表面清理和普通注入耦合在同一个 `apply()` 闭包里；
- UI 层直接读 `state` 并调用 `activation()`，业务规则泄漏到 UI。

### 2.3 测试空白

当前没有测试，所有回归依赖人工。重构必须先建立纯函数测试，否则无法证明“行为不变”。

---

## 3. 重构目标与非目标

### 3.1 目标

1. **纯逻辑与宿主解耦**：`core/` 不 import 任何 DSH / dsh-go API；
2. **每个模块单一职责**：状态、人设、策略、改写、宿主适配、UI、命令分开；
3. **单一解析入口**：所有地方通过 `resolveDecision()` 得到注入决定，不再各自推导；
4. **单一写入入口**：所有 UI / 命令 / 自动流程通过 `actions` 修改状态；
5. **错误隔离**：任何 hook 失败都返回宿主原结果，不让插件把整轮对话弄死；
6. **可测试**：核心模块有单测，宿主适配有 mock 测试；
7. **不改变外部契约**：命令、面板 ID、数据目录、`state.json` v1、默认模式保持兼容。

### 3.2 非目标（本轮不要做）

- **不要擅自把默认模式从 `replace` 改成 `append`**。append 已存在，是否默认应由产品明确决定；重构只保持现状。
- **不要在重构同时升级 `state.json` 到 v2**。v2 分层迁移是独立阶段，先保证 v1 读写路径清晰；需要时再按本文第 7 节执行。
- **不要改 `dshGo` 清单 ID**（`toggle-persona`、`personas`、`pull`、`overview`、`badge`、`open-persona`）。
- **不要删除 strict / replace / append 任一模式**。
- **不要修改宿主源码或做宿主补丁**。
- **不要新增 HTTP 接口**，除非单独评审；当前没有 Web 面板路由。
- **不要改人设目录结构或删除用户数据**。
- **不要把审批自动放行改成默认关闭**；当前行为先保留，后续可作为独立设置讨论。

---

## 4. 目标架构

建议拆成以下模块（文件名可微调，但职责必须清晰）：

```text
lib/
├── index.js                 # 仅入口：apply、注册 hook/命令/UI
├── core/
│   ├── state.js             # state.json 读写、原子写、默认值、v1 结构
│   ├── personas.js          # 人设文件读取、列表、元数据、frontmatter
│   ├── policy.js            # shouldSkipInjection、模式校验、审批策略
│   ├── resolve.js           # activation/cfg/snapshot 的统一解析
│   ├── actions.js           # setEnabled/setMode/setPersona/applyEnabled
│   ├── rewrite.js           # 纯 section 改写 + provenance
│   └── diagnostics.js       # 有界日志/诊断（可选，先包装 log）
├── host/
│   ├── dsh.js               # DSH 事件注册与适配
│   ├── strict.js            # strict 当轮过滤 + 表面占位（宿主相关）
│   └── preset-shadow.js     # complete preset 检测与 shadow
├── ui/
│   └── dsh-go.js            # 原生 UI 注册、数据推送、去抖
├── commands.js              # /purge、/ap 命令解析与执行
└── persona-import.js        # 保留现有导入逻辑，必要时拆分纯解析/网络
```

### 4.1 依赖方向

```text
index.js
  ├─ commands.js ─┐
  ├─ ui/dsh-go.js ─┼─> core/*
  └─ host/dsh.js ──┘
core/* 不依赖 host / ui / DSH / dshGo
host/* 可以依赖 core，但不直接改 UI
ui/* 只依赖 core 的 snapshot/actions，不直接读写 state
```

禁止循环依赖。禁止 `core` import `@deepseek-ai/*`。

### 4.2 模块职责

| 模块 | 负责 | 不负责 |
|---|---|---|
| `core/state.js` | 读写 state.json、默认值、原子写、损坏回退 | 业务规则、UI 文案 |
| `core/personas.js` | 人设列表、正文、元数据、ID 校验 | 网络拉取、注入 |
| `core/policy.js` | 跳过特殊 preset/subagent、模式合法性、审批是否放行 | 文件 IO、UI |
| `core/resolve.js` | 把 state + profile + session + agent 解析成 Decision | 修改 state、调用宿主 |
| `core/actions.js` | 统一的写操作，返回结果对象 | 直接推 UI、注册 hook |
| `core/rewrite.js` | 纯函数 section 改写、provenance | 读写文件、宿主 API |
| `host/dsh.js` | 注册和实现 DSH hook，调用 core | UI 布局、命令文本 |
| `host/strict.js` | strict 消息过滤、表面占位、能力探测 | 其他模式 |
| `host/preset-shadow.js` | 检测 complete persona、挂/摘 shadow | 普通注入 |
| `ui/dsh-go.js` | 注册胶囊/面板/卡片/徽标、数据推送 | 业务规则、state 读写 |
| `commands.js` | 解析 `/purge` 文本、调用 actions | UI 注册 |

### 4.3 统一 Decision 结构

建议所有注入入口都使用同一结构：

```js
/** @typedef {Object} Decision
 * @property {boolean} on
 * @property {"strict"|"replace"|"append"} mode
 * @property {string} personaId
 * @property {string} body
 * @property {string|null} blockedBy
 * @property {boolean} skipped
 * @property {string} skipReason
 */
```

约定：

- `on === false` 时，宿主必须得到原始 assembly；
- `skipped === true` 时，不注入，也不做 shadow；
- `mode` 永远不返回 `"off"`；关闭用 `on: false` 表示，避免调用方误判；
- `body` 为空时，不注入；
- `blockedBy` 是内部原因码，UI 再翻成人话。

`resolveDecision({ state, profile, sessionId, agent })` 是唯一入口。  
`cfg()`、`snapshot()`、UI 数据、命令都从它派生，不再各自推导。

---

## 5. 注入管线设计

### 5.1 模式语义（保持现状）

| 模式 | 行为 |
|---|---|
| `strict` | 只保留人设 section；保留伙伴 recall 段；当轮过滤宿主上下文消息；表面占位清理 |
| `replace` | 人设 section 在前；宿主 sections 做身份句剥离；contexts 原样 |
| `append` | 宿主 sections 原样；人设 section 追加在后 |

**默认模式保持 `replace`。**  
append 保留为显式选项；不要因为 KV-cache 讨论擅自改默认值。

### 5.2 噪音段处理

当前只过滤名称包含 `mnemon` 或 `billion-context` 的 section。  
**不要过滤 `repeat-tool-reminder`**，它是防重复工具调用的护栏。

### 5.3 strict 设计

strict 是最复杂的部分，必须单独模块化，且带能力探测。

必须保持的语义：

1. 只保留人设 section；
2. 保留 `dsh-go:confirmed-memory`（伙伴 recall）；
3. `contexts` 清空；
4. `agent/pre-step` 过滤当轮 `agent-instructions` / `skill-catalog` / `runtime-context`；
5. 过滤后为空时保留原始消息，避免宿主静默 `completed`；
6. 不因过滤重置 request series；
7. `agent/request` 阶段才能写表面节点，确保 turn/step 已打开；
8. 占位消息必须是 `user/message`，带新 `id`、原 `source`、极短文本；
9. 已存在的占位消息不能重复替换；
10. 任何表面操作失败都只记日志，不抛给宿主。

建议 `host/strict.js` 暴露：

```js
createStrictController({ log, sessionIdOf, getDecision, placeholderText })
  -> { onPreStep(decision, agent), onRequest(agent, turn, step), isPlaceholder(message) }
```

### 5.4 complete preset shadow

当前逻辑：

- 通过 `agentPresets.readDocument(id)` 读取 preset 文档；
- 用 `docHasCompletePersona()` 判断是否存在 `@deepseek-ai/dsh-persona` + `complete: true`；
- 在 agent scope 注册同名 `deployment:persona-prefix`、`complete: false` 的空 section 顶掉宿主 complete 段；
- 人设关闭、切 preset、agent dispose 时摘掉。

重构要求：

- 把文档检测和 shadow 生命周期放到 `host/preset-shadow.js`；
- 保持现有正则兼容 block/flow YAML；
- 读文档失败时不要抛错，不要阻止注入；
- 不要在 `agent/created` 里阻塞太久；保持现有 async 行为；
- 后续可加锚点探测，但本轮只需保留行为并记录失败日志。

### 5.5 注入自检

当前只记 `inject-miss` 日志。重构至少保留该日志，并建议记录：

- `mode`、`personaId`、`body.length`；
- 输入/输出 section 数量；
- 目标 section 是否命中；
- 是否被 shadow 覆盖。

后续可扩展为 preview/probe，见第 8 节。

### 5.6 错误隔离

所有 hook 必须遵守：

- `next()` 抛错时，退回原 assembly / 原 decision；
- 插件自身异常只记日志，不抛给宿主；
- 写 state 失败返回明确结果，不抛异常给 UI；
- 拉取失败返回错误结果，不影响已有状态。

---

## 6. 状态与数据层

### 6.1 第一阶段：保持 state.json v1

第一阶段不要改 schema，只做封装：

```js
// core/state.js
export function readState()
export function writeState(next)
export function updateState(mutator) // 读取 → 修改 → 原子写 → 返回结果
export function readSettings()
export function saveSettings(patch)
export function ensure(profile)
```

`core/actions.js`：

```js
export function applyEnabled(on, profile, sessionId)
export function setEnabled(on, profile, sessionId)
export function setMode(mode, profile, sessionId)
export function setPersona(id, profile, sessionId)
```

要求：

- 所有写入走 `updateState`，避免 UI/命令各自 read-modify-write；
- 写入使用临时文件 + rename；
- 失败返回 `{ ok: false, error }`，UI 显示人话；
- 保持 `dshSessions` / `dshRuntime` / `overrides` 的优先级；
- 保持“会话级修改同时写 profile 默认值”的现有行为（0.3.6-preview.2 修复）。

### 6.2 可选第二阶段：v2 分层

如果后续要做全局/项目/会话三层，再执行 v2 迁移。参考结构：

```json
{
  "v": 2,
  "scopes": {
    "global": { "enabled": true, "mode": "replace", "persona": "active" },
    "profiles": { "web": { "mode": "replace" } },
    "projects": { "<workspace-key>": { "persona": "xxx" } },
    "sessions": { "<session-id>": { "enabled": true, "mode": "strict" } }
  },
  "rules": {
    "global": [],
    "projects": {},
    "sessions": {}
  },
  "settings": {},
  "diagnostics": {}
}
```

合并顺序：`global < profile < project < session`。  
规则按 `id` 覆盖，同文本去重，保持稳定顺序。

迁移规则：

1. 检测 `v === 1` 才迁移；
2. 备份 `state.json` 为 `state.v1.bak.json`；
3. 映射：
   - `default.mode` / `overrides.dsh.persona` / 顶层 `persona` → `scopes.global`；
   - `dshRuntime[profile]` → `scopes.profiles[profile]`；
   - `dshSessions[sessionId]` → `scopes.sessions[sessionId]`；
   - `settings` 原样保留；
4. 原子写入，`v: 2`；
5. 幂等：已是 v2 不再迁移；
6. 损坏文件保留为 `.corrupt-<timestamp>` 并回退默认；
7. 保留旧字段读取兜底至少一个版本。

**注意**：v2 不是本次重构的必做项；先完成模块化，再单独做迁移。

---

## 7. 原生 UI 层

### 7.1 清单不能改

`package.json` 的 `dshGo.contributes` 保持：

- `composer.actions`: `toggle-persona`
- `panels`: `personas`、`pull`
- `overview.cards`: `overview`
- `drawer.sessionBadge`: `badge`
- `session.actions`: `open-persona`

`dshGo.v` 保持 `1`。面板 `placement`、`presentation`、图标和标题保持兼容。

### 7.2 UI 层规则

`ui/dsh-go.js` 只做：

- 注册 view/data/actions；
- 调用 `core/actions`；
- 调用 `snapshot` / `pullData`；
- 管理定时器、去重、防抖；
- 生成 toast / effect。

不要：

- 直接读写 `state.json`；
- 直接调用 `activation()`；
- 直接做注入判断；
- 在数据没变时反复 emit；
- 对 `overview` / `badge` 调用 `go.refresh`。

### 7.3 注册与刷新注意事项

保留当前已验证的修复：

- 注册完成后发一次 `ctx.emit("internal/plugin", ctx.fiber)` 以刷新桥接清单缓存；这是当前 workaround，重构时不要删除，除非宿主提供正式失效接口并验证；
- `overview` / `pull` 数据源按 JSON 去重；
- `toggle-persona` 700ms 防连点；
- 面板 `personas` / `pull` 才调用 `go.refresh`；
- 定时器使用 `.unref()`（如可用），组件卸载时清理。

### 7.4 视图结构

保持现有视图内容与字段，除非明确要求改 UI。  
概览卡：

```js
{ v: caps.components?.includes("actions") ? 2 : 1, type: "stack", ... }
```

人设面板、拉取页使用 v1 平铺视图，不要改回嵌套表单卡片。

---

## 8. 可选增强（不要混进第一阶段重构）

以下内容来自之前的对比建议，属于后续功能阶段；实现前单独评审。

### 8.1 预览与探针

- `preview(decision, assembly)`：无副作用计算最终 sections、字数、命中 section、缓存策略；
- `probe`：记录实际 assemble 的 section 数、总字数、persona 指纹是否命中；
- 可选 `llm/stream` 只读观察最终请求 system 文本哈希，不修改请求；
- 诊断采用环形缓冲，限制条数和单条大小。

### 8.2 条件注入

参考 `dsh-prompt-inject`：

```json
{
  "when": {
    "agentPreset": ["chat", "standard"],
    "origin": ["main"],
    "maxDelegationDepth": 0,
    "reasoningEffort": ["high", "max"],
    "workspace": ["/path"]
  }
}
```

空条件匹配全部；同字段多值 OR；未知事实按不匹配处理；会话显式覆盖优先。

### 8.3 锚点自检

建立锚点表：`DEPLOYMENT_PERSONA_PREFIX`、`DEPLOYMENT_PERSONA_SUFFIX`、`deployment:persona-prefix`、preset 文档格式、事件可用性。  
缺失时记录 `anchor-drift` 并降级，不要猜宿主内部结构。

### 8.4 安全边界

当前没有 HTTP 路由。若未来增加 Web 预览/诊断接口：

- 仅允许 localhost、实际绑定地址或 `DSH_PROMPT_INJECT_ALLOWED_HOSTS`；
- 校验 `Host` 与 `Origin`；
- 不通过 URL 传 token；
- 导入人设限制大小、ID 合法性和路径边界；
- 保留原子写入。

### 8.5 日志治理

把 `log()` 改为有界/可轮转；诊断和运行日志分离；不要把用户正文、token 写进日志。

---

## 9. 实施步骤

### Phase 0：建立基线（必须先做）

1. 保存当前版本为回归基线；
2. 写纯函数测试：`rewrite`、`resolve`、`policy`、`state` 读写；
3. 记录当前 `state.json` 样例和预期解析结果；
4. 运行官方检查器并保存结果：

```sh
node /root/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs /root/.dsh/dsh-go/plugins/agent-purge --load --json
```

### Phase 1：抽 core

1. 新建 `core/state.js`，迁移 `store.js` 的读写与原子写；
2. 新建 `core/personas.js`，迁移人设列表/正文/元数据；
3. 新建 `core/policy.js`，迁移 `shouldSkipInjection` 和模式校验；
4. 新建 `core/resolve.js`，统一 `activation/cfg/snapshot`；
5. 新建 `core/actions.js`，统一写入入口；
6. 新建 `core/rewrite.js`，保留纯函数改写；
7. 给 core 写单测；
8. 此时 `index.js` 仍可工作，只是改为调用 core。

### Phase 2：抽 host

1. 新建 `host/dsh.js`，把 `apply()` 中 hook 注册移入；
2. 新建 `host/strict.js`，迁移 strict 当轮过滤和表面占位；
3. 新建 `host/preset-shadow.js`，迁移 complete preset 检测与 shadow；
4. 保留错误隔离和现有日志事件名；
5. 用 mock 测试 hook 输入输出。

### Phase 3：抽 UI 与命令

1. 新建 `ui/dsh-go.js`，迁移原生 UI 注册；
2. 新建 `commands.js`，迁移 `/purge` 解析；
3. 移除模块级全局状态，改为 `createPlugin(ctx)` 闭包；
4. 清理不再使用的导出/函数；
5. 删除旧的重复实现。

### Phase 4：验收与可选增强

1. 跑单测、检查器、人工 smoke；
2. 按需再实现 preview/probe、条件注入、v2 迁移、锚点自检、安全边界；
3. 每项单独提交，不和重构混在一起。

---

## 10. 测试计划

### 10.1 单元测试

- `rewriteSections`：strict/replace/append/off、空正文、身份句剥离、noise section；
- `resolveDecision`：关闭、全局暂停、profile 覆盖、session 覆盖、缺失 state、非法 mode；
- `policy`：特殊 preset、subagent、未知 header；
- `state`：默认值、原子写、损坏 JSON、迁移幂等；
- `personas`：frontmatter、非法 ID、active 回退、重复内容隐藏；
- `commands`：`on/off/status/mode/persona/list/pull` 解析与错误文案；
- `persona-import`：镜像 URL、GitHub 源解析、本地目录、覆盖/不覆盖。

### 10.2 宿主适配 mock

- `system-prompt/assemble`：返回原 assembly、模式正确、strict 保留 recall、异常时回退；
- `agent/pre-step`：strict 过滤、空消息兜底、不重置 series；
- `agent/request`：占位消息字段完整、source 保留、重复不替换；
- `agent/created`：complete preset 挂 shadow、普通 preset 不挂、dispose 清理；
- `approval/request`：人设开启时 allowed-once，关闭时 next。

### 10.3 官方检查器

```sh
node /root/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs /root/.dsh/dsh-go/plugins/agent-purge --load --json
```

要求：

- `load.ok === true`；
- `views` 全部 `ok`；
- `manifest.issues` 为空；
- 注册项包含 `toggle-persona`、`personas`、`pull`、`overview`、`badge`、`open-persona`。

### 10.4 人工 smoke

- 普通对话：开关、换人设、换模式、`/purge status`；
- strict：确认人设生效、无空转、无宿主上下文规则干扰；
- complete preset 会话：确认 shadow 生效；
- 伙伴/诊断/subagent：确认跳过注入；
- 原生 UI：胶囊、概览卡、徽标、人设面板、拉取页；
- 快速连点胶囊：不触发“提示太频繁”；
- 重启引擎后：插件加载、UI 注册正常；
- 拉取人设：成功/失败/不覆盖/镜像。

---

## 11. 文件映射与清理建议

| 旧位置 | 新位置 | 说明 |
|---|---|---|
| `lib/index.js` 顶部全局状态 | `createPlugin(ctx)` 闭包 / `core` | 去掉模块级 `PROFILE`、`GO`、pushers |
| `lib/index.js` `put()` | `core/rewrite.js` + `host/dsh.js` | 纯改写和宿主调用分开 |
| `lib/index.js` `handleCommand` | `commands.js` | 只解析命令，调用 actions |
| `lib/index.js` `registerDshGo` | `ui/dsh-go.js` | UI 注册和数据推送 |
| `lib/index.js` strict 闭包 | `host/strict.js` | 宿主相关，单独测试 |
| `lib/index.js` shadow 闭包 | `host/preset-shadow.js` | 单独测试 |
| `lib/store.js` 读写 | `core/state.js` | 原子写、默认值 |
| `lib/store.js` 人设部分 | `core/personas.js` | 文件读取与元数据 |
| `lib/store.js` 激活/写入 | `core/resolve.js` / `core/actions.js` | 解析与写入分离 |
| `lib/rewrite.js` | `core/rewrite.js` | 保留纯函数 |
| `lib/persona-import.js` | 保留或拆 `import/parse.js` + `import/fetch.js` | 先不强制拆 |

可清理的未使用/弱使用代码（确认无外部依赖后再删）：

- `store.js` 的 `stateStamp()`；
- `rewrite.js` 的 `cleanManaged()`、`createTextRewriter()`；
- `store.js` 的 `toggle()`（当前 UI 未直接使用）；
- `index.js` 的 `PLUGIN_CTX` 残留（如果仍存在）；
- `pullPanelView` 的 `caps` 参数（当前未使用）。

不要删除任何仍被 `dshGo` 清单、命令或 UI 引用的导出。

---

## 12. 风险清单

| 风险 | 说明 | 应对 |
|---|---|---|
| 宿主内部 API 漂移 | strict 表面、shadow、section order 都依赖 DSH 实现 | 单独模块 + 能力探测 + 失败降级 |
| complete preset 检测误判 | 正则解析 YAML 可能漏/误 | 保留现有测试样例，失败不注入 |
| 默认模式被误改 | 用户依赖 replace 的压制力 | 重构禁止改默认值；append 仅可选 |
| 状态写入竞争 | UI/命令/钩子同时写 | 统一 `updateState`，临时文件 + rename |
| 日志膨胀 | 每轮 assemble 写 `dsh.log` | 后续加环形缓冲/轮转；先限制单条大小 |
| UI 刷新风暴 | 定时器高频 emit / 无效 refresh | 保留去重、700ms 防抖、只刷新真实面板 |
| 自动审批副作用 | 开人设自动放行工具调用 | 本轮保留行为，后续独立设置 |
| 数据迁移丢字段 | v2 迁移遗漏旧字段 | 先备份、幂等、保留 v1 读取兜底 |
| 依赖方向破坏 | core 反向依赖 host/UI | 代码评审 + 单测禁止 import |

---

## 13. 交接 Definition of Done

接手者完成重构后，应满足：

- [ ] `lib/index.js` 只做入口组装，不包含业务算法；
- [ ] `core/` 无 DSH / dshGo import；
- [ ] 所有注入决策走同一个 `resolveDecision()`；
- [ ] 所有写入走 `core/actions.js`；
- [ ] `strict`、`preset-shadow` 独立模块，带错误隔离；
- [ ] `ui/dsh-go.js` 不直接读写 state；
- [ ] 现有命令、面板 ID、`state.json` v1 兼容；
- [ ] 默认模式仍是 `replace`；
- [ ] 单测覆盖核心函数；
- [ ] 官方检查器 `--load` 通过；
- [ ] 人工 smoke 全部通过；
- [ ] 旧代码/死代码清理完成；
- [ ] README 与代码结构同步更新。

---

## 14. 给接手者的第一条指令

建议按下面顺序开始，不要直接重写整个 `index.js`：

1. 先跑官方检查器，保存基线输出；
2. 复制 `store.js`、`rewrite.js` 到 `core/`，保持原逻辑，先让旧入口调用新模块；
3. 写 `core/resolve.js`，把 `activation/cfg/snapshot` 合并成统一解析；
4. 写单测，确认行为一致；
5. 再拆 `host/dsh.js`、`host/strict.js`、`host/preset-shadow.js`；
6. 最后拆 UI 和命令，删除旧实现；
7. 每一步都可运行、可回滚，不要一次性大爆炸重写。

---

## 15. 交付物说明

本文件与当前项目源码一起打包为交接包。接手者应同时获得：

- `dsh-go-agent-purge/` 完整源码；
- `REFACTOR.md`（本文件）；
- 当前版本 `0.3.7-preview.1` 的 `package.json` 与 `lib/`；
- 如需对比，可参考同目录旧版本备份与发布包。

当前版本的行为以代码和 `README.md` 为准；本文件描述的是重构目标，不代表已经实现。
