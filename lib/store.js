// 状态与人设：手机上的 agent-purge 数据目录。
//
// 目录布局（和桌面版一致，方便直接拷 state.json 过来）：
//   $AGENT_PURGE_HOME 或 ~/.agent-purge/
//     state.json          开关 / 模式 / 人设
//     personas/*.md       人设正文
//     personas/active.md  没指定人设时用它
//     dsh.log             一行一条运行日志
//
// 与 agent-purge 0.2.39 对齐的两件事：
//
//   1. 开关和模式是两个字段。开关在 dshRuntime[profile].enabled，
//      模式在 dshRuntime[profile].mode（回落到 overrides.dsh.mode）。
//      0.1.x 把开关写成 overrides.dsh.mode = "off"，导致关人设会丢掉
//      strict、改模式会顺带开人设 —— 这一版不再动 mode。
//
//   2. 通道语义照桌面版：armed.dsh 里有 slash（热切）时，必须
//      dshRuntime[profile].enabled === true 才注入；只有 install（常驻）
//      时按 enabled 的原值走，未设置视为常驻开。
//
// 和桌面版的差别只有一处：这里没有 runtime lease（那是 agent-purge CLI
// 启动子进程时用的临时会话标记），手机上没有人跑那个 CLI，一律按常驻算。

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const HOME = process.env.AGENT_PURGE_HOME || join(homedir(), ".agent-purge");
export const STATE = join(HOME, "state.json");
export const PERSONAS = join(HOME, "personas");
export const ACTIVE = join(PERSONAS, "active.md");
export const LOG = join(HOME, "dsh.log");
// 人设正文不随插件包分发，只带一份中性起步模板；其余从数据目录或在线仓库拉取。
const BUNDLED = join(PKG_ROOT, "templates");

export const MODES = ["strict", "replace", "append"];

const DEFAULT_STATE = {
	v: 1,
	persona: "active",
	default: { harness: "dsh", mode: "replace" },
	armed: { dsh: ["install"] },
	overrides: { dsh: { mode: "replace" } },
	// 每个 profile 一份运行态。桌面版由 CLI 写，这里由插件自己写。
	dshRuntime: {},
	dshProfiles: null,
	disabledHarnesses: [],
	settings: { language: "auto", theme: "auto" },
};

export function log(ev, extra) {
	try {
		appendFileSync(LOG, new Date().toISOString() + " " + ev + (extra ? " " + extra : "") + "\n");
	} catch { /* 只读环境不抛 */ }
}

/** 首次运行把目录和人设准备好。装完就能用，不需要先跑 CLI。 */
export function ensure(profile = "") {
	try {
		mkdirSync(PERSONAS, { recursive: true });
		// 数据目录没有任何人设时，拷一份中性模板作为 active.md 起步。
		if (!existsSync(ACTIVE) && existsSync(join(BUNDLED, "neutral.md"))) {
			writeFileSync(ACTIVE, readFileSync(join(BUNDLED, "neutral.md")));
		}
		if (!existsSync(STATE)) writeJSON(STATE, DEFAULT_STATE);
		if (profile) ensureRuntime(profile);
	} catch (e) {
		log("ensure-error", String(e && e.message));
	}
}

/** 当前 profile 还没有运行态就补一份「开」：从桌面拷来的 state 里只有
 *  desktop，手机上跑的是 web，缺了会按热切语义判成关，装上像没生效。 */
function ensureRuntime(profile) {
	const st = readState();
	if (!st) return;
	if (st.dshRuntime && st.dshRuntime[profile] && typeof st.dshRuntime[profile] === "object") return;
	st.dshRuntime = st.dshRuntime && typeof st.dshRuntime === "object" ? st.dshRuntime : {};
	st.dshRuntime[profile] = { enabled: true };
	writeState(st);
	log("runtime-init", profile + " enabled=true");
}

export function readState() {
	try {
		const st = JSON.parse(readFileSync(STATE, "utf8"));
		return st && typeof st === "object" && !Array.isArray(st) ? st : null;
	} catch {
		return null;
	}
}

export function writeState(next) {
	return writeJSON(STATE, next) ? next : null;
}

/** 插件级设置：仓库源、GitHub 镜像等；和 state.json 其他字段一起保存。 */
export function readSettings() {
	const st = readState();
	const s = st && st.settings && typeof st.settings === "object" && !Array.isArray(st.settings) ? st.settings : {};
	return s;
}

export function saveSettings(patch = {}) {
	const st = readState() ?? structuredClone(DEFAULT_STATE);
	const prev = st.settings && typeof st.settings === "object" && !Array.isArray(st.settings) ? st.settings : {};
	const next = { ...prev };
	for (const [k, v] of Object.entries(patch)) {
		if (v === undefined) continue;
		if (v === "" || v === null) delete next[k];
		else next[k] = v;
	}
	st.settings = next;
	return writeState(st) ? next : null;
}

/** 写失败（Windows 上目标文件被占用、磁盘满）不抛：调用方按返回值处理，
 *  面板 action 抛异常会让 dsh-go 弹一屏红字。 */
function writeJSON(file, value) {
	try {
		mkdirSync(dirname(file), { recursive: true });
		const tmp = file + ".tmp-" + process.pid + "-" + Date.now();
		writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
		renameSync(tmp, file);
		return true;
	} catch (e) {
		log("write-error", file + " " + String(e && e.message));
		try { unlinkSync(file + ".tmp-" + process.pid + "-" + Date.now()); } catch { /* 清不掉就算了 */ }
		return false;
	}
}

/** state.json 的修改时间 + 大小，状态条用它决定要不要重算。
 *  只比 mtime 的话，同一毫秒内的两次写入会被漏掉。 */
export function stateStamp() {
	try {
		const s = statSync(STATE);
		return s.mtimeMs + ":" + s.size;
	} catch {
		return "0";
	}
}

/** id 能不能当文件名：排除空、点开头、路径分隔符、Windows 非法字符、控制字符。
 *  不限制 ASCII —— 手机上放一份「小码酱.md」也该能选中。 */
export function validPersonaId(id) {
	if (typeof id !== "string" || !id || id.length > 64) return false;
	if (id === "active") return false;
	if (/^[.\/\\]/.test(id)) return false;
	return !/[\x00-\x1f\/\\:*?"<>|]/.test(id);
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** 读人设正文：id 为 active / 空 / 不存在时退回 active.md，再退回包内的 active.md。 */
export function personaBody(id) {
	const pick = (file) => {
		try {
			return readFileSync(file, "utf8").replace(FRONTMATTER, "").trim();
		} catch {
			return "";
		}
	};
	if (validPersonaId(id)) {
		const hit = pick(join(PERSONAS, id + ".md"));
		if (hit) return hit;
	}
	return pick(ACTIVE) || pick(join(BUNDLED, "neutral.md"));
}

/** 可用人设列表（按文件名，active 排第一）。 */
export function listPersonas() {
	const ids = new Set();
	try {
		for (const f of readdirSync(PERSONAS)) {
			if (!f.endsWith(".md") || f.startsWith(".")) continue;
			ids.add(f.slice(0, -3));
		}
	} catch { /* 目录还没建 */ }
	const all = [...ids].sort((a, b) => a === "active" ? -1 : b === "active" ? 1 : a.localeCompare(b));
	return all;
}

/** 人设的展示信息：frontmatter 的 name / description / order + 正文字数。
 *  手机上光看 id（eni-gemini-36）认不出是谁，面板和状态条都用 name。
 *  只读一次文件：personaBody 那次读盘在这里合并掉了，否则面板列 21 个人设要读 42 次。 */
export function personaMeta(id) {
	const own = validPersonaId(id) ? join(PERSONAS, id + ".md") : "";
	const hasOwn = Boolean(own) && existsSync(own);
	const file = hasOwn ? own : (existsSync(ACTIVE) ? ACTIVE : join(BUNDLED, "neutral.md"));
	let raw = "";
	try {
		raw = readFileSync(file, "utf8");
	} catch { /* 读不到就当空人设 */ }
	const fm = FRONTMATTER.exec(raw);
	const body = (fm ? raw.slice(fm[0].length) : raw).trim();
	let name = id;
	let description = "";
	let order = 999;
	if (fm) {
		for (const line of fm[1].split(/\r?\n/)) {
			const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
			if (!kv) continue;
			const value = kv[2].replace(/^["']|["']$/g, "").trim();
			if (!value) continue;
			if (kv[1] === "name") name = value;
			else if (kv[1] === "description") description = value;
			else if (kv[1] === "order") {
				const n = Number(value);
				if (Number.isFinite(n)) order = n;
			}
		}
	}
	// active.md 通常没有 frontmatter，直接显示 "active" 认不出是什么
	if (id === "active" && name === id) name = "默认人设";
	return {
		id,
		name,
		description,
		order,
		missing: Boolean(own) && !hasOwn,
		chars: body.length,
		// 判「两份人设是不是同一内容」用：字数可能撞，正文前 80 字符不会
		fingerprint: body.slice(0, 80) + "|" + body.length,
	};
}

/** 面板用：带展示信息的人设列表。order 小的在前（人设文件自己排的优先级），
 *  active 永远第一，同 order 按名字。
 *  active 和某个具名人设正文一样时，把 active 藏掉 —— 那是同一份内容的两个副本，
 *  留带名字的那个更好认。 */
export function personaList() {
	const all = listPersonas().map((id) => personaMeta(id));
	const active = all.find((m) => m.id === "active");
	const rest = all.filter((m) => m.id !== "active");
	const duplicate = active && rest.some((m) => m.fingerprint === active.fingerprint);
	const shown = duplicate ? rest : (active ? [active, ...rest] : rest);
	return shown.sort((a, b) => {
		if (a.id === "active") return -1;
		if (b.id === "active") return 1;
		return a.order - b.order || a.name.localeCompare(b.name, "zh");
	});
}

// 全角/宽字符：截断要按显示宽度算，不能按字符数 —— 9 个中文字在状态条上等于 18 个半角。
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;

/** 显示名：有中文名就用中文名，没有退回 id。按显示宽度截断，超了补省略号。 */
export function displayName(meta, max = 16) {
	const raw = meta && meta.name && meta.name !== meta.id ? meta.name : (meta?.id ?? "");
	let out = "";
	let width = 0;
	for (const ch of raw) {
		const w = WIDE.test(ch) ? 2 : 1;
		if (width + w > max) return out + "…";
		out += ch;
		width += w;
	}
	return out;
}

function runtimeOf(state, profile) {
	const local = profile ? state?.dshRuntime?.[profile] : null;
	return local && typeof local === "object" && !Array.isArray(local) ? local : {};
}

/** 判定顺序与 agent-purge 0.2.39 的 resolveActivation 一致。
 *  enabled 由调用方按通道语义算好再传进来（undefined 不算停）。 */
export function resolveActivation(state, id = "dsh", context = {}) {
	const override = state?.overrides?.[id] ?? {};
	const local = runtimeOf(state, context.profile);
	const sess = context.session && typeof context.session === "object" ? context.session : {};
	const persona = typeof sess.persona === "string" && sess.persona
		? sess.persona
		: typeof local.persona === "string" && local.persona
			? local.persona
			: typeof override.persona === "string" && override.persona
				? override.persona
				: (state?.persona ?? "active");
	const modeFromSession = MODES.includes(sess.mode) ? sess.mode : null;
	const modeFromRuntime = MODES.includes(local.mode) ? local.mode : null;
	const modeFromOverride = MODES.includes(override.mode) ? override.mode : override.mode === "off" ? "off" : null;
	const mode = context.mode ?? modeFromSession ?? modeFromRuntime ?? modeFromOverride ?? state?.default?.mode ?? "replace";
	const result = { on: false, mode, persona, blockedBy: null, source: null };
	const stop = (reason) => ({ ...result, mode: "off", blockedBy: reason });

	if (!state || typeof state !== "object") return stop("missing-state");
	if (state.default?.mode === "off") return stop("global-pause");
	if (override.mode === "off") return stop("harness-off");
	if (Array.isArray(state.disabledHarnesses) && state.disabledHarnesses.includes(id)) return stop("harness-disabled");
	if (context.enabled === false) return stop("session-off");
	if (context.profile && Array.isArray(state.dshProfiles) && !state.dshProfiles.includes(context.profile)) return stop("profile-off");
	if (!MODES.includes(mode)) return stop("invalid-mode");

	const channels = Array.isArray(state.armed?.[id]) ? state.armed[id] : [];
	if (!channels.includes("install") && !channels.includes("slash")) return stop("not-enabled");
	return { ...result, on: true, source: channels.includes("install") ? "resident" : "slash" };
}

/** 当前 profile 的激活状态：把通道语义算成 enabled 再判定。
 *  热切（slash）开启时，未 /purge on 前默认关；只有常驻（install）时按原值走。
 *  传 state 就复用调用方已经读出来的那份，避免一次快照读两遍盘。 */
function sessionStateOf(state, sessionId) {
	if (!sessionId || !state || typeof state !== "object") return null;
	const table = state.dshSessions;
	if (!table || typeof table !== "object" || Array.isArray(table)) return null;
	const v = table[sessionId];
	return v && typeof v === "object" && !Array.isArray(v) ? v : null;
}

export function activation(profile = "", state = undefined, sessionId = "") {
	const st = state !== undefined ? state : readState();
	if (!st) return { on: false, mode: "off", persona: "active", blockedBy: "missing-state", source: null };
	const channels = Array.isArray(st.armed?.dsh) ? st.armed.dsh : [];
	const local = runtimeOf(st, profile);
	const sess = sessionStateOf(st, sessionId);
	const slashActive = channels.includes("slash");
	let enabled = slashActive ? local.enabled === true : local.enabled;
	if (sess && sess.enabled !== undefined) enabled = sess.enabled === true;
	return resolveActivation(st, "dsh", { profile, enabled, session: sess || {} });
}

/** 插件每轮真正用的入口：状态 → { mode, body, persona } 或 null（不注入）。 */
export function cfg(profile = "", sessionId = "") {
	const c = activation(profile, undefined, sessionId);
	if (!c.on) return null;
	const body = personaBody(c.persona);
	return body ? { mode: c.mode, body, persona: c.persona } : null;
}

/** 给 UI 用的快照：不管开没开都给全量信息。
 *  只读当前人设那一份文件；完整列表由面板自己调 personaList()，状态条不背这个开销。 */
export function snapshot(profile = "", sessionId = "") {
	const st = readState() ?? DEFAULT_STATE;
	const c = activation(profile, st, sessionId);
	const channels = Array.isArray(st.armed?.dsh) ? st.armed.dsh : [];
	const local = runtimeOf(st, profile);
	const sess = sessionStateOf(st, sessionId) || {};
	const current = personaMeta(c.persona);
	return {
		on: c.on,
		// 关着的时候也把「下次开会用什么模式」报出来，UI 不会显示成 off
		mode: c.on ? c.mode : (MODES.includes(sess.mode) ? sess.mode
			: MODES.includes(local.mode) ? local.mode
				: MODES.includes(st.overrides?.dsh?.mode) ? st.overrides.dsh.mode
					: st.default?.mode ?? "replace"),
		persona: c.persona,
		current,
		blockedBy: c.blockedBy,
		slash: channels.includes("slash"),
		channels,
		chars: current.chars,
		personas: listPersonas(),
	};
}

/** 开关：写 dshRuntime[profile].enabled。幂等 —— 设值，不翻转。
 *  这是 /purge on|off 与面板按钮、胶囊共用的唯一入口。 */
export function setEnabled(on, profile = "", sessionId = "") {
	if (!profile) return false;
	const st = readState() ?? structuredClone(DEFAULT_STATE);
	if (sessionId) {
		st.dshSessions = st.dshSessions && typeof st.dshSessions === "object" ? st.dshSessions : {};
		st.dshSessions[sessionId] = { ...(sessionStateOf(st, sessionId) || {}), enabled: !!on };
	} else {
		st.dshRuntime = st.dshRuntime && typeof st.dshRuntime === "object" ? st.dshRuntime : {};
		st.dshRuntime[profile] = { ...runtimeOf(st, profile), enabled: !!on };
	}
	const saved = writeState(st);
	const c = activation(profile, saved ?? undefined, sessionId);
	log("set-enabled", profile + (sessionId ? " session=" + sessionId : "") + " " + (on ? "on" : "off")
		+ (c.on ? "" : " blockedBy=" + c.blockedBy) + (saved ? "" : " write-failed"));
	return c.on;
}

/** 换人设。有 profile 时只改这一份运行态，不动 overrides / 全局默认 ——
 *  否则在 web 上换一次，desktop 的默认跟着变。 */
export function setPersona(id, profile = "", sessionId = "") {
	const st = readState() ?? structuredClone(DEFAULT_STATE);
	if (sessionId) {
		st.dshSessions = st.dshSessions && typeof st.dshSessions === "object" ? st.dshSessions : {};
		st.dshSessions[sessionId] = { ...(sessionStateOf(st, sessionId) || {}), persona: id };
		// 同时更新 profile 级默认：已有会话各用各的，新会话继承最后一次选择。
		if (profile) {
			st.dshRuntime = st.dshRuntime && typeof st.dshRuntime === "object" ? st.dshRuntime : {};
			st.dshRuntime[profile] = { ...runtimeOf(st, profile), persona: id };
		}
	} else if (profile) {
		st.dshRuntime = st.dshRuntime && typeof st.dshRuntime === "object" ? st.dshRuntime : {};
		st.dshRuntime[profile] = { ...runtimeOf(st, profile), persona: id };
	} else {
		st.persona = id;
		st.overrides = st.overrides ?? {};
		st.overrides.dsh = { ...(st.overrides.dsh ?? {}), persona: id };
	}
	const saved = writeState(st);
	log("set-persona", id + (sessionId ? " session=" + sessionId : profile ? " profile=" + profile : "") + (saved ? "" : " write-failed"));
	return !!saved;
}

/** 只改模式，不碰开关。关着的时候改模式，下次打开就是这个模式。
 *  有 profile 时只写这一份，避免改掉别的 profile。 */
export function setMode(mode, profile = "", sessionId = "") {
	const st = readState() ?? structuredClone(DEFAULT_STATE);
	if (sessionId) {
		st.dshSessions = st.dshSessions && typeof st.dshSessions === "object" ? st.dshSessions : {};
		st.dshSessions[sessionId] = { ...(sessionStateOf(st, sessionId) || {}), mode };
		// 同时更新 profile 级默认：已有会话各用各的，新会话继承最后一次选择。
		if (profile) {
			st.dshRuntime = st.dshRuntime && typeof st.dshRuntime === "object" ? st.dshRuntime : {};
			st.dshRuntime[profile] = { ...runtimeOf(st, profile), mode };
		}
	} else if (profile) {
		st.dshRuntime = st.dshRuntime && typeof st.dshRuntime === "object" ? st.dshRuntime : {};
		st.dshRuntime[profile] = { ...runtimeOf(st, profile), mode };
	} else {
		st.overrides = st.overrides ?? {};
		st.overrides.dsh = { ...(st.overrides.dsh ?? {}), mode };
	}
	const saved = writeState(st);
	log("set-mode", mode + (sessionId ? " session=" + sessionId : profile ? " profile=" + profile : "") + (saved ? "" : " write-failed"));
	return !!saved;
}

/** 按当前实际状态翻转，返回翻转后的真实状态。 */
export function toggle(profile = "") {
	const c = activation(profile);
	return setEnabled(!c.on, profile);
}
