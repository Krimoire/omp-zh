/**
 * 覆盖率校验：对照 `scripts/snapshot-19.4.9.json` 与 `catalog/` 统计翻译进度。
 *
 * 口径：
 *  - 设置项：快照里带 label/description 的条目为应译清单；label 或 description 仍是英文原文视为未译。
 *  - 命令：`name` 与 `name:sub` 全部为应译清单。
 *  - 分组、选项、界面文案同理由快照给出应译清单。
 *
 * 有缺口时退出码为 1，便于 CI 拦住“少翻一条”的提交；`--allow-gaps` 只统计不失败。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CATALOG_DIR, PACKAGE_ROOT } from "../src/i18n/catalog";
import { loadCatalog } from "../src/i18n/catalog";

interface Snapshot {
	settings: Array<{ id: string; label: string | null; description: string | null }>;
	commands: Array<{ name: string; description: string | null; subcommands: Array<{ name: string; description: string | null }> }>;
	tabs: { pages: Array<{ id: string; label: string }>; groups: Record<string, string[]> };
	uiStrings: { exact: Record<string, string> };
}

const SNAPSHOT = join(PACKAGE_ROOT, "scripts/snapshot-19.4.9.json");
const PROPER_NOUNS = join(PACKAGE_ROOT, "scripts/proper-nouns.json");

function readJson<T>(path: string, fallback: T): T {
	if (!existsSync(path)) return fallback;
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

const snapshot = readJson<Snapshot>(SNAPSHOT, { settings: [], commands: [], tabs: { pages: [], groups: {} }, uiStrings: { exact: {} } });
const { catalog, files, issues } = loadCatalog();
// 产品专名、字体/格式名、采样后缀按汉化边界保留英文，不计入缺口。
const proper = readJson<{ options?: string[]; uiExact?: string[] }>(PROPER_NOUNS, {});
const skipOptions = new Set(proper.options ?? []);
const skipExact = new Set(proper.uiExact ?? []);
const allowGaps = process.argv.includes("--allow-gaps");

const rows: Array<{ area: string; total: number; done: number }> = [];

const settingTargets = snapshot.settings.filter(setting => setting.label || setting.description);
let settingDone = 0;
for (const setting of settingTargets) {
	const entry = catalog.settings[setting.id];
	if (!entry) continue;
	const labelDone = !setting.label || (entry.label !== undefined && entry.label !== setting.label);
	const descDone = !setting.description || (entry.description !== undefined && entry.description !== setting.description);
	if (labelDone && descDone) settingDone++;
}
rows.push({ area: "设置项", total: settingTargets.length, done: settingDone });

const commandTargets = new Map<string, string | null>();
for (const command of snapshot.commands) {
	commandTargets.set(command.name, command.description);
	for (const sub of command.subcommands) commandTargets.set(`${command.name}:${sub.name}`, sub.description);
}
let commandDone = 0;
for (const [key, source] of commandTargets) {
	const zh = catalog.commands[key];
	if (zh !== undefined && (!source || zh !== source)) commandDone++;
}
rows.push({ area: "命令", total: commandTargets.size, done: commandDone });

const groupTargets = new Set<string>();
for (const list of Object.values(snapshot.tabs.groups)) for (const group of list) groupTargets.add(group);
let groupDone = 0;
for (const group of groupTargets) {
	const zh = catalog.groups[group];
	if (zh !== undefined && zh !== group) groupDone++;
}
rows.push({ area: "分组", total: groupTargets.size, done: groupDone });

const optionTargets = new Set<string>();
for (const setting of snapshot.settings) {
	for (const option of (setting as { options?: Array<{ label: string | null }> | null }).options ?? []) {
		if (option.label) optionTargets.add(option.label);
	}
}
// 纯数字、百分比、倍数（如 0.5、20%、1.2×）无需翻译。
const needsTranslation = (text: string) => /[A-Za-z]/.test(text);
let optionDone = 0;
for (const label of optionTargets) {
	if (!needsTranslation(label) || skipOptions.has(label)) {
		optionDone++;
		continue;
	}
	const zh = catalog.options[label];
	if (zh !== undefined && zh !== label) optionDone++;
}
rows.push({ area: "选项", total: optionTargets.size, done: optionDone });

const exactTargets = Object.keys(snapshot.uiStrings.exact);
let exactDone = 0;
for (const en of exactTargets) {
	if (!needsTranslation(en) || skipExact.has(en)) {
		exactDone++;
		continue;
	}
	const zh = catalog.exact[en];
	if (zh !== undefined && zh !== en) exactDone++;
}
rows.push({ area: "界面文案", total: exactTargets.length, done: exactDone });

console.log(`词表文件 ${files.length} 个，加载问题 ${issues.length} 个（专名白名单：选项 ${skipOptions.size}、界面文案 ${skipExact.size}）`);
for (const issue of issues) console.log(`  ! ${issue.file}${issue.line ? `:${issue.line}` : ""}：${issue.reason}`);
console.log("覆盖率：");
let gaps = 0;
for (const row of rows) {
	const pct = row.total === 0 ? 100 : Math.round((row.done / row.total) * 100);
	gaps += row.total - row.done;
	console.log(`  ${row.area.padEnd(6)} ${String(row.done).padStart(4)}/${String(row.total).padStart(4)}  ${String(pct).padStart(3)}%`);
}

if (gaps > 0 && !allowGaps) {
	console.log(`存在 ${gaps} 条未译缺口（退出码 1）。`);
	process.exit(1);
}
console.log(gaps > 0 ? `存在 ${gaps} 条未译缺口（--allow-gaps 不失败）。` : "全部覆盖。");
