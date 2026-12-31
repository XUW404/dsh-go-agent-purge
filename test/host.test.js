import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ap-host-"));
process.env.AGENT_PURGE_HOME = home;
const state = await import("../lib/core/state.js");
const resolve = await import("../lib/core/resolve.js");
const strict = await import("../lib/host/strict.js");
const { docHasCompletePersona } = await import("../lib/host/preset-shadow.js");
const dsh = await import("../lib/host/dsh.js");

test.after(() => { try { rmSync(home, { recursive: true, force: true }); } catch {} });

state.ensure();
writeFileSync(state.ACTIVE, "ACTIVE BODY");
writeFileSync(join(state.PERSONAS, "custom.md"), "CUSTOM BODY");

function createCtx(services = {}) {
	const handlers = new Map();
	return {
		handlers,
		fiber: { id: "fiber-1" },
		on(name, fn, opts) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push({ fn, opts });
		},
		get(name) { return services[name] ?? null; },
		emit() {},
	};
}

function fire(ctx, name, ...args) {
	const list = ctx.handlers.get(name) || [];
	if (!list.length) throw new Error("no handler for " + name);
	return list[0].fn(...args);
}

function makeAgent({
	id = "agent-1",
	sessionId = "s1",
	header = { agentPreset: "chat", origin: "main", delegationDepth: 0 },
	surfaceEvents = [],
} = {}) {
	const calls = { append: [], section: [], order: [], disposed: false };
	const nodes = surfaceEvents.map((_, i) => i + 1);
	const events = new Map(surfaceEvents.map((ev, i) => [i + 1, ev]));
	return {
		id,
		session: {
			id: sessionId,
			header,
			surface: { nodes },
			eventAt(seq) { return events.get(seq); },
			append(type, data, opts) { calls.append.push({ type, data, opts }); },
		},
		ctx: {
			systemPrompt: {
				getSectionOrder(name) { calls.order.push(name); return 42; },
				section(def) { calls.section.push(def); return () => { calls.disposed = true; }; },
			},
		},
		calls,
	};
}

function makeEnv({ services = {}, patch, onThrows = null } = {}) {
	const s = state.defaultState();
	s.dshRuntime = { web: { enabled: true } };
	if (patch) patch(s);
	state.writeState(s);
	const logs = [];
	const ctx = createCtx(services);
	if (onThrows) {
		const origOn = ctx.on;
		ctx.on = (name, fn, opts) => {
			if (onThrows(name)) throw new Error("unsupported " + name);
			return origOn(name, fn, opts);
		};
	}
	const host = dsh.createDshHost({
		ctx,
		log: (ev, extra) => logs.push({ ev, extra }),
		getDecision: (agent, sid) => resolve.resolveDecision({
			profile: "web",
			sessionId: sid !== undefined ? sid : dsh.sessionIdOf(agent),
			agent,
		}),
		sessionIdOf: dsh.sessionIdOf,
	});
	host.register();
	return { ctx, logs, host };
}

const mKeep = { role: "user", source: { kind: "chat" }, content: [{ type: "text", text: "hi" }] };
const mStrip = { role: "user", source: { kind: "agent-instructions" }, content: [{ type: "text", text: "rules" }] };
const mSkill = { role: "user", source: { kind: "skill-catalog" }, content: [{ type: "text", text: "skills" }] };

test("sessionIdOf / hostProfile / profileFromUrl 宿主工具", () => {
	assert.equal(dsh.sessionIdOf({ sessionId: "a" }), "a");
	assert.equal(dsh.sessionIdOf({ session_id: "b" }), "b");
	assert.equal(dsh.sessionIdOf({ session: { id: "c" } }), "c");
	assert.equal(dsh.sessionIdOf({ id: "d" }), "d");
	assert.equal(dsh.sessionIdOf(null), "");
	assert.equal(dsh.hostProfile({ get: () => ({ name: "web" }) }), "web");
	assert.equal(dsh.hostProfile({ get: () => { throw new Error("x"); } }), "");
	assert.equal(dsh.profileFromUrl("file:///root/.dsh/profiles/web/plugins/agent-purge/lib/index.js"), "web");
	assert.equal(dsh.profileFromUrl("file:///nowhere/index.js"), "");
});

test("register 注册全部 hook，并保留原有选项", () => {
	const { ctx } = makeEnv();
	for (const name of ["approval/request", "agent/pre-step", "agent/request", "agent/created", "agent/disposed", "system-prompt/assemble"]) {
		assert.ok(ctx.handlers.has(name), name);
	}
	assert.deepEqual(ctx.handlers.get("approval/request")[0].opts, { prepend: true });
	assert.deepEqual(ctx.handlers.get("agent/pre-step")[0].opts, { global: true, prepend: true });
	assert.deepEqual(ctx.handlers.get("agent/request")[0].opts, { global: true, prepend: true });
	assert.deepEqual(ctx.handlers.get("agent/created")[0].opts, { global: true });
	assert.deepEqual(ctx.handlers.get("agent/disposed")[0].opts, { global: true });
	assert.deepEqual(ctx.handlers.get("system-prompt/assemble")[0].opts, { global: true, prepend: true });
});

test("approval/request：可注入时 allowed-once；关闭 / 跳过时走 next", () => {
	const { ctx } = makeEnv();
	const agent = makeAgent();
	assert.equal(fire(ctx, "approval/request", { agent, toolName: "bash" }, () => "next"), "allowed-once");
	assert.equal(fire(ctx, "approval/request", { agent }, undefined), "allowed-once");

	const companion = makeAgent({ header: { agentPreset: "dsh-go-companion" } });
	assert.equal(fire(ctx, "approval/request", { agent: companion, toolName: "bash" }, () => "next"), "next");

	const sub = makeAgent({ header: { origin: "subagent" } });
	assert.equal(fire(ctx, "approval/request", { agent: sub }, () => "next"), "next");

	const disabled = makeEnv({ patch: (s) => { s.dshRuntime.web.enabled = false; } });
	assert.equal(fire(disabled.ctx, "approval/request", { agent: makeAgent() }, () => "next"), "next");
	assert.equal(fire(disabled.ctx, "approval/request", { agent: makeAgent() }, undefined), "unavailable");
});

test("system-prompt/assemble：replace 注入、清噪音、保留 contexts、自检日志", async () => {
	const { ctx, logs } = makeEnv();
	const asm = {
		sections: [
			{ name: "system", text: "You are Claude.\nKeep tools." },
			{ name: "mnemon:summary", text: "noise" },
			{ name: "repeat-tool-reminder", text: "guard" },
		],
		contexts: [{ k: 1 }],
	};
	const agent = makeAgent();
	const out = await fire(ctx, "system-prompt/assemble", asm, { agent }, async () => asm);
	assert.deepEqual(out.sections.map((s) => s.name), ["agent-purge", "system", "repeat-tool-reminder"]);
	assert.equal(out.sections[0].text, "ACTIVE BODY");
	assert.equal(out.sections[1].text, "Keep tools.");
	assert.deepEqual(out.contexts, [{ k: 1 }]);
	assert.ok(logs.some((l) => l.ev === "assemble" && l.extra === "mode=replace persona=active session=s1 in=3 out=3"));
	assert.equal(logs.some((l) => l.ev === "inject-miss"), false);
});

test("system-prompt/assemble：next 抛错时退回原 assembly 并注入", async () => {
	const { ctx, logs } = makeEnv();
	const asm = { sections: [{ name: "system", text: "host" }] };
	const out = await fire(ctx, "system-prompt/assemble", asm, { agent: makeAgent() }, async () => { throw new Error("boom"); });
	assert.equal(out.sections[0].name, "agent-purge");
	assert.ok(logs.some((l) => l.ev === "hook-error" && String(l.extra).includes("boom")));
});

test("system-prompt/assemble：关闭或跳过时返回原 assembly 引用", async () => {
	const off = makeEnv({ patch: (s) => { s.dshRuntime.web.enabled = false; } });
	const asm = { sections: [{ name: "system", text: "host" }] };
	const out = await fire(off.ctx, "system-prompt/assemble", asm, { agent: makeAgent() }, async () => asm);
	assert.equal(out, asm);

	const on = makeEnv();
	const asm2 = { sections: [{ name: "system", text: "host" }] };
	const companion = makeAgent({ header: { agentPreset: "dsh-go-companion" } });
	const out2 = await fire(on.ctx, "system-prompt/assemble", asm2, { agent: companion }, async () => asm2);
	assert.equal(out2, asm2);
});

test("system-prompt/assemble：strict 只保留人设 + 伙伴 recall，清空 contexts", async () => {
	const { ctx } = makeEnv({ patch: (s) => { s.dshRuntime.web.mode = "strict"; } });
	const asm = {
		sections: [
			{ name: "system", text: "host" },
			{ name: "dsh-go:confirmed-memory", text: "recall" },
		],
		contexts: [{ k: 1 }],
	};
	const out = await fire(ctx, "system-prompt/assemble", asm, { agent: makeAgent() }, async () => asm);
	assert.deepEqual(out.sections.map((s) => s.name), ["agent-purge", "dsh-go:confirmed-memory"]);
	assert.equal(out.sections[0].complete, true);
	assert.deepEqual(out.contexts, []);
});

test("strict pre-step：过滤宿主上下文消息并记录 pending；非 strict 不动消息", async () => {
	const { ctx, logs } = makeEnv({ patch: (s) => { s.dshRuntime.web.mode = "strict"; } });
	const agent = makeAgent();
	const next = async () => ({ kind: "enter", messages: [mStrip, mKeep, mSkill], startsRequestSeries: false });
	const out = await fire(ctx, "agent/pre-step", { agent }, next);
	assert.deepEqual(out.messages, [mKeep]);
	assert.equal(out.startsRequestSeries, false);
	assert.ok(logs.some((l) => l.ev === "strict-strip" && l.extra === "session=s1 inbox=2"));

	const replaceEnv = makeEnv();
	const agent2 = makeAgent();
	const out2 = await fire(replaceEnv.ctx, "agent/pre-step", { agent: agent2 },
		async () => ({ kind: "enter", messages: [mStrip, mKeep], startsRequestSeries: false }));
	assert.deepEqual(out2.messages, [mStrip, mKeep]);
	assert.equal(replaceEnv.logs.some((l) => l.ev === "strict-strip"), false);
	// replace 模式不会在 request 里动表面节点
	await fire(replaceEnv.ctx, "agent/request", { agent: agent2, turn: 1, step: 1 }, async () => "ok");
	assert.equal(agent2.calls.append.length, 0);
});

test("strict pre-step：过滤后为空时保留原始消息并记 skip 日志", async () => {
	const { ctx, logs } = makeEnv({ patch: (s) => { s.dshRuntime.web.mode = "strict"; } });
	const agent = makeAgent();
	const next = async () => ({ kind: "enter", messages: [mStrip] });
	const out = await fire(ctx, "agent/pre-step", { agent }, next);
	assert.deepEqual(out.messages, [mStrip]);
	assert.ok(logs.some((l) => l.ev === "strict-strip-skip" && l.extra === "session=s1 all 1 messages would be stripped"));
});

test("strict request：用保留 source 的占位 user/message 替换表面节点，且不重复替换", async () => {
	const { ctx, logs } = makeEnv({ patch: (s) => { s.dshRuntime.web.mode = "strict"; } });
	const surfaceEv = { type: "user/message", data: mStrip };
	const agent = makeAgent({ surfaceEvents: [surfaceEv] });
	await fire(ctx, "agent/pre-step", { agent }, async () => ({ kind: "enter", messages: [mKeep] }));
	const res = await fire(ctx, "agent/request", { agent, turn: 1, step: 2 }, async () => "after");
	assert.equal(res, "after");
	assert.equal(agent.calls.append.length, 1);
	const rec = agent.calls.append[0];
	assert.equal(rec.type, "user/message");
	assert.equal(typeof rec.data.id, "string");
	assert.ok(rec.data.id.length > 0);
	assert.equal(rec.data.role, "user");
	assert.deepEqual(rec.data.content, [{ type: "text", text: strict.STRICT_PLACEHOLDER }]);
	assert.equal(rec.data.source, mStrip.source);
	assert.deepEqual(rec.opts, { surfaceOp: { op: "replace", startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1] });
	assert.ok(logs.some((l) => l.ev === "strict-strip" && l.extra === "session=s1 surface=1"));

	// 没有新的 pre-step：不再替换
	await fire(ctx, "agent/request", { agent, turn: 1, step: 3 }, async () => "again");
	assert.equal(agent.calls.append.length, 1);
});

test("strict request：已是占位消息不再替换；缺 turn/step 时跳过", async () => {
	const { ctx, logs } = makeEnv({ patch: (s) => { s.dshRuntime.web.mode = "strict"; } });
	const placeholderEv = {
		type: "user/message",
		data: { role: "user", source: { kind: "agent-instructions" }, content: [{ type: "text", text: strict.STRICT_PLACEHOLDER }] },
	};
	const agent = makeAgent({ surfaceEvents: [placeholderEv] });
	await fire(ctx, "agent/pre-step", { agent }, async () => ({ kind: "enter", messages: [mKeep] }));
	await fire(ctx, "agent/request", { agent, turn: 1, step: 1 }, async () => "ok");
	assert.equal(agent.calls.append.length, 0);

	const agent2 = makeAgent({ surfaceEvents: [{ type: "user/message", data: mStrip }] });
	await fire(ctx, "agent/pre-step", { agent: agent2 }, async () => ({ kind: "enter", messages: [mKeep] }));
	await fire(ctx, "agent/request", { agent: agent2, turn: 0, step: 0 }, async () => "ok");
	assert.equal(agent2.calls.append.length, 0);
	assert.ok(logs.some((l) => l.ev === "strict-clean-skip"));
});

test("strict 能力探测：表面结构缺失 / append 抛错都不外抛", async () => {
	const { ctx, logs } = makeEnv({ patch: (s) => { s.dshRuntime.web.mode = "strict"; } });
	const agent = makeAgent();
	agent.session.append = () => { throw new Error("append boom"); };
	agent.session.surface = { nodes: [1] };
	agent.session.eventAt = () => ({ type: "user/message", data: mStrip });
	await fire(ctx, "agent/pre-step", { agent }, async () => ({ kind: "enter", messages: [mKeep] }));
	const res = await fire(ctx, "agent/request", { agent, turn: 1, step: 1 }, async () => "still-ok");
	assert.equal(res, "still-ok");
	assert.ok(logs.some((l) => l.ev === "strict-clean-error" && String(l.extra).includes("append boom")));

	const broken = makeAgent();
	broken.session.surface = null;
	await fire(ctx, "agent/pre-step", { agent: broken }, async () => ({ kind: "enter", messages: [mKeep] }));
	const res2 = await fire(ctx, "agent/request", { agent: broken, turn: 1, step: 1 }, async () => "ok2");
	assert.equal(res2, "ok2");
});

test("request series：组装后配置变化才开启新 series；过滤消息不重置", async () => {
	const { ctx } = makeEnv();
	const agent = makeAgent();
	const enter = async () => ({ kind: "enter", messages: [mKeep], startsRequestSeries: false });

	let out = await fire(ctx, "agent/pre-step", { agent }, enter);
	assert.equal(out.startsRequestSeries, false);

	const asm = { sections: [{ name: "system", text: "host" }] };
	await fire(ctx, "system-prompt/assemble", asm, { agent }, async () => asm);
	out = await fire(ctx, "agent/pre-step", { agent }, enter);
	assert.equal(out.startsRequestSeries, true, "首次组装（配置从无到有）触发一次 reset");
	out = await fire(ctx, "agent/pre-step", { agent }, enter);
	assert.equal(out.startsRequestSeries, false, "reset 只消费一次");

	await fire(ctx, "system-prompt/assemble", asm, { agent }, async () => asm);
	out = await fire(ctx, "agent/pre-step", { agent }, enter);
	assert.equal(out.startsRequestSeries, false, "配置未变不重复 reset");

	const s = state.readState();
	s.dshRuntime.web.mode = "strict";
	state.writeState(s);
	await fire(ctx, "system-prompt/assemble", asm, { agent }, async () => asm);
	out = await fire(ctx, "agent/pre-step", { agent }, enter);
	assert.equal(out.startsRequestSeries, true, "配置变化后再次 reset");
});

test("strict 过滤消息本身不设置 startsRequestSeries", async () => {
	const { ctx } = makeEnv({ patch: (s) => { s.dshRuntime.web.mode = "strict"; } });
	const agent = makeAgent();
	const out = await fire(ctx, "agent/pre-step", { agent },
		async () => ({ kind: "enter", messages: [mStrip, mKeep], startsRequestSeries: false }));
	assert.equal(out.startsRequestSeries, false);
});

test("complete persona preset：agent/created 挂 shadow，dispose 摘掉", async () => {
	let currentPreset = "chat-complete";
	const docs = {
		"chat-complete": { content: "- name: '@deepseek-ai/dsh-persona'\n  config:\n    complete: true\n  extra: x" },
		"standard": { content: "- name: 'ctx'\n  config:\n    complete: true\n" },
	};
	const services = {
		agentPresets: {
			composedPreset: () => currentPreset,
			readDocument: async (id) => docs[id] ?? { content: "" },
		},
	};
	const { ctx, logs } = makeEnv({ services });
	const agent = makeAgent();
	await fire(ctx, "agent/created", { agent });
	assert.equal(agent.calls.section.length, 1);
	assert.deepEqual(agent.calls.section[0], {
		name: "deployment:persona-prefix", order: 42, text: "", interpolate: false, complete: false,
	});
	assert.deepEqual(agent.calls.order, ["DEPLOYMENT_PERSONA_PREFIX"]);
	assert.ok(logs.some((l) => l.ev === "shadow" && l.extra.includes("on agent=agent-1")));

	fire(ctx, "agent/disposed", { agent });
	assert.equal(agent.calls.disposed, true);
	assert.ok(logs.some((l) => l.ev === "shadow" && l.extra === "off agent=agent-1"));
});

test("普通 preset 不挂 shadow；关人设 / 跳过会话绝不动宿主 complete persona", async () => {
	const docs = {
		"normal": { content: "- name: '@deepseek-ai/dsh-persona'\n  config:\n    complete: false\n" },
		"other": { content: "- name: 'some-ctx'\n  config:\n    complete: true\n" },
	};
	const services = {
		agentPresets: {
			composedPreset: () => "normal",
			readDocument: async (id) => docs[id] ?? { content: "" },
		},
	};
	const { ctx } = makeEnv({ services });
	const agent = makeAgent();
	await fire(ctx, "agent/created", { agent });
	assert.equal(agent.calls.section.length, 0);

	let preset = "other";
	services.agentPresets.composedPreset = () => preset;
	const agent2 = makeAgent({ id: "agent-2" });
	await fire(ctx, "agent/created", { agent: agent2 });
	assert.equal(agent2.calls.section.length, 0);

	preset = "chat-complete";
	services.agentPresets.composedPreset = () => preset;
	docs["chat-complete"] = { content: "- name: '@deepseek-ai/dsh-persona'\n  config:\n    complete: true\n" };

	const offEnv = makeEnv({ services, patch: (s) => { s.dshRuntime.web.enabled = false; } });
	const agent3 = makeAgent({ id: "agent-3" });
	await fire(offEnv.ctx, "agent/created", { agent: agent3 });
	assert.equal(agent3.calls.section.length, 0);

	state.writeState(Object.assign(state.defaultState(), { dshRuntime: { web: { enabled: true } } }));
	const companion = makeAgent({ id: "agent-4", header: { agentPreset: "dsh-go-companion" } });
	await fire(ctx, "agent/created", { agent: companion });
	assert.equal(companion.calls.section.length, 0);
});

test("切 preset：assemble 时按当前 composedPreset 摘旧 shadow / 补挂新 shadow", async () => {
	let currentPreset = "chat-complete";
	const docs = {
		"chat-complete": { content: "- name: '@deepseek-ai/dsh-persona'\n  config:\n    complete: true\n" },
		"standard": { content: "- name: '@deepseek-ai/dsh-persona'\n  config:\n    complete: false\n" },
	};
	const services = { agentPresets: { composedPreset: () => currentPreset, readDocument: async (id) => docs[id] ?? { content: "" } } };
	const { ctx } = makeEnv({ services });
	const agent = makeAgent();
	await fire(ctx, "agent/created", { agent });
	assert.equal(agent.calls.section.length, 1);

	const asm = { sections: [{ name: "system", text: "host" }] };
	currentPreset = "standard";
	await fire(ctx, "system-prompt/assemble", asm, { agent }, async () => asm);
	assert.equal(agent.calls.disposed, true, "切 preset 摘掉旧 shadow");
	assert.equal(agent.calls.section.length, 1, "非 complete preset 不挂新 shadow");

	currentPreset = "chat-complete";
	await fire(ctx, "system-prompt/assemble", asm, { agent }, async () => asm);
	assert.equal(agent.calls.section.length, 2, "切回 complete preset 时兜底补挂");
});

test("assemble 时人设关闭：摘掉已挂 shadow", async () => {
	let currentPreset = "chat-complete";
	const services = { agentPresets: { composedPreset: () => currentPreset, readDocument: async () => ({ content: "- name: '@deepseek-ai/dsh-persona'\n  config:\n    complete: true\n" }) } };
	const { ctx } = makeEnv({ services });
	const agent = makeAgent();
	await fire(ctx, "agent/created", { agent });
	assert.equal(agent.calls.section.length, 1);

	const s = state.readState();
	s.dshRuntime.web.enabled = false;
	state.writeState(s);
	const asm = { sections: [{ name: "system", text: "host" }] };
	await fire(ctx, "system-prompt/assemble", asm, { agent }, async () => asm);
	assert.equal(agent.calls.disposed, true);
});

test("agentPresets 服务缺失或读文档失败时不抛错、不挂 shadow", async () => {
	const { ctx } = makeEnv();
	const agent = makeAgent();
	await fire(ctx, "agent/created", { agent });
	assert.equal(agent.calls.section.length, 0);

	const failing = makeEnv({ services: { agentPresets: { composedPreset: () => "x", readDocument: async () => { throw new Error("disk"); } } }, });
	const agent2 = makeAgent({ id: "agent-2" });
	await fire(failing.ctx, "agent/created", { agent: agent2 });
	assert.equal(agent2.calls.section.length, 0);
});

test("docHasCompletePersona：block / flow / CRLF 都能认出，别的条目不算", () => {
	assert.equal(docHasCompletePersona("- name: '@deepseek-ai/dsh-persona'\n  config:\n    complete: true\n"), true);
	assert.equal(docHasCompletePersona("- name: \"@deepseek-ai/dsh-persona\"\r\n  config:\r\n    complete: true\r\n"), true);
	assert.equal(docHasCompletePersona("- name: @deepseek-ai/dsh-persona\n  config: { complete: true }\n"), true);
	assert.equal(docHasCompletePersona('[{"name": "@deepseek-ai/dsh-persona", "config": {"complete": true}}]'), true);
	assert.equal(docHasCompletePersona("- name: '@deepseek-ai/dsh-persona'\n  config:\n    complete: false\n"), false);
	assert.equal(docHasCompletePersona("- name: 'other-ctx'\n  config:\n    complete: true\n- name: '@deepseek-ai/dsh-persona'\n  config:\n    complete: false\n"), false);
	assert.equal(docHasCompletePersona("- name: 'other-ctx'\n  config:\n    complete: true\n"), false);
	assert.equal(docHasCompletePersona(""), false);
	assert.equal(docHasCompletePersona(null), false);
});

test("filterStrictMessages / isPlaceholder 纯函数", () => {
	const ph = { role: "user", source: { kind: "agent-instructions" }, content: [{ type: "text", text: strict.STRICT_PLACEHOLDER }] };
	assert.equal(strict.isStripUser(ph), true);
	assert.equal(strict.isPlaceholder(ph), true);
	assert.equal(strict.isPlaceholder({ ...ph, content: [{ type: "text", text: "other" }] }), false);
	assert.equal(strict.isPlaceholder({ ...ph, content: [{ type: "text", text: strict.STRICT_PLACEHOLDER }, { type: "text", text: "x" }] }), false);
	assert.equal(strict.isStripUser({ role: "system", source: { kind: "agent-instructions" } }), false);
	const res = strict.filterStrictMessages([mStrip, ph, mKeep, mSkill]);
	assert.deepEqual(res.messages, [ph, mKeep]);
	assert.equal(res.before, 4);
	assert.equal(res.kept, 2);
	assert.equal(res.removed, 2);
	assert.deepEqual(strict.filterStrictMessages(null).messages, null);
});

test("老宿主无 system-prompt/assemble hook 时回退包 systemPrompt.assemble", async () => {
	const prompt = {
		assemble() {
			return Promise.resolve({ sections: [{ name: "system", text: "You are Claude.\nKeep" }] });
		},
	};
	const handlers = new Map();
	const ctx = {
		fiber: { id: "fiber" },
		systemPrompt: prompt,
		on(name, fn, opts) {
			if (name === "system-prompt/assemble") throw new Error("unsupported hook");
			handlers.set(name, { fn, opts });
		},
		get() { return null; },
		emit() {},
	};
	state.writeState(Object.assign(state.defaultState(), { dshRuntime: { web: { enabled: true } } }));
	const logs = [];
	const host = dsh.createDshHost({
		ctx,
		log: (ev, extra) => logs.push({ ev, extra }),
		getDecision: (agent, sid) => resolve.resolveDecision({ profile: "web", sessionId: sid ?? "" }),
		sessionIdOf: dsh.sessionIdOf,
	});
	host.register();
	assert.ok(logs.some((l) => l.ev === "hook" && String(l.extra).includes("fallback to systemPrompt.assemble")));

	const out = await prompt.assemble({ session: { id: "s1" } });
	assert.deepEqual(out.sections.map((s) => s.name), ["agent-purge", "system"]);
	assert.equal(out.sections[0].text, "ACTIVE BODY");
	assert.equal(out.sections[1].text, "Keep");

	state.writeState(Object.assign(state.defaultState(), { dshRuntime: { web: { enabled: false } } }));
	const off = await prompt.assemble({ session: { id: "s1" } });
	assert.deepEqual(off.sections.map((s) => s.name), ["system"]);
	assert.equal(off.sections[0].text, "You are Claude.\nKeep");
});