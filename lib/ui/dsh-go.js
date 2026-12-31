// dsh-go 原生界面层：注册胶囊、面板、概览卡、徽标、拉取页，管理定时器 / 去重 / 防抖。
// 只调用 core 的 snapshot / badgeStates / actions；不直接读写 state.json，不做注入判断。
//
// 已验证的修复（不要删）：
//   · dshGo 注册完成后主动发一次 internal/plugin，让桥接的插件清单缓存失效；
//   · overview / pull 数据源按 JSON 去重，只有内容变化或强制刷新才 emit；
//   · 只对 personas / pull 调用 go.refresh，不对 overview / badge 调；
//   · toggle-persona 有 700ms 防连点；
//   · 定时器 .unref()（如可用），组件卸载时清理。

import { PERSONAS } from "../core/state.js";
import { listPersonas, personaList, personaBody, personaExists, readPersonaDoc, displayName, savePersonaBody } from "../core/personas.js";
import { badgeStates, snapshot } from "../core/resolve.js";
import {
	applyEnabled,
	readPluginSettings,
	savePluginSettings,
	savePersonaDetails,
	setMode,
	setPersona,
} from "../core/actions.js";
import { MODES, blockedReasonText } from "../core/policy.js";
import {
	DEFAULT_SOURCE, importPersonaText, normalizeMirror, parseSource, pullPersonas, shouldIgnorePersonaFile, summarizePull,
} from "../persona-import.js";

/** 按 UTF-16 长度截断（App 的 text 组件按 UTF-16 计数），且不劈开代理对。 */
function clipUtf16(text, maxUnits) {
	const s = String(text ?? "");
	if (s.length <= maxUnits) return s;
	let out = "", units = 0;
	for (const ch of s) {
		const w = ch.length;
		if (units + w > maxUnits) break;
		out += ch;
		units += w;
	}
	return out;
}

/** 把当前设置与最近一次拉取结果推给独立拉取页。 */
const pullState = {
	busy: false,
	message: "点「修改来源」设置仓库和镜像，再点「拉取」；默认 ZiChuanLan/some-magic。",
	tone: "info",
};

/** 与 App 的 ToastThrottle 一致的提示间隔：同一插件 2 秒内只允许一次 toast。
 *  超出时不发 toast，避免 App 在原生界面诊断里记「提示太频繁，已略过」。 */
const TOAST_GAP_MS = 2050;
let toastClock = () => Date.now();
export function setToastClock(fn) {
	toastClock = typeof fn === "function" ? fn : () => Date.now();
}

/** 提示按码点截断到桥接上限 40 字：按 UTF-16 slice 会把 emoji 劈成半个。 */
function trimToast(text) {
	return Array.from(String(text ?? "")).slice(0, 40).join("");
}

/** 测试夹具可通过这个钩子覆盖拉取函数，真实运行固定走 pullPersonas。 */
let pullImpl = pullPersonas;
export function setPullImplementation(fn) {
	pullImpl = typeof fn === "function" ? fn : pullPersonas;
}

function pullData(profile) {
	const st = readPluginSettings();
	const busy = pullState.busy;
	const source = st.pullSource || DEFAULT_SOURCE;
	const mirror = st.githubMirror || "";
	const overwrite = st.pullOverwrite !== false;
	return {
		source,
		mirror,
		mirrorLabel: mirror || "直连",
		overwrite,
		current: displayName(snapshot(profile).current, 18),
		busy,
		message: busy ? "正在拉取，请稍候…" : pullState.message,
		tone: pullState.tone,
		// 只数文件名，不读每份人设的正文；拉取页每 3 秒取一次数据，旧实现会把 33 份人设全部读一遍。
		count: listPersonas().length,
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

// 信息区通用行：用 v2 的 stack（v:1 平铺时不出现「插件内容」外框；只要整个面板是 v1 就不能用 v2 样式）。
// 因此信息区直接用 v1 的 keyValue，不套 list 的灰底框，也不留 140dp 上限：
// 值里用宽空格「　」替代普通空格，让 Flutter 不在词中间断行，而是整串挤到右栏或自然折行；
// 真正的问题是右栏只有 50% 宽 —— keyValue 宽度由 App 固定，唯一能省空间的是缩短标签/值本身。
// 折中且干净的方案：overview / panel 信息区保持 v1 keyValue（透明背景、行距 8dp、无框、无省略号），
// 值去掉多余后缀与空格，短到能放进右栏；说明允许两行，但不在英文连字符处断成两截。

function overviewData(profile, sessionId = "") {
	const s = snapshot(profile, sessionId);
	return {
		status: s.on ? "人设开" : "人设关",
		statusTone: s.on ? "good" : "muted",
		mode: s.mode,
		// 人设名称不再拼「· xx 字」，限制在右栏一行能放下的宽度（约 18 半角宽）
		persona: clipLine(s.current.name || s.persona, 18),
		button: s.on ? "关闭" : "开启",
	};
}

function overviewView() {
	return {
		v: 1,
		type: "stack",
		children: [
			{ type: "keyValue", items: [
				{ label: "状态", value: { $: "data.status" }, tone: { $: "data.statusTone" } },
				{ label: "模式", value: { $: "data.mode" } },
				{ label: "人设", value: { $: "data.persona" } },
			] },
			{ type: "actions", items: [
				{ label: { $: "data.button" }, action: "toggle", icon: "power" },
			] },
		],
	};
}

const WIDE_CHAR = /[\u1100-\u115f\u2e80-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;
function clipLine(text, maxWidth = 24) {
	const s = String(text ?? "").replace(/[\r\n]+/g, " ").trim();
	let out = "";
	let w = 0;
	for (const ch of s) {
		const cw = WIDE_CHAR.test(ch) ? 2 : 1;
		if (w + cw > maxWidth) return out + "…";
		out += ch;
		w += cw;
	}
	return out || "—";
}

/** 详情页当前查看的人设 id：用户在详情页选择过的优先，否则用当前会话人设。 */
function resolveDetailPersonaId(selectedId, profile, sessionId) {
	if (selectedId === "active" || (typeof selectedId === "string" && selectedId)) {
		if (personaExists(selectedId)) return selectedId;
	}
	// 当前人设文件被删除时，不要再把那个 id 当详情目标（否则界面会拿 active 的正文
	// 配上已删除人设的名字）；能用的只有 active，其余回退 active。
	const cur = snapshot(profile, sessionId).persona;
	return personaExists(cur) ? cur : "active";
}


/** 详情面板头部四行信息的数据（通过 keyValue 的 { "$": "data.xxx" } 绑定展示）。 */
function detailData(selectedId, profile, sessionId) {
	const id = resolveDetailPersonaId(selectedId, profile, sessionId);
	const doc = readPersonaDoc(id);
	const s = snapshot(profile, sessionId);
	const isCurrent = id === s.persona;
	// 文件缺失时注入走 personaBody 的回退（active / 中性模板），界面也显示同一份正文。
	const body = doc?.body || personaBody(id);
	return {
		personaId: id,
		name: doc?.name || id,
		statusLabel: isCurrent ? (s.on ? "开启中" : "已关闭") : "未选中",
		statusTone: isCurrent && s.on ? "good" : "muted",
		modeLabel: s.mode,
		charsLabel: Array.from(body).length + " 字",
	};
}

/** 详情面板视图（纯原生 v1，不走离线画布，也不用 v2）。
 *  为什么用 v1：App 2.3.3 源码（plugin_view.dart）只在视图 `v: 2` 时外面套一层带「🧩 插件内容」字样
 *  和边框的 DshUiPluginStyles 卡片；切回 `v: 1` 后这个「插件内容」内框彻底消失，按钮也是无边框胶囊。
 *  正文按 ≤1700 字连续分段（单段低于 App 2000 字上限），不再截断；`#` 标题符号原样保留，按原文段落换行。 */
function detailPanelView(selectedId, profile, sessionId) {
	const doc = readPersonaDoc(resolveDetailPersonaId(selectedId, profile, sessionId));
	const descRaw = (doc?.description || "").trim() || "（暂无说明，点上方「修改说明」补充）";
	// 说明也参与 32 KiB 视图片预算：极长说明单独截断，不能只兜底正文。
	let desc = descRaw;
	let descCut = false;
	// App 的 text 组件按 UTF-16 长度裁剪（DshUiLimits.text = 2000）：emoji 占 2。
	// 按码点截断后再保证 UTF-16 长度也不超，避免页面显示到一半被 App 加「…」。
	if (Buffer.byteLength(JSON.stringify(desc), "utf8") > 8000 || desc.length > 1900) {
		desc = clipUtf16(desc, 1800) + "…";
		descCut = true;
	}
	const splitParts = (text) => {
		const chars = Array.from(text || "");
		const parts = [];
		if (!chars.length) return ["（暂无内容）"];
		let cur = "";
		let curLen = 0;
		let curUnits = 0;
		const flush = () => { if (cur) { parts.push(cur); cur = ""; curLen = 0; curUnits = 0; } };
		for (const ch of chars) {
			const units = ch.length;
			// App 的 text 上限按 UTF-16 计：emoji 是 2 个单位。两种计数都不超过上限才安全。
			if (curLen > 0 && (curUnits + units > 1800 || curLen >= 1700)) flush();
			cur += ch;
			curLen++;
			curUnits += units;
			if (ch === "\n" && curLen >= 800) flush();
		}
		flush();
		return parts;
	};
	const buildView = (descText, parts, tailNote) => {
		const children = [
			{ type: "keyValue", items: [
				{ label: "人设", value: { $: "data.name" } },
				{ label: "状态", value: { $: "data.statusLabel" }, tone: { $: "data.statusTone" } },
				{ label: "模式", value: { $: "data.modeLabel" } },
				{ label: "字数", value: { $: "data.charsLabel" } },
			] },
			{ type: "actions", items: [
				{ label: "设为当前", action: "useHere", icon: "check" },
				{ label: "复制全文", action: "copyBody", icon: "copy" },
			] },
			{ type: "actions", items: [
				{ label: "修改说明", action: "editDesc", icon: "edit" },
				{ label: "修改正文", action: "editBody", icon: "write" },
			] },
			{ type: "text", text: "【说明】" },
			{ type: "text", text: descText },
			{ type: "text", text: "【正文】" },
		];
		for (const part of parts) children.push({ type: "text", text: part });
		if (tailNote) children.push({ type: "text", text: tailNote, tone: "muted" });
		return { type: "stack", children };
	};
	const full = doc?.body || personaBody(resolveDetailPersonaId(selectedId, profile, sessionId));
	const notes = descCut ? ["（说明过长，页面只显示开头部分）"] : [];
	let view = buildView(desc, splitParts(full), notes.join(""));
	if (Buffer.byteLength(JSON.stringify(view), "utf8") > 30000) {
		let cut = Array.from(full);
		while (cut.length > 1000 && Buffer.byteLength(JSON.stringify(buildView(desc, splitParts(cut.join("")), "")), "utf8") > 30000) {
			cut = cut.slice(0, Math.floor(cut.length * 0.85));
		}
		notes.push("（正文极长，页面只显示前半部分；点「复制全文」可复制完整原文，最多 8000 字）");
		view = buildView(desc, splitParts(cut.join("")), notes.join("\n"));
	}
	return view;
}

/** 详情页动作：回退面板与离线画布页面共用。 */
const bodyEditPage = new Map();
const bodyDrafts = new Map();

function detailActions({ detailIdOf, detailSessionOf, profile, pushDetail, pushAll, pushBodyEdit = () => {} }) {
	return {
		editDesc: (scope) => {
			const sid = detailSessionOf(scope);
			const id = resolveDetailPersonaId(detailIdOf(scope), profile, sid);
			const doc = readPersonaDoc(id);
			return {
				type: "prompt",
				action: "saveDesc",
				title: "修改人设说明",
				submitLabel: "保存",
				fields: [
					{ name: "name", type: "text", label: "名称", maxLength: NAME_MAX_CHARS, default: Array.from(doc?.name || id).slice(0, NAME_MAX_CHARS).join("") },
					{ name: "description", type: "text", label: "说明", maxLength: DESC_MAX_CHARS, default: Array.from(doc?.description || "").slice(0, DESC_MAX_CHARS).join("") },
				],
			};
		},
		saveDesc: (scope, event) => {
			if (event?.value?.submitted === false) return;
			const sid = detailSessionOf(scope);
			const id = resolveDetailPersonaId(detailIdOf(scope), profile, sid);
			const values = event?.value?.values || {};
			const doc = readPersonaDoc(id);
			// prompt 的 maxLength 是 500；如果原说明/名称超过上限，而用户没有改这个字段
			// （提交上来的就是弹窗里的截断前缀），保留原值，避免保存另一个字段时静默截断。
			const patch = { ...values };
			if (doc && typeof values.name === "string"
				&& Array.from(doc.name || "").length > NAME_MAX_CHARS
				&& values.name === Array.from(doc.name || "").slice(0, NAME_MAX_CHARS).join("")) {
				patch.name = doc.name;
			}
			if (doc && typeof values.description === "string"
				&& Array.from(doc.description || "").length > DESC_MAX_CHARS
				&& values.description === Array.from(doc.description || "").slice(0, DESC_MAX_CHARS).join("")) {
				patch.description = doc.description;
			}
			const r = savePersonaDetails(id, patch);
			if (!r.ok) return { toast: "保存失败" };
			pushDetail();
			pushAll(sid);
			return { toast: "说明已保存", refresh: true };
		},
		editBody: (scope) => {
			// 打开专用的多行文本框编辑页（8 行 textarea + 分页切换），不再弹只能单行显示 3 段的窄小弹窗。
			const sid = detailSessionOf(scope);
			bodyEditPage.set(sid || "*", 0);
			bodyDrafts.delete(sid || "*");
			pushBodyEdit();
			return { open: "panel:persona-body-edit" };
		},
		useHere: (scope) => {
			const sid = detailSessionOf(scope);
			const id = resolveDetailPersonaId(detailIdOf(scope), profile, sid);
			if (!personaExists(id)) return { toast: "人设文件不存在，已被删除或改名" };
			const r = setPersona(id, profile, sid);
			if (!r.ok) return { toast: "没写成" };
			pushAll(sid);
			pushDetail();
			return { toast: "已设为当前人设" };
		},
		copyBody: (scope) => {
			const sid = detailSessionOf(scope);
			const id = resolveDetailPersonaId(detailIdOf(scope), profile, sid);
			const body = personaBody(id);
			if (!body) return { toast: "没有正文" };
			// copy 效果由 App 自带「已复制」提示；同一拍再返回 toast 会在 2 秒窗口内被限流，
			// 在原生界面诊断里留下「提示太频繁，已略过 /runtime/.../effects」。
			return { copy: Array.from(body).slice(0, 8000).join("") };
		},
		copyPath: () => ({ copy: PERSONAS }),
		refresh: () => ({ toast: "已刷新" }),
	};
}

/** 名称 / 说明编辑弹窗的长度上限（协议 prompt 字段最多 500 字）。 */
const NAME_MAX_CHARS = 40;
const DESC_MAX_CHARS = 500;

/** 正文编辑分块：每个输入框最多 1000 字，同时按 JSON 转义后的 UTF-8 字节
 *  （提交值上限 4096 字节）封顶在 3000 字节；一页最多并排 8 段（约 2.4 万字节），
 *  5542 字的常见人设一页就能看全，不必 900 字一页翻七次。 */
const BODY_CHUNK_MAX_CHARS = 1000;
const BODY_CHUNK_MAX_BYTES = 3000;
const BODY_WINDOW_CHUNKS = 8;

function jsonCharBytes(ch) {
	return Buffer.byteLength(JSON.stringify(ch).slice(1, -1), "utf8");
}

function splitBodyChunks(body) {
	const chars = Array.from(body || "");
	if (!chars.length) return [""];
	const chunks = [];
	let buf = "", bytes = 0, count = 0;
	for (const ch of chars) {
		const cb = jsonCharBytes(ch);
		if (count > 0 && (count >= BODY_CHUNK_MAX_CHARS || bytes + cb > BODY_CHUNK_MAX_BYTES)) {
			chunks.push(buf);
			buf = ""; bytes = 0; count = 0;
		}
		buf += ch;
		bytes += cb;
		count++;
	}
	if (count > 0) chunks.push(buf);
	return chunks.length ? chunks : [""];
}

function bodyEditChunks(id) {
	return splitBodyChunks(readPersonaDoc(id)?.body || "");
}

function bodyFieldBind(window, j) {
	// 绑定名带上页号：App 的下一次刷新不会把上一页没提交的草稿套到新一页的输入框上。
	return "data.w" + window + "c" + j;
}

/** 绑定名 → 全篇段号。新名带页号；旧名（data.bodyText / data.bodyN）按当前页解析。 */
function bodyBindIndex(bind, base) {
	if (typeof bind !== "string") return -1;
	const next = /^data\.w(\d+)c(\d+)$/.exec(bind);
	if (next) {
		const w = Number(next[1]), j = Number(next[2]);
		return Number.isInteger(w) && Number.isInteger(j) && j >= 0 && j < BODY_WINDOW_CHUNKS
			? w * BODY_WINDOW_CHUNKS + j : -1;
	}
	const legacy = /^data\.body(?:Text|(\d+))$/.exec(bind);
	if (!legacy) return -1;
	const j = legacy[1] === undefined ? 0 : Number(legacy[1]);
	return Number.isInteger(j) && j >= 0 && j < BODY_WINDOW_CHUNKS ? base + j : -1;
}

function bodyEditView(windowCount, chunks = [], base = 0, window = 0) {
	// 每段一个独立表单：App 提交时只带本表单的输入值（4096 字节上限），
	// 所以不能让「保存本页」一次提交多段；输入框仍同页并排，减少翻页。
	const forms = chunks.map((text, j) => {
		const bind = bodyFieldBind(window, j);
		return {
			type: "form",
			label: "第 " + (base + j + 1) + " 段 · " + Array.from(text).length + " 字",
			submit: { id: "saveBodyPage", args: { idx: j } },
			submitLabel: "保存本段",
			children: [{
				type: "textField",
				label: "正文",
				bind,
				value: { $: bind },
				multiline: true,
				maxLines: 8,
				maxLength: BODY_CHUNK_MAX_CHARS,
				onChange: "changeBody",
			}],
		};
	});
	const children = [
		{ type: "keyValue", items: [
			{ label: "人设", value: { $: "data.name" } },
			{ label: "段落", value: { $: "data.pageLabel" } },
			{ label: "总字数", value: { $: "data.charsLabel" } },
		] },
		...forms,
	];
	if (windowCount > 1) {
		children.push({ type: "actions", items: [
			{ label: "上一页", action: "prevBodyPage", icon: "collapse" },
			{ label: "下一页", action: "nextBodyPage", icon: "expand" },
		] });
	}
	children.push({ type: "actions", items: [
		{ label: "返回详情", action: "backToDetail", icon: "document" },
		{ label: "重新载入", action: "reloadBodyPage", icon: "refresh" },
	] });
	children.push({ type: "text", text: "提示：同页显示多段正文，改哪段就点哪段的「保存本段」；切页或返回详情时未保存的草稿会自动写盘。", tone: "muted" });
	return { v: 2, type: "stack", children };
}

export function createDshGoUI({ ctx, profile = "", log = () => {} } = {}) {
	const overviewPushers = new Set();
	const pullEmitters = new Set();
	const detailPushers = new Set();
	const bodyEditPushers = new Set();
	const badgePushers = new Set();
	let badgeSessionIds = [];
	// 最近一次真正发出的 toast 时间；App 在同一插件 2 秒内会丢弃并记一条诊断。
	let lastToastAt = 0;
	const toastNow = () => {
		const t = Number(toastClock());
		return Number.isFinite(t) ? t : Date.now();
	};
	const withToastLimit = (result) => {
		if (Array.isArray(result)) return result.map(withToastLimit);
		if (!result || typeof result !== "object" || typeof result.toast !== "string") return result;
		const at = toastNow();
		if (lastToastAt && at - lastToastAt < TOAST_GAP_MS) {
			const rest = { ...result };
			delete rest.toast;
			return Object.keys(rest).length > 0 ? rest : [];
		}
		lastToastAt = at;
		return result;
	};
	const limited = (actions) => {
		const out = {};
		for (const [id, fn] of Object.entries(actions || {})) {
			out[id] = typeof fn === "function" ? (scope, event) => withToastLimit(fn(scope, event)) : fn;
		}
		return out;
	};
	const onLimited = (fn) => (scope) => withToastLimit(fn(scope));
	let badgeRegistered = false;
	// 每个会话在详情页点选的人设 id（打开详情页时先看 detailSelection[sessionId]）
	const detailSelection = new Map();
	let detailLast = "";
	const pickDetailId = (sid) => detailSelection.get(sid || "") || "";
	/** 不再在运行时改写插件 package.json 的标题：桥接按文件 mtime/size 生成 stamp，
	 *  一改标题就会让所有数据流以 not-found 结束（会话徽标、画板等全部报错）。标题保持静态。 */
	const syncTitle = () => {};

	const pushOverview = () => {
		for (const push of [...overviewPushers]) {
			try { push(); } catch { /* 单个实例出错不影响其他 */ }
		}
	};
	/** 开关 / 换人设 / 改模式 / 拉取完成都走这里：状态条、卡片、右侧徽标、面板一起刷新。
	 *  只推本插件自己的数据源；go.refresh 会触发 App 重新拉取视图/数据，不在 pushAll 里调。 */
	const pushAll = (sessionId = "") => {
		pushOverview();
		for (const push of [...badgePushers]) {
			try { push(); } catch { /* 单个实例出错不影响其他 */ }
		}
	};
	const pushPull = () => {
		for (const emit of [...pullEmitters]) {
			try { emit(); } catch { /* 单个实例出错不影响其他 */ }
		}
	};
	const pushDetail = () => {
		for (const emit of [...detailPushers]) {
			try { emit(); } catch { /* 单个实例出错不影响其他 */ }
		}
	};
	const pushBodyEdit = () => {
		for (const emit of [...bodyEditPushers]) {
			try { emit(); } catch { /* 单个实例出错不影响其他 */ }
		}
	};

	/** 慢操作走 pending：面板 handler 3 秒超时，拉 20 份人设通常需要更久。 */
	function deferredPull(source, opts) {
		return {
			pending: { label: "正在拉取人设", timeoutMs: 60000 },
			result: async (signal) => {
				if (signal && signal.aborted) return { toast: "已取消拉取" };
				const r = await runPull(source, opts, signal);
				return withToastLimit({ toast: r.toast });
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
			const res = await pullImpl(source, { overwrite, mirror, signal });
			if (signal && signal.aborted) return { toast: "已取消拉取" };
			const firstErr = res.errors?.[0]?.error || "未知错误";
			pullState.message = res.ok
				? summarizePull(res)
				: `${summarizePull(res)}；第一处错误：${firstErr}`;
			pullState.tone = res.ok ? "good" : "bad";
			if (res.ok) {
				savePluginSettings({ pullSource: source, githubMirror: mirror, pullOverwrite: overwrite });
				pushAll();
			}
			return { toast: trimToast(res.ok ? summarizePull(res) : `拉取失败：${firstErr}`) };
		} catch (e) {
			const reason = String(e && e.message || e);
			pullState.message = "拉取失败：" + reason;
			pullState.tone = "bad";
			return { toast: trimToast("拉取失败：" + reason) };
		} finally {
			pullState.busy = false;
			pushPull();
		}
	}

	/** 右侧栏每个会话的「人设开 / 人设关」徽标数据。 */
	function badgeSessionIdsOf(scope = undefined) {
		const ids = new Set();
		const add = (raw) => {
			if (ids.size >= 128) return;
			if (typeof raw === "string" && raw) ids.add(raw);
		};
		add(scope?.sessionId);
		for (const id of badgeSessionIds) add(id);
		try {
			const listed = ctx.get("sessionQuery")?.listSessions?.();
			// 真实宿主里 listSessions 是异步的（返回 Promise）；同步 for...of 会抛
			// "not iterable"，徽标就只剩当前会话。缓存列表由 refreshBadgeSessionIds 异步填充。
			if (Array.isArray(listed)) {
				for (const item of listed) add(item?.header?.id || item?.id);
			}
		} catch { /* 无服务 */ }
		try {
			for (const item of (ctx.get("sessions")?.list?.() ?? [])) add(item?.id || item?.sessionId);
		} catch { /* 无服务 */ }
		return [...ids];
	}

	function badgeData(scope = undefined) {
		const ids = badgeSessionIdsOf(scope);
		const states = badgeStates(profile, ids);
		const out = {};
		for (const id of ids) {
			out[id] = states[id]?.on
				? { text: "人设开", icon: "robot", tone: "good" }
				: { text: "人设关", icon: "power", tone: "muted" };
		}
		return out;
	}

	function refreshBadgeSessionIds() {
		const applyList = (listed) => {
			if (!Array.isArray(listed)) return;
			badgeSessionIds = listed.map((x) => x?.header?.id || x?.id).filter((x) => typeof x === "string" && x);
			for (const push of [...badgePushers]) {
				try { push(); } catch { /* 单个实例出错不影响其他 */ }
			}
		};
		try {
			const listed = ctx.get("sessionQuery")?.listSessions?.();
			if (listed && typeof listed.then === "function") listed.then(applyList).catch(() => {});
			else applyList(listed);
		} catch { /* 无服务 */ }
	}

	function register() {
		if (typeof ctx.inject !== "function") return;
		try {
			ctx.inject(["dshGo"], (c) => {
				try {
					const go = c && c.dshGo;
					if (!go) return;
					// dshGo 服务可能在插件首次 apply 时尚未就绪；inject 回调在服务可用后执行，
					// 但桥接的原生清单扫描有 2s 缓存。主动发一次 internal/plugin 让扫描立即失效，
					// 避免刚注册就被桥接当成 undeclared / 插件已停用或找不到。
					try { ctx.emit("internal/plugin", ctx.fiber); } catch { /* 旧宿主无此事件 */ }

					// 输入框上方胶囊：状态显示与开关合体，点击即切换；换人设仍在右侧栏。
					let lastToggleAt = 0;
					if (typeof go.on === "function") {
						go.on("toggle-persona", onLimited((scope) => {
							// 防连点：App 在按钮重绘/重复点击时可能短时间多次 invoke，
							// 桥接每个插件每秒只放行少量调用，超了会返回「提示太频繁」。
							const now = Date.now();
							if (now - lastToggleAt < 700) return { toast: "操作太快，稍等一下" };
							lastToggleAt = now;
							const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
							const before = snapshot(profile, sid);
							if (!sid) {
								// 新对话首页还没有会话，App 不能执行 /purge 命令（会提示「先打开一个对话」）。
								// 这里直接切默认开关，新建的对话会继承这个默认值。
								const r = applyEnabled(!before.on, profile);
								pushAll();
								return { toast: r.text + " · 新对话默认" };
							}
							// 已有对话：显式发起 /purge on|off，让 App 执行同一条命令、
							// 在对话里出现命令结果，并继续复用命令的唯一开关入口 applyEnabled()。
							return {
								type: "command",
								name: "purge",
								args: before.on ? "off" : "on",
							};
						}));
						log("dshGo", "composer capsules registered");
					}

					// 主页面总览卡片。
					if (typeof go.overviewCard === "function") {
						go.overviewCard("overview", {
							view: (_scope, caps) => overviewView(caps),
							data: (scope, emit) => {
								const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
								let last = "";
								const push = (force = false) => {
									const data = overviewData(profile, sid);
									const json = JSON.stringify(data);
									if (!force && json === last) return;
									last = json;
									emit(data);
								};
								push(true);
								overviewPushers.add(push);
								const timer = setInterval(() => push(false), 3000);
								if (typeof timer.unref === "function") timer.unref();
								return () => { overviewPushers.delete(push); clearInterval(timer); };
							},
							actions: limited({
								toggle: (scope) => {
									const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
									const before = snapshot(profile, sid);
									const r = applyEnabled(!before.on, profile, sid);
									pushAll(sid);
									return { toast: r.text, refresh: true };
								},
								open: () => ({ open: "panel:personas" }),
							}),
						});
						log("dshGo", "overview card registered");
					}

					refreshBadgeSessionIds();
					if (typeof go.sessionBadge === "function" && !badgeRegistered) {
						badgeRegistered = true;
						go.sessionBadge("badge", (scope, emit) => {
							let last = "";
							const push = (force = false) => {
								const data = badgeData(scope);
								const json = JSON.stringify(data);
								if (!force && json === last) return;
								last = json;
								emit(data);
							};
							push(true);
							const entry = () => push(true);
							badgePushers.add(entry);
							const timer = setInterval(() => { refreshBadgeSessionIds(); push(false); }, 3000);
							if (typeof timer.unref === "function") timer.unref();
							return () => { badgePushers.delete(entry); clearInterval(timer); };
						});
						log("dshGo", "session badge registered");
					}

					const refresh = (scope, extra = []) => {
						const targets = ["personas", "pull", "persona-detail", ...extra];
						if (typeof go.refresh === "function") {
							for (const id of targets) {
								try { go.refresh(id, scope); } catch { /* 未打开的无影响 */ }
							}
						}
						const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
						pushAll(sid);
					};

					// 人设面板：只负责开关、模式、选人设；换人设不做成底部胶囊，在列表里点选。
					if (typeof go.panel === "function") {
						const panelView = (sid = "", caps = undefined) => {
							const s = snapshot(profile, sid);
							const cur = s.current;
							const list = personaList();
							const firstLine = (cur.description || "暂无说明")
								.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0] || "暂无说明";
							return {
								v: 1,
								type: "stack",
								children: [
									{
										type: "keyValue",
										items: [
											["人设", displayName(cur, 40) + (cur.missing ? "（文件缺失）" : "")],
											{ label: "状态", value: s.on ? "已开启" : (blockedReasonText(s.blockedBy) || "已关闭"), tone: s.on ? "good" : "muted" },
											["模式", s.mode],
											["字数", String(cur.chars)],
										],
									},
									{
										type: "list",
										items: [
											{
												title: "详情与修改",
												subtitle: "说明 · " + firstLine,
												action: { id: "openDetail", args: { persona: cur.id } },
											},
										],
									},
									{
										type: "actions",
										items: [
											{ label: s.on ? "关闭人设" : "开启人设", action: "toggle", icon: "power" },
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
									{ type: "text", text: "人设 " + list.length + " 个 · 点一行切换", tone: "muted" },
									{
										type: "actions",
										items: [
											{ label: "复制路径", action: "copyStoragePath", icon: "copy" },
											...(caps && Array.isArray(caps.features) && caps.features.includes("files")
												? [{ label: "导入人设", action: "importPersona", icon: "download" }]
												: []),
										],
									},
									{ type: "text", text: "目录：" + PERSONAS, tone: "muted" },
									{ type: "text", text: "手机存储目录：可直接用文件管理器修改、覆盖或添加 .md；改完下一轮生效。", tone: "muted" },
									{
										type: "list",
										items: list.slice(0, 50).map((m) => {
											// active 被隐藏时，列表里代表它的那行是正文完全相同的人设；按全文哈希比较，
											// 不能只比字数（同字数不同内容会误标「当前」）。
											const current = m.id === s.persona
												|| (s.persona === "active" && m.contentKey === s.current.contentKey);
											return {
												title: displayName(m, 40),
												trailing: current ? "当前" : String(m.chars) + " 字",
												icon: "agent",
												tone: current ? "good" : undefined,
												action: { id: "pick", args: { persona: m.id } },
											};
										}),
									},
								],
							};
						};
						go.panel("personas", {
							view: (scope, caps) => panelView(typeof scope?.sessionId === "string" ? scope.sessionId : "", caps),
							actions: limited({
								openDetail: (scope, event) => {
									const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
									const want = event?.value?.persona;
									if (typeof want === "string" && want) { detailSelection.set(sid, want); detailLast = want; }
									else { detailSelection.delete(sid); detailLast = ""; }
									return { open: "panel:persona-detail" };
								},
								pick: (scope, event) => {
									const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
									const id = event?.value?.persona;
									if (typeof id !== "string" || !id) return { toast: "没拿到人设名" };
									if (!personaExists(id)) return { toast: "人设文件不存在，已被删除或改名" };
									if (!setPersona(id, profile, sid).ok) return { toast: "没写成，看看磁盘" };
									detailSelection.delete(sid);
									refresh(scope);
									const switched = `已切到 ${displayName(snapshot(profile, sid).current, 20)} · 下一轮生效`;
									return { toast: trimToast(switched), refresh: true };
								},
								mode: (scope, event) => {
									const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
									const m = event?.value?.value;
									if (!MODES.includes(m)) return { toast: "模式不认识" };
									if (!setMode(m, profile, sid).ok) return { toast: "没写成，看看磁盘" };
									refresh(scope);
									const s = snapshot(profile, sid);
									return { toast: s.on ? `模式 ${m}` : `模式 ${m}（人设关着，打开后生效）`, refresh: true };
								},
								toggle: (scope) => {
									const sid = typeof scope?.sessionId === "string" ? scope.sessionId : "";
									const before = snapshot(profile, sid);
									const r = applyEnabled(!before.on, profile, sid);
									refresh(scope);
									return { toast: r.text, refresh: true };
								},
								refresh: (scope) => { refresh(scope); return { refresh: true }; },
								copyStoragePath: () => ({ copy: PERSONAS }),
								importPersona: () => {
									if (typeof go.readPickedFile !== "function") return { toast: "当前 App 不支持选择文件" };
									return { type: "pickFile", action: "importPersonaPicked", maxFiles: 4 };
								},
								importPersonaPicked: (scope, event) => {
									const value = event?.value;
									if (!value || value.status !== "selected") return { toast: value?.status === "cancelled" ? "已取消导入" : "没选到文件" };
									const files = Array.isArray(value.files) ? value.files.slice(0, 4) : [];
									let created = 0, updated = 0, skipped = 0, failed = 0;
									for (const f of files) {
										try {
											// 文件选择器可能带进 README / LICENSE / txt：按目录导入的同一套规则跳过。
											if (shouldIgnorePersonaFile(f.name || "")) { skipped++; continue; }
											const buf = go.readPickedFile(f.handle);
											const raw = buf instanceof Uint8Array ? Buffer.from(buf).toString("utf8") : String(buf ?? "");
											const r = importPersonaText(raw, f.name || "persona.md", { overwrite: true });
											if (r.skipped) skipped++;
											else if (r.action === "updated") updated++;
											else created++;
										} catch (e) {
											failed++;
											log("import-error", String(e && e.message || e));
										}
									}
									if (created + updated > 0) refresh(scope);
									if (created + updated === 0) {
										const why = failed > 0 ? "读取失败" : (skipped > 0 ? "没有可导入的正文" : "没有文件");
										return { toast: trimToast("导入失败：" + why) };
									}
									// 文件回调只读、不能带 open / command；toast + refresh 是允许的。
									let msg = "已导入 " + (created + updated) + " 个";
									if (updated) msg += "（更新 " + updated + "）";
									if (skipped) msg += "，跳过 " + skipped;
									if (failed) msg += "，失败 " + failed;
									return { toast: trimToast(msg), refresh: true };
								},
							}),
						});
						log("dshGo", "panel(panel) registered");
					}

					// 第三页：人设详情（纯原生面板，打开即稳定，不会有画布 WebView 超时/熔断）。
					if (typeof go.panel === "function") {
						const detailSessionOf = (scope) => (typeof scope?.sessionId === "string" ? scope.sessionId : "");
						const detailIdOf = (scope) => {
							const sid = detailSessionOf(scope);
							return pickDetailId(sid) || (sid ? "" : detailLast);
						};
						go.panel("persona-detail", {
							view: (scope) => detailPanelView(detailIdOf(scope), profile, detailSessionOf(scope)),
							data: (scope, emit) => {
								let last = "";
								const push = () => {
									const data = detailData(detailIdOf(scope), profile, detailSessionOf(scope));
									const json = JSON.stringify(data);
									if (json === last) return;
									last = json;
									emit(data);
								};
								push();
								detailPushers.add(push);
								return () => { detailPushers.delete(push); };
							},
							actions: limited({
								...detailActions({ detailIdOf, detailSessionOf, profile, pushDetail, pushAll, pushBodyEdit }),
								refresh: () => ({ refresh: true }),
							}),
						});
						log("dshGo", "panel(persona-detail native) registered");
					}

					// 多行正文编辑页：同页多段输入（每段 ≤1000 字），内存草稿随切页/返回自动写盘。
					if (typeof go.panel === "function") {
						const refreshDetailView = (scope) => {
							if (typeof go.refresh !== "function") return;
							try { go.refresh("persona-detail", scope); } catch { /* 未打开 */ }
						};
						const editSessionOf = (scope) => (typeof scope?.sessionId === "string" ? scope.sessionId : "");
						const editKeyOf = (scope) => editSessionOf(scope) || "*";
						const editPersonaOf = (scope) => {
							const sid = editSessionOf(scope);
							return resolveDetailPersonaId(pickDetailId(sid) || (sid ? "" : detailLast), profile, sid);
						};
						const chunksOf = (scope, id) => {
							const draft = bodyDrafts.get(editKeyOf(scope));
							if (draft && draft.id === id) return draft.chunks;
							return bodyEditChunks(id);
						};
						const windowCountOf = (chunks) => Math.max(1, Math.ceil(chunks.length / BODY_WINDOW_CHUNKS));
						const windowIndexOf = (scope, chunks) => {
							const wc = windowCountOf(chunks);
							const raw = bodyEditPage.get(editKeyOf(scope)) ?? 0;
							const cur = Math.max(0, Math.min(wc - 1, raw));
							if (cur !== raw) bodyEditPage.set(editKeyOf(scope), cur);
							return cur;
						};
						const windowBaseOf = (scope, chunks) => windowIndexOf(scope, chunks) * BODY_WINDOW_CHUNKS;
						const editData = (scope) => {
							const id = editPersonaOf(scope);
							const doc = readPersonaDoc(id);
							const chunks = chunksOf(scope, id);
							const wc = windowCountOf(chunks);
							const w = windowIndexOf(scope, chunks);
							const base = w * BODY_WINDOW_CHUNKS;
							const slice = chunks.slice(base, base + BODY_WINDOW_CHUNKS);
							const totalChars = chunks.reduce((n, t) => n + Array.from(t).length, 0);
							const data = {
								name: doc?.name || id,
								pageLabel: "第 " + (w + 1) + " / " + wc + " 页 · 全篇 " + chunks.length + " 段",
								charsLabel: totalChars + " 字",
								bodyText: slice[0] || "",
							};
							// 每个输入框的绑定名与当前页绑定（data.w<页>c<段>），另留 bodyText 兼容旧测试/旧视图。
							for (let j = 0; j < slice.length; j++) data[bodyFieldBind(w, j).slice(5)] = slice[j];
							return { data, slice, id, chunks, wc, w, base };
						};
						const editView = (scope) => {
							const { slice, wc, base, w } = editData(scope);
							return bodyEditView(wc, slice, base, w);
						};
						const rememberChunk = (scope, id, idx, val) => {
							const cur = chunksOf(scope, id).slice();
							if (idx < 0 || idx >= cur.length) return;
							cur[idx] = val;
							// 保持打开时的分块边界不变：改短或改长一段后，后续输入框的索引不会漂移。
							bodyDrafts.set(editKeyOf(scope), { id, chunks: cur, dirty: true });
						};
						/** 把内存草稿写回磁盘并保留分块（dirty=false）；没有改动时返回 ok 且 saved=false。 */
						const commitDraft = (scope, id) => {
							const key = editKeyOf(scope);
							const draft = bodyDrafts.get(key);
							if (!draft || draft.id !== id || !draft.dirty) return { ok: true, saved: false };
							const full = draft.chunks.join("").trim();
							if (!full) return { ok: false, error: "正文不能为空" };
							const r = savePersonaBody(id, full);
							if (r.ok !== true) {
								return { ok: false, error: String(r.error || "").includes("人设不存在")
									? "人设文件已被删除，无法保存" : "保存失败，请检查磁盘" };
							}
							draft.dirty = false;
							return { ok: true, saved: true };
						};
						const afterSave = (scope, id) => {
							const sid = editSessionOf(scope);
							const chunks = chunksOf(scope, id);
							const wc = windowCountOf(chunks);
							const cur = Math.max(0, Math.min(wc - 1, bodyEditPage.get(editKeyOf(scope)) ?? 0));
							bodyEditPage.set(editKeyOf(scope), cur);
							pushDetail();
							pushAll(sid);
							refreshDetailView(scope);
							pushBodyEdit();
							return editData(scope);
						};
						/** 离开编辑页后清掉该会话的页码，下次打开从第一页开始。 */
						const clearEditorPage = (scope) => {
							bodyEditPage.delete(editKeyOf(scope));
						};
						const switchPage = (delta) => (scope) => {
							const sid = editSessionOf(scope);
							const id = editPersonaOf(scope);
							const before = chunksOf(scope, id);
							const wc = windowCountOf(before);
							const cur = windowIndexOf(scope, before);
							const next = Math.max(0, Math.min(wc - 1, cur + delta));
							if (bodyDrafts.has(editKeyOf(scope))) {
								const r = commitDraft(scope, id);
								if (r.ok !== true) return { toast: r.error };
								if (r.saved) {
									pushDetail();
									pushAll(sid);
									refreshDetailView(scope);
								}
							}
							if (next === cur) {
								return { toast: "已是" + (delta < 0 ? "第一页" : "最后一页"), patch: { pageLabel: editData(scope).data.pageLabel } };
							}
							bodyEditPage.set(editKeyOf(scope), next);
							const d = editData(scope);
							pushBodyEdit();
							return {
								refresh: true,
								patch: { pageLabel: d.data.pageLabel, bodyText: d.data.bodyText },
								toast: "已切到第 " + (next + 1) + " 页（草稿保留）",
							};
						};
						go.panel("persona-body-edit", {
							view: (scope) => editView(scope),
							data: (scope, emit) => {
								let last = "";
								const push = (force = false) => {
									const { data } = editData(scope);
									const json = JSON.stringify(data);
									if (!force && json === last) return;
									last = json;
									emit(data);
								};
								push(true);
								const pushEntry = () => push(false);
								bodyEditPushers.add(pushEntry);
								return () => { bodyEditPushers.delete(pushEntry); };
							},
							actions: limited({
								changeBody: (scope, event) => {
									const val = event?.value?.value;
									const bind = event?.value?.bind;
									if (typeof val !== "string" || typeof bind !== "string") return [];
									const id = editPersonaOf(scope);
									const chunks = chunksOf(scope, id);
									const idx = bodyBindIndex(bind, windowBaseOf(scope, chunks));
									if (idx < 0) return [];
									rememberChunk(scope, id, idx, val);
									return [];
								},
								saveBodyPage: (scope, event) => {
									const id = editPersonaOf(scope);
									const chunks = chunksOf(scope, id);
									const base = windowBaseOf(scope, chunks);
									const values = event?.value?.values && typeof event.value.values === "object" ? event.value.values : {};
									let got = 0;
									for (const [bind, val] of Object.entries(values)) {
										if (typeof val !== "string") continue;
										const idx = bodyBindIndex(bind, base);
										if (idx < 0) continue;
										rememberChunk(scope, id, idx, val);
										got++;
									}
									if (!got) return { toast: "没读到正文" };
									const r = commitDraft(scope, id);
									if (r.ok !== true) return { toast: r.error };
									if (!r.saved) return { toast: "没有改动" };
									afterSave(scope, id);
									const want = Number.isInteger(event?.value?.idx) ? event.value.idx : 0;
									const n = base + Math.max(0, Math.min(BODY_WINDOW_CHUNKS - 1, want)) + 1;
									return { toast: "已保存第 " + n + " 段", refresh: true };
								},
								prevBodyPage: switchPage(-1),
								nextBodyPage: switchPage(1),
								reloadBodyPage: (scope) => {
									bodyDrafts.delete(editKeyOf(scope));
									const id = editPersonaOf(scope);
									const chunks = bodyEditChunks(id);
									const wc = windowCountOf(chunks);
									const cur = Math.max(0, Math.min(wc - 1, bodyEditPage.get(editKeyOf(scope)) ?? 0));
									bodyEditPage.set(editKeyOf(scope), cur);
									pushBodyEdit();
									return { refresh: true, patch: { pageLabel: editData(scope).data.pageLabel }, toast: "已重新载入原文" };
								},
								backToDetail: (scope) => {
									const id = editPersonaOf(scope);
									const r = commitDraft(scope, id);
									if (r.ok !== true) return { toast: r.error };
									clearEditorPage(scope);
									bodyDrafts.delete(editKeyOf(scope));
									pushDetail();
									refreshDetailView(scope);
									const out = { open: "panel:persona-detail" };
									if (r.saved) out.toast = "草稿已自动保存";
									return out;
								},
							}),
						});
						log("dshGo", "panel(persona-body-edit multiline) registered");
					}

					// 独立拉取页：指定仓库、配置镜像、覆盖开关、查看当前人设库。
					if (typeof go.panel === "function") {
						go.panel("pull", {
							view: () => pullPanelView(),
							data: (_scope, emit) => {
								let last = "";
								const push = (force = false) => {
									const data = pullData(profile);
									const json = JSON.stringify(data);
									if (!force && json === last) return;
									last = json;
									emit(data);
								};
								push(true);
								pullEmitters.add(push);
								const timer = setInterval(() => push(false), 3000);
								if (typeof timer.unref === "function") timer.unref();
								return () => { pullEmitters.delete(push); clearInterval(timer); };
							},
							actions: limited({
								editSource: () => {
									const st = readPluginSettings();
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
												default: clipUtf16(st.pullSource || DEFAULT_SOURCE, 400),
											},
											{
												name: "mirror",
												type: "text",
												label: "GitHub 镜像（可选）",
												placeholder: "https://gh-proxy.com 留空直连",
												maxLength: 400,
												default: clipUtf16(st.githubMirror || "", 400),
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
									// 取消弹窗是 App 补发的无手势调用：返回 toast 会被当作无手势效果并记诊断。
									if (!event?.value?.submitted) return [];
									const values = event.value.values || {};
									const source = String(values.source || "").trim() || readPluginSettings().pullSource || DEFAULT_SOURCE;
									const mirror = String(values.mirror || "").trim();
									const overwrite = values.overwrite !== false;
									// 先校验再落盘：来源/镜像不合法时不要再保存，否则后续每次拉取都用坏设置。
									try {
										parseSource(source);
										normalizeMirror(mirror);
									} catch (e) {
										return { toast: trimToast("设置有问题：" + String(e && e.message || e)) };
									}
									savePluginSettings({ pullSource: source, githubMirror: mirror, pullOverwrite: overwrite });
									return deferredPull(source, { mirror, overwrite });
								},
								pull: () => {
									const st = readPluginSettings();
									return deferredPull(st.pullSource || DEFAULT_SOURCE, { mirror: st.githubMirror || "", overwrite: st.pullOverwrite !== false });
								},
								default: (_scope) => {
									savePluginSettings({ pullSource: DEFAULT_SOURCE, githubMirror: "", pullOverwrite: true });
									pullState.message = `已恢复默认仓库：${DEFAULT_SOURCE}`;
									pullState.tone = "info";
									pushPull();
									return { toast: "已恢复默认源", refresh: true };
								},
								refresh: (_scope) => { pushPull(); return { refresh: true }; },
							}),
						});
						log("dshGo", "panel(pull) registered");
					}

					log("dshGo", "actions registered");
				} catch (e) {
					log("dshGo-error", String(e && e.message));
				}
			});
		} catch (e) {
			log("dshGo-error", String(e && e.message));
		}
	}

	/** 插件卸载/重载时清掉跨实例的编辑器状态和全局提示限流时间，
	 *  否则新实例第一次操作可能被旧时间戳拦掉提示。 */
	function dispose() {
		bodyDrafts.clear();
		bodyEditPage.clear();
		lastToastAt = 0;
	}

	return { register, pushAll, pushPull, syncTitle, dispose };
}
