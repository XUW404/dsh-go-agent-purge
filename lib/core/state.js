// state.json 读写（v1 扁平结构）：默认值、原子写、损坏回退。
// 这一层只做存储，不做任何业务规则，也不依赖 DSH / dsh-go。

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ACTIVE, BUNDLED, FALLBACK_PERSONAS, HOME, LOG, PERSONAS, PKG_ROOT, STATE } from "./paths.js";
import { log } from "./diagnostics.js";

export { ACTIVE, BUNDLED, FALLBACK_PERSONAS, HOME, LOG, PERSONAS, PKG_ROOT, STATE };

/** 迁移只做一次：否则用户在共享目录里删掉的人设，每次重启都会被旧目录补回来。 */
export const PERSONAS_MIGRATED = join(HOME, ".personas-migrated");

export const DEFAULT_STATE = {
	v: 1,
	persona: "active",
	default: { harness: "dsh", mode: "replace" },
	armed: { dsh: ["install"] },
	overrides: { dsh: { mode: "replace" } },
	// 每个 profile 一份运行态。桌面版由 CLI 写，这里由插件自己写。
	dshRuntime: {},
	dshProfiles: null,
	disabledHarnesses: [],
	settings: { language: "auto", theme: "auto" },
};

export function defaultState() {
	return structuredClone(DEFAULT_STATE);
}

/** 首次运行把目录和人设准备好。装完就能用，不需要先跑 CLI。 */
export function ensure(profile = "") {
	try {
		mkdirSync(PERSONAS, { recursive: true });
		// 人设目录搬到手机存储后，首次运行把旧目录的人设补进来：
		// 只补缺失文件，不覆盖用户已经在新目录里改过或新建的人设。
		if (PERSONAS !== FALLBACK_PERSONAS) migratePersonasOnce();
		// 没有任何人设时，拷一份中性模板作为 active.md 起步。
		if (!existsSync(ACTIVE) && existsSync(join(BUNDLED, "neutral.md"))) {
			writeFileSync(ACTIVE, readFileSync(join(BUNDLED, "neutral.md")));
		}
		if (!existsSync(STATE)) writeJSON(STATE, DEFAULT_STATE);
		if (profile) ensureRuntime(profile);
	} catch (e) {
		log("ensure-error", String(e && e.message));
	}
}

/** 旧人设目录 → 新目录的补齐：只复制新目录里还没有的 .md，不覆盖用户在别处改过的文件。
 *  旧目录保留作备份，不删除。返回复制数量。 */
export function migratePersonas(fromDir = FALLBACK_PERSONAS, toDir = PERSONAS) {
	if (!fromDir || !toDir || fromDir === toDir || !existsSync(fromDir)) return 0;
	let names = [];
	try { names = readdirSync(fromDir); } catch { return 0; }
	try { mkdirSync(toDir, { recursive: true }); } catch { return 0; }
	let copied = 0;
	for (const name of names) {
		if (!name.endsWith(".md") || name.startsWith(".")) continue;
		const target = join(toDir, name);
		if (existsSync(target)) continue;
		try {
			copyFileSync(join(fromDir, name), target);
			copied++;
		} catch (e) {
			log("migrate-error", name + " " + String(e && e.message || e));
		}
	}
	if (copied > 0) log("migrate-personas", `${fromDir} -> ${toDir} (${copied})`);
	return copied;
}

/** 首次升级把旧目录的人设补到共享目录，并写一次性标记。
 *  目标目录里已经有人设（说明早就迁过或用户自建）时不再补，只补写标记；
 *  这样用户后来删除的人设不会在重启时复活。返回本次复制的数量。 */
export function migratePersonasOnce(fromDir = FALLBACK_PERSONAS, toDir = PERSONAS, marker = PERSONAS_MIGRATED) {
	if (!fromDir || !toDir || fromDir === toDir || existsSync(marker)) return 0;
	let existing = 0;
	try {
		existing = readdirSync(toDir).filter((f) => f.endsWith(".md") && !f.startsWith(".")).length;
	} catch { /* 目录还没建 */ }
	const copied = existing === 0 ? migratePersonas(fromDir, toDir) : 0;
	try {
		mkdirSync(dirname(marker), { recursive: true });
		writeFileSync(marker, new Date().toISOString() + " copied=" + copied + "\n");
	} catch (e) {
		log("migrate-marker-error", String(e && e.message || e));
	}
	return copied;
}

/** 当前 profile 还没有运行态就补一份「开」：从桌面拷来的 state 里只有
 *  desktop，手机上跑的是 web，缺了会按热切语义判成关，装上像没生效。 */
function ensureRuntime(profile) {
	const r = updateState((st) => {
		if (st.dshRuntime && st.dshRuntime[profile] && typeof st.dshRuntime[profile] === "object") return;
		st.dshRuntime = st.dshRuntime && typeof st.dshRuntime === "object" ? st.dshRuntime : {};
		st.dshRuntime[profile] = { enabled: true };
	});
	if (r.ok && r.changed) log("runtime-init", profile + " enabled=true");
}

export function readState() {
	try {
		const st = JSON.parse(readFileSync(STATE, "utf8"));
		return st && typeof st === "object" && !Array.isArray(st) ? st : null;
	} catch {
		return null;
	}
}

export function writeState(next) {
	return writeJSON(STATE, next) ? next : null;
}

/** 读取 → 修改 → 原子写 → 返回结果。所有写入方都必须走这里，避免各自 read-modify-write。
 *  返回 { ok, state, error?, changed }，永不抛异常。 */
export function updateState(mutator) {
	let base;
	try {
		const cur = readState();
		base = cur === null ? defaultState() : cur;
	} catch (e) {
		return { ok: false, state: null, error: String(e && e.message || e), changed: false };
	}
	const before = JSON.stringify(base);
	let next = base;
	try {
		if (typeof mutator === "function") {
			const result = mutator(base);
			if (result !== undefined) next = result;
		}
		if (!next || typeof next !== "object" || Array.isArray(next)) {
			return { ok: false, state: null, error: "invalid-state", changed: false };
		}
	} catch (e) {
		log("state-error", String(e && e.message || e));
		return { ok: false, state: null, error: String(e && e.message || e), changed: false };
	}
	// 内容没变就不写：每 3 秒的 UI 刷新、摘要轮询里调用的幂等 setEnabled 不应该反复
	// 重写 state.json（手机闪存写放大、并可能和用户手改的 state.json 撞车）。
	if (JSON.stringify(next) === before && existsSync(STATE)) return { ok: true, state: next, changed: false };
	const saved = writeJSON(STATE, next);
	if (!saved) return { ok: false, state: null, error: "write-failed", changed: false };
	return { ok: true, state: next, changed: true };
}

/** 写失败（Windows 上目标文件被占用、磁盘满）不抛：调用方按返回值处理，
 *  面板 action 抛异常会让 dsh-go 弹一屏红字。临时文件 + rename 保证原子性。 */
function writeJSON(file, value) {
	let tmp = "";
	try {
		mkdirSync(dirname(file), { recursive: true });
		tmp = file + ".tmp-" + process.pid + "-" + Date.now();
		writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
		renameSync(tmp, file);
		return true;
	} catch (e) {
		log("write-error", file + " " + String(e && e.message));
		if (tmp) {
			try { unlinkSync(tmp); } catch { /* 清不掉就算了 */ }
		}
		return false;
	}
}

/** 取某个 profile 的 dshRuntime 片段；不存在或不是对象时返回 {}。 */
export function runtimeOf(state, profile) {
	const local = profile ? state?.dshRuntime?.[profile] : null;
	return local && typeof local === "object" && !Array.isArray(local) ? local : {};
}

/** 取某个会话的 dshSessions 片段；不存在或不是对象时返回 null。 */
export function sessionStateOf(state, sessionId) {
	if (!sessionId || !state || typeof state !== "object") return null;
	const table = state.dshSessions;
	if (!table || typeof table !== "object" || Array.isArray(table)) return null;
	const v = table[sessionId];
	return v && typeof v === "object" && !Array.isArray(v) ? v : null;
}

/** 插件级设置：仓库源、GitHub 镜像等；和 state.json 其他字段一起保存。 */
export function readSettings() {
	const st = readState();
	return st && st.settings && typeof st.settings === "object" && !Array.isArray(st.settings) ? st.settings : {};
}

export function saveSettings(patch = {}) {
	let next = null;
	const r = updateState((st) => {
		const prev = st.settings && typeof st.settings === "object" && !Array.isArray(st.settings) ? st.settings : {};
		const merged = { ...prev };
		for (const [k, v] of Object.entries(patch)) {
			if (v === undefined) continue;
			if (v === "" || v === null) delete merged[k];
			else merged[k] = v;
		}
		st.settings = merged;
		next = merged;
	});
	return r.ok ? next : null;
}