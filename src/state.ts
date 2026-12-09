/**
 * 插件配置：环境变量 > 本地文件 > 默认值。
 *
 * 本地文件位于 `<agentDir>/omp-zh.json`（agentDir 由宿主根包的 `getAgentDir()` 给出），
 * 只由 `/zh-cn` 写入，不会改动 omp 自己的 config.yml。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type ZhScope = "all" | "settings" | "commands" | "chrome";

export interface ZhConfig {
	enabled: boolean;
	scope: ZhScope;
	capture: boolean;
}

export const DEFAULT_CONFIG: ZhConfig = { enabled: true, scope: "all", capture: false };

export const SCOPES: readonly ZhScope[] = ["all", "settings", "commands", "chrome"];

export function parseScope(value: unknown): ZhScope | undefined {
	return typeof value === "string" && (SCOPES as readonly string[]).includes(value) ? (value as ZhScope) : undefined;
}

export function parseToggle(value: unknown, current: boolean): boolean {
	switch (String(value ?? "").trim().toLowerCase()) {
		case "on":
		case "1":
		case "true":
		case "yes":
			return true;
		case "off":
		case "0":
		case "false":
		case "no":
			return false;
		default:
			return !current;
	}
}

/** 环境变量 `OMP_ZH=0/1` 临时覆盖总开关；空值或无法识别时返回 undefined。 */
function envOverride(): boolean | undefined {
	const raw = process.env.OMP_ZH?.trim().toLowerCase();
	if (!raw) return undefined;
	if (["0", "false", "off", "no"].includes(raw)) return false;
	if (["1", "true", "on", "yes"].includes(raw)) return true;
	return undefined;
}

export function configPath(agentDir: string | undefined): string {
	const dir = agentDir && agentDir.length > 0 ? agentDir : join(homedir(), ".omp", "agent");
	return join(dir, "omp-zh.json");
}

export function readConfig(path: string): ZhConfig {
	let raw: Record<string, unknown> = {};
	try {
		if (existsSync(path)) {
			const parsed = JSON.parse(readFileSync(path, "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
		}
	} catch {
		raw = {};
	}
	const config: ZhConfig = {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
		scope: parseScope(raw.scope) ?? DEFAULT_CONFIG.scope,
		capture: typeof raw.capture === "boolean" ? raw.capture : DEFAULT_CONFIG.capture,
	};
	const fromEnv = envOverride();
	return fromEnv === undefined ? config : { ...config, enabled: fromEnv };
}

/** 写盘失败只影响持久化，不影响本次会话。返回是否写入成功。 */
export function writeConfig(path: string, config: ZhConfig): boolean {
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
		return true;
	} catch {
		return false;
	}
}

/** 当前范围是否包含某个注入面。 */
export function scopeIncludes(config: ZhConfig, area: Exclude<ZhScope, "all">): boolean {
	return config.enabled && (config.scope === "all" || config.scope === area);
}
