// 有界运行日志：一行一条追加到 dsh.log，写不进去也不抛。
// 每轮 assemble 都会写一行；手机长期运行后日志会无限增长（曾到 886 KB 且还在长）。
// 超过上限时整体保留后半段：只留一份文件，不产生需要清理的 .1 备份。

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LOG } from "./paths.js";

const MAX_EVENT = 120;
const MAX_EXTRA = 2000;
const MAX_LOG_BYTES = 256 * 1024;
const KEEP_LOG_BYTES = 128 * 1024;

export function truncate(text, max) {
	const value = String(text ?? "");
	if (value.length <= max) return value;
	// 按码点截断：slice 会把 emoji 劈成孤立代理项，日志里出现乱码。
	return Array.from(value).slice(0, max).join("") + "…";
}

function rotateIfNeeded() {
	try {
		const size = statSync(LOG).size;
		if (size <= MAX_LOG_BYTES) return;
		const text = readFileSync(LOG, "utf8");
		let cut = text.slice(-KEEP_LOG_BYTES);
		// 从完整行开始，避免留下半行。
		const nl = cut.indexOf("\n");
		if (nl >= 0 && nl < cut.length - 1) cut = cut.slice(nl + 1);
		writeFileSync(LOG, cut, "utf8");
	} catch { /* 文件不存在 / 读不了：跳过 */ }
}

export function log(ev, extra) {
	try {
		rotateIfNeeded();
		mkdirSync(dirname(LOG), { recursive: true });
		const head = new Date().toISOString() + " " + truncate(ev, MAX_EVENT);
		const tail = extra ? " " + truncate(extra, MAX_EXTRA) : "";
		appendFileSync(LOG, head + tail + "\n");
	} catch { /* 只读环境不抛 */ }
}