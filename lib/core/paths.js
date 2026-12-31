// 路径常量：插件包位置与数据目录的唯一来源。
// 数据目录布局（和桌面版一致，方便直接拷 state.json 过来）：
//   $AGENT_PURGE_HOME 或 ~/.agent-purge/
//     state.json          开关 / 模式 / 人设
//     dsh.log             一行一条运行日志
//   人设目录（手机存储，第三方文件管理器可直接读写；测试或设了 AGENT_PURGE_HOME 时留在 HOME 下）：
//     personas/*.md       人设正文
//     personas/active.md  没指定人设时用它

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const HOME = process.env.AGENT_PURGE_HOME || join(homedir(), ".agent-purge");
export const STATE = join(HOME, "state.json");
// 旧位置（插件内部）；手机存储不可用时也退回这里，升级后不丢人设。
export const FALLBACK_PERSONAS = join(HOME, "personas");
export const SHARED_PERSONAS = "/sdcard/Download/DSH-Go/人设";
export const PERSONAS = process.env.AGENT_PURGE_HOME
	? FALLBACK_PERSONAS
	: (existsSync("/sdcard") ? SHARED_PERSONAS : FALLBACK_PERSONAS);
export const ACTIVE = join(PERSONAS, "active.md");
export const LOG = join(HOME, "dsh.log");
// 人设正文不随插件包分发，只带一份中性起步模板；其余从数据目录或在线仓库拉取。
export const BUNDLED = join(PKG_ROOT, "templates");