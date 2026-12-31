// /purge、/ap 命令：只解析文本、调用 core actions 与 persona-import，不涉及 UI 注册细节。
// 命令名撞车时只跳过撞的那一个。

import { applyEnabled, setMode, setPersona } from "./core/actions.js";
import { snapshot } from "./core/resolve.js";
import { personaList, personaExists, displayName } from "./core/personas.js";
import { readSettings } from "./core/state.js";
import { MODES } from "./core/policy.js";
import { DEFAULT_SOURCE, pullPersonas, summarizePull } from "./persona-import.js";

/** 一行状态：开着「人设开」，关着「人设关」。 */
function statusLine(s) {
	return s.on ? "人设开" : "人设关";
}

export function createCommands({ profile = "", notify = () => {}, log = () => {}, sessionIdOf = () => "" } = {}) {
	/** /purge 命令的文本入口，返回 { kind, text }（pull 分支返回 Promise）。 */
	function handle(rawInput, sessionId = "") {
		const argv = String(rawInput ?? "").trim().split(/\s+/).filter(Boolean);
		const head = (argv[0] || "status").toLowerCase();
		try {
			if (head === "on" || head === "off") {
				const r = applyEnabled(head === "on", profile, sessionId);
				notify();
				return { kind: r.ok ? "success" : "error", text: r.text };
			}
			if (head === "mode") {
				const m = (argv[1] || "").toLowerCase();
				if (!MODES.includes(m)) return { kind: "error", text: "用法：/purge mode strict|replace|append" };
				const r = setMode(m, profile, sessionId);
				notify();
				if (!r.ok) return { kind: "error", text: "没写成，看看磁盘" };
				const s = snapshot(profile, sessionId);
				return { kind: "success", text: s.on ? `模式 ${m}（下一轮生效）` : `模式 ${m}（人设关着，打开后生效）` };
			}
			if (head === "persona" || head === "use") {
				const id = argv[1] || "";
				if (!id) {
					const list = personaList();
					return { kind: "success", text: list.map((m) => `${m.id}（${displayName(m, 20)}）`).join(" · ") };
				}
				if (!personaExists(id)) return { kind: "error", text: `人设不存在：${id}` };
				const r = setPersona(id, profile, sessionId);
				if (!r.ok) return { kind: "error", text: "没写成，看看磁盘" };
				notify();
				return { kind: "success", text: `人设 ${displayName(snapshot(profile, sessionId).current, 20)} · 下一轮生效` };
			}
			if (head === "list") {
				const list = personaList();
				return { kind: "success", text: list.map((m) => m.id).join(" · ") };
			}
			if (head === "pull" || head === "import" || head === "fetch") {
				const args = argv.slice(1);
				const options = [];
				let source = "";
				for (let i = 0; i < args.length; i++) {
					const a = args[i];
					if (a === "--no-overwrite") options.push(a);
					else if (a === "--mirror") {
						const next = args[i + 1];
						if (!next) return { kind: "error", text: "用法：/purge pull [源] --mirror URL" };
						i++;
						options.push(a, next);
					}
					else if (a.startsWith("--mirror=")) options.push(a);
					else source = a;
				}
				// /purge pull 的默认值要和「拉取设置」页一致：同一份 state.settings 里的
				// pullSource / githubMirror / pullOverwrite，不能命令用一个、界面用另一个。
				const st = readSettings();
				const overwrite = options.includes("--no-overwrite") ? false : st.pullOverwrite !== false;
				const mirrorArg = options.find((a) => a.startsWith("--mirror="));
				const mirrorIdx = options.indexOf("--mirror");
				const mirror = mirrorArg ? mirrorArg.slice("--mirror=".length)
					: mirrorIdx >= 0 ? (options[mirrorIdx + 1] || "")
						: (st.githubMirror || "");
				const src = source || st.pullSource || DEFAULT_SOURCE;
				return pullPersonas(src, { overwrite, mirror })
					.then((res) => {
						const text = res.ok
							? `${summarizePull(res)}（${res.source.kind === "github" ? `${res.source.owner}/${res.source.repo}` : res.source.path}）`
							: `${summarizePull(res)}；第一处错误：${res.errors?.[0]?.error || "未知"}`;
						if (res.ok) notify();
						return { kind: res.ok ? "success" : "error", text };
					})
					.catch((e) => ({ kind: "error", text: "拉取失败: " + String(e && e.message || e) }));
			}
			const s = snapshot(profile, sessionId);
			const chan = s.channels.length ? s.channels.join("+") : "未启用";
			return {
				kind: "success",
				text: `${statusLine(s)} · ${displayName(s.current, 20)} · ${s.mode} · ${s.chars} 字 · 通道 ${chan}`
					+ `（/purge on | off | status | mode <strict|replace|append> | persona <id> | list | pull [源]）`,
			};
		} catch (e) {
			return { kind: "error", text: "agent-purge: " + String(e && e.message) };
		}
	}

	/** 注册 /purge 与 /ap 两个命令名，撞车时只跳过撞的那一个。 */
	function register(ctx) {
		try {
			if (typeof ctx.inject === "function") {
				ctx.inject(["commands"], (c) => {
					const spec = {
						description: "agent-purge 人设注入：当前对话开关 / 模式 / 人设",
						input: { hint: "on | off | status | mode <strict|replace|append> | persona <id> | list" },
						handler: (invocation) => {
							const sid = sessionIdOf(invocation?.agent) || (typeof invocation?.sessionId === "string" ? invocation.sessionId : "");
							return handle(invocation?.rawInput, sid);
						},
					};
					for (const n of ["purge", "ap"]) {
						try {
							c.commands.register({ name: n, ...spec });
							log("command", "registered /" + n);
						} catch (e) {
							log("command", "skip /" + n + " " + String(e && e.message));
						}
					}
				});
			}
		} catch (e) {
			log("command-error", String(e && e.message));
		}
	}

	return { handle, register };
}