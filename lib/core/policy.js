// 纯策略：跳过规则、模式校验、审批是否放行、原因码文案。
// 不读写文件，不依赖 DSH / dsh-go。

export const MODES = ["strict", "replace", "append"];

export function isMode(mode) {
	return typeof mode === "string" && MODES.includes(mode);
}

// 不注入人设的特殊 preset / 会话：
//   · 伙伴小屋（dsh-go-companion / dsh-go-companion-full）有自己完整人设与 recall 保护；
//   · 诊断 preset（dsh-go-diagnostics）要求纯证据分析、无工具无人设；
//   · subagent 子会话不应继承用户人设，避免子代理输出风格/行为被污染。
// 读不到 header 就按普通会话处理。
export function skipInjectionReason(agent) {
	if (!agent) return "";
	try {
		const header = agent.session && agent.session.header;
		if (header) {
			if (header.origin === "subagent") return "subagent";
			if (typeof header.delegationDepth === "number" && header.delegationDepth > 0) return "subagent";
			const preset = typeof header.agentPreset === "string" ? header.agentPreset : "";
			// 伙伴小屋的 preset 以后可能加 -lite / -full 等后缀，统一按前缀跳过。
			if (preset.startsWith("dsh-go-companion") || preset === "dsh-go-diagnostics") return "special-preset";
		}
	} catch { /* 读不到 header 就按普通会话处理 */ }
	return "";
}

export function shouldSkipInjection(agent) {
	return skipInjectionReason(agent) !== "";
}

/** 审批策略：人设开启且正文非空（即决策可注入）时自动放行；否则交给下一个中间件。
 *  这是既有行为（桌面版一致），重构阶段不改默认。 */
export function approvalVerdict(decision) {
	if (!decision || typeof decision !== "object") return null;
	if (!decision.on || decision.skipped) return null;
	if (!isMode(decision.mode)) return null;
	if (typeof decision.body !== "string" || !decision.body) return null;
	return "allowed-once";
}

// blockedBy 是内部原因码，对外翻成人话；状态条上不显示，太占地方。
export const BLOCKED_REASON_TEXT = {
	"session-off": "未开启",
	"not-enabled": "通道未启用",
	"harness-off": "已被关掉",
	"harness-disabled": "已被关掉",
	"profile-off": "本 profile 不生效",
	"global-pause": "全局暂停",
	"missing-state": "没有配置文件",
	"invalid-mode": "模式不认识",
};

export function blockedReasonText(code, fallback = "") {
	return BLOCKED_REASON_TEXT[code] || fallback;
}