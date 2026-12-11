/**
 * 从 `scripts/snapshot-<宿主版本>.json` 生成/补齐词表骨架（取目录下版本号最大的一份）。
 *
 * 规则：
 *  - catalog/settings.json —— 只收带 label 或 description 的设置项；缺字段以英文原文占位。
 *  - catalog/options.json  —— 所有 setting 的 options[].label 去重，英文→英文占位。
 *  - catalog/groups.json   —— snapshot.tabs.groups 汇总去重，英文→英文占位。
 *  - catalog/commands.json —— "name" 与 "name:sub" 两类键，英文→英文占位。
 *  - catalog/tabs.json     —— 标签页名/导语（无注入面，仅供维护参考）。
 *  - catalog/ui.json       —— 界面文案 exact 表，英文→英文占位。
 *
 * 已存在的词表条目不会被覆盖（保留译文），只补缺。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CATALOG_DIR, PACKAGE_ROOT } from "../src/i18n/catalog";

interface SnapshotOption {
	value: string;
	label: string | null;
	description: string | null;
}

interface SnapshotSetting {
	id: string;
	tab: string | null;
	group: string | null;
	label: string | null;
	description: string | null;
	warning: string | null;
	options: SnapshotOption[] | null;
}

interface SnapshotCommand {
	name: string;
	description: string | null;
	subcommands: Array<{ name: string; description: string | null }>;
}

interface Snapshot {
	settings: SnapshotSetting[];
	commands: SnapshotCommand[];
	tabs: { pages: Array<{ id: string; label: string; lead: string }>; groups: Record<string, string[]> };
	uiStrings: { exact: Record<string, string> };
}

type Json = Record<string, unknown>;

function readJson<T>(path: string, fallback: T): T {
	try {
		return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : fallback;
	} catch (error) {
		throw new Error(`${path} 解析失败：${error instanceof Error ? error.message : String(error)}`);
	}
}

function writeJson(path: string, data: unknown): void {
	writeFileSync(path, `${JSON.stringify(data, null, "\t")}\n`, "utf8");
}

/** 取 scripts/ 下版本号最大的快照。 */
function latestSnapshot(dir: string): string {
	let best: { path: string; parts: number[] } | undefined;
	for (const entry of readdirSync(dir)) {
		const match = /^snapshot-(\d+)\.(\d+)\.(\d+)\.json$/.exec(entry);
		if (!match) continue;
		const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
		const ahead =
			!best ||
			parts.some(
				(value, index) => value !== best.parts[index] && value > best.parts[index] && parts.slice(0, index).every((v, i) => v === best.parts[i]),
			);
		if (ahead) best = { path: join(dir, entry), parts };
	}
	if (!best) throw new Error(`${dir} 下没有 snapshot-<版本>.json，先跑 bun scripts/extract.ts`);
	return best.path;
}

const snapshot = readJson<Snapshot>(latestSnapshot(join(PACKAGE_ROOT, "scripts")), {
	settings: [],
	commands: [],
	tabs: { pages: [], groups: {} },
	uiStrings: { exact: {} },
});

const settingsPath = join(CATALOG_DIR, "settings.json");
const optionsPath = join(CATALOG_DIR, "options.json");
const groupsPath = join(CATALOG_DIR, "groups.json");
const commandsPath = join(CATALOG_DIR, "commands.json");
const tabsPath = join(CATALOG_DIR, "tabs.json");
const uiPath = join(CATALOG_DIR, "ui.json");

const settings = readJson<Record<string, { label?: string; description?: string }>>(settingsPath, {});
const options = readJson<Record<string, string>>(optionsPath, {});
const groups = readJson<Record<string, string>>(groupsPath, {});
const commands = readJson<Record<string, string>>(commandsPath, {});
const ui = readJson<{ exact: Record<string, string> }>(uiPath, { exact: {} });
ui.exact ??= {};

let addedSettings = 0;
for (const setting of snapshot.settings) {
	if (!setting.label && !setting.description) continue;
	const current = settings[setting.id] ?? {};
	if (current.label === undefined && setting.label) {
		current.label = setting.label;
		addedSettings++;
	}
	if (current.description === undefined && setting.description) current.description = setting.description;
	settings[setting.id] = current;
}

let addedOptions = 0;
for (const setting of snapshot.settings) {
	for (const option of setting.options ?? []) {
		if (!option.label || options[option.label] !== undefined) continue;
		options[option.label] = option.label;
		addedOptions++;
	}
}

let addedGroups = 0;
for (const list of Object.values(snapshot.tabs.groups)) {
	for (const group of list) {
		if (groups[group] !== undefined) continue;
		groups[group] = group;
		addedGroups++;
	}
}
// 面板在 ui.tab 缺失时把分组标题渲染成 "General"，也收进词表。
if (groups.General === undefined) {
	groups.General = "General";
	addedGroups++;
}

let addedCommands = 0;
for (const command of snapshot.commands) {
	if (commands[command.name] === undefined) {
		commands[command.name] = command.description ?? command.name;
		addedCommands++;
	}
	for (const sub of command.subcommands) {
		const key = `${command.name}:${sub.name}`;
		if (commands[key] !== undefined) continue;
		commands[key] = sub.description ?? sub.name;
		addedCommands++;
	}
}

let addedUi = 0;
for (const [en, zh] of Object.entries(snapshot.uiStrings?.exact ?? {})) {
	if (ui.exact[en] !== undefined) continue;
	ui.exact[en] = zh;
	addedUi++;
}

writeJson(settingsPath, Object.fromEntries(Object.entries(settings).sort(([a], [b]) => a.localeCompare(b))));
writeJson(optionsPath, Object.fromEntries(Object.entries(options).sort(([a], [b]) => a.localeCompare(b))));
writeJson(groupsPath, Object.fromEntries(Object.entries(groups).sort(([a], [b]) => a.localeCompare(b))));
writeJson(commandsPath, Object.fromEntries(Object.entries(commands).sort(([a], [b]) => a.localeCompare(b))));
writeJson(tabsPath, { pages: snapshot.tabs.pages });
writeJson(uiPath, ui);

console.log(`设置项 ${Object.keys(settings).length}（新增 ${addedSettings}）`);
console.log(`选项 ${Object.keys(options).length}（新增 ${addedOptions}）`);
console.log(`分组 ${Object.keys(groups).length}（新增 ${addedGroups}）`);
console.log(`命令 ${Object.keys(commands).length}（新增 ${addedCommands}）`);
console.log(`界面文案 ${Object.keys(ui.exact).length}（新增 ${addedUi}）`);
