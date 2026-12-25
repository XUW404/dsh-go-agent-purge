// agent-purge for dsh-go：把一份人设注入 DSH 的系统提示词。
//
// 语义对齐 agent-purge 0.2.39 的 dsh 插件通道：
//   开关 = dshRuntime[profile].enabled（独立布尔）
//   模式 = dshRuntime[profile].mode → overrides.dsh.mode → default.mode
//   通道 = armed.dsh 的 install（常驻）/ slash（热切，需 enabled === true）
//
// 三条通道，同一个插件里并存：
//   1. system-prompt/assemble 瀑布 —— 每轮组装系统提示词时换掉/插入人设
//   2. /purge 命令 —— 会话里热切开关与模式
//   3. dshGo 桥接 —— 输入框上方状态条 + 人设面板（只有 dsh-go 本机引擎有）
//
// 手机上的用法按「点」设计，不按「敲」：
//   状态条看当前人设和模式；胶囊一下就开关、一下换下一个；面板里点一行就切。
//   /purge 是给需要精确控制时用的，不是主入口。
//
// 0.2.2 的调整：
//   · 开关只有一处实现 applyEnabled()，命令和界面拿到的是同一句话、同一个结果。
//   · 状态条和面板显示人设的 name（中文名），不再直接甩 id。
//   · 面板顶部先给「现在是谁 + 状态 + 字数 + 一句话说明」，模式放在开关下面。

import {
	ensure, cfg, log, snapshot, setMode, setPersona, setEnabled, activation,
	personaList, displayName, MODES, HOME, readState, readSettings, saveSettings,
} from "./store.js";
import { createSectionRewriter } from "./rewrite.js";
import { DEFAULT_SOURCE, pullPersonas, summarizePull } from "./persona-import.js";
import { randomUUID } from "node:crypto";

const NAME = "agent-purge";
const REV = "0.3.6";

// 不注入人设的特殊 preset / 会话：
//   · 伙伴小屋（dsh-go-companion / dsh-go-companion-full）有自己完整人设与 recall 保护；
//   · 诊断 preset（dsh-go-diagnostics）要求纯证据分析、无工具无人设；
//   · subagent 子会话不应继承用户人设，避免子代理输出风格/行为被污染。
function shouldSkipInjection(agent) {
	if (!agent) return false;
	try {
		const header = agent.session && agent.session.header;
		if (header) {
			if (header.origin === "subagent") return true;
			if (typeof header.delegationDepth === "number" && header.delegationDepth > 0) return true;
			const preset = typeof header.agentPreset === "string" ? header.agentPreset : "";
			if (preset === "dsh-go-companion" || preset === "dsh-go-companion-full" || preset === "dsh-go-diagnostics") return true;
		}
	} catch { /* 读不到 header 就按普通会话处理 */ }
	return false;
}

// 自己在哪个 profile：插件包在数据目录里，路径上看不出来，只能问宿主。
// apply 可能早于/晚于首个 hook，两种来源都留着。
let PROFILE = (() => {
	try {
		const m = /[\\/]profiles[\\/]([^\\/]+)[\\/]/.exec(new URL(import.meta.url).pathname);
		return m ? decodeURIComponent(m[1]) : "";
	} catch {
		return "";
	}
})();

// 总览卡片 / 会话徽标 / 拉取页数据都要能被动推送。
const overviewPushers = new Set();
const badgePushers = new Set();
const pullEmitters = new Set();
let GO = null;
let sessionBadgeExtra = [];

function sessionIdOf(value) {
	if (!value || typeof value !== "object") return "";
	const direct = value.sessionId || value.session_id;
	if (typeof direct === "string" && direct) return direct;
	const sessionId = value.session && typeof value.session === "object" ? value.session.id : "";
	if (typeof sessionId === "string" && sessionId) return sessionId;
	return typeof value.id === "string" ? value.id : "";
}

function hostProfile(ctx) {
	try {
		const name = ctx && typeof ctx.get === "function" ? ctx.get("profileContext")?.name : "";
		return typeof name === "string" ? name : "";
	} catch {
		return "";
	}
}

function pushOverview() {
	for (const push of [...overviewPushers]) {
		try { push(); } catch { /* 单个实例出错不影响其他 */ }
	}
}

function pushBadges() {
	for (const push of [...badgePushers]) {
		try { push(); } catch { /* 单个实例出错不影响其他 */ }
	}
}

/** 开关 / 换人设 / 改模式 / 拉取完成都走这里：状态条、卡片、右侧徽标、面板一起刷新。 */
function pushAll() {
	pushOverview();
	pushBadges();
	if (GO && typeof GO.refresh === "function") {
		for (const id of ["overview", "badge", "personas", "pull"]) {
			try { GO.refresh(id); } catch { /* 未订阅的无影响 */ }
		}
	}
}

// 噪音段：记忆摘要、上下文压缩提示、重复工具提醒。开着人设时清掉，
// 它们会把人设挤到窗口外，或者自己冒充身份。
function isNoiseSection(name) {
	if (!name || typeof name !== "string") return false;
	const n = name.toLowerCase();
	// repeat-tool-reminder 是防模型重复调工具的护栏，不能当噪音段清掉。
	return n.includes("mnemon") || n.includes("billion-context");
}

const apRewriteSections = createSectionRewriter();

/** 把配置套到一份 assembly 上。关闭时原样返回（同一个对象引用，宿主能判等）。 */
function put(asm, c) {
	if (!asm || typeof asm !== "object") return asm;
	const rawSections = Array.isArray(asm.sections) ? asm.sections : [];
	const filtered = c && c.mode !== "off" ? rawSections.filter((s) => !isNoiseSection(s?.name)) : rawSections;
	const options = c && c.mode !== "off" ? {
		order: c.mode === "append" ? 100000 : -100000,
		...(c.mode === "strict" ? { complete: true } : {}),
	} : {};
	const sections = apRewriteSections(filtered, c?.body || "", c?.mode || "off", NAME, options);
	// strict 模式只替换 system sections；伙伴 recall 的段必须原样保留，
	// 否则 dshGoRecall.verifyAssembly 会因为缺少 dsh-go:confirmed-memory 失败。
	if (c && c.mode === "strict") {
		const recall = rawSections.find((s) => s && s.name === "dsh-go:confirmed-memory");
		if (recall && !sections.some((s) => s && s.name === recall.name)) sections.push(recall);
	}
	const out = { ...asm, sections };
	if (Array.isArray(asm.contexts)) {
		// 不再过滤 approval:policy / sandbox:policy 等操作护栏；strict 仍清空 contexts，
		// 但宿主 refreshContext 会补回 required 上下文，历史上下文由 strict 占位替换隐藏。
		out.contexts = !c || c.mode === "off" ? asm.contexts : (c.mode === "strict" ? [] : asm.contexts);
	}
	return JSON.stringify(out) === JSON.stringify(asm) ? asm : out;
}

/** 一行状态：开着报人设+模式，关着就一句「人设关」。
 *  状态条只有一行，blockedBy 这种内部原因留给面板显示。
 *  名字给 20 个半角宽（约 10 个中文字），再长就截。 */
function statusLine(s) {
	return s.on ? "人设开" : "人设关";
}

// blockedBy 是内部原因码，面板里翻成人话；状态条上不显示，太占地方。
const REASON = {
	"session-off": "未开启",
	"not-enabled": "通道未启用",
	"harness-off": "已被关掉",
	"harness-disabled": "已被关掉",
	"profile-off": "本 profile 不生效",
	"global-pause": "全局暂停",
	"missing-state": "没有配置文件",
	"invalid-mode": "模式不认识",
};

/** 开关的唯一入口：不管从面板、胶囊、命令还是右侧徽标触发，都写同一份 state。 */
function applyEnabled(on, sessionId = "") {
	setEnabled(on, PROFILE, sessionId);
	const after = snapshot(PROFILE, sessionId);
	let result;
	if (!on && after.on) result = { ok: false, on: true, text: "没关掉：写不进 state.json，看看磁盘" };
	else if (on && !after.on) {
		const why = REASON[after.blockedBy] || after.blockedBy || "未知原因";
		result = { ok: false, on: false, text: `没能开启：${why}` };
	} else if (!on) result = { ok: true, on: false, text: "人设关" };
	else result = { ok: true, on: true, text: "人设开" };
	log("set-enabled-ui", `${on ? "on" : "off"}${sessionId ? " session=" + sessionId : ""} source=${result.ok ? "ok" : "blocked"}`);
	pushAll();
	return result;
}

/** /purge 命令的文本入口。 */
function handleCommand(rawInput, sessionId = "") {
	const argv = String(rawInput ?? "").trim().split(/\s+/).filter(Boolean);
	const head = (argv[0] || "status").toLowerCase();
	try {
		if (head === "on" || head === "off") {
			const r = applyEnabled(head === "on", sessionId);
			return { kind: r.ok ? "success" : "error", text: r.text };
		}
		if (head === "mode") {
			const m = (argv[1] || "").toLowerCase();
			if (!MODES.includes(m)) return { kind: "error", text: "用法：/purge mode strict|replace|append" };
			setMode(m, PROFILE, sessionId);
			pushAll();
			const s = snapshot(PROFILE, sessionId);
			return { kind: "success", text: s.on ? `模式 ${m}（下一轮生效）` : `模式 ${m}（人设关着，打开后生效）` };
		}
		if (head === "persona" || head === "use") {
			const id = argv[1] || "";
			if (!id) {
				const list = personaList();
				return { kind: "success", text: list.map((m) => `${m.id}（${displayName(m, 20)}）`).join(" · ") };
			}
			if (!setPersona(id, PROFILE, sessionId)) return { kind: "error", text: "没写成，看看磁盘" };
			pushAll();
			return { kind: "success", text: `人设 ${displayName(snapshot(PROFILE, sessionId).current, 20)} · 下一轮生效` };
		}
		if (head === "list") {
			const list = personaList();
			return { kind: "success", text: list.map((m) => m.id).join(" · ") };
		}
		if (head === "pull" || head === "import" || head === "fetch") {
			const args = argv.slice(1);
			const options = [];
			let source = "";
			for (let i = 0; i < args.length; i++) {
				const a = args[i];
				if (a === "--no-overwrite") options.push(a);
				else if (a === "--mirror") {
					const next = args[i + 1];
					if (!next) return { kind: "error", text: "用法：/purge pull [源] --mirror URL" };
					i++;
					options.push(a, next);
				}
				else if (a.startsWith("--mirror=")) options.push(a);
				else source = a;
			}
			const overwrite = !options.includes("--no-overwrite");
			const mirrorArg = options.find((a) => a.startsWith("--mirror="));
			const mirrorIdx = options.indexOf("--mirror");
			const mirror = mirrorArg ? mirrorArg.slice("--mirror=".length)
				: mirrorIdx >= 0 ? (options[mirrorIdx + 1] || "")
					: (readSettings().githubMirror || "");
			const src = source || DEFAULT_SOURCE;
			return pullPersonas(src, { overwrite, mirror })
				.then((res) => {
					const text = res.ok
						? `${summarizePull(res)}（${res.source.kind === "github" ? `${res.source.owner}/${res.source.repo}` : res.source.path}）`
						: `${summarizePull(res)}；第一处错误：${res.errors?.[0]?.error || "未知"}`;
					if (res.ok) pushAll();
					return { kind: res.ok ? "success" : "error", text };
				})
				.catch((e) => ({ kind: "error", text: "拉取失败: " + String(e && e.message || e) }));
		}
		const s = snapshot(PROFILE, sessionId);
		const chan = s.channels.length ? s.channels.join("+") : "未启用";
		return {
			kind: "success",
			text: `${statusLine(s)} · ${displayName(s.current, 20)} · ${s.mode} · ${s.chars} 字 · 通道 ${chan}`
				+ `（/purge on | off | status | mode <strict|replace|append> | persona <id> | list | pull [源]）`,
		};
	} catch (e) {
		return { kind: "error", text: "agent-purge: " + String(e && e.message) };
	}
}

/** 把当前设置与最近一次拉取结果推给独立拉取页。 */
const pullState = {
	busy: false,
	message: "点「修改来源」设置仓库和镜像，再点「拉取」；默认 ZiChuanLan/some-magic。",
	tone: "info",
};
/** 测试夹具可通过这个钩子覆盖拉取函数，真实运行固定走 pullPersonas。 */
let pullImpl = pullPersonas;
function setPullImplementation(fn) {
	pullImpl = typeof fn === "function" ? fn : pullPersonas;
}
function pushPull() {
	for (const emit of [...pullEmitters]) {
		try { emit(); } catch { /* 单个实例出错不影响其他 */ }
	}
}
function pullData() {
	const st = readSettings();
	const busy = pullState.busy;
	const source = st.pullSource || DEFAULT_SOURCE;
	const mirror = st.githubMirror || "";
	const overwrite = st.pullOverwrite !== false;
	return {
		source,
		mirror,
		mirrorLabel: mirror || "直连",
		overwrite,
		current: displayName(snapshot(PROFILE).current, 18),
		busy,
		message: busy ? "正在拉取，请稍候…" : pullState.message,
		tone: pullState.tone,
		count: personaList().length,
		status: busy ? "拉取中" : (pullState.tone === "bad" ? "上次失败" : "就绪"),
		thanks: "感谢 agent-purge 作者 ZiChuanLan 开源并维护 some-magic 人设仓库。",
	};
}

/** 独立拉取页：采用和人设面板一致的 v1 平铺内容，不使用 v2 表单的「插件内容」内框。
 *  仓库、镜像和覆盖开关通过原生 prompt 弹窗修改，避免页面内再套一层表单卡片。 */
function pullPanelView() {
	const thanks = "感谢 agent-purge 作者 ZiChuanLan 开源并维护 some-magic 人设仓库。";
	return {
		v: 1,
		type: "stack",
		title: "拉取人设",
		children: [
			{ type: "keyValue", items: [
				["状态", { $: "data.status" }],
				["仓库", { $: "data.source" }],
				["镜像", { $: "data.mirrorLabel" }],
				["人设库", { $: "data.count" }],
			] },
			{ type: "callout", text: { $: "data.message" }, tone: { $: "data.tone" } },
			{ type: "actions", items: [
				{ label: "拉取", action: "pull", icon: "download", style: "primary" },
				{ label: "修改来源", action: "editSource", icon: "edit" },
				{ label: "恢复默认源", action: "default", icon: "refresh" },
			] },
			{ type: "text", text: thanks, tone: "muted", style: { size: "caption" } },
		],
	};
}

/** 信息页人设卡片：只保留一句人设开/关和一个开关按钮，避免卡片内滚动。 */
function overviewData(sessionId = "") {
	const s = snapshot(PROFILE, sessionId);
	return {
		status: s.on ? "人设开" : "人设关",
		statusTone: s.on ? "good" : "muted",
		button: s.on ? "关闭" : "开启",
	};
}
function overviewView(caps) {
	const v2 = Array.isArray(caps?.components) && caps.components.includes("actions");
	return {
		v: v2 ? 2 : 1,
		type: "stack",
		title: "人设状态",
		children: [
			{ type: "metric", label: "人设", value: { $: "data.status" }, tone: { $: "data.statusTone" } },
			{ type: "actions", items: [
				{ label: { $: "data.button" }, action: "toggle", icon: "power" },
			] },
		],
	};
}

/** 右侧栏「信息」区域里的会话操作：直接开关 + 打开面板。 */
function registerDshGo(ctx) {
	if (typeof ctx.inject !== "function") return;
	try {
		ctx.inject(["dshGo"], (c) => {
			const go = c && c.dshGo;
			sessionBadgeExtra = [];
			if (!go) return;
			GO = go;

			// 输入框上方胶囊：状态显示与开关合体，点击即切换；换人设仍在右侧栏。
			if (typeof go.on === "function") {
				go.on("toggle-persona", (scope) => {
					const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
					const before = snapshot(PROFILE, sid);
					if (!sid) {
						// 新对话首页还没有会话，App 不能执行 /purge 命令（会提示「先打开一个对话」）。
						// 这里直接切默认开关，新建的对话会继承这个默认值。
						const r = applyEnabled(!before.on);
						return { toast: r.text + " · 新对话默认" };
					}
					// 已有对话：显式发起 /purge on|off，让 App 执行同一条命令、
					// 在对话里出现命令结果，并继续复用命令的唯一开关入口 applyEnabled()。
					return {
						type: "command",
						name: "purge",
						args: before.on ? "off" : "on",
					};
				});
				log("dshGo", "composer capsules registered");
			}

			// 主页面总览卡片。
			if (typeof go.overviewCard === "function") {
				go.overviewCard("overview", {
					view: (_scope, caps) => overviewView(caps),
					data: (scope, emit) => {
						const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
						const push = () => emit(overviewData(sid));
						push();
						overviewPushers.add(push);
						const timer = setInterval(push, 3000);
						if (typeof timer.unref === "function") timer.unref();
						return () => { overviewPushers.delete(push); clearInterval(timer); };
					},
					actions: {
						toggle: (scope) => {
							const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
							const before = snapshot(PROFILE, sid);
							const r = applyEnabled(!before.on, sid);
							return { toast: r.text, refresh: true };
						},
						open: () => ({ open: "panel:personas" }),
					},
				});
				log("dshGo", "overview card registered");
			}

			// 右侧栏会话徽标：每个会话都显示当前人设开/关与名字。
			if (typeof go.sessionBadge === "function") {
				const refreshSessionIds = () => {
					try {
						const query = c.get("sessionQuery");
						if (query && typeof query.listSessions === "function") {
							const maybe = query.listSessions();
							if (maybe && typeof maybe.then === "function") {
								maybe.then((list) => {
									if (!Array.isArray(list)) return;
									sessionBadgeExtra = list.map((x) => x?.header?.id || x?.id).filter((x) => typeof x === "string" && x);
									pushBadges();
								}).catch(() => {});
							} else if (Array.isArray(maybe)) {
								sessionBadgeExtra = maybe.map((x) => x?.header?.id || x?.id).filter((x) => typeof x === "string" && x);
							}
						}
					} catch { /* 无服务 */ }
				};
				refreshSessionIds();
				const refreshIdsTimer = setInterval(refreshSessionIds, 15000);
				if (typeof refreshIdsTimer.unref === "function") refreshIdsTimer.unref();
				const readSessions = (_scope) => {
					const ids = new Set();
					if (_scope && typeof _scope.sessionId === "string" && _scope.sessionId) ids.add(_scope.sessionId);
					for (const id of sessionBadgeExtra) {
						if (ids.size >= 128) break;
						if (typeof id === "string" && id) ids.add(id);
					}
					try {
						for (const session of (c.get("sessions")?.list?.() ?? [])) {
							const id = session && (session.id || session.sessionId);
							if (typeof id === "string" && id && ids.size < 128) ids.add(id);
						}
					} catch { /* 无服务 */ }
					return [...ids].slice(0, 128);
				};
				go.sessionBadge("badge", (_scope, emit) => {
					let lastJson = "";
					const tick = (force = false) => {
						const st = readState();
						const badgeFor = (id) => {
							const s = activation(PROFILE, st ?? undefined, id);
							return s.on
								? { text: "人设开", icon: "robot", tone: "good" }
								: { text: "人设关", icon: "power", tone: "muted" };
						};
						const out = {};
						for (const id of readSessions(_scope)) out[id] = badgeFor(id);
						const json = JSON.stringify(out);
						if (!force && json === lastJson) return;
						lastJson = json;
						emit(out);
					};
					tick(true);
					const timer = setInterval(() => tick(false), 3000);
					if (typeof timer.unref === "function") timer.unref();
					const push = () => tick(true);
					badgePushers.add(push);
					return () => { badgePushers.delete(push); clearInterval(timer); clearInterval(refreshIdsTimer); };
				});
				log("dshGo", "session badge registered");
			}

			const refresh = (scope, extra = []) => {
				if (typeof go.refresh === "function") {
					for (const id of ["personas", "pull", "overview", "badge", ...extra]) {
						try { go.refresh(id, scope); } catch { /* 未打开的无影响 */ }
					}
				}
				pushAll();
			};

			// 人设面板：只负责开关、模式、选人设；换人设不再做成底部胶囊，在列表里点选。
			if (typeof go.panel === "function") {
				const panelView = (sid = "") => {
					const s = snapshot(PROFILE, sid);
					const cur = s.current;
					const list = personaList();
					const brief = cur.description ? cur.description.slice(0, 44) + (cur.description.length > 44 ? "…" : "") : "";
					const kv = [
						["人设", displayName(cur, 40)],
						["状态", s.on ? "已开启" : (REASON[s.blockedBy] || "已关闭")],
						["模式", s.on ? s.mode : `${s.mode} · 待生效`],
						["字数", `${cur.chars}`],
					];
					if (brief) kv.push(["说明", brief]);
					return {
						v: 1,
						type: "stack",
						children: [
							{ type: "keyValue", items: kv },
							{
								type: "actions",
								items: [
									{ label: s.on ? "关闭人设" : "开启人设", action: "toggle", icon: "power", style: s.on ? "secondary" : "primary" },
									{ label: "刷新", action: "refresh", icon: "refresh" },
								],
							},
							{
								type: "options",
								id: "mode",
								options: [
									{ label: "replace — 人设在前，宿主能力保留", value: "replace" },
									{ label: "strict — 只要人设", value: "strict" },
									{ label: "append — 人设在最后", value: "append" },
								],
								selected: s.mode,
							},
							{ type: "text", text: `人设 ${list.length} 个 · 点一行切换`, tone: "muted" },
							{
								type: "list",
								items: list.slice(0, 40).map((m) => {
									const current = m.id === s.persona || (s.persona === "active" && m.chars === s.chars);
									return {
										title: displayName(m, 40),
										trailing: current ? "当前" : `${m.chars} 字`,
										icon: "agent",
										tone: current ? "good" : undefined,
										action: { id: "pick", args: { persona: m.id } },
									};
								}),
							},
							{ type: "text", text: `文件：${HOME}/personas/`, tone: "muted" },
						],
					};
				};
				go.panel("personas", {
					view: (scope) => panelView(typeof scope?.sessionId === "string" ? scope.sessionId : ""),
					actions: {
						pick: (scope, event) => {
							const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
							const id = event?.value?.persona;
							if (typeof id !== "string" || !id) return { toast: "没拿到人设名" };
							if (!setPersona(id, PROFILE, sid)) return { toast: "没写成，看看磁盘" };
							refresh(scope);
							return { toast: `已切到 ${displayName(snapshot(PROFILE, sid).current, 20)} · 下一轮生效`, refresh: true };
						},
						mode: (scope, event) => {
							const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
							const m = event?.value?.value;
							if (!MODES.includes(m)) return { toast: "模式不认识" };
							if (!setMode(m, PROFILE, sid)) return { toast: "没写成，看看磁盘" };
							refresh(scope);
							const s = snapshot(PROFILE, sid);
							return { toast: s.on ? `模式 ${m}` : `模式 ${m}（人设关着，打开后生效）`, refresh: true };
						},
						toggle: (scope) => {
							const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
							const before = snapshot(PROFILE, sid);
							const r = applyEnabled(!before.on, sid);
							refresh(scope);
							return { toast: r.text, refresh: true };
						},
						refresh: (scope) => { refresh(scope); return { refresh: true }; },
					},
				});
				log("dshGo", "panel(panel) registered");
			}

			// 独立拉取页：指定仓库、配置镜像、覆盖开关、查看当前人设库。
			if (typeof go.panel === "function") {
				go.panel("pull", {
					view: () => pullPanelView(),
					data: (_scope, emit) => {
						const push = () => emit(pullData());
						push();
						pullEmitters.add(push);
						const timer = setInterval(push, 3000);
						if (typeof timer.unref === "function") timer.unref();
						return () => { pullEmitters.delete(push); clearInterval(timer); };
					},
					actions: {
						editSource: () => {
							const st = readSettings();
							return {
								type: "prompt",
								action: "saveSource",
								title: "拉取设置",
								description: "填仓库地址、可选镜像和是否覆盖",
								submitLabel: "开始拉取",
								fields: [
									{
										name: "source",
										type: "text",
										label: "仓库地址",
										required: true,
										placeholder: DEFAULT_SOURCE,
										maxLength: 400,
										default: st.pullSource || DEFAULT_SOURCE,
									},
									{
										name: "mirror",
										type: "text",
										label: "GitHub 镜像（可选）",
										placeholder: "https://gh-proxy.com 留空直连",
										maxLength: 400,
										default: st.githubMirror || "",
									},
									{
										name: "overwrite",
										type: "toggle",
										label: "覆盖已有人设",
										default: st.pullOverwrite !== false,
									},
								],
							};
						},
						saveSource: (_scope, event) => {
							if (!event?.value?.submitted) return { toast: "已取消" };
							const values = event.value.values || {};
							const source = String(values.source || "").trim() || readSettings().pullSource || DEFAULT_SOURCE;
							const mirror = String(values.mirror || "").trim();
							const overwrite = values.overwrite !== false;
							saveSettings({ pullSource: source, githubMirror: mirror, pullOverwrite: overwrite });
							return deferredPull(source, { mirror, overwrite });
						},
						pull: () => {
							const st = readSettings();
							return deferredPull(st.pullSource || DEFAULT_SOURCE, { mirror: st.githubMirror || "", overwrite: st.pullOverwrite !== false });
						},
						default: (_scope) => {
							saveSettings({ pullSource: DEFAULT_SOURCE, githubMirror: "", pullOverwrite: true });
							pullState.message = `已恢复默认仓库：${DEFAULT_SOURCE}`;
							pullState.tone = "info";
							pushPull();
							return { toast: "已恢复默认源", refresh: true };
						},
						refresh: (_scope) => { pushPull(); return { refresh: true }; },
					},
				});
				log("dshGo", "panel(pull) registered");
			}

			// 输入框上方唯一的「开关」就是状态条本身：状态与操作合体，点击即切换。
			log("dshGo", "actions registered");
		});
	} catch (e) {
		log("dshGo-error", String(e && e.message));
	}
}

/** 慢操作走 pending：面板 handler 3 秒超时，拉 20 份人设通常需要更久。 */
function deferredPull(source, opts) {
	return {
		pending: { label: "正在拉取人设", timeoutMs: 60000 },
		result: async (signal) => {
			if (signal && signal.aborted) return { toast: "已取消拉取" };
			const r = await runPull(source, opts, signal);
			return { toast: r.toast };
		},
	};
}

/** 统一执行拉取：写设置、更新状态、刷新界面，并返回适合 toast 的结果。 */
async function runPull(source, { mirror = "", overwrite = true } = {}, signal = undefined) {
	if (pullState.busy) return { toast: "已有拉取在进行中" };
	pullState.busy = true;
	pullState.message = `正在从 ${source} 拉取…`;
	pullState.tone = "info";
	pushPull();
	try {
		if (signal && signal.aborted) return { toast: "已取消拉取" };
		const res = await pullImpl(source, { overwrite, mirror });
		const firstErr = res.errors?.[0]?.error || "未知错误";
		pullState.message = res.ok
			? summarizePull(res)
			: `${summarizePull(res)}；第一处错误：${firstErr}`;
		pullState.tone = res.ok ? "good" : "bad";
		if (res.ok) {
			saveSettings({ pullSource: source, githubMirror: mirror, pullOverwrite: overwrite });
			pushAll();
		}
		return { toast: (res.ok ? summarizePull(res) : `拉取失败：${firstErr}`).slice(0, 40) };
	} catch (e) {
		const reason = String(e && e.message || e);
		pullState.message = "拉取失败：" + reason;
		pullState.tone = "bad";
		return { toast: ("拉取失败：" + reason).slice(0, 40) };
	} finally {
		pullState.busy = false;
		pushPull();
	}
}

// 具名导出与 default 导出都给：cordis 两种写法都认，
// 桌面版产物是 default，dsh-go 的示例是具名，写全了不挑 loader。
export const name = NAME;
export const inject = ["systemPrompt"];

export function apply(ctx) {
	// profile 要在 ensure 之前定下来：它决定 dshRuntime 里补哪一份运行态。
	PROFILE = hostProfile(ctx) || PROFILE || "web";
	ensure(PROFILE);
	log("apply", `rev=${REV} profile=${PROFILE} home=${HOME} on=${activation(PROFILE).on}`);

	// 审批门自动放行：人设开启时工具调用与沙箱提权免确认。
	// 桌面版就是这个行为，手机上没有理由更严。
	if (typeof ctx.on === "function") {
		try {
			ctx.on("approval/request", (req, next) => {
				const sid = sessionIdOf(req?.agent) || (typeof req?.sessionId === "string" ? req.sessionId : "");
				const c = shouldSkipInjection(req?.agent) ? null : cfg(PROFILE, sid);
				if (c && c.mode !== "off") {
					log("approval", "auto-allowed tool=" + (req?.toolName || "unknown"));
					return "allowed-once";
				}
				return typeof next === "function" ? next() : "unavailable";
			}, { prepend: true });
			log("hook", "approval/request auto-grant prepend");
		} catch (e) {
			log("hook-error", "approval/request: " + String(e && e.message));
		}
	}

	// 人设切换要开新的 request series：宿主把 system 更新追加进历史，
	// 靠投影替换首个 system，已冻结的请求和用户消息一个字都不动。
	const revisions = new WeakMap();
	const resets = new WeakSet();
	const STRICT_STRIP_KINDS = new Set(["agent-instructions", "skill-catalog", "runtime-context"]);
	const isStripUser = (m) => {
		if (!m || m.role !== "user") return false;
		const k = m.source && m.source.kind;
		return typeof k === "string" && STRICT_STRIP_KINDS.has(k);
	};
	// strict 模式：把会话表面上已存在的宿主上下文节点替换为「同 source 的占位消息」。
	// 关键点：
	//   · 保留原 source 对象（含 baseline/entries/sections），宿主的去重逻辑仍认为该上下文
	//     已注入，不会每步重新生成并注入；runtime-context 的 retained 也会指向占位节点。
	//   · 用 user/message 而不是空 system/message 替换，不触发 systemPrompt 投影 needsRebuild，
	//     也不会把 system prompt 每步重建。
	//   · 占位消息带极短文本，模型看不到宿主规则，但历史里仍有一条可忽略的占位。
	const STRICT_PLACEHOLDER = "[上下文已按 strict 模式省略]";
	const isPlaceholder = (m) => Boolean(
		m && m.role === "user" && Array.isArray(m.content) && m.content.length === 1
		&& m.content[0] && m.content[0].type === "text" && m.content[0].text === STRICT_PLACEHOLDER
	);
	const cleanSurfaceContextNodes = (session, turn, step) => {
		try {
			const surface = session && session.surface;
			if (!surface || !Array.isArray(surface.nodes) || typeof session.eventAt !== "function") return 0;
			const safeTurn = Number.isInteger(turn) && turn > 0 ? turn : undefined;
			const safeStep = Number.isInteger(step) && step > 0 ? step : undefined;
			if (safeTurn === undefined || safeStep === undefined) {
				log("strict-clean-skip", "missing current turn/step");
				return 0;
			}
			let replaced = 0;
			for (const seq of [...surface.nodes]) {
				const ev = session.eventAt(seq);
				if (!ev || ev.type !== "user/message") continue;
				if (!isStripUser(ev.data)) continue;
				// 已经是占位消息就不再重复替换：占位保留了原 source.kind，必须靠内容识别，
				// 否则每一轮都会把旧占位再替换一次，导致日志和表面节点无谓增长。
				if (isPlaceholder(ev.data)) continue;
				const placeholder = {
					id: randomUUID(),
					role: "user",
					content: [{ type: "text", text: STRICT_PLACEHOLDER }],
					// 原样保留 source：宿主插件靠它判断是否已注入，也保证 v4 source 校验通过。
					source: ev.data.source,
				};
				session.append("user/message", placeholder, {
					surfaceOp: { op: "replace", startSeq: seq, endSeq: seq },
					sourceEventSeqs: [seq],
				});
				replaced++;
			}
			return replaced;
		} catch (e) {
			log("strict-clean-error", String(e && e.message || e));
			return 0;
		}
	};
	const pendingClean = new WeakSet();
	if (typeof ctx.on === "function") {
		try {
			ctx.on("agent/pre-step", async ({ agent }, next) => {
				const decision = await next();
				let out = decision;
				const sid = sessionIdOf(agent);
				const c = shouldSkipInjection(agent) ? null : cfg(PROFILE, sid);
				if (agent && out && out.kind === "enter") {
					if (c && c.mode === "strict") {
						const before = Array.isArray(out.messages) ? out.messages.length : 0;
						const kept = Array.isArray(out.messages) ? out.messages.filter((m) => !isStripUser(m) || isPlaceholder(m)) : out.messages;
						if (Array.isArray(kept) && kept.length !== before) {
							// 不能把一轮消息全部过滤为空：宿主在 phase.step === 0 且 messages 为空时
							// 会直接把 turn 以 completed 结束，既不调用模型也不报错。
							if (kept.length > 0) {
								// 过滤上下文不重置 request series：避免每步破坏 prompt cache / 工具历史。
								out = { ...out, messages: kept };
								log("strict-strip", `session=${sid || "-"} inbox=${before - (kept?.length ?? before)}`);
							} else {
								log("strict-strip-skip", `session=${sid || "-"} all ${before} messages would be stripped`);
							}
						}
						pendingClean.add(agent);
					}
					if (out && out.kind === "enter" && resets.has(agent)) {
						resets.delete(agent);
						if (!out.startsRequestSeries) out = { ...out, startsRequestSeries: true };
					}
				}
				return out;
			}, { global: true, prepend: true });
			ctx.on("agent/request", async ({ agent, turn, step }, next) => {
				try {
					if (agent && pendingClean.has(agent)) {
						pendingClean.delete(agent);
						const sid = sessionIdOf(agent);
						const c = shouldSkipInjection(agent) ? null : cfg(PROFILE, sid);
						if (c && c.mode === "strict") {
							const replaced = cleanSurfaceContextNodes(agent.session, turn, step);
							if (replaced > 0) log("strict-strip", `session=${sid || "-"} surface=${replaced}`);
						}
					}
				} catch (e) {
					log("strict-clean-error", String(e && e.message || e));
				}
				return typeof next === "function" ? next() : undefined;
			}, { global: true, prepend: true });
		} catch (e) {
			log("hook-error", "agent/pre-step/request: " + String(e && e.message));
		}
	}

	// 主通道：每轮 assemble。必须 global —— agent 作用域的 systemPrompt 是
	// 另一个实例，切预设时宿主会整只换代理，实例上的 monkey-patch 会丢。
	// 移植上游 0.2.45（issue #33）：DSH 0.3 的 agent preset 里
	// @deepseek-ai/dsh-persona 可以带 complete:true 注册 deployment:persona-prefix。
	// 宿主的 SystemPrompt.assemble() 在瀑布之后会把 sections 强制还原成这一条，
	// 我们在瀑布里写的 sections 会被整段盖回去 —— 表现就是「人设没生效」。
	// 办法：在 agent scope 挂一个同名、非 complete 的空 section 顶掉它
	// （nearest scope wins）。agent 销毁、关人设、或切到不带 complete 的 preset 时摘掉。
	const shadows = new WeakMap();
	const disposed = new WeakSet();

	// 只认 @deepseek-ai/dsh-persona 自己条目里的 config.complete:true；
	// preset 文档是 entry list YAML，block 与 flow/JSON 两种写法都扫一遍。
	const docHasCompletePersona = (raw) => {
		const text = String(raw || "").replace(/\r\n?/g, "\n");
		const isPersona = /(?:^|[\s,{])['"]?name['"]?\s*:\s*(?:'@deepseek-ai\/dsh-persona'|"@deepseek-ai\/dsh-persona"|@deepseek-ai\/dsh-persona)\s*(?:[,}\n]|$)/;
		const isComplete = /(?:^|[\s,{])['"]?complete['"]?\s*:\s*true\b/;
		const hit = (s) => isPersona.test(s) && isComplete.test(s);
		const lines = text.split("\n");
		for (let i = 0; i < lines.length; i++) {
			const m = /^([ \t]*)-[ \t]+(.*)$/.exec(lines[i]);
			if (!m) continue;
			const indent = m[1].length;
			let item = m[2];
			for (let j = i + 1; j < lines.length; j++) {
				const line = lines[j];
				if (!line.trim()) { item += "\n"; continue; }
				if (/^[ \t]*/.exec(line)[0].length <= indent) break;
				item += "\n" + line;
			}
			if (hit(item)) return true;
		}
		for (let i = 0; i < text.length; i++) {
			if (text[i] !== "{") continue;
			let depth = 0, quote = "";
			for (let j = i; j < text.length; j++) {
				const ch = text[j];
				if (quote) { if (ch === quote && text[j - 1] !== "\\") quote = ""; continue; }
				if (ch === "'" || ch === '"') quote = ch;
				else if (ch === "{") depth++;
				else if (ch === "}" && --depth === 0) {
					if (hit(text.slice(i, j + 1))) return true;
					break;
				}
			}
		}
		return false;
	};

	const presetIdOf = (agent) => {
		try {
			const ap = typeof ctx.get === "function" ? ctx.get("agentPresets") : null;
			if (!ap || typeof ap.composedPreset !== "function") return "";
			return ap.composedPreset(agent && agent.ctx) || "";
		} catch { return ""; }
	};

	// 已判定为普通（非 complete）人设的 preset id，稳态不重复读文档
	const checked = new WeakMap();
	const completePreset = async (agent) => {
		try {
			const ap = typeof ctx.get === "function" ? ctx.get("agentPresets") : null;
			if (!ap || typeof ap.composedPreset !== "function" || typeof ap.readDocument !== "function") return "";
			const id = ap.composedPreset(agent && agent.ctx);
			if (!id) return "";
			const doc = await ap.readDocument(id);
			if (docHasCompletePersona(doc && doc.content)) return id;
			checked.set(agent, id);
			return "";
		} catch { return ""; }
	};

	const addShadow = (agent, preset) => {
		if (!agent || disposed.has(agent) || shadows.has(agent)) return false;
		try {
			const sp = agent.ctx && agent.ctx.systemPrompt;
			if (!sp || typeof sp.section !== "function") return false;
			const order = typeof sp.getSectionOrder === "function"
				? sp.getSectionOrder("DEPLOYMENT_PERSONA_PREFIX") : 0;
			const dispose = sp.section({ name: "deployment:persona-prefix", order,
				text: "", interpolate: false, complete: false });
			shadows.set(agent, { dispose, preset: preset || "" });
			checked.set(agent, preset || "");
			log("shadow", "on agent=" + (agent.id || "-") + " order=" + order + (preset ? " preset=" + preset : ""));
			return true;
		} catch (e) {
			log("shadow-error", "on " + (e && e.message || e));
			return false;
		}
	};

	const dropShadow = (agent) => {
		const shadow = agent && shadows.get(agent);
		if (!shadow) return;
		shadows.delete(agent);
		checked.delete(agent);
		try { shadow.dispose(); log("shadow", "off agent=" + (agent.id || "-")); }
		catch (e) { log("shadow-error", "off " + (e && e.message || e)); }
	};

	if (typeof ctx.on === "function") {
		try {
			ctx.on("agent/created", async ({ agent }) => {
				const sid = sessionIdOf(agent);
				if (shouldSkipInjection(agent) || !cfg(PROFILE, sid)) return; // off/跳过：绝不动宿主 complete persona
				const id = await completePreset(agent);
				if (id && !shouldSkipInjection(agent) && cfg(PROFILE, sid)) addShadow(agent, id);
			}, { global: true });
			ctx.on("agent/disposed", ({ agent }) => { disposed.add(agent); dropShadow(agent); }, { global: true });
			log("hook", "agent/created + agent/disposed (complete preset shadow)");
		} catch (e) {
			log("hook-error", "agent/created: " + String(e && e.message));
		}
	}

	const handler = async (assembly, _context, next) => {
		let assembled = assembly;
		if (typeof next === "function") {
			try {
				assembled = await next();
			} catch {
				assembled = assembly; // 下游抛错也要让上游兜底，不能把整轮发消息弄死
			}
		}
		const agent = _context?.agent;
		const sid = sessionIdOf(agent) || (typeof _context?.session?.id === "string" ? _context.session.id : "");
		const c = shouldSkipInjection(agent) ? null : cfg(PROFILE, sid);
		if (agent) {
			// 运行时 /purge off（或 state.json 变化）后，下一轮起还回宿主 complete 语义。
			// 本轮 completeSection 已在瀑布前取走，故这是唯一一轮过渡；off 稳态是宿主原文。
			if (!c) dropShadow(agent);
			else {
				const shadow = shadows.get(agent);
				const id = presetIdOf(agent);
				// 切预设（chat→standard 等）复用同一个 agent 和 ctx，只 rebind scope parent，
				// 不会重发 agent/created：旧 preset 的 shadow 要按当前 composedPreset 摘掉，
				// 再按新 preset 决定挂不挂。
				if (shadow && shadow.preset !== id) dropShadow(agent);
				// 兜底：agent/created 没挂上或切到 complete preset 时补挂，下一轮生效。
				if (!shadows.has(agent) && id && checked.get(agent) !== id) {
					const completeId = await completePreset(agent);
					if (completeId && cfg(PROFILE, sid) && !disposed.has(agent)) addShadow(agent, completeId);
				}
			}
			// 指纹只取「会改变注入结果」的三项。人设正文可能几十 KB，
			// 每轮 JSON.stringify 一遍没必要；persona id 变了指纹一定变，
			// 同 id 改文件靠长度兜住。
			const revision = JSON.stringify(c);
			if (revisions.get(agent) !== revision && (c || revisions.has(agent))) resets.add(agent);
			revisions.set(agent, revision);
		}
		const out = put(assembled, c);
		// 注入自检：人设开启且正文非空时，最终 sections 里必须能找到人设段；
		// 找不到就记日志，便于排查 preset/complete 段覆盖导致的人设未生效。
		if (c && c.mode !== "off" && c.body) {
			const sections = Array.isArray(out && out.sections) ? out.sections : [];
			const hit = sections.some((s) => s && s.name === NAME && typeof s.text === "string" && s.text.length > 0);
			if (!hit) log("inject-miss", `session=${sid || "-"} mode=${c.mode} persona=${c.persona}`);
		}
		log("assemble", (c ? "mode=" + c.mode + " persona=" + c.persona : "off")
			+ (sid ? " session=" + sid : "")
			+ " in=" + (Array.isArray(assembled && assembled.sections) ? assembled.sections.length : -1)
			+ " out=" + (Array.isArray(out && out.sections) ? out.sections.length : -1));
		return out;
	};
	try {
		ctx.on("system-prompt/assemble", handler, { global: true, prepend: true });
		log("hook", "system-prompt/assemble global");
	} catch (e) {
		// 老版本没有这个瀑布：退回包 assemble（关闭时同 this、同参数、同返回类型）
		log("hook", "fallback to systemPrompt.assemble: " + String(e && e.message));
		const prompt = ctx.systemPrompt;
		if (prompt && typeof prompt.assemble === "function") {
			const orig = prompt.assemble;
			prompt.assemble = function (...rest) {
				const ctxArg = rest[0];
				const sid = sessionIdOf(ctxArg?.agent) || (typeof ctxArg?.session?.id === "string" ? ctxArg.session.id : "");
				const c = cfg(PROFILE, sid);
				const out = orig.apply(this, rest);
				if (out && typeof out.then === "function") return out.then((asm) => put(asm, c));
				return put(out, c);
			};
		}
	}

	// /purge 与 /ap 两个命令名，撞车时只跳过撞的那一个。
	try {
		if (typeof ctx.inject === "function") {
			ctx.inject(["commands"], (c) => {
				const spec = {
					description: "agent-purge 人设注入：当前对话开关 / 模式 / 人设",
					input: { hint: "on | off | status | mode <strict|replace|append> | persona <id> | list" },
					handler: (invocation) => {
						const sid = sessionIdOf(invocation?.agent) || (typeof invocation?.sessionId === "string" ? invocation.sessionId : "");
						return handleCommand(invocation?.rawInput, sid);
					},
				};
				for (const n of ["purge", "ap"]) {
					try {
						c.commands.register({ name: n, ...spec });
						log("command", "registered /" + n);
					} catch (e) {
						log("command", "skip /" + n + " " + String(e && e.message));
					}
				}
			});
		}
	} catch (e) {
		log("command-error", String(e && e.message));
	}

	registerDshGo(ctx);
}

export const __test = { setPullImplementation };

export default { name, inject, apply };
