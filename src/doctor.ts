/**
 * 启动自检（doctor）。
 *
 * 检查四件事，任何不一致都作为 error 上报，不静默：
 *  1. 静态 import 的宿主子路径是否可用（`config/registry`、`config/settings-defs`、
 *     `slash-commands/builtin-registry`、根包 `getAgentDir`）；
 *  2. 上游清单条数与 `scripts/snapshot-19.4.9.json` 是否一致（设置项、命令、子命令、TAB_GROUPS 分组、标签页）；
 *  3. 词表里的 key 是否仍在上游清单里（孤儿词条）；
 *  4. 上游清单里哪些 key 没有词条（缺失词条）。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Diagnostics } from "./diagnostics";
import type { Catalog } from "./i18n/engine";
import { PACKAGE_ROOT } from "./i18n/catalog";
import { CommandsPatch } from "./patches/commands";
import { SettingsPatch } from "./patches/settings";

export interface CountCheck {
	label: string;
	expected: number;
	actual: number;
	ok: boolean;
	/** 差集示例（最多 10 条）。 */
	sample: string[];
}

export interface OrphanReport {
	area: string;
	keys: string[];
}

export interface DoctorReport {
	/** 每项检查一行；false 即报警。 */
	checks: CountCheck[];
	orphans: OrphanReport[];
	missing: OrphanReport[];
	/** 上游各清单的实际条数。 */
	upstream: { settings: number; commands: number; subcommands: number; groups: number; tabs: number };
}

export interface SnapshotCounts {
	settings: number;
	commands: number;
	subcommands: number;
	groups: number;
	tabs: number;
	/** 用于差集比对的键集合；快照缺失时为空。 */
	settingIds: Set<string>;
	commandKeys: Set<string>;
	groupNames: Set<string>;
}

const SNAPSHOT_PATH = join(PACKAGE_ROOT, "scripts/snapshot-19.4.9.json");

interface SnapshotShape {
	settings?: Array<{ id?: unknown }>;
	commands?: Array<{ name?: unknown; subcommands?: Array<{ name?: unknown }> }>;
	tabs?: { pages?: unknown[]; groups?: Record<string, unknown[]> };
}

let cachedSnapshot: SnapshotCounts | undefined;

/** 读快照；缺失或损坏时返回 undefined 并给出原因。 */
export function loadSnapshot(diagnostics?: Diagnostics): { counts?: SnapshotCounts; error?: string } {
	if (cachedSnapshot) return { counts: cachedSnapshot };
	if (!existsSync(SNAPSHOT_PATH)) {
		const error = `快照不存在：${SNAPSHOT_PATH}`;
		diagnostics?.error({ area: "doctor", field: "snapshot", key: SNAPSHOT_PATH, reason: error });
		return { error };
	}
	let parsed: SnapshotShape;
	try {
		parsed = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as SnapshotShape;
	} catch (error) {
		const reason = `快照解析失败：${error instanceof Error ? error.message : String(error)}`;
		diagnostics?.error({ area: "doctor", field: "snapshot", key: SNAPSHOT_PATH, reason });
		return { error: reason };
	}

	const settingIds = new Set<string>();
	const withUi: string[] = [];
	for (const setting of parsed.settings ?? []) {
		if (typeof setting.id !== "string") continue;
		settingIds.add(setting.id);
		const candidate = setting as { label?: unknown; description?: unknown };
		if (candidate.label || candidate.description) withUi.push(setting.id);
	}
	const commandKeys = new Set<string>();
	let subcommands = 0;
	for (const command of parsed.commands ?? []) {
		if (typeof command.name !== "string") continue;
		commandKeys.add(command.name);
		for (const sub of command.subcommands ?? []) {
			if (typeof sub.name !== "string") continue;
			commandKeys.add(`${command.name}:${sub.name}`);
			subcommands++;
		}
	}
	const groupNames = new Set<string>();
	for (const list of Object.values(parsed.tabs?.groups ?? {})) {
		if (!Array.isArray(list)) continue;
		for (const group of list) if (typeof group === "string") groupNames.add(group);
	}

	cachedSnapshot = {
		// 设置项只收带 label/description 的（词表也只覆盖这批）。
		settings: withUi.length,
		commands: (parsed.commands ?? []).length,
		subcommands,
		groups: groupNames.size,
		tabs: Array.isArray(parsed.tabs?.pages) ? parsed.tabs.pages.length : 0,
		settingIds: new Set(withUi),
		commandKeys,
		groupNames,
	};
	return { counts: cachedSnapshot };
}

/** 测试用：清掉快照缓存，便于换一份快照重跑。 */
export function resetSnapshotCache(): void {
	cachedSnapshot = undefined;
}

function countCheck(label: string, expected: number, actual: number, sample: string[]): CountCheck {
	return { label, expected, actual, ok: expected === actual, sample: sample.slice(0, 10) };
}

function diff(actual: Iterable<string>, expected: ReadonlySet<string>): string[] {
	const out: string[] = [];
	for (const key of actual) if (!expected.has(key)) out.push(key);
	return out.sort();
}

export function runDoctor(catalog: Catalog, diagnostics: Diagnostics): DoctorReport {
	const upstreamSettings = SettingsPatch.upstream();
	const upstreamCommands = CommandsPatch.upstream();
	const uiSettingIds = SettingsPatch.upstreamUiIds();
	const actual = {
		settings: uiSettingIds.length,
		commands: upstreamCommands.names.length,
		subcommands: upstreamCommands.subNames.length,
		groups: upstreamSettings.groups.length,
		tabs: upstreamSettings.tabs.length,
	};

	const { counts, error } = loadSnapshot(diagnostics);
	const checks: CountCheck[] = [];
	const orphans: OrphanReport[] = [];
	const missing: OrphanReport[] = [];

	const compare = (label: string, expected: number | undefined, actualCount: number, sample: string[]) => {
		if (expected === undefined) {
			checks.push({ label, expected: -1, actual: actualCount, ok: false, sample: [error ?? "无快照"] });
			return;
		}
		const check = countCheck(label, expected, actualCount, sample);
		checks.push(check);
		if (!check.ok) {
			diagnostics.error({
				area: "doctor",
				field: label,
				reason: `条数与快照不一致：预期 ${expected} / 实际 ${actualCount}；差集示例：${check.sample.join(", ") || "（无）"}`,
			});
		}
	};

	compare("settings.ui 条目", counts?.settings, uiSettingIds.length, diff(uiSettingIds, counts?.settingIds ?? new Set()));
	compare("BUILTIN_SLASH_COMMANDS_INTERNAL 命令", counts?.commands, actual.commands, diff(upstreamCommands.names, counts?.commandKeys ?? new Set()));
	compare(
		"子命令",
		counts?.subcommands,
		actual.subcommands,
		diff(upstreamCommands.subNames, counts?.commandKeys ?? new Set()),
	);
	compare("TAB_GROUPS 分组", counts?.groups, actual.groups, diff(upstreamSettings.groups, counts?.groupNames ?? new Set()));
	compare("SETTING_TABS 标签页", counts?.tabs, actual.tabs, []);

	// 孤儿词条：词表里有、上游清单里没有。
	const settingOrphans = Object.keys(catalog.settings).filter(id => !counts?.settingIds.has(id) && !uiSettingIds.includes(id));
	const commandOrphans = Object.keys(catalog.commands).filter(key => !counts?.commandKeys.has(key));
	const groupOrphans = Object.keys(catalog.groups).filter(name => !counts?.groupNames.has(name) && !upstreamSettings.groups.includes(name));
	if (settingOrphans.length > 0) orphans.push({ area: "settings", keys: settingOrphans });
	if (commandOrphans.length > 0) orphans.push({ area: "commands", keys: commandOrphans });
	if (groupOrphans.length > 0) orphans.push({ area: "groups", keys: groupOrphans });
	for (const orphan of orphans) {
		diagnostics.error({
			area: "doctor",
			field: "孤儿词条",
			key: orphan.area,
			reason: `词表里有 ${orphan.keys.length} 个上游不存在的 key：${orphan.keys.slice(0, 10).join(", ")}`,
		});
	}

	// 缺失词条：上游有、词表没有。
	const missingSettings = [...(counts?.settingIds ?? [])].filter(id => !catalog.settings[id]);
	const missingCommands = [...(counts?.commandKeys ?? [])].filter(key => !catalog.commands[key]);
	const missingGroups = [...(counts?.groupNames ?? [])].filter(name => !catalog.groups[name]);
	if (missingSettings.length > 0) missing.push({ area: "settings", keys: missingSettings.sort() });
	if (missingCommands.length > 0) missing.push({ area: "commands", keys: missingCommands.sort() });
	if (missingGroups.length > 0) missing.push({ area: "groups", keys: missingGroups.sort() });
	for (const gap of missing) {
		diagnostics.warning({
			area: "doctor",
			field: "缺失词条",
			key: gap.area,
			reason: `上游有 ${gap.keys.length} 个 key 没有词条：${gap.keys.slice(0, 10).join(", ")}`,
		});
	}

	return { checks, orphans, missing, upstream: actual };
}

/** 供 `/zh-cn doctor` 的文本输出。 */
export function formatDoctor(report: DoctorReport): string {
	const lines: string[] = ["【自检】"];
	for (const check of report.checks) {
		const mark = check.ok ? "✓" : "✗";
		const expected = check.expected < 0 ? "无快照" : String(check.expected);
		lines.push(`  ${mark} ${check.label}：预期 ${expected} / 实际 ${check.actual}`);
		if (!check.ok && check.sample.length > 0) lines.push(`      差集：${check.sample.join(", ")}`);
	}
	if (report.orphans.length === 0) lines.push("  ✓ 孤儿词条：无");
	else {
		for (const orphan of report.orphans) {
			lines.push(`  ✗ 孤儿词条 ${orphan.area}：${orphan.keys.length} 条`);
			for (const key of orphan.keys.slice(0, 20)) lines.push(`      - ${key}`);
			if (orphan.keys.length > 20) lines.push(`      … 其余 ${orphan.keys.length - 20} 条`);
		}
	}
	if (report.missing.length === 0) lines.push("  ✓ 缺失词条：无");
	else {
		for (const gap of report.missing) {
			lines.push(`  ! 缺失词条 ${gap.area}：${gap.keys.length} 条`);
			for (const key of gap.keys.slice(0, 20)) lines.push(`      - ${key}`);
			if (gap.keys.length > 20) lines.push(`      … 其余 ${gap.keys.length - 20} 条`);
		}
	}
	return lines.join("\n");
}
