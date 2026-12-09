import { describe, expect, test } from "bun:test";
import { Diagnostics } from "../src/diagnostics";
import { formatDoctor, loadSnapshot, resetSnapshotCache, runDoctor } from "../src/doctor";
import type { UpstreamLists } from "../src/doctor";
import { emptyCatalog, type Catalog } from "../src/i18n/engine";

function catalogWith(extra: Partial<Catalog>): Catalog {
	return { ...emptyCatalog(), ...extra };
}

/** 快照里的真实清单，避免依赖宿主包（bun test 环境不一定能解析）。 */
const upstream: UpstreamLists = {
	settingIds: ["theme.dark", "theme.light"],
	uiSettingIds: ["theme.dark", "theme.light"],
	groups: ["Theme", "Display"],
	tabs: ["appearance", "model"],
	commandNames: ["model", "settings"],
	subNames: ["model:list"],
};

describe("doctor 告警链路", () => {
	test("词表里塞入上游不存在的 key 时能报出孤儿词条", () => {
		resetSnapshotCache();
		const diagnostics = new Diagnostics();
		const catalog = catalogWith({
			// 一个真实存在的设置项，证明正常词条不会被误报。
			settings: { "theme.dark": { label: "深色主题" }, "not.a.real.setting": { label: "幽灵" } },
			commands: { model: "切换模型", "not-a-command": "幽灵命令" },
		});
		const report = runDoctor(catalog, diagnostics, upstream);
		const settingsOrphans = report.orphans.find(item => item.area === "settings");
		const commandOrphans = report.orphans.find(item => item.area === "commands");
		expect(settingsOrphans?.keys).toContain("not.a.real.setting");
		expect(settingsOrphans?.keys).not.toContain("theme.dark");
		expect(commandOrphans?.keys).toContain("not-a-command");
		expect(diagnostics.errors).toBeGreaterThan(0);
		expect(formatDoctor(report)).toContain("not.a.real.setting");
	});

	test("快照可读且条数检查有输出", () => {
		resetSnapshotCache();
		const { counts, error } = loadSnapshot();
		expect(error).toBeUndefined();
		expect(counts?.settings).toBe(522);
		expect(counts?.commands).toBe(93);
		expect(counts?.subcommands).toBe(157);
		const report = runDoctor(catalogWith({}), new Diagnostics(), upstream);
		expect(report.checks.length).toBe(5);
		expect(report.checks.every(check => check.expected > 0)).toBe(true);
	});

	test("缺失词条按 area 汇总", () => {
		resetSnapshotCache();
		const report = runDoctor(catalogWith({}), new Diagnostics(), upstream);
		const gaps = report.missing.map(item => item.area).sort();
		expect(gaps).toEqual(["commands", "groups", "settings"]);
	});
});
