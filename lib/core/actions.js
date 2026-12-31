// 统一的写操作入口：所有 UI / 命令 / 自动流程都通过这里修改状态。
// 只做状态写入和结果对象，不推 UI、不注册 hook。

import { readSettings, readState, runtimeOf, saveSettings, sessionStateOf, updateState } from "./state.js";
import { resolveDecision, snapshot } from "./resolve.js";
import { isMode, blockedReasonText } from "./policy.js";
import { log } from "./diagnostics.js";
import { personaExists, savePersonaBody, savePersonaMeta } from "./personas.js";

function patchSession(st, sessionId, patch) {
	st.dshSessions = st.dshSessions && typeof st.dshSessions === "object" && !Array.isArray(st.dshSessions)
		? st.dshSessions : {};
	st.dshSessions[sessionId] = { ...(sessionStateOf(st, sessionId) || {}), ...patch };
}

function patchRuntime(st, profile, patch) {
	st.dshRuntime = st.dshRuntime && typeof st.dshRuntime === "object" && !Array.isArray(st.dshRuntime)
		? st.dshRuntime : {};
	st.dshRuntime[profile] = { ...runtimeOf(st, profile), ...patch };
}

/** 开关：写 dshRuntime[profile].enabled（带 sessionId 时写 dshSessions[sessionId].enabled）。
 *  幂等 —— 设值，不翻转。返回 { ok, on, blockedBy, error? }。 */
export function setEnabled(on, profile = "", sessionId = "") {
	if (!profile) return { ok: false, on: false, blockedBy: "missing-profile", error: "missing-profile" };
	const r = updateState((st) => {
		if (sessionId) patchSession(st, sessionId, { enabled: !!on });
		else patchRuntime(st, profile, { enabled: !!on });
	});
	const post = r.ok ? r.state : readState();
	const d = resolveDecision({ state: post, profile, sessionId });
	log("set-enabled", profile + (sessionId ? " session=" + sessionId : "") + " " + (on ? "on" : "off")
		+ (d.on ? "" : " blockedBy=" + d.blockedBy) + (r.ok ? "" : " write-failed"));
	return { ok: r.ok, on: d.on, blockedBy: d.blockedBy ?? null, ...(r.ok ? {} : { error: r.error || "write-failed" }) };
}

/** 换人设。有 profile 时只改这一份运行态，不动 overrides / 全局默认 ——
 *  否则在 web 上换一次，desktop 的默认跟着变。
 *  带 sessionId 时同时更新 profile 级默认：已有会话各用各的，新会话继承最后一次选择。 */
export function setPersona(id, profile = "", sessionId = "") {
	// 只允许切到文件真实存在的人设；否则状态里会留下指向已删除文件的 id。
	if (!personaExists(id)) return { ok: false, error: "no-such-persona" };
	const r = updateState((st) => {
		if (sessionId) {
			patchSession(st, sessionId, { persona: id });
			if (profile) patchRuntime(st, profile, { persona: id });
		} else if (profile) {
			patchRuntime(st, profile, { persona: id });
		} else {
			st.persona = id;
			st.overrides = st.overrides && typeof st.overrides === "object" ? st.overrides : {};
			st.overrides.dsh = { ...(st.overrides.dsh ?? {}), persona: id };
		}
	});
	log("set-persona", id + (sessionId ? " session=" + sessionId : profile ? " profile=" + profile : "") + (r.ok ? "" : " write-failed"));
	return { ok: r.ok, ...(r.ok ? {} : { error: r.error || "write-failed" }) };
}

/** 只改模式，不碰开关。关着的时候改模式，下次打开就是这个模式。
 *  有 profile 时只写这一份，避免改掉别的 profile；非法模式不落盘。 */
export function setMode(mode, profile = "", sessionId = "") {
	if (!isMode(mode)) return { ok: false, error: "invalid-mode" };
	const r = updateState((st) => {
		if (sessionId) {
			patchSession(st, sessionId, { mode });
			if (profile) patchRuntime(st, profile, { mode });
		} else if (profile) {
			patchRuntime(st, profile, { mode });
		} else {
			st.overrides = st.overrides && typeof st.overrides === "object" ? st.overrides : {};
			st.overrides.dsh = { ...(st.overrides.dsh ?? {}), mode };
		}
	});
	log("set-mode", mode + (sessionId ? " session=" + sessionId : profile ? " profile=" + profile : "") + (r.ok ? "" : " write-failed"));
	return { ok: r.ok, ...(r.ok ? {} : { error: r.error || "write-failed" }) };
}

/** 插件级设置（拉取源 / 镜像 / 覆盖开关）：UI 不直接碰 state 层，统一走这里。 */
export function readPluginSettings() {
	return readSettings();
}

export function savePluginSettings(patch = {}) {
	return saveSettings(patch);
}

/** 开关的唯一入口：不管从面板、胶囊、命令还是右侧徽标触发，都写同一份 state。
 *  返回 { ok, on, text }，text 是给用户看的一句话。 */
export function applyEnabled(on, profile = "", sessionId = "") {
	const written = setEnabled(on, profile, sessionId);
	const after = snapshot(profile, sessionId);
	let result;
	if (!on && after.on) {
		result = { ok: false, on: true, text: written.ok
			? "没关掉：当前被其他设置拦住，看看模式或全局开关"
			: "没关掉：写不进 state.json，看看磁盘" };
	}
	else if (on && !after.on) {
		const why = blockedReasonText(after.blockedBy) || after.blockedBy || "未知原因";
		result = { ok: false, on: false, text: written.ok
			? `没能开启：${why}`
			: "没能开启：写不进 state.json，看看磁盘" };
	} else if (!on) result = { ok: true, on: false, text: "人设关" };
	else result = { ok: true, on: true, text: "人设开" };
	log("set-enabled-ui", `${on ? "on" : "off"}${sessionId ? " session=" + sessionId : ""} source=${result.ok ? "ok" : "blocked"}`);
	return result;
}
/** 保存人设正文（来自详情页表单，event.value.values 里取 data.form.body）。 */
export function savePersonaContent(id, values = {}) {
	const body = values["data.form.body"];
	if (typeof body !== "string") return { ok: false, error: "没拿到正文" };
	const r = savePersonaBody(id, body);
	log("save-persona-body", id + " " + (r.ok ? r.chars + "字" : r.error));
	return r;
}

/** 保存人设说明/名称（来自详情页弹窗）。 */
export function savePersonaDetails(id, values = {}) {
	const name = values.name;
	const description = values.description;
	const r = savePersonaMeta(id, { name, description });
	log("save-persona-meta", id + " " + (r.ok ? "ok" : r.error));
	return r;
}
