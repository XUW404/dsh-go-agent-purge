import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ap-resolve-"));
process.env.AGENT_PURGE_HOME = home;
const state = await import("../lib/core/state.js");
const resolve = await import("../lib/core/resolve.js");

test.after(() => { try { rmSync(home, { recursive: true, force: true }); } catch {} });

state.ensure();
writeFileSync(state.ACTIVE, "ACTIVE BODY");
writeFileSync(join(state.PERSONAS, "custom.md"), "---\nname: 自定义\norder: 5\n---\nCUSTOM BODY");

const base = () => {
	const s = state.defaultState();
	s.dshRuntime = { web: { enabled: true } };
	return s;
};

test("缺失 state：on=false、missing-state、mode 仍是合法模式、不可注入", () => {
	const d = resolve.resolveDecision({ state: null, profile: "web" });
	assert.equal(d.on, false);
	assert.equal(d.blockedBy, "missing-state");
	assert.equal(d.mode, "replace");
	assert.equal(d.personaId, "active");
	assert.equal(d.body, "");
	assert.equal(d.skipped, false);
	assert.equal(resolve.injectable(d), false);
	assert.equal(resolve.configOf(d), null);
});

test("默认开启：mode=replace、读 active 正文、可注入", () => {
	const d = resolve.resolveDecision({ state: base(), profile: "web" });
	assert.equal(d.on, true);
	assert.equal(d.blockedBy, null);
	assert.equal(d.mode, "replace");
	assert.equal(d.personaId, "active");
	assert.equal(d.body, "ACTIVE BODY");
	assert.equal(d.skipped, false);
	assert.equal(d.skipReason, "");
	assert.equal(resolve.injectable(d), true);
	assert.deepEqual(resolve.configOf(d), { mode: "replace", body: "ACTIVE BODY", persona: "active" });
});

test("profile 运行态覆盖模式与人设", () => {
	const s = base();
	s.dshRuntime.web.mode = "strict";
	s.dshRuntime.web.persona = "custom";
	const d = resolve.resolveDecision({ state: s, profile: "web" });
	assert.equal(d.mode, "strict");
	assert.equal(d.personaId, "custom");
	assert.equal(d.body, "CUSTOM BODY");
	assert.deepEqual(resolve.configOf(d), { mode: "strict", body: "CUSTOM BODY", persona: "custom" });
});

test("会话覆盖优先于 profile；会话关闭覆盖 profile 开启", () => {
	const s = base();
	s.dshSessions = {
		s1: { enabled: true, mode: "append", persona: "custom" },
		s2: { enabled: false },
	};
	const d1 = resolve.resolveDecision({ state: s, profile: "web", sessionId: "s1" });
	assert.equal(d1.on, true);
	assert.equal(d1.mode, "append");
	assert.equal(d1.personaId, "custom");
	assert.equal(d1.body, "CUSTOM BODY");

	const d2 = resolve.resolveDecision({ state: s, profile: "web", sessionId: "s2" });
	assert.equal(d2.on, false);
	assert.equal(d2.blockedBy, "session-off");
	assert.equal(resolve.injectable(d2), false);
});

test("全局暂停 / 关闭通道 / 禁用 harness / profile 不在白名单", () => {
	const paused = base();
	paused.default.mode = "off";
	const d1 = resolve.resolveDecision({ state: paused, profile: "web" });
	assert.equal(d1.on, false);
	assert.equal(d1.blockedBy, "global-pause");
	assert.equal(d1.mode, "replace", "mode 永远不返回 off");

	const off = base();
	off.overrides.dsh.mode = "off";
	const d2 = resolve.resolveDecision({ state: off, profile: "web" });
	assert.equal(d2.on, false);
	assert.equal(d2.blockedBy, "harness-off");
	assert.equal(d2.mode, "replace");

	const disabled = base();
	disabled.disabledHarnesses = ["dsh"];
	const d3 = resolve.resolveDecision({ state: disabled, profile: "web" });
	assert.equal(d3.on, false);
	assert.equal(d3.blockedBy, "harness-disabled");

	const restricted = base();
	restricted.dshProfiles = ["desktop"];
	const d4 = resolve.resolveDecision({ state: restricted, profile: "web" });
	assert.equal(d4.on, false);
	assert.equal(d4.blockedBy, "profile-off");

	const noChannel = base();
	noChannel.armed = { dsh: ["unknown"] };
	const d5 = resolve.resolveDecision({ state: noChannel, profile: "web" });
	assert.equal(d5.on, false);
	assert.equal(d5.blockedBy, "not-enabled");
});

test("非法 mode：停止注入但 Decision.mode 仍回落到合法模式", () => {
	const s = state.defaultState();
	s.armed = { dsh: ["install"] };
	s.overrides = { dsh: {} };
	s.default = { harness: "dsh", mode: "weird" };
	s.dshRuntime = { web: { enabled: true } };
	const d = resolve.resolveDecision({ state: s, profile: "web" });
	assert.equal(d.on, false);
	assert.equal(d.blockedBy, "invalid-mode");
	assert.equal(d.mode, "replace");
	assert.equal(resolve.injectable(d), false);
});

test("跳过规则：特殊 preset / subagent 标 skipped，不注入且无 config", () => {
	const s = base();
	const companion = resolve.resolveDecision({
		state: s, profile: "web", agent: { session: { header: { agentPreset: "dsh-go-companion" } } },
	});
	assert.equal(companion.on, true, "开关本身仍是开的");
	assert.equal(companion.skipped, true);
	assert.equal(companion.skipReason, "special-preset");
	assert.equal(resolve.injectable(companion), false);
	assert.equal(resolve.configOf(companion), null);

	const diag = resolve.resolveDecision({
		state: s, profile: "web", agent: { session: { header: { agentPreset: "dsh-go-diagnostics" } } },
	});
	assert.equal(diag.skipped, true);

	const sub = resolve.resolveDecision({
		state: s, profile: "web", agent: { session: { header: { origin: "subagent" } } },
	});
	assert.equal(sub.skipped, true);
	assert.equal(sub.skipReason, "subagent");

	const depth = resolve.resolveDecision({
		state: s, profile: "web", agent: { session: { header: { delegationDepth: 2 } } },
	});
	assert.equal(depth.skipped, true);

	const chat = resolve.resolveDecision({
		state: s, profile: "web", agent: { session: { header: { agentPreset: "chat", origin: "main", delegationDepth: 0 } } },
	});
	assert.equal(chat.skipped, false);
	assert.equal(resolve.injectable(chat), true);
});

test("正文为空时回退包内中性模板；具名人设正文为空回退 active", () => {
	writeFileSync(state.ACTIVE, "---\nname: 空\n---\n   \n");
	const d = resolve.resolveDecision({ state: base(), profile: "web" });
	assert.equal(d.on, true);
	assert.match(d.body, /系统提示词/);
	assert.equal(resolve.injectable(d), true);

	// 具名人设正文为空：personaBody 回退到 active
	writeFileSync(state.ACTIVE, "ACTIVE BODY");
	writeFileSync(join(state.PERSONAS, "ghost-empty.md"), "---\nname: x\n---\n   \n");
	const s = base();
	s.dshRuntime.web.persona = "ghost-empty";
	const d2 = resolve.resolveDecision({ state: s, profile: "web" });
	assert.equal(d2.personaId, "ghost-empty");
	assert.equal(d2.body, "ACTIVE BODY");
});

test("snapshot 能反映开关、待生效模式、人设与通道；不返回 off", () => {
	state.writeState(base());
	let snap = resolve.snapshot("web");
	assert.equal(snap.on, true);
	assert.equal(snap.mode, "replace");
	assert.equal(snap.persona, "active");
	assert.equal(snap.chars, 11);
	assert.equal(snap.slash, false);
	assert.deepEqual(snap.channels, ["install"]);
	assert.equal(snap.personas, undefined, "快照不再附带全量人设列表，列表由面板单独读取");

	const s = base();
	s.dshRuntime.web.mode = "replace";
	s.dshSessions = { s1: { enabled: false, mode: "strict" } };
	state.writeState(s);
	snap = resolve.snapshot("web", "s1");
	assert.equal(snap.on, false);
	assert.equal(snap.mode, "strict", "关着时报告下次开会用的模式");
	assert.equal(snap.blockedBy, "session-off");

	const paused = base();
	paused.default.mode = "off";
	state.writeState(paused);
	assert.equal(resolve.snapshot("web").mode, "replace");
});

test("badgeStates 一次读盘算出一批会话开关（会话覆盖 profile）", () => {
	const s = base();
	s.dshSessions = { s1: { enabled: true }, s2: { enabled: false } };
	state.writeState(s);
	const out = resolve.badgeStates("web", ["s1", "s2", "s3"]);
	assert.deepEqual(out.s1, { on: true });
	assert.deepEqual(out.s2, { on: false });
	assert.deepEqual(out.s3, { on: true });
});

test("cfg 兼容入口返回 { mode, body, persona } 或 null", () => {
	const s = base();
	state.writeState(s);
	assert.deepEqual(resolve.cfg("web"), { mode: "replace", body: "ACTIVE BODY", persona: "active" });
	s.dshRuntime.web.enabled = false;
	state.writeState(s);
	assert.equal(resolve.cfg("web"), null);
});

test("activation 保留旧形状（关闭时 mode=off）", () => {
	const s = base();
	s.dshRuntime.web.enabled = false;
	const a = resolve.activation("web", s, "");
	assert.equal(a.on, false);
	assert.equal(a.mode, "off");
	assert.equal(a.blockedBy, "session-off");
});

test("state.json 缺失时 snapshot 不把默认值当成开启，与注入判定一致", () => {
	// ensure 之后 state.json 存在；删掉它模拟首次/磁盘异常场景。
	const st = state.STATE;
	rmSync(st, { force: true });
	const snap = resolve.snapshot("web");
	const d = resolve.resolveDecision({ profile: "web" });
	assert.equal(existsSync(st), false, "snapshot 只读，不能顺手写回 state.json");
	assert.equal(snap.on, false);
	assert.equal(snap.blockedBy, "missing-state");
	assert.equal(d.on, false);
	assert.equal(d.blockedBy, "missing-state");
	assert.equal(snap.mode, d.mode);
});
