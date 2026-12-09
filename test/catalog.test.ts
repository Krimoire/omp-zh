import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCatalog } from "../src/i18n/catalog";
import { configPath, DEFAULT_CONFIG, parseScope, parseToggle, readConfig, scopeIncludes, writeConfig } from "../src/state";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "omp-zh-test-"));
}

const silent = () => {};

describe("loadCatalog", () => {
	test("合并全部 *.json 分片", () => {
		const dir = tempDir();
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ a: { label: "甲" }, b: { description: "乙" } }));
		writeFileSync(join(dir, "options.json"), JSON.stringify({ Global: "全局" }));
		writeFileSync(join(dir, "groups.json"), JSON.stringify({ Theme: "主题" }));
		writeFileSync(join(dir, "commands.json"), JSON.stringify({ model: "切换模型", "model:list": "列出" }));
		writeFileSync(
			join(dir, "ui.json"),
			JSON.stringify({ exact: { Hello: "你好" }, prefix: [["Done", "完成"]], regex: [["^(\\d+)$", "$1 个"]], span: [["Job", "任务"]] }),
		);
		writeFileSync(join(dir, "README.txt"), "ignored");
		const { catalog, files } = loadCatalog(dir, silent);
		expect(files.length).toBe(5);
		expect(catalog.settings.a).toEqual({ label: "甲" });
		expect(catalog.settings.b).toEqual({ description: "乙" });
		expect(catalog.options.Global).toBe("全局");
		expect(catalog.groups.Theme).toBe("主题");
		expect(catalog.commands["model:list"]).toBe("列出");
		expect(catalog.exact.Hello).toBe("你好");
		expect(catalog.prefix).toEqual([["Done", "完成"]]);
		expect(catalog.regex).toEqual([["^(\\d+)$", "$1 个"]]);
		expect(catalog.span).toEqual([["Job", "任务"]]);
	});

	test("新增分片无需改代码，同名条目按文件名顺序覆盖、同 id 设置项按字段合并", () => {
		const dir = tempDir();
		writeFileSync(join(dir, "commands.json"), JSON.stringify({ model: "旧" }));
		writeFileSync(join(dir, "zz-extra.json"), JSON.stringify({ commands: { model: "新" }, settings: { "s.x": { label: "名" } } }));
		writeFileSync(join(dir, "zz-broken.json"), "{ not json");
		const warnings: string[] = [];
		const { catalog } = loadCatalog(dir, msg => warnings.push(msg));
		expect(catalog.commands.model).toBe("新");
		expect(catalog.settings["s.x"]).toEqual({ label: "名" });
		expect(warnings.length).toBe(1);
	});

	test("坏分片与坏条目不影响其余部分", () => {
		const dir = tempDir();
		writeFileSync(join(dir, "ui.json"), JSON.stringify({ prefix: [["only-one"], 5], exact: { Ok: "好" } }));
		const { catalog } = loadCatalog(dir, silent);
		expect(catalog.prefix).toEqual([]);
		expect(catalog.exact.Ok).toBe("好");
	});

	test("目录不存在时返回空词表", () => {
		const { catalog, files } = loadCatalog(join(tempDir(), "missing"), silent);
		expect(files).toEqual([]);
		expect(catalog.settings).toEqual({});
	});
});

describe("state", () => {
	test("缺文件时使用默认值", () => {
		expect(readConfig(join(tempDir(), "none.json"))).toEqual(DEFAULT_CONFIG);
	});

	test("写盘后可读回，坏字段回落到默认值", () => {
		const path = join(tempDir(), "nested", "omp-zh.json");
		expect(writeConfig(path, { enabled: false, scope: "commands", capture: true })).toBe(true);
		expect(readConfig(path)).toEqual({ enabled: false, scope: "commands", capture: true });
		writeFileSync(path, JSON.stringify({ enabled: "yes", scope: "bogus" }));
		expect(readConfig(path)).toEqual({ ...DEFAULT_CONFIG, enabled: true });
	});

	test("OMP_ZH 覆盖总开关", () => {
		const path = join(tempDir(), "omp-zh.json");
		writeConfig(path, { enabled: true, scope: "all", capture: false });
		const saved = process.env.OMP_ZH;
		try {
			process.env.OMP_ZH = "0";
			expect(readConfig(path).enabled).toBe(false);
			process.env.OMP_ZH = "1";
			expect(readConfig(path).enabled).toBe(true);
			process.env.OMP_ZH = "";
			expect(readConfig(path).enabled).toBe(true);
		} finally {
			if (saved === undefined) delete process.env.OMP_ZH;
			else process.env.OMP_ZH = saved;
		}
	});

	test("parseScope / parseToggle / scopeIncludes / configPath", () => {
		expect(parseScope("chrome")).toBe("chrome");
		expect(parseScope("nope")).toBeUndefined();
		expect(parseToggle("on", false)).toBe(true);
		expect(parseToggle("OFF", true)).toBe(false);
		expect(parseToggle("", false)).toBe(true);
		const config = { enabled: true, scope: "settings" as const, capture: false };
		expect(scopeIncludes(config, "settings")).toBe(true);
		expect(scopeIncludes(config, "commands")).toBe(false);
		expect(scopeIncludes({ ...config, enabled: false }, "settings")).toBe(false);
		expect(scopeIncludes({ ...config, scope: "all" }, "chrome")).toBe(true);
		expect(configPath("/tmp/x")).toBe("/tmp/x/omp-zh.json");
	});
});
