// complete persona preset shadow：检测宿主 complete:true 人设 preset，
// 在 agent scope 挂同名、非 complete 的空 section 顶掉它，并管理挂/摘生命周期。
//
// 背景：DSH 0.3 的 agent preset 里 @deepseek-ai/dsh-persona 可以带 complete:true
// 注册 deployment:persona-prefix。宿主的 SystemPrompt.assemble() 在瀑布之后会把
// sections 强制还原成这一条，瀑布里写的人设会被整段盖回去。
// 办法：在 agent scope 挂同名、非 complete 的空 section（nearest scope wins）。
// agent 销毁、关人设、或切到不带 complete 的 preset 时摘掉。

import { injectable } from "../core/resolve.js";

// 只认 @deepseek-ai/dsh-persona 自己条目里的 config.complete:true；
// preset 文档是 entry list YAML，block 与 flow/JSON 两种写法都扫一遍。
export function docHasCompletePersona(raw) {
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
}

export function createPresetShadowController({
	log = () => {},
	getDecision = () => null,
	getAgentPresets = () => null,
} = {}) {
	const shadows = new WeakMap();
	const disposed = new WeakSet();
	// 已判定为普通（非 complete）人设的 preset id，稳态不重复读文档
	const checked = new WeakMap();

	const presetIdOf = (agent) => {
		try {
			const ap = getAgentPresets();
			if (!ap || typeof ap.composedPreset !== "function") return "";
			return ap.composedPreset(agent && agent.ctx) || "";
		} catch { return ""; }
	};

	const completePreset = async (agent) => {
		try {
			const ap = getAgentPresets();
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

	/** agent/created：人设真正可注入且 preset 是 complete 时挂 shadow；关/跳过时绝不动宿主。 */
	async function onCreated(agent, sessionId) {
		try {
			if (!injectable(getDecision(agent, sessionId))) return;
			const id = await completePreset(agent);
			if (id && injectable(getDecision(agent, sessionId))) addShadow(agent, id);
		} catch (e) {
			log("shadow-error", "created " + (e && e.message || e));
		}
	}

	function onDisposed(agent) {
		disposed.add(agent);
		dropShadow(agent);
	}

	/** 每轮 assemble 前同步：关闭时摘 shadow；切 preset 时按当前 composedPreset 重判；
	 *  兜底补挂 agent/created 没挂上的 complete preset（下一轮生效）。 */
	async function sync(agent, sessionId) {
		try {
			if (!injectable(getDecision(agent, sessionId))) {
				dropShadow(agent);
				return;
			}
			const shadow = shadows.get(agent);
			const id = presetIdOf(agent);
			// 切预设（chat→standard 等）复用同一个 agent 和 ctx，只 rebind scope parent，
			// 不会重发 agent/created：旧 preset 的 shadow 要按当前 composedPreset 摘掉。
			if (shadow && shadow.preset !== id) dropShadow(agent);
			if (!shadows.has(agent) && id && checked.get(agent) !== id) {
				const completeId = await completePreset(agent);
				if (completeId && injectable(getDecision(agent, sessionId)) && !disposed.has(agent)) addShadow(agent, completeId);
			}
		} catch (e) {
			log("shadow-error", "sync " + (e && e.message || e));
		}
	}

	return { docHasCompletePersona, presetIdOf, addShadow, dropShadow, onCreated, onDisposed, sync };
}