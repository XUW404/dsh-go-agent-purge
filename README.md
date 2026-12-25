# dsh-go-agent-purge

把 [agent-purge](https://github.com/ZiChuanLan/agent-purge) 带到 dsh-go 手机 App：
一份可热切换的人设，注入 DSH 的系统提示词。逻辑跑在 dsh-go 本机引擎里，界面由
dsh-go 用原生组件绘制（面板、胶囊、概览卡）——这不是独立 App。

人设文件与插件包**分离**：插件只带一份中性起步模板，其他人设存放在
`~/.agent-purge/personas/`，可以通过独立的「拉取人设」页面或 `/purge pull` 从在线仓库拉取，
默认地址与 agent-purge 一致：`ZiChuanLan/some-magic`。

> 感谢 [ZiChuanLan](https://github.com/ZiChuanLan) 开源 agent-purge 并维护
> [some-magic](https://github.com/ZiChuanLan/some-magic) 人设仓库，让手机上也能一键拉取人设。

## 功能

- `system-prompt/assemble` 瀑布注入人设，支持 `strict` / `replace` / `append` 三种模式
- 输入框上方只保留「人设开关」胶囊，点一下直接切换；「人设状态」卡片精简为一句「人设开 / 人设关」和一个开关按钮；右侧栏会话徽标只显示「人设开 / 人设关」
- 独立的「拉取人设」页面：可填写仓库地址（owner/repo、GitHub URL 或本地目录）、
  GitHub 镜像、是否覆盖已有人设
- 原生面板里开关、改模式、点一行切人设
- `/purge` 命令：`on` / `off` / `status` / `mode` / `persona` / `list` / `pull`
- 在线拉取人设（默认 `ZiChuanLan/some-magic`，也支持其他 GitHub 仓库或本地目录）
- 适配 DSH 0.3 的 `complete:true` persona preset（在 agent scope 挂同名非 complete
  shadow 顶掉，避免宿主在瀑布之后把人设段整段还原）
- 开关语义与 agent-purge 对齐：`dshRuntime[profile].enabled` 独立于模式字段
- 开关、胶囊、主页面卡片、面板和 `/purge on|off` 全部走 `applyEnabled()` 同一个入口；
  每个对话的人设状态单独保存在 `state.json` 的 `dshSessions[sessionId]`，开关只影响当前对话

## 版本约定

- 正式发版按语义版本递增：`0.3.6`、`0.3.7`……
- 本地预览版在正式版本后加预览序号：`0.3.6-preview.1`、`0.3.6-preview.2`、`0.3.6-preview.3`、`0.3.6-preview.4`、`0.3.6-preview.5`、`0.3.6-preview.6`、`0.3.6-preview.7`……
- 正式发版前把 `package.json` 的 `version` 和 `lib/index.js` 的 `REV` 改回正式版本号。

## 安装

插件目录放在 dsh-go 本机引擎的 `/root/.dsh/dsh-go/plugins/agent-purge`。

```sh
# 把项目目录拷到手机后（例如 /sdcard/Download/dsh-go-agent-purge）
cp -r /sdcard/Download/dsh-go-agent-purge /root/.dsh/dsh-go/plugins/agent-purge
cd /root/.dsh/dsh-go/plugins/agent-purge
sh install.sh
```

也可以手动两步：

```sh
mkdir -p /root/.dsh/dsh-go/plugins
cp -r <项目目录> /root/.dsh/dsh-go/plugins/agent-purge
dsh plugin --profile web add /root/.dsh/dsh-go/plugins/agent-purge
```

安装的是指向该目录的依赖，**不要删除**
`/root/.dsh/dsh-go/plugins/agent-purge`。改 `lib/` 代码后需在 App 的「引擎」页重启引擎；
改人设文件下一轮生效。

## 使用

首次安装后数据目录 `~/.agent-purge/personas/active.md` 是中性模板。
打开 **人设 → 拉取人设** 独立页面（对话详情页「插件」页签 / 聊天页插件弹层 / 全部功能），
填好仓库和镜像后提交；也可以执行命令：

```
/purge pull                          # 默认从 ZiChuanLan/some-magic 拉取
/purge pull owner/repo               # 指定其他 GitHub 仓库
/purge pull owner/repo@branch        # 指定分支
/purge pull /path/to/local-dir       # 从本地目录导入
/purge pull --mirror https://gh-proxy.com   # 走镜像
/purge pull --no-overwrite           # 只补缺，不覆盖已有文件
```

拉取的人设写入 `~/.agent-purge/personas/<id>.md`，可在面板里直接点选切换。

其他命令：

```
/purge on | off | status
/purge mode strict|replace|append
/purge persona <id>
/purge list
```

`/purge status` 会显示当前人设、模式、通道与字数。

### 人设来源与镜像

- 默认源：`ZiChuanLan/some-magic`（与 agent-purge 一致）
- 拉取页会把仓库地址、镜像和覆盖开关写入 `~/.agent-purge/state.json` 的
  `settings.pullSource` / `settings.githubMirror` / `settings.pullOverwrite`，下次打开自动回填
- 镜像只替换 GitHub API/raw 地址前缀，例如 `https://gh-proxy.com` 或带 `{url}` 的代理模板
- 拉取不会覆盖 `--no-overwrite` 模式指定的已有文件；默认覆盖（和 agent-purge 一致）
- 没有正文的 Markdown 和 README/LICENSE 等文档会自动跳过

## 三种模式

| 模式 | 结果 |
|---|---|
| `strict` | 系统提示词只剩人设 |
| `replace` | 人设在前，宿主提示词剥掉身份句后跟在后面（默认） |
| `append` | 宿主原样，人设在最后 |

开关与模式是独立字段：关人设保留模式，改模式不会顺带开启人设。
人设开启时审批门自动放行（`allowed-once`），关闭后恢复原状。

### 开关联动

以下入口效果完全一致，点一下就切换，**只对当前对话生效**，不需要再发 `/purge on` 或 `/purge off`：

- 输入框上方「人设开关」胶囊：点一下直接切换（与 `/purge on|off` 写同一个状态）
- 主页面「人设状态」卡片里的开关按钮
- 右侧栏「信息」区域的「人设开关」对话操作
- 人设面板里的「开启人设 / 关闭人设」按钮
- `/purge on` / `/purge off`

切换后会立即写 `state.json` 并刷新当前对话的概览卡、右侧徽标和面板；其他对话保持原状态。下一轮请求开始生效。

## 数据目录

```
~/.agent-purge/            # 或 $AGENT_PURGE_HOME
├── state.json             # 开关 / 模式 / 人设 / 镜像设置
├── personas/
│   ├── active.md          # 默认人设（首次为中性模板）
│   └── *.md               # 拉取或手动导入的人设，与插件包分离
└── dsh.log                # 运行日志
```

人设文件不由插件包分发；在线拉取后保存在数据目录，升级插件不会丢。
想复用桌面版 agent-purge 的人设，直接把 `state.json` 和 `personas/` 拷过来即可。

## 项目结构

```
.
├── lib/
│   ├── index.js           # DSH 插件入口：注入、命令、dsh-go 原生界面
│   ├── store.js           # 数据目录与状态读写
│   ├── rewrite.js         # 人设改写与 provenance（移植自 agent-purge）
│   └── persona-import.js  # 在线拉取 / 本地导入人设
├── templates/
│   └── neutral.md         # 中性起步模板
├── cordis.patch.yml       # DSH bundle patch
├── install.sh             # 本机一键安装脚本
├── package.json
├── LICENSE
└── NOTICE.md
```

## 更新记录

- **0.3.6**（正式版，包含 preview.1 ~ preview.7 全部修复）：
  - 修复 `strict` 模式清理会话表面上下文节点时缺少 `message.id`、写入时机不在已打开 turn/step 内，导致 DSH v4 会话校验抛错
    `format v4 system message id requires a string with content` / `system/message does not match an open turn and step` 的问题。
  - 重做 `strict` 模式：用保留原 `source` 的占位 `user/message` 替换 `agent-instructions` / `skill-catalog` / `runtime-context`，
    不再使用空 `system/message`，避免宿主上下文插件每步重注入、system prompt 投影反复重建以及对话后空转的问题；
    占位消息不会重复替换。
  - `strict` 过滤当轮消息时不再每步重置 request series；过滤后消息为空时保留原始消息，避免宿主静默 `completed` 无回复无报错。
  - 保留 `repeat-tool-reminder`、`approval:policy`、`sandbox:policy` 等操作护栏；`strict` 下保留伙伴 recall 的
    `dsh-go:confirmed-memory` 段。
  - 跳过 `dsh-go-companion` / `dsh-go-companion-full` / `dsh-go-diagnostics` 预设与 subagent 子会话；新增 `inject-miss` 注入自检日志。

- **0.3.6-preview.7**：
  - 重做 strict 模式：不再用空 `system/message` 替换表面上下文节点，而是用**保留原 `source` 的占位
    `user/message`** 替换 `agent-instructions` / `skill-catalog` / `runtime-context`。
    宿主这些上下文插件仍能看到带原 `source` 的可见节点，从而不再每步重注入；模型只看到极短占位文本，
    不触发 `systemPrompt` 投影重建，也不产生表面替换循环。
  - strict 过滤当轮消息时不再设置 `startsRequestSeries`，避免每步重置请求序列破坏 prompt cache 和工具历史；
    若过滤后消息为空则保留原始消息，避免宿主把 turn 静默 `completed`（无模型调用、无报错）。
  - `repeat-tool-reminder` 不再当噪音段过滤；`approval:policy` / `sandbox:policy` 上下文不再删除，
    保留模型操作护栏，减少工具反复失败导致的空转。
  - strict 模式保留伙伴 recall 的 `dsh-go:confirmed-memory` 段，避免 `dshGoRecall.verifyAssembly` 失败。
  - 新增按 preset/会话类型的注入护栏：跳过 `dsh-go-companion` / `dsh-go-companion-full` /
    `dsh-go-diagnostics` 预设以及 subagent 子会话，避免人设污染伙伴/诊断/子代理。
  - 新增注入自检日志 `inject-miss`：人设开启且正文非空但最终 sections 中找不到人设段时记录，便于排查。

- **0.3.6-preview.6**：
  - 修复「使用人设插件对话一段时间后，用户发消息模型不回答、也不报错，一直空转；关掉插件就正常」的问题。根因是 strict 模式在
    `agent/pre-step` / `agent/request` 里把会话表面上的 `agent-instructions`、`skill-catalog`、
    `runtime-context` 节点替换为空 `system/message`。宿主这些上下文插件都通过「会话表面是否还有可见节点」判断是否已经注入：
    节点被替换后它们每一步都会重新生成并注入，插件再替换，形成每步「重注入 → 替换 → system prompt 重建」的无限循环，
    长对话里会话日志和请求开销持续膨胀，最终表现为一直空转、模型无输出也无报错。
  - 改为只过滤当轮 `agent/pre-step` 返回的 messages，不再改写会话表面节点，从根源消除该循环。
  - 增加空消息兜底：strict 过滤后若一条消息都不剩，保留原始 messages，避免宿主在首步空消息时直接把 turn 以 completed 结束（不调模型也不报错）。

- **0.3.6-preview.5**：
  - 修复 strict 模式清理会话表面上下文节点的写入时机错误：原逻辑在
    `agent/pre-step` 里直接 `session.append("system/message", ...)`，但此时新一步的
    `step/start` 尚未写入，DSH v4 的 `system/message` 关系校验要求事件匹配当前已打开的
    turn/step，导致清理事件要么在写入后使会话读取校验失败（`system/message does not
    match an open turn and step`），要么用旧 user 事件的 `turn/step` 缺省成 `1/1` 写出
    同样非法的坐标。
  - 改为把「过滤当轮消息」和「替换会话表面节点」拆开：当轮返回的 `messages` 仍在
    `agent/pre-step` 过滤；表面残留节点的替换延迟到 `agent/request`（此步的 `step/start`
    已写入，payload 带当前 `agent/turn/step`），用当前打开的 `turn/step` 写入合法的
    `system/message` 替换事件，并在需要时保留 `startsRequestSeries` 语义。

- **0.3.6-preview.4**：
  - 修复 `strict` 模式清理会话表面上下文节点时，手工构造的 `system/message`
    缺少 `message.id`，导致 DSH 0.3.0-rc.2 在 v4 会话持久化校验时抛出
    `format v4 system message id requires a string with content` 的问题。
    现在为每条替换消息生成独立的 `id`，与宿主 `createMessage()` 保持一致。

- **0.3.6-preview.3**：
  - `strict` 模式下剥离以 `user` 角色下发的 `agent-instructions`（`AGENTS.md` /
    `CLAUDE.md`）、`skill-catalog`（技能目录）和 `runtime-context`（cwd / agent 身份），
    并把会话表面上已残留的同名节点替换为空 `system` 节点，避免宿主规则或旧上下文
    与人设冲突导致模型仍拒绝（仅影响当轮及之后，不改写原文件）。
  - `agent/pre-step` 在 strict 剥离或切换人设后开启新的 `request series`，
    让宿主投影替换首个 system 节点，避免首轮旧 system 提示残留。

- **0.3.6-preview.2**：修复「当前对话里改的模式/人设不会继承给新对话」：`setMode` /
  `setPersona` 在写 `dshSessions[sessionId]` 的同时同步写 profile 级默认值，已有会话
  仍各用各的，新会话继承最后一次选择；system prompt 变化指纹改用完整配置
  `JSON.stringify(c)`，避免同字数改人设不触发 request series 重置。
- **0.3.6**：修复新对话首页（还没有 sessionId 时）点「人设开关」胶囊会提示
  「先打开一个对话」的问题：首页点击改为直接切换新对话默认开关并 toast 提示
  「新对话默认」；已有对话仍通过 `/purge on|off` 执行，互不影响。
- **0.3.5**：「拉取人设」页面改为和人设面板一致的 v1 平铺视图，彻底去掉 v2 表单
  自带的「插件内容」内框；仓库、镜像和覆盖开关改为通过「修改来源」原生弹窗设置，
  保留底部小字感谢语。右侧栏会话徽标改为读取 `sessionQuery.listSessions()` 和
  `sessions.list()` 中的全部会话，为每个会话独立显示「人设开 / 人设关」。
- **0.3.4**：「拉取人设」页面去掉外层卡片框（`card: plain`）。
- **0.3.3**：优化「拉取人设」页面，参考人设面板的紧凑分组风格，精简说明与表单标签；
  页面底部用 caption 小字加入对上游作者 ZiChuanLan 的感谢语。
- **0.3.2**：人设开关改为按对话独立（`dshSessions[sessionId]`），`/purge on|off`
  和界面按钮只影响当前对话；信息页人设卡片精简为「人设开 / 人设关」+ 开关按钮，去掉
  卡片内的嵌套滚动信息；右侧栏会话徽标只显示「人设开 / 人设关」。
- **0.3.1**：胶囊「人设开关」改为直接发起 `/purge on|off` 命令效果。
- **0.3.0**：去掉独占 `composer.docks` 人设栏，恢复输入框上方「人设开关」胶囊。
- **0.2.8**：从人设面板和概览卡移除拉取入口（只保留独立「拉取人设」页面）；
  去掉不会显示当前状态的静态「人设开关」胶囊，把输入框上方状态条本身做成可点开关；
  右侧栏只保留会话徽标和「换人设」入口。
- **0.2.7**：新增独立「拉取人设」页面（仓库地址、镜像、覆盖开关）；输入框胶囊只保留
  「人设开关」，去掉「换人设」胶囊，改人设在面板/右侧栏完成；主页面新增「人设状态」概览卡，
  右侧栏新增会话徽标与「人设开关」「换人设」对话操作；所有入口统一到 `applyEnabled()`，
  点一下即开关，并实时刷新所有状态显示。
- **0.2.6**：人设文件与插件包分离，仅保留中性起步模板；新增 `/purge pull` 与面板
  「在线拉取人设」按钮，默认从 `ZiChuanLan/some-magic` 拉取，支持 GitHub 仓库、
  `@ref`、子路径、本地目录和镜像；拉取完成时附上对上游作者的感谢。
- **0.2.5**：适配 DSH 0.3 的 `complete:true` persona preset，修复人设被宿主还原覆盖的问题。
- **0.2.2**：手机原生界面重排，状态条/面板显示中文名，开关统一到 `applyEnabled()`。

## 致谢与来源

本项目的注入逻辑、三种模式语义、状态字段与在线拉取行为移植自
[agent-purge](https://github.com/ZiChuanLan/agent-purge)（MIT，作者 ZiChuanLan）。
默认人设仓库为 [ZiChuanLan/some-magic](https://github.com/ZiChuanLan/some-magic)。

特别感谢 agent-purge 的作者和社区，以及所有报告问题、补充适配、提供人设的使用者。
没有上游的持续维护和公开分享，就没有这个 dsh-go 移植版。

## 许可

MIT。详见 [LICENSE](./LICENSE) 与 [NOTICE.md](./NOTICE.md)。
