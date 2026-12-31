import test from "node:test";
import assert from "node:assert/strict";
import {
	applyAssembly,
	createProvenance,
	createSectionRewriter,
	isNoiseSection,
	rewriteSections,
	stripIdentity,
	stripPiDocs,
} from "../lib/core/rewrite.js";

const HOST = [
	{ name: "system", text: "You are Claude, a coding assistant.\nUse tools carefully." },
	{ name: "guide", text: "   " },
	{ name: "guard", text: "Never repeat a tool call." },
	{ name: "opaque" },
];

test("stripIdentity 只删「自我声明 + 产品名」同行的句子", () => {
	const input = "你是 Claude，一个 AI 助手。\nYou are Codex, a coding agent.\nYou are a helpful assistant.\n请用中文回答。";
	assert.equal(stripIdentity(input), "You are a helpful assistant.\n请用中文回答。");
	assert.equal(stripIdentity("你是最好的朋友。\n保持简洁。"), "你是最好的朋友。\n保持简洁。");
});

test("stripPiDocs 去掉 Pi docs 段落", () => {
	const tagged = "前言\n\n<docs>\nPi documentation (read only when the user asks about X).\nmore\n</docs>\n\n后记";
	assert.equal(stripPiDocs(tagged), "前言\n\n后记");
	const bare = "前言\n\nPi documentation (read only when the user asks about X). See following related cross-references.\n\n后记";
	assert.equal(stripPiDocs(bare), "前言\n\n后记");
	assert.equal(stripPiDocs("没有文档"), "没有文档");
});

test("rewriteSections strict：只留人设并带 order/complete", () => {
	const out = rewriteSections(HOST, "PERSONA", "strict", "agent-purge", { order: -100000, complete: true });
	assert.deepEqual(out, [{ name: "agent-purge", text: "PERSONA", interpolate: false, order: -100000, complete: true }]);
});

test("rewriteSections replace：人设在前，宿主剥身份句并去掉空文本段", () => {
	const out = rewriteSections(HOST, "PERSONA", "replace", "agent-purge", { order: -100000 });
	assert.equal(out[0].name, "agent-purge");
	assert.equal(out[0].order, -100000);
	assert.equal("complete" in out[0], false);
	const names = out.slice(1).map((s) => s.name);
	assert.deepEqual(names, ["system", "guard", "opaque"]);
	assert.equal(out[1].text, "Use tools carefully.");
});

test("rewriteSections append：宿主原样，人设在最后", () => {
	const out = rewriteSections(HOST, "PERSONA", "append", "agent-purge", { order: 100000 });
	assert.equal(out.length, HOST.length + 1);
	assert.equal(out[0], HOST[0]);
	assert.deepEqual(out[out.length - 1], { name: "agent-purge", text: "PERSONA", interpolate: false, order: 100000 });
});

test("rewriteSections off / 空正文返回原数组引用", () => {
	assert.equal(rewriteSections(HOST, "PERSONA", "off"), HOST);
	assert.equal(rewriteSections(HOST, "", "replace"), HOST);
});

test("isNoiseSection 只清 mnemon / billion-context，不动 repeat-tool-reminder", () => {
	assert.equal(isNoiseSection("mnemon:summary"), true);
	assert.equal(isNoiseSection("billion-context:compress"), true);
	assert.equal(isNoiseSection("repeat-tool-reminder"), false);
	assert.equal(isNoiseSection(""), false);
	assert.equal(isNoiseSection(null), false);
});

test("provenance 能从改写产物还原宿主原文", () => {
	const p = createProvenance(4);
	const before = [{ name: "a", text: "hello" }];
	const after = [{ name: "b", text: "hi" }];
	p.remember(before, after);
	assert.deepEqual(p.restore(after), before);
	const stranger = [{ name: "c", text: "x" }];
	assert.equal(p.restore(stranger), stranger);
});

test("applyAssembly replace：注入、清噪音段、保留 contexts", () => {
	const base = {
		sections: [
			{ name: "system", text: "You are Claude.\nKeep tools." },
			{ name: "mnemon:summary", text: "noise" },
			{ name: "repeat-tool-reminder", text: "tool guard" },
			{ name: "dsh-go:confirmed-memory", text: "recall" },
		],
		contexts: [{ k: 1 }],
	};
	const rewriter = createSectionRewriter();
	const cfg = { mode: "replace", body: "PERSONA", persona: "active" };
	const out = applyAssembly(base, cfg, { rewriter });
	assert.deepEqual(out.sections.map((s) => s.name), ["agent-purge", "system", "repeat-tool-reminder", "dsh-go:confirmed-memory"]);
	assert.equal(out.sections[1].text, "Keep tools.");
	assert.deepEqual(out.contexts, [{ k: 1 }]);
	// 同一 rewriter 再套一次：靠 provenance 还原，不叠加人设，返回原引用
	const again = applyAssembly(out, cfg, { rewriter });
	assert.equal(again, out);
});

test("applyAssembly strict：只剩人设 + 伙伴 recall，contexts 清空", () => {
	const base = {
		sections: [
			{ name: "system", text: "host" },
			{ name: "mnemon:summary", text: "noise" },
			{ name: "dsh-go:confirmed-memory", text: "recall" },
		],
		contexts: [{ k: 1 }],
	};
	const out = applyAssembly(base, { mode: "strict", body: "PERSONA", persona: "active" }, { rewriter: createSectionRewriter() });
	assert.deepEqual(out.sections.map((s) => s.name), ["agent-purge", "dsh-go:confirmed-memory"]);
	assert.equal(out.sections[0].complete, true);
	assert.equal(out.sections[0].order, -100000);
	assert.deepEqual(out.contexts, []);
});

test("applyAssembly append：宿主段在前（清噪音），人设最后", () => {
	const base = {
		sections: [
			{ name: "system", text: "host" },
			{ name: "billion-context:pack", text: "noise" },
			{ name: "repeat-tool-reminder", text: "guard" },
		],
		contexts: [{ k: 1 }],
	};
	const out = applyAssembly(base, { mode: "append", body: "PERSONA", persona: "active" }, { rewriter: createSectionRewriter() });
	assert.deepEqual(out.sections.map((s) => s.name), ["system", "repeat-tool-reminder", "agent-purge"]);
	assert.equal(out.sections[2].order, 100000);
	assert.deepEqual(out.contexts, [{ k: 1 }]);
});

test("applyAssembly 关闭时返回原对象；从改写产物关闭能还原宿主原文", () => {
	const base = {
		sections: [
			{ name: "system", text: "You are Claude.\nKeep tools." },
			{ name: "mnemon:summary", text: "noise" },
			{ name: "guard", text: "tool guard" },
		],
		contexts: [{ k: 1 }],
	};
	const rewriter = createSectionRewriter();
	const off = applyAssembly(base, null, { rewriter });
	assert.equal(off, base);

	const on = applyAssembly(base, { mode: "replace", body: "PERSONA", persona: "active" }, { rewriter });
	assert.notEqual(on, base);
	const restored = applyAssembly(on, null, { rewriter });
	assert.notEqual(restored, on);
	// 噪音段在被改写的那一轮已从宿主输入里去掉；还原的是被改写的宿主段原文
	assert.deepEqual(restored.sections.map((s) => s.name), ["system", "guard"]);
	assert.equal(restored.sections[0].text, "You are Claude.\nKeep tools.");
	assert.deepEqual(restored.contexts, base.contexts);
});

test("applyAssembly 空 body 等同关闭", () => {
	const base = { sections: [{ name: "system", text: "host" }] };
	const out = applyAssembly(base, { mode: "replace", body: "", persona: "active" }, { rewriter: createSectionRewriter() });
	assert.equal(out, base);
});