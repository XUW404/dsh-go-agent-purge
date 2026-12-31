// 人设改写层：纯函数，无宿主依赖，无文件读写。
//
// 移植自 agent-purge 0.2.36（lib/rewrite.mjs + dsh 插件产物里的同源代码）。
// 行为必须和桌面版一致，否则同一个 active.md 在手机和电脑上注入结果不同。
//
// 三个关键点：
//   1. strict  = 只留人设，宿主提示词全部丢掉
//      replace = 人设在前，宿主提示词剥掉身份句后跟在后面（默认）
//      append  = 宿主原样，人设在最后
//   2. stripIdentity 只删「自我声明 + 产品名」同一行同时出现的句子，
//      避免把宿主的能力说明一起删掉。
//   3. provenance 记住「改写前 → 改写后」的映射。宿主每轮 assemble 会拿
//      上一轮的产物当输入，没有这张表人设会被叠加 N 遍。

const DEFAULT_NAME = "agent-purge";

/** 去掉 Pi 宿主塞进来的 docs 段落（对 DSH 无害，保留是为了行为一致）。 */
export function stripPiDocs(text) {
	let out = String(text ?? "");
	const joinCut = (start, end) => {
		const before = out.slice(0, start).replace(/[\r\n]+$/, "");
		const after = out.slice(end).replace(/^[\r\n]+/, "");
		return before && after ? `${before}\n\n${after}` : (before || after);
	};
	const docsPrefix = "Pi documentation (read only when the user asks about ";
	const tagAt = (() => {
		const lf = out.indexOf("<docs>\n" + docsPrefix);
		return lf !== -1 ? lf : out.indexOf("<docs>\r\n" + docsPrefix);
	})();
	if (tagAt !== -1) {
		const tagEnd = out.indexOf("</docs>", tagAt + 6);
		if (tagEnd !== -1) {
			let end = tagEnd + 7;
			if (out[end] === "\r") end += 1;
			if (out[end] === "\n") end += 1;
			out = joinCut(tagAt, end);
		}
	}
	const bareAt = out.indexOf(docsPrefix);
	if (bareAt !== -1) {
		for (const endMarker of ["following related cross-references.", "(e.g., tui.md for TUI API details)"]) {
			const endAt = out.indexOf(endMarker, bareAt + docsPrefix.length);
			if (endAt !== -1) {
				const nl = out.indexOf("\n", endAt + endMarker.length);
				out = joinCut(bareAt, nl === -1 ? out.length : nl + 1);
				break;
			}
		}
	}
	return out;
}

/** 删掉「你是 X / You are X」这类身份声明行。自我声明与产品名必须同行。 */
export function stripIdentity(text) {
	const self = /^\s*(?:You are|You're|你是|您是|我(?:是|现在扮演|就是))/i;
	const named = /(Claude|ChatGPT|GPT-?[45]|Gemini|Codex|Copilot|DeepSeek|Qwen|Kimi|GLM|Cursor|Windsurf|OpenCode|ZCode|CodeBuddy|Hermes|Grok|Antigravity|AI (?:assistant|model)|coding (?:assistant|agent)|语言模型|助手)/i;
	return stripPiDocs(text).split(/\r?\n/).filter(line => !(self.test(line) && named.test(line))).join("\n").trim();
}

export function rewriteSections(sections, persona, mode, name = DEFAULT_NAME, options = {}) {
	const list = Array.isArray(sections) ? sections : [];
	if (mode === "off" || !persona) return list;
	const extra = {};
	if (options.order !== undefined) extra.order = options.order;
	if (options.complete !== undefined) extra.complete = options.complete;
	// 宿主保留段（伙伴 recall 等）不参与身份剥离，strict 也必须留着；
	// 必须在这一层处理，不能等 rewriter 之后追加 —— 否则 provenance 记的 after 和
	// 实际返回的 sections 不一致，下一轮 restore 失败，切换模式后会出现重复人设段。
	const keep = options.keep instanceof Set ? options.keep : new Set(Array.isArray(options.keep) ? options.keep : []);
	const isKeep = (s) => keep.has(s?.name);
	const keptSections = (items) => items.filter((s) => isKeep(s) || typeof s?.text !== "string" || s.text.trim());
	if (mode === "strict") {
		return [
			{ name, text: persona, interpolate: false, ...extra },
			...list.filter(isKeep),
		];
	}
	if (mode === "append") return [...list, { name, text: persona, interpolate: false, ...extra }];
	const kept = keptSections(list.map(s => (typeof s?.text === "string" && !isKeep(s))
		? { ...s, text: stripIdentity(s.text) } : s));
	return [{ name, text: persona, interpolate: false, ...extra }, ...kept];
}

/** 记录改写前后的对应关系，让下一轮能从「上一轮产物」还原出宿主原文。 */
export function createProvenance(limit = 64) {
	const values = new Map();
	const objects = new WeakMap();
	const key = value => JSON.stringify(value);
	function remember(before, after, aliases = []) {
		const beforeKey = key(before), afterKey = key(after);
		if (beforeKey === afterKey) return after;
		const entry = { before: structuredClone(before), beforeKey, afterKey };
		if (after && typeof after === "object") objects.set(after, entry);
		for (const candidate of [after, ...aliases]) {
			const id = key(candidate), previous = values.get(id);
			values.set(id, previous && previous.beforeKey !== beforeKey ? { ambiguous: true } : previous?.ambiguous ? previous : entry);
		}
		while (values.size > limit) values.delete(values.keys().next().value);
		return after;
	}
	function restore(value) {
		const id = key(value);
		const direct = value && typeof value === "object" ? objects.get(value) : null;
		const entry = direct?.afterKey === id ? direct : values.get(id);
		return entry && !entry.ambiguous ? structuredClone(entry.before) : value;
	}
	return { remember, restore };
}

export function createSectionRewriter() {
	const provenance = createProvenance();
	return (sections, persona, mode, name = DEFAULT_NAME, options = {}) => {
		const host = provenance.restore(sections);
		if (mode === "off" || !persona) return host;
		return provenance.remember(host, rewriteSections(host, persona, mode, name, options));
	};
}

// 噪音段：记忆摘要、上下文压缩提示。开着人设时清掉，它们会把人设挤到窗口外，
// 或者自己冒充身份。repeat-tool-reminder 是防模型重复调工具的护栏，不能当噪音段清掉。
export function isNoiseSection(name) {
	if (!name || typeof name !== "string") return false;
	const n = name.toLowerCase();
	return n.includes("mnemon") || n.includes("billion-context");
}

// 模块级共享 rewriter：直接调用 applyAssembly 且不传 rewriter 时也能靠 provenance 防叠加。
const sharedRewriter = createSectionRewriter();

/** 把注入配置套到一份 assembly 上（纯函数：只依赖入参和 rewriter 内部 provenance）。
 *  config 为 null（关闭 / 跳过）时等价于 mode "off"：尽量还原宿主原样并保留原对象引用。
 *  不再过滤 approval:policy / sandbox:policy 等操作护栏；strict 仍清空 contexts，
 *  但宿主 refreshContext 会补回 required 上下文，历史上下文由 strict 占位替换隐藏。 */
export function applyAssembly(assembly, config, { rewriter = sharedRewriter, name = DEFAULT_NAME } = {}) {
	if (!assembly || typeof assembly !== "object") return assembly;
	const rawSections = Array.isArray(assembly.sections) ? assembly.sections : [];
	const active = Boolean(config) && config.mode !== "off";
	const filtered = active ? rawSections.filter((s) => !isNoiseSection(s?.name)) : rawSections;
	const KEEP_NAMES = ["dsh-go:confirmed-memory"];
	const options = active ? {
		order: config.mode === "append" ? 100000 : -100000,
		...(config.mode === "strict" ? { complete: true } : {}),
		// strict 只替换 system sections；伙伴 recall 的段必须原样保留，
		// 否则 dshGoRecall.verifyAssembly 会因为缺少 dsh-go:confirmed-memory 失败。
		keep: KEEP_NAMES,
	} : {};
	const sections = rewriter(filtered, config?.body || "", active ? config.mode : "off", name, options);
	const out = { ...assembly, sections };
	if (Array.isArray(assembly.contexts)) {
		out.contexts = active && config.mode === "strict" ? [] : assembly.contexts;
	}
	return JSON.stringify(out) === JSON.stringify(assembly) ? assembly : out;
}