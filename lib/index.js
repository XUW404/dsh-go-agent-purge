// agent-purge for dsh-go：把一份人设注入 DSH 的系统提示词。
//
// 语义对齐 agent-purge 0.2.39 的 dsh 插件通道：
//   开关 = dshRuntime[profile].enabled（独立布尔）
//   模式 = dshRuntime[profile].mode → overrides.dsh.mode → default.mode
//   通道 = armed.dsh 的 install（常驻）/ slash（热切，需 enabled === true）
//
// 三条通道，同一个插件里并存：
//   1. system-prompt/assemble 瀑布 —— 每轮组装系统提示词时换掉/插入人设（host/dsh.js）
//   2. /purge 命令 —— 会话里热切开关与模式（commands.js）
//   3. dshGo 桥接 —— 输入框上方胶囊 + 面板 + 概览卡 + 徽标 + 拉取页（ui/dsh-go.js）
//
// 本文件只做入口组装：定 profile、ensure 数据目录、把 host / commands / ui 接起来。
// 纯逻辑在 core/，宿主适配在 host/，界面在 ui/。

import { ensure, HOME } from "./core/state.js";
import { resolveDecision } from "./core/resolve.js";
import { log } from "./core/diagnostics.js";
import { createDshHost, hostProfile, profileFromUrl, sessionIdOf } from "./host/dsh.js";
import { createCommands } from "./commands.js";
import { createDshGoUI, setPullImplementation, setToastClock } from "./ui/dsh-go.js";

const NAME = "agent-purge";
const REV = "0.3.7";

export const name = NAME;
export const inject = ["systemPrompt"];

// 同一个 fiber 重复 apply 会把 hook / 命令 / 面板再注册一遍；桥接对同名数据流做替换时
// 会给旧流发 end(not-found)，App 的诊断里就留下「插件已停用或找不到」。按 fiber 去重。
const appliedFibers = new WeakSet();

export function apply(ctx) {
	const fiber = ctx && typeof ctx === "object" ? ctx.fiber : null;
	if (fiber && typeof fiber === "object") {
		if (appliedFibers.has(fiber)) {
			log("apply", "skip duplicate apply for same fiber");
			return;
		}
		appliedFibers.add(fiber);
		// 卸载后同一个 fiber 会被 Cordis 再次执行 apply（reload/重启插件）。effect 的清理
		// 回调在卸载时把标记去掉，否则重载后插件会一直跳过注册，表现为「插件不生效」。
		try {
			if (typeof ctx.effect === "function") {
				ctx.effect(() => () => { appliedFibers.delete(fiber); }, "agent-purge: apply guard");
			}
		} catch { /* 老宿主没有 effect：保持原样 */ }
	}
	// profile 要在 ensure 之前定下来：它决定 dshRuntime 里补哪一份运行态。
	const profile = hostProfile(ctx) || profileFromUrl(import.meta.url) || "web";
	ensure(profile);
	const d0 = resolveDecision({ profile });
	log("apply", `rev=${REV} profile=${profile} home=${HOME} on=${d0.on}`);

	const getDecision = (agent, sessionId) => resolveDecision({
		profile,
		sessionId: sessionId !== undefined ? sessionId : sessionIdOf(agent),
		agent,
	});

	const ui = createDshGoUI({ ctx, profile, log });

	const host = createDshHost({ ctx, log, getDecision, sessionIdOf });
	host.register();

	const commands = createCommands({
		profile,
		log,
		sessionIdOf,
		notify: () => ui.pushAll(),
	});
	commands.register(ctx);

	ui.register();

	// 卸载时清理：桥接的流靠 ctx.effect 自动注销，但定时器 / 面板过期草稿在模块级
	// Map 里，需要主动释放，否则重载后会残留旧会话的草稿和计时器。
	try {
		if (typeof ctx.effect === "function") {
			ctx.effect(() => () => ui.dispose(), "agent-purge: ui cleanup");
		}
	} catch { /* 老宿主没有 effect */ }
}

export const __test = { setPullImplementation, setToastClock };

// 具名导出与 default 导出都给：cordis 两种写法都认，
// 桌面版产物是 default，dsh-go 的示例是具名，写全了不挑 loader。
export default { name, inject, apply };