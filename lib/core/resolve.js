// 统一解析入口：state + profile + sessionId + agent → Decision。
// 所有注入入口、快照、UI 数据、命令都从这里派生，不再各自推导。
//
// Decision 约定：
//   · on === false 时，宿主必须得到原始 assembly；
//   · skipped === true 时，不注入，也不做 shadow；
//   · mode 永远不返回 "off"（关闭用 on: false 表示），关闭时返回「下次开会用什么模式」；
//   · body 为空时，不注入（用 injectable() / configOf() 判断）。

import { readState, runtimeOf, sessionStateOf } from "./state.js";
import { personaBody, personaMeta } from "./personas.js";

import { MODES, skipInjectionReason } from "./policy.js";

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

/** 当前生效（或下次生效）的模式：永远返回合法模式，不返回 "off"。
 *  顺序与 resolveActivation 一致：会话 → profile 运行态 → overrides.dsh → default。 */
function requestedMode(state, profile, sessionId) {
	if (!state || typeof state !== "object") return "replace";
	const local = runtimeOf(state, profile);
	const sess = sessionStateOf(state, sessionId) || {};
	if (MODES.includes(sess.mode)) return sess.mode;
	if (MODES.includes(local.mode)) return local.mode;
	const override = state.overrides?.dsh?.mode;
	if (MODES.includes(override)) return override;
	if (MODES.includes(state.default?.mode)) return state.default.mode;
	return "replace";
}

/** @typedef {Object} Decision
 * @property {boolean} on
 * @property {"strict"|"replace"|"append"} mode
 * @property {string} personaId
 * @property {string} body
 * @property {string|null} blockedBy
 * @property {boolean} skipped
 * @property {string} skipReason
 */

/** 唯一解析入口。state 可显式传入以复用一次读盘结果。 */
export function resolveDecision({ state, profile = "", sessionId = "", agent = undefined } = {}) {
	const st = state !== undefined ? state : readState();
	const skipReason = skipInjectionReason(agent);
	const act = activation(profile, st, sessionId);
	const on = Boolean(act && act.on);
	const personaId = (act && typeof act.persona === "string" && act.persona) || "active";
	const body = on ? personaBody(personaId) : "";
	return {
		on,
		mode: requestedMode(st, profile, sessionId),
		personaId,
		body,
		blockedBy: act?.blockedBy ?? null,
		skipped: Boolean(skipReason),
		skipReason,
	};
}

/** 是否真的会注入：开着、没被跳过、正文非空。 */
export function injectable(decision) {
	return Boolean(decision && decision.on && !decision.skipped
		&& typeof decision.body === "string" && decision.body.length > 0
		&& MODES.includes(decision.mode));
}

/** 注入用的最小配置（与旧 cfg() 返回值同形），不可注入时为 null。 */
export function configOf(decision) {
	if (!injectable(decision)) return null;
	return { mode: decision.mode, body: decision.body, persona: decision.personaId };
}

/** 兼容旧调用：状态 → { mode, body, persona } 或 null（不注入）。 */
export function cfg(profile = "", sessionId = "") {
	return configOf(resolveDecision({ profile, sessionId }));
}

/** 给 UI 用的快照：不管开没开都给全量信息。
 *  只读当前人设那一份文件；完整列表由面板自己调 personaList()，状态条不背这个开销。 */
export function snapshot(profile = "", sessionId = "") {
	// 不能用 DEFAULT_STATE 顶替：DEFAULT_STATE 里 armed 有 install，会让快照显示「开」，
	// 而真正的注入（resolveDecision 直接读 state）此时是 missing-state 不注入。两边必须一致。
	const st = readState();
	const d = resolveDecision({ state: st, profile, sessionId });
	const channels = Array.isArray(st?.armed?.dsh) ? st.armed.dsh : [];
	const current = personaMeta(d.personaId);
	return {
		on: d.on,
		// 关着的时候也把「下次开会用什么模式」报出来，UI 不会显示成 off
		mode: d.mode,
		persona: d.personaId,
		current,
		blockedBy: d.blockedBy,
		slash: channels.includes("slash"),
		channels,
		chars: current.chars,
	};
}

/** 右侧栏徽标用：一次读盘算出一批会话的开关状态（UI 不直接碰 state）。 */
export function badgeStates(profile = "", sessionIds = []) {
	const st = readState();
	const out = {};
	for (const id of sessionIds) {
		// 徽标只看开关；不要走 resolveDecision —— 那会为每个会话读一遍完整人设正文，
		// 128 个会话每 3 秒推一次会把手机存储读爆。
		out[id] = { on: Boolean(activation(profile, st, id).on) };
	}
	return out;
}