/**
 * 抓取当前宿主版本的上游清单快照（`scripts/snapshot-<ompVersion>.json`）。
 *
 * 用法：
 *   bun scripts/extract.ts            # 只打印探针路径与用法
 *   omp -p "ok" -e /tmp/omp-zh-extract.ts   # 由 omp 真正执行（静态 import 只有宿主能解析）
 *
 * 为什么不能在 bun 里跑：`@oh-my-pi/pi-coding-agent/*` 的子路径由 omp 的 Bun onLoad 钩子重写，
 * 普通 bun 进程解析不到（见 README「已知边界」）。因此本脚本生成一个探针源码，再由 omp 执行。
 *
 * 快照结构：
 *   { ompVersion, generatedAt, source, stats, settings[], commands[], tabs, uiStrings }
 * 其中 settings/commands/tabs 来自运行时探针，uiStrings 来自 `strings` 静态抽取（标签页名/导语
 * 与按钮文案不在 registry 里）。
 */
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PACKAGE_ROOT } from "../src/i18n/catalog";

/** 当前 omp 版本：探针在宿主进程内读 `pi.version`，这里退回 `omp --version`。 */
const VERSION = (() => {
	const raw = Bun.spawnSync(["omp", "--version"]).stdout?.toString() ?? "";
	return /(\d+\.\d+\.\d+)/.exec(raw)?.[1] ?? "unknown";
})();

const PROBE = `// 由 scripts/extract.ts 生成：omp-zh 快照探针（顶层静态 import）。
import { writeFileSync } from "node:fs";
import { all } from "@oh-my-pi/pi-coding-agent/config/registry";
import { SETTING_TABS, TAB_GROUPS } from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import { BUILTIN_SLASH_COMMANDS_INTERNAL } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";

const OUT = ${JSON.stringify(join(PACKAGE_ROOT, `scripts/snapshot-${VERSION}.runtime.json`))};
const str = (v: unknown) => (typeof v === "string" ? v : null);

const settings = all().map((setting: any) => {
	const ui = setting.ui ?? {};
	const options = Array.isArray(ui.options)
		? ui.options.map((o: any) => ({ value: String(o?.value), label: str(o?.label), description: str(o?.description) }))
		: null;
	return {
		id: setting.id,
		tab: str(ui.tab),
		group: str(ui.group),
		label: str(ui.label),
		description: str(ui.description),
		warning: str(ui.warning),
		options,
	};
});

const commands = (BUILTIN_SLASH_COMMANDS_INTERNAL ?? []).map((spec: any) => ({
	name: spec.name,
	description: str(spec.description),
	aliases: Array.isArray(spec.aliases) ? [...spec.aliases] : [],
	dynamicDescription: typeof spec.getTuiAutocompleteDescription === "function",
	subcommands: (spec.subcommands ?? []).map((sub: any) => ({ name: sub.name, description: str(sub.description) })),
}));

const tabs = {
	settingTabs: SETTING_TABS,
	groups: Object.fromEntries(Object.entries(TAB_GROUPS).map(([tab, list]) => [tab, list])),
};

const stats = {
	settings: settings.length,
	settingsWithUi: settings.filter((s: any) => s.tab !== null || s.label !== null).length,
	optionsTotal: settings.reduce((n: number, s: any) => n + (s.options?.length ?? 0), 0),
	commands: commands.length,
	subcommands: commands.reduce((n: number, c: any) => n + c.subcommands.length, 0),
};

writeFileSync(OUT, JSON.stringify({ ompVersion: ${JSON.stringify(VERSION)}, generatedAt: new Date().toISOString(), settings, commands, tabs, stats }, null, "\\t") + "\\n");
export default function probe() {}
`;

const path = join(tmpdir(), "omp-zh-extract.ts");
writeFileSync(path, PROBE, "utf8");
console.log(`探针已写入：${path}`);
console.log(`运行：omp -p "ok" -e ${path}`);
console.log(`产物：scripts/snapshot-${VERSION}.runtime.json（与 uiStrings 合并后写回 scripts/snapshot-${VERSION}.json）`);
