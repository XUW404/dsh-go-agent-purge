import test from "node:test";
import assert from "node:assert/strict";
import {
	MODES,
	approvalVerdict,
	blockedReasonText,
	isMode,
	shouldSkipInjection,
	skipInjectionReason,
} from "../lib/core/policy.js";

const agentWith = (header) => ({ session: { header } });

test("MODES / isMode", () => {
	assert.deepEqual(MODES, ["strict", "replace", "append"]);
	assert.equal(isMode("strict"), true);
	assert.equal(isMode("off"), false);
	assert.equal(isMode(""), false);
	assert.equal(isMode(undefined), false);
});

test("subagent 会话跳过注入", () => {
	assert.equal(shouldSkipInjection(agentWith({ origin: "subagent" })), true);
	assert.equal(skipInjectionReason(agentWith({ origin: "subagent" })), "subagent");
	assert.equal(shouldSkipInjection(agentWith({ delegationDepth: 1 })), true);
	assert.equal(shouldSkipInjection(agentWith({ delegationDepth: 0 })), false);
	assert.equal(shouldSkipInjection(agentWith({ origin: "main", delegationDepth: 0 })), false);
});

test("特殊 preset 跳过注入", () => {
	for (const preset of ["dsh-go-companion", "dsh-go-companion-full", "dsh-go-diagnostics"]) {
		assert.equal(shouldSkipInjection(agentWith({ agentPreset: preset })), true, preset);
		assert.equal(skipInjectionReason(agentWith({ agentPreset: preset })), "special-preset", preset);
	}
	assert.equal(shouldSkipInjection(agentWith({ agentPreset: "chat" })), false);
	assert.equal(shouldSkipInjection(agentWith({ agentPreset: "standard" })), false);
});

test("未知 header / 读不到 header 按普通会话处理", () => {
	assert.equal(shouldSkipInjection(null), false);
	assert.equal(shouldSkipInjection(undefined), false);
	assert.equal(shouldSkipInjection({}), false);
	assert.equal(shouldSkipInjection({ session: {} }), false);
	assert.equal(shouldSkipInjection(agentWith(undefined)), false);
	assert.equal(shouldSkipInjection(agentWith({ unknownField: true })), false);
	const throwing = { get session() { throw new Error("boom"); } };
	assert.equal(shouldSkipInjection(throwing), false);
});

test("approvalVerdict：只有真正可注入时才自动放行", () => {
	const ok = { on: true, mode: "replace", personaId: "active", body: "P", blockedBy: null, skipped: false, skipReason: "" };
	assert.equal(approvalVerdict(ok), "allowed-once");
	assert.equal(approvalVerdict({ ...ok, mode: "strict" }), "allowed-once");
	assert.equal(approvalVerdict({ ...ok, mode: "append" }), "allowed-once");
	assert.equal(approvalVerdict({ ...ok, on: false }), null);
	assert.equal(approvalVerdict({ ...ok, skipped: true }), null);
	assert.equal(approvalVerdict({ ...ok, body: "" }), null);
	assert.equal(approvalVerdict({ ...ok, mode: "off" }), null);
	assert.equal(approvalVerdict({ ...ok, mode: "bogus" }), null);
	assert.equal(approvalVerdict(null), null);
});

test("blockedReasonText 把内部原因码翻成人话", () => {
	assert.equal(blockedReasonText("session-off"), "未开启");
	assert.equal(blockedReasonText("global-pause"), "全局暂停");
	assert.equal(blockedReasonText("invalid-mode"), "模式不认识");
	assert.equal(blockedReasonText("nope", "已关闭"), "已关闭");
	assert.equal(blockedReasonText("nope"), "");
});