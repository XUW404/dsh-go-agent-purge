// strict 模式的宿主适配：当轮消息过滤 + 会话表面占位替换。
// 只负责 strict；其他模式不经过这里。
//
// 关键约束（历史修复，不能回归）：
//   · 当轮 messages 过滤在 agent/pre-step 完成；
//   · 表面节点替换只能在 agent/request 做 —— 此时 step/start 已写入，turn/step 合法；
//   · 占位消息是保留原 source 的 user/message（带新 id、极短文本），不触发 systemPrompt 投影重建；
//   · 已存在的占位消息靠文本识别，不能重复替换；
//   · 过滤后为空时保留原消息，避免宿主把 turn 静默 completed；
//   · 不因过滤重置 request series；所有失败只记日志，不抛给宿主。

import { randomUUID } from "node:crypto";

export const STRICT_STRIP_KINDS = new Set(["agent-instructions", "skill-catalog", "runtime-context"]);
export const STRICT_PLACEHOLDER = "[上下文已按 strict 模式省略]";

export function isStripUser(m) {
	if (!m || m.role !== "user") return false;
	const k = m.source && m.source.kind;
	return typeof k === "string" && STRICT_STRIP_KINDS.has(k);
}

export function makeIsPlaceholder(placeholderText = STRICT_PLACEHOLDER) {
	return (m) => Boolean(
		m && m.role === "user" && Array.isArray(m.content) && m.content.length === 1
		&& m.content[0] && m.content[0].type === "text" && m.content[0].text === placeholderText
	);
}

export const isPlaceholder = makeIsPlaceholder();

/** 过滤当轮 messages：去掉宿主的 agent-instructions / skill-catalog / runtime-context；
 *  已经替换过的占位消息（保留原 source.kind）要留着，不能二次处理。纯函数，便于单测。 */
export function filterStrictMessages(messages, { placeholderText = STRICT_PLACEHOLDER } = {}) {
	if (!Array.isArray(messages)) return { messages, before: 0, kept: 0, removed: 0 };
	const ph = makeIsPlaceholder(placeholderText);
	const before = messages.length;
	const kept = messages.filter((m) => !isStripUser(m) || ph(m));
	return { messages: kept, before, kept: kept.length, removed: before - kept.length };
}

function isStrictDecision(d) {
	return Boolean(d && d.on && !d.skipped && d.mode === "strict" && d.body);
}

export function createStrictController({
	log = () => {},
	sessionIdOf = () => "",
	getDecision = () => null,
	placeholderText = STRICT_PLACEHOLDER,
	newId = randomUUID,
} = {}) {
	const ph = makeIsPlaceholder(placeholderText);
	const pendingClean = new WeakSet();

	// 把会话表面上已存在的宿主上下文节点替换为「同 source 的占位消息」。
	// 保留原 source 对象（含 baseline/entries/sections），宿主去重逻辑仍认为该上下文
	// 已注入，不会每步重新生成；user/message 不触发 systemPrompt 投影 needsRebuild。
	function cleanSurface(session, turn, step) {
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
			// 已经是占位消息就不再重复替换：占位保留了原 source.kind，必须靠内容识别。
			if (ph(ev.data)) continue;
			const placeholder = {
				id: newId(),
				role: "user",
				content: [{ type: "text", text: placeholderText }],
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
	}

	/** agent/pre-step：过滤当轮消息，并记下本轮需要在 agent/request 清理表面节点。 */
	function onPreStep(decision, agent) {
		let out = decision;
		try {
			if (!agent || !out || out.kind !== "enter") return out;
			const d = getDecision(agent);
			if (!isStrictDecision(d)) return out;
			const sid = sessionIdOf(agent);
			const res = filterStrictMessages(out.messages, { placeholderText });
			if (res.removed > 0) {
				// 不能把一轮消息全部过滤为空：宿主在 phase.step === 0 且 messages 为空时
				// 会直接把 turn 以 completed 结束，既不调用模型也不报错。
				if (res.kept > 0) {
					// 过滤上下文不重置 request series：避免每步破坏 prompt cache / 工具历史。
					out = { ...out, messages: res.messages };
					log("strict-strip", `session=${sid || "-"} inbox=${res.removed}`);
				} else {
					log("strict-strip-skip", `session=${sid || "-"} all ${res.before} messages would be stripped`);
				}
			}
			pendingClean.add(agent);
		} catch (e) {
			log("hook-error", "strict-pre-step: " + String(e && e.message || e));
		}
		return out;
	}

	/** agent/request：清理表面节点（此步的 step/start 已写入，turn/step 合法）。 */
	function onRequest(agent, turn, step) {
		let replaced = 0;
		try {
			if (!agent || !pendingClean.has(agent)) return 0;
			pendingClean.delete(agent);
			const d = getDecision(agent);
			if (!isStrictDecision(d)) return 0;
			const sid = sessionIdOf(agent);
			replaced = cleanSurface(agent.session, turn, step);
			if (replaced > 0) log("strict-strip", `session=${sid || "-"} surface=${replaced}`);
		} catch (e) {
			log("strict-clean-error", String(e && e.message || e));
		}
		return replaced;
	}

	return { onPreStep, onRequest, isPlaceholder: ph };
}