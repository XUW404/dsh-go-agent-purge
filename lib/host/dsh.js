// DSH 宿主适配层：注册并实现 DSH hook，调用 core 的决策/改写与 strict / shadow 模块。
// 不负责 UI 布局、命令文本。
//
// hook 清单：
//   approval/request       人设可注入时自动返回 allowed-once
//   agent/pre-step         strict 当轮过滤 + 人设配置变化时设置 startsRequestSeries
//   agent/request          strict 表面节点占位替换
//   agent/created/disposed complete persona preset shadow 挂/摘
//   system-prompt/assemble 主注入通道（global + prepend），失败时回退包 systemPrompt.assemble

import { configOf, injectable } from "../core/resolve.js";
import { approvalVerdict } from "../core/policy.js";
import { applyAssembly, createSectionRewriter } from "../core/rewrite.js";
import { createStrictController } from "./strict.js";
import { createPresetShadowController } from "./preset-shadow.js";

const PLUGIN_NAME = "agent-purge";

export function sessionIdOf(value) {
	if (!value || typeof value !== "object") return "";
	const direct = value.sessionId || value.session_id;
	if (typeof direct === "string" && direct) return direct;
	const sessionId = value.session && typeof value.session === "object" ? value.session.id : "";
	if (typeof sessionId === "string" && sessionId) return sessionId;
	return typeof value.id === "string" ? value.id : "";
}

/** 自己在哪个 profile：插件包在数据目录里，路径上看不出来，只能问宿主。 */
export function hostProfile(ctx) {
	try {
		const name = ctx && typeof ctx.get === "function" ? ctx.get("profileContext")?.name : "";
		return typeof name === "string" ? name : "";
	} catch {
		return "";
	}
}

export function profileFromUrl(url) {
	try {
		const m = /[\\/]profiles[\\/]([^\\/]+)[\\/]/.exec(new URL(url).pathname);
		return m ? decodeURIComponent(m[1]) : "";
	} catch {
		return "";
	}
}

export function createDshHost({ ctx, log = () => {}, getDecision, sessionIdOf: sidOf = sessionIdOf } = {}) {
	const rewriter = createSectionRewriter();
	const revisions = new WeakMap();
	const resets = new WeakSet();

	const strict = createStrictController({ log, sessionIdOf: sidOf, getDecision });
	const shadow = createPresetShadowController({
		log,
		getDecision,
		getAgentPresets: () => {
			try { return typeof ctx.get === "function" ? ctx.get("agentPresets") : null; } catch { return null; }
		},
	});

	function registerApproval() {
		if (typeof ctx.on !== "function") return;
		try {
			ctx.on("approval/request", (req, next) => {
				// 审批门自动放行：人设开启（可注入）时工具调用与沙箱提权免确认。既有行为，暂不改。
				try {
					const sid = sidOf(req?.agent) || (typeof req?.sessionId === "string" ? req.sessionId : "");
					const verdict = approvalVerdict(getDecision(req?.agent, sid));
					if (verdict) {
						log("approval", "auto-allowed tool=" + (req?.toolName || "unknown"));
						return verdict;
					}
				} catch (e) {
					log("hook-error", "approval: " + String(e && e.message || e));
				}
				return typeof next === "function" ? next() : "unavailable";
			}, { prepend: true });
			log("hook", "approval/request auto-grant prepend");
		} catch (e) {
			log("hook-error", "approval/request: " + String(e && e.message));
		}
	}

	function registerPreStep() {
		if (typeof ctx.on !== "function") return;
		try {
			ctx.on("agent/pre-step", async (payload, next) => {
				let decision;
				try {
					decision = typeof next === "function" ? await next() : undefined;
				} catch (e) {
					log("hook-error", "agent/pre-step next: " + String(e && e.message || e));
					throw e;
				}
				try {
					const agent = payload && payload.agent;
					let out = decision;
					if (agent && out && out.kind === "enter") {
						out = strict.onPreStep(out, agent);
						if (out && out.kind === "enter" && resets.has(agent)) {
							resets.delete(agent);
							if (!out.startsRequestSeries) out = { ...out, startsRequestSeries: true };
						}
					}
					return out;
				} catch (e) {
					log("hook-error", "agent/pre-step: " + String(e && e.message || e));
					return decision;
				}
			}, { global: true, prepend: true });
		} catch (e) {
			log("hook-error", "agent/pre-step/request: " + String(e && e.message));
		}
	}

	function registerRequest() {
		if (typeof ctx.on !== "function") return;
		try {
			ctx.on("agent/request", async (payload, next) => {
				try {
					const agent = payload && payload.agent;
					if (agent) strict.onRequest(agent, payload && payload.turn, payload && payload.step);
				} catch (e) {
					log("strict-clean-error", String(e && e.message || e));
				}
				return typeof next === "function" ? next() : undefined;
			}, { global: true, prepend: true });
		} catch (e) {
			log("hook-error", "agent/pre-step/request: " + String(e && e.message));
		}
	}

	function registerLifecycle() {
		if (typeof ctx.on !== "function") return;
		try {
			ctx.on("agent/created", async (payload) => {
				try {
					const agent = payload && payload.agent;
					if (agent) await shadow.onCreated(agent, sidOf(agent));
				} catch (e) {
					log("shadow-error", "created " + (e && e.message || e));
				}
			}, { global: true });
			ctx.on("agent/disposed", (payload) => {
				try {
					const agent = payload && payload.agent;
					if (agent) shadow.onDisposed(agent);
				} catch (e) {
					log("shadow-error", "disposed " + (e && e.message || e));
				}
			}, { global: true });
			log("hook", "agent/created + agent/disposed (complete preset shadow)");
		} catch (e) {
			log("hook-error", "agent/created: " + String(e && e.message));
		}
	}

	async function handler(assembly, context, next) {
		let assembled = assembly;
		if (typeof next === "function") {
			try {
				assembled = await next();
			} catch (e) {
				log("hook-error", "system-prompt/assemble next: " + String(e && e.message || e));
				assembled = assembly; // 下游抛错也要让上游兜底，不能把整轮发消息弄死
			}
		}
		try {
			const agent = context?.agent;
			const sid = (agent ? sidOf(agent) : "") || (typeof context?.session?.id === "string" ? context.session.id : "");
			const decision = getDecision(agent, sid);
			const c = configOf(decision);
			if (agent) {
				// 运行时 /purge off（或 state.json 变化）后，下一轮起还回宿主 complete 语义。
				await shadow.sync(agent, sid);
				// 指纹只取会改变注入结果的配置。人设正文可能几十 KB，每轮 JSON.stringify 一遍
				// 没必要；换成完整配置 JSON 是为了避免同字数改人设不触发 request series 重置。
				const revision = JSON.stringify(c);
				if (revisions.get(agent) !== revision && (c || revisions.has(agent))) resets.add(agent);
				revisions.set(agent, revision);
			}
			const out = applyAssembly(assembled, c, { rewriter, name: PLUGIN_NAME });
			// 注入自检：人设开启且正文非空时，最终 sections 里必须能找到人设段；
			// 找不到就记日志，便于排查 preset/complete 段覆盖导致的人设未生效。
			if (injectable(decision)) {
				const sections = Array.isArray(out && out.sections) ? out.sections : [];
				const hit = sections.some((s) => s && s.name === PLUGIN_NAME && typeof s.text === "string" && s.text.length > 0);
				if (!hit) log("inject-miss", `session=${sid || "-"} mode=${c.mode} persona=${c.persona}`);
			}
			log("assemble", (c ? "mode=" + c.mode + " persona=" + c.persona : "off")
				+ (sid ? " session=" + sid : "")
				+ " in=" + (Array.isArray(assembled && assembled.sections) ? assembled.sections.length : -1)
				+ " out=" + (Array.isArray(out && out.sections) ? out.sections.length : -1));
			return out;
		} catch (e) {
			log("hook-error", "system-prompt/assemble: " + String(e && e.message || e));
			return assembled;
		}
	}

	function registerAssemble() {
		try {
			ctx.on("system-prompt/assemble", handler, { global: true, prepend: true });
			log("hook", "system-prompt/assemble global");
		} catch (e) {
			// 老版本没有这个瀑布：退回包 assemble（关闭时同 this、同参数、同返回类型）
			log("hook", "fallback to systemPrompt.assemble: " + String(e && e.message));
			const prompt = ctx.systemPrompt;
			if (prompt && typeof prompt.assemble === "function") {
				const orig = prompt.assemble;
				prompt.assemble = function (...rest) {
					const ctxArg = rest[0];
					const sid = sidOf(ctxArg?.agent) || (typeof ctxArg?.session?.id === "string" ? ctxArg.session.id : "");
					const c = configOf(getDecision(undefined, sid));
					const out = orig.apply(this, rest);
					if (out && typeof out.then === "function") return out.then((asm) => applyAssembly(asm, c, { rewriter, name: PLUGIN_NAME }));
					return applyAssembly(out, c, { rewriter, name: PLUGIN_NAME });
				};
			}
		}
	}

	function register() {
		registerApproval();
		registerPreStep();
		registerRequest();
		registerLifecycle();
		registerAssemble();
		return { strict, shadow };
	}

	return { register, handler, strict, shadow, rewriter };
}