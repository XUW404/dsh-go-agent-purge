# dsh-go-agent-purge

把 [agent-purge](https://github.com/ZiChuanLan/agent-purge) 带到 dsh-go 手机 App：
一份可热切换的人设，注入 DSH 的系统提示词。逻辑跑在 dsh-go 本机引擎里，界面由
dsh-go 用原生组件绘制（面板、胶囊、概览卡）——这不是独立 App。

人设文件与插件包**分离**：插件只带一份中性起步模板，其他人设存放在手机存储的
`/sdcard/Download/DSH-Go/人设/`（没有手机存储或设置了 `AGENT_PURGE_HOME` 时回退到
`~/.agent-purge/personas/`）。目录在共享存储里，MT 管理器、系统「文件管理」等第三方工具
可以直接查看、修改、覆盖或添加 `.md` 文件；也可以通过独立的「拉取人设」页面、
`/purge pull` 或在面板里点「导入人设」选择手机文件导入，默认地址与 agent-purge 一致：
`ZiChuanLan/some-magic`。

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
- 本地预览版在正式版本后加预览序号：`0.3.6-preview.1`、`0.3.6-preview.2`、`0.3.6-preview.3`、`0.3.6-preview.4`、`0.3.6-preview.5`、`0.3.6-preview.6`、`0.3.6-preview.7`、`0.3.7-preview.1`、`0.3.7-preview.2`、`0.3.7-preview.4`、`0.3.7-preview.7`、`0.3.7-preview.8`……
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

首次安装后数据目录的 `active.md` 是中性模板；旧版本留在 `~/.agent-purge/personas/` 的人设
会在首次启动时自动补齐到新目录（只补缺失文件，不覆盖新目录里已改过或新建的文件，
旧目录保留作备份）。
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

拉取的人设写入当前人设目录（默认 `/sdcard/Download/DSH-Go/人设/<id>.md`），可在面板里直接点选切换。

在每个对话的「人设」面板：
- 「复制路径」把当前人设目录复制到剪贴板；复制后到 MT 管理器 / 系统文件管理粘贴即可打开。
  dsh-go 插件协议不能直接拉起第三方文件管理器，所以不再保留重复的「打开目录」按钮。
- 协商到 `files` 能力时会出现「导入人设」，可以用系统文件选择器一次选最多 4 个 `.md`
  写入人设目录，同名 id 默认覆盖。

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
/sdcard/Download/DSH-Go/人设/   # 默认人设目录（手机共享存储，第三方文件管理器可读写）
├── active.md              # 默认人设（首次为中性模板）
└── *.md                   # 拉取、导入或手动复制的人设，与插件包分离

~/.agent-purge/            # 或 $AGENT_PURGE_HOME（设置后 personas 也留在 HOME 下）
├── state.json             # 开关 / 模式 / 人设 / 镜像设置
├── personas/              # 旧路径：首次启动会自动补齐到新目录，保留作备份
└── dsh.log                # 运行日志
```

人设文件不由插件包分发；在线拉取后保存在数据目录，升级插件不会丢。
想复用桌面版 agent-purge 的人设，直接把 `state.json` 拷到 `~/.agent-purge/`，把 `personas/`
里的人员文件放进 `/sdcard/Download/DSH-Go/人设/` 即可（或放进旧目录后重启引擎自动补齐）。

## 项目结构

```
.
├── lib/
│   ├── index.js             # 插件入口：apply、定 profile、组装 host / commands / ui
│   ├── commands.js          # /purge、/ap 命令解析与执行
│   ├── persona-import.js    # 在线拉取 / 本地导入人设
│   ├── core/                # 纯逻辑，不依赖 DSH / dsh-go
│   │   ├── paths.js         # 插件包与数据目录路径常量
│   │   ├── diagnostics.js   # 有界运行日志
│   │   ├── state.js         # state.json 读写、原子写、默认值（v1 结构）
│   │   ├── personas.js      # 人设文件读取、列表、元数据、frontmatter
│   │   ├── policy.js        # 跳过规则、模式校验、审批策略、原因码文案
│   │   ├── resolve.js       # resolveDecision 统一解析（含 activation / cfg / snapshot）
│   │   ├── actions.js       # 统一写入口：applyEnabled / setEnabled / setMode / setPersona
│   │   └── rewrite.js       # 纯 section 改写 + provenance + 噪音段过滤
│   ├── host/                # DSH 宿主适配
│   │   ├── dsh.js           # hook 注册与实现（approval / pre-step / request / assemble 等）
│   │   ├── strict.js        # strict 当轮消息过滤 + 会话表面占位
│   │   └── preset-shadow.js # complete:true persona preset 检测与 shadow 挂摘
│   └── ui/
│       └── dsh-go.js        # 原生界面注册、数据推送、去重、防抖
├── templates/
│   └── neutral.md           # 中性起步模板
├── test/                    # 单元测试 + 宿主适配 mock 测试（node --test）
├── cordis.patch.yml         # DSH bundle patch
├── install.sh               # 本机一键安装脚本
├── package.json
├── LICENSE
└── NOTICE.md
```

依赖方向：`index.js` → `commands.js` / `ui/dsh-go.js` / `host/dsh.js` → `core/*`。
`core/` 不 import 任何 DSH / dsh-go API；`ui/` 不直接读写 `state.json`，只调用
`snapshot()` / `badgeStates()` / `core/actions.js`。

## 开发与测试

```sh
node --test
# 或 npm test
```

测试用 Node 内置 test runner，不依赖额外包。每个测试文件用临时 `$AGENT_PURGE_HOME`
隔离数据目录，不会碰真实的 `~/.agent-purge`：

- `rewrite`：strict / replace / append / off、身份句剥离、噪音段、provenance 防叠加
- `policy`：特殊 preset、subagent、未知 header、审批放行条件
- `resolve`：关闭、全局暂停、profile 覆盖、会话覆盖、非法 mode、跳过规则
- `state`：默认值、原子写、损坏 JSON 回退、settings 合并
- `personas`：frontmatter、非法 ID、active 回退、重复内容隐藏、显示名截断
- `commands`：`on/off/status/mode/persona/list` 解析与错误文案
- `persona-import`：镜像 URL、GitHub 源解析、本地目录、覆盖/不覆盖
- `host`：assemble / pre-step / request / created / disposed / approval 的 mock 行为

## 更新记录

- **0.3.7**（正式版；第二轮全景排查）：
  - 修复「保存人设」会凭空虚建文件：`savePersonaBody` / `savePersonaMeta` 先确认人设文件存在，已删除/改名的人设保存时提示「人设文件不存在」，不再新建空文件。
  - 修复空人设文件被当成不存在、带 UTF-8 BOM 的人设读正文时把 YAML 头一起显示、块式 YAML（`description: >-`）和 `tags:` 列表在保存元数据时被写坏或丢失；现在只替换 name/description，保留其余字段和结构。
  - 缺失的具名人设不再借用 active 的 name/description/order；同字数但内容不同的人设不再被误判为重复而隐藏 active；人设判重改用全文 SHA-256。
  - 插件重载/重启引擎后同名 fiber 不再被 apply 去重挡住；卸载时清理桥接与编辑器草稿、提示限流时间。
  - `state.json` 缺失时快照与注入判定一致（都判为未开启，不把默认值当开启）；无变化的 `setEnabled` 不再反复重写 state.json。
  - strict 模式的伙伴 recall 保留段纳入同一次改写，修复 strict 切回 replace 后 provenance 失配导致人设段重复；`dsh-go:confirmed-memory` 在任何模式下都保留。
  - 拉取来源、镜像在保存设置前校验，非法值不再落盘；`/purge pull` 与「拉取设置」页共用同一份默认来源/镜像/覆盖开关；取消弹窗不再回 toast（避免 App 无手势诊断）；提示文本统一按码点截断（emoji 不再被劈开）。
  - 详情页/正文分段按 App 的 UTF-16 长度上限切分，超长说明与正文都有截断兜底；列表最多 50 项；详情/面板补全缺失标记与空正文的回退显示。
  - 人设列表只列出可选中/可保存的合法 id；`readme-*.md`、`license-*.md` 等说明文件导入时跳过。
  - 运行日志 `dsh.log` 超过 256 KB 自动保留后半段；新增状态缺失、YAML 保留、BOM、重载去重等回归测试。

- **0.3.7-preview.15**（全景排查修复；根治「提示太频繁」诊断）：
  - **「提示太频繁，已略过 /runtime/personas/effects」**：App 对同一插件 2 秒内的第二条 `toast` 会丢弃并记一条诊断。之前「复制路径」「复制全文」既返回 `copy`（App 自己会弹「已复制」）又附带一条 `toast`，一次点击就产生两次提示；现已去掉重复的 `toast`，并在插件侧按同样的 2 秒窗口给所有 toast 加上限流，不再触发该诊断。
  - 人设目录迁移改为**只做一次**：首次升级补齐旧目录人设后写 `.personas-migrated` 标记；之后用户在手机目录里删除的人设不会在重启时被旧目录补回来。目标目录本来就有 `.md` 时不再搬旧文件。
  - 修复文件选择器导入：跳过 README / LICENSE / 非 `.md`；支持 `Uint8Array` 读取结果；带 UTF-8 BOM 的文件落盘时去 BOM，避免 frontmatter 和正文解析错位。
  - 切换到已删除或不存在的人设时提示「人设文件不存在」，不再把无效 id 写进 state；`/purge persona` 同样校验。
  - 人设字数字段统一按码点（emoji 不再算 2 个）；名字/说明弹窗保留超过上限的原文，不再在保存名称时静默截断长说明。
  - 详情页给超长说明加字节上限兜底（原先只兜底正文），避免整个视图超过 App 32 KiB 被拒。
  - 每次读快照不再附带全量人设列表（由面板单独读取）；拉取页只数文件名；右侧徽标只看开关，不再为每个会话读一遍完整人设正文。
  - 同一 Cordis fiber 重复 `apply` 时直接跳过，避免二次注册替换数据流。
  - 正文编辑器在返回详情时清掉内存草稿和页码，外部改过人设后重新打开会看到最新内容；原子写失败时清理临时文件。

- **0.3.7-preview.14**（删掉重复的打开目录、恢复会话状态徽标）：
  - 删除「打开目录」按钮和 `openFileManager` 处理函数：它和「复制路径」做的是同一件事（复制路径），人设目录已经在手机共享存储，直接用文件管理器打开即可。
  - 恢复右侧栏会话列表的「人设开 / 人设关」徽标（`drawer.sessionBadge`），按会话分别显示当前开关状态；此前 preview.11 为规避徽标数据流导致的历史诊断记录把它移除了，现有数据流加上了重复注册保护。
  - 人设面板仍保留「复制路径」和（有 `files` 能力时的）「导入人设」。

- **0.3.7-preview.13**（人设目录搬到手机存储、可导入、正文同页多段编辑）：
  - 默认人设目录改为 `/sdcard/Download/DSH-Go/人设/`，MT 管理器、系统文件管理等可以直接查看、修改、覆盖、添加 `.md`；设置了 `AGENT_PURGE_HOME` 时仍留在测试/自定义目录。首次启动会把旧 `~/.agent-purge/personas/` 中缺失的人设补进来，不覆盖新目录已有文件，旧目录保留作备份。
  - 人设目录位于手机共享存储，可直接用文件管理器打开、修改、覆盖、添加 `.md`；面板里的「复制路径」用于复制目录路径。
  - 人设面板在协商到 `files` 能力时新增「导入人设」，用系统文件选择器一次最多选 4 个 `.md`，解析后原子写入人设目录，同名 id 覆盖；旧 App 不显示该按钮。
  - 「修改正文」改为按 JSON 转义后的 UTF-8 字节安全分块（每块 ≤1000 字且提交值 <4096 字节），同一页并排最多 8 段（常见 5000 字人设一页看完）；每段独立「保存本段」，避免整篇提交超限；输入草稿在翻页/返回详情时自动写盘，编辑期间保持打开时的分块边界不乱跳。

- **0.3.7-preview.12**（修复「复制路径 / 打开目录」点击报错，按钮文案改四字）：
  - 修复 preview.11 的存储路径两个按钮点击后提示「插件还没处理这一项 / 出错了」的问题：上一版只加了按钮，漏了在 `personas` 面板的 `actions` 里注册 `copyStoragePath` 与 `openFileManager` 两个处理函数，桥接返回 `no-handler`，App 记成 `/runtime/personas`。现已补上：点「复制路径」把 `/root/.agent-purge/personas` 复制到剪贴板并提示「已复制」；点「打开目录」跳到 App「引擎」页，用页面里的「在文件管理器中查看」打开目录（需开启目录共享 / SAF 授权）。
  - 存储路径区按钮文案由「复制存储路径」「文件管理器打开」简略为四个字：「复制路径」「打开目录」，不再被截断出省略号。
  - 「修改正文」页的底部按钮同样缩短为「返回详情」「重新载入」。
  - 新增两条单元测试，覆盖两个新动作的返回值。

- **0.3.7-preview.11**（存储路径、正文编辑器重做、清除 `/runtime/badge` 报错）：
  - 「人设 N 个 · 点一行切换」下方新增存储路径区：直接显示存储目录（默认 `/root/.agent-purge/personas`），并提供「复制存储路径」和「文件管理器打开」两个并排按钮（后者跳转到 App「引擎」设置页的「在文件管理器中查看」，可通过 MT 管理器 / Material Files 等支持 SAF 的文件管理器访问）。用其他文件管理器打开时需在 App 设置里开启「工作区共享」或按系统引导挂载 SAF（Android 11+ 普通应用无法直接读 `/root` 系统路径）。
  - **重做「修改正文」**：不再弹出只能单行显示、按字数硬切 3 段且只能改前 1350 字的窄弹窗；改为专用的多行表单编辑面板——**8 行多行输入框** + 按 900 字分段「上一段 / 下一段」切换 +「保存本段」（只替换当前段，其它段落原样保留），保存后自动刷新详情页。
  - **根治 `/runtime/badge`「插件已停用或找不到」**：大范围核查了桥接与 App 源码，确认该报错来自 `drawer.sessionBadge` 实时数据流——插件热重载或启动两次 `apply` 时，桥接会对已注册的徽标流执行 `feed.stop("not-found")` 给 App 发 `end(not-found)`，而 App 的 `NativeDiagnosticsController` **只记录问题、从不删除已恢复的旧问题**（重启引擎也不清 App 内存）。因此移除该实时徽标数据流，彻底杜绝这类流断开报错。

- **0.3.7-preview.10**（去掉详情页的「插件内容」内框）：
  - 「人设详情」改为**纯 v1 视图**（去掉根节点 `v: 2`）：App 只对 `v: 2` 插件视图绘制带「🧩 插件内容」标题的内框，切回 v1 后这层内框彻底消失，按钮也恢复为无边框浅灰胶囊样式；页面只剩原生面板自带的一层薄署名外框。
  - 说明、正文改为清晰的「【说明】」「【正文】」标题行 + 正文原样分段展示（`#`、换行按原文保留，最长 5542 字人设可完整显示，不再截断）。
  - 删除了不再使用的 `lib/core/title.js`（运行时改写插件标题会触发徽标流 `not-found`）。

- **0.3.7-preview.9**（按反馈重做「人设详情」）：
  - **彻底移除离线画布**：详情页不再走 WebView 画布，改回纯原生面板 `persona-detail`，不会再出现「画布多次异常，已暂时停用」或画布熔断后跳到回退页的提示；同步移除了 `canvas` 能力和 `canvas-detail` 资源目录。
  - **说明框 / 正文框重新做**：说明和正文各自放进独立的中性浅灰圆角框（`stack` 配 `card: surface`），框内第一行就是加粗的「**说明**」「**正文**」标题，不再是之前没标题、分不清是什么的蓝底提示框。
  - **按钮恢复并排**：「设为当前 / 复制全文」一组并排，「修改说明 / 修改正文」一组并排，不再四个按钮竖向堆叠。
  - **正文原样 + 全文显示**：正文用纯文本 span 渲染（不走 Markdown 解析，`#`、`**`、反引号和换行全部按原文字符保留），按 ≤1800 字连续分段显示，不再截断成 3600 字。保存说明或正文后会自动刷新详情视图。

- **0.3.7-preview.8**（修复预览 7 的两处 bug）：
  - 画布就绪握手修复：页面不再发送高度（0 会被 App 判成 `invalid-height`），并在会短暂变空的容器外显示加载提示；避免 5 秒内等不到有效 `ready` 触发 `readyTimeout`，两次就熔断为「画布多次异常，已暂时停用」。
  - 修复「插件已停用或找不到 /runtime/badge」：移除了运行时改写插件 `package.json` 标题的逻辑（改标题会改变桥接的 stamp，使所有数据流以 `not-found` 结束，徽标、画布等一起失效）。标题固定为静态的「人设·replace」。
  - 为画布详情页声明并实现原生回退面板 `persona-detail`：画布不可用或熔断时 App 会退化为有框但完整可用的详情面板，不再只剩停用提示。

- **0.3.7-preview.7**：
  - 「人设」页不再单独占一行「说明」：说明并入「详情与修改」这一行（`list` 的副标题），`keyValue` 只保留人设 / 状态 / 模式 / 字数四行，整体更紧凑。
  - 「人设详情」改为**离线画布页面**（`canvas`）：不再经过原生面板的 `PluginFrame`，最外层的插件署名卡片框彻底去掉，内容直接铺在页面里。
  - 详情页顶部先放「设为当前 / 复制全文」，再放「修改说明 / 修改正文」；说明与正文各自用一个细边框盒子包住，正文使用等宽字体、全文完整显示（压缩传输，不再截断成 3600 字）。

- **0.3.7-preview.6**：
  - 去掉 `list` 井底框（深灰底色与插件卡片颜色不一致、行高 52dp 过大）：信息区改回透明的 `keyValue`，行间距恢复 8dp、与卡片同色无内框。
  - `keyValue` 允许值自然换行显示，不再手动截断说明成省略号；顶部人设名称去掉「· 字数」后缀并收窄，短值不再换行。
  - 「详情与修改」保留为下方独立的单行跳转入口，点它进入第三页查看/修改。

- **0.3.7-preview.5**：
  - 修复「状态 / 模式 / 人设 / 说明」等行右侧文字被挤到换行的问题：`keyValue` 左右各占 50% 宽，短标签白白占一半宽度；现改为用紧凑 `list` 行承载（左侧标签只占自身宽度，右侧 `trailing` 最多可占 140dp 且强制单行显示），右侧预留空间更大，尽量一行显示全。
  - 同步精简概览卡、人设面板信息区与详情页信息区；概览卡人设去掉「· xx 字」拼接，避免超长。

- **0.3.7-preview.4**：
  - 「人设」页恢复原来的平铺布局：在「字数」下面加回「说明」一行（左「说明」右摘要），只取第一行并限制宽度，**只占一行、过长省略不换行**；「说明」下面紧贴一个单行跳转键「详情与修改」（不带副标题和多余文字），点一下进入详情页。
  - 「人设详情」第三页改为纯 v1 平铺视图，彻底去掉「插件内容」内框、`tabs` / `form` 大框和重复标题，间距紧凑。
  - 详情页信息精简为「人设 / 状态 / 模式 / 字数」四行短值（右栏不会再因括号重复名称而换行），说明和正文用普通正文直接展示；修改说明、分段修改正文改为干净的弹窗操作，保留「设为当前」「复制全文」。

- **0.3.7-preview.3**：
  - 新增第三页「人设详情」：展示人设名称、ID、状态、字数、完整详细说明，并支持「详情说明」「正文修改」两个页签。
  - 「人设」页顶部的长「说明」字段移除，改为一行跳转提示 + 「人设详情与修改」入口，点一下进入详情页；点「修改说明」可在弹窗里修改名称和完整说明。
  - 「正文修改」页签支持多行编辑人设正文（v2 表单，最多 2000 字），保存后下一轮对话生效；老 App 自动降级为 v1 平铺 + 弹窗/复制全文。

- **0.3.7-preview.2**（基于重构版）：
  - 重构版正式命名为预览 2：`lib/index.js` 只做入口组装，逻辑拆到 `core/`、`host/`、`ui/`、`commands.js`，自带 `test/` 单元测试。
  - 「换人设」这一行右侧的插件标题改为实时显示当前模式（`人设·replace` / `人设·append` / `人设·strict`），切换模式后自动同步。
  - 「人设状态」概览卡改为紧凑 v1 平铺视图：去掉 v2 的「插件内容」内框和大号 metric，改为「状态 / 模式 / 人设」三行小字 + 开关按钮。

- **0.3.7-preview.1**：
  - 修复原生界面偶发报「插件已停用或找不到 /runtime/badge、/runtime/overview」：`dshGo` 注册完成后主动触发一次 `internal/plugin`，让桥接的插件清单缓存立即失效并重新扫描，避免注册时桥接仍使用启动早期的旧清单而把 `sessionBadge` / `overviewCard` 判为未声明。
  - 修复原生界面「提示太频繁，已略过 /runtime/toggle-persona/effects」：`overview`、`pull` 两个数据源在数据未变化时不再每 3 秒重复 emit，只有内容变化或强制刷新时才推送。
  - 移除 `pushAll` / `refresh` 对 `overview`、`badge` 的 `go.refresh` 调用：它们是数据源而不是可刷新视图，避免无意义刷新风暴。
  - `personas` / `pull` 面板的刷新只针对真实面板 id，减少无效调用。
  - 为 `toggle-persona` 胶囊增加 700ms 防连点：短时间重复点按直接返回「操作太快，稍等一下」，避免触发桥接调用限流「提示太频繁，已略过」。
  - 内部重构：`lib/index.js` 拆成 `core/`（纯逻辑）、`host/`（DSH 适配）、`ui/`（原生界面）、`commands.js`；统一决策入口 `resolveDecision()` 与写入入口 `core/actions.js`，新增 `test/` 单元测试。对外命令、面板 ID、数据目录、`state.json` v1 与默认模式（`replace`）均保持不变。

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
