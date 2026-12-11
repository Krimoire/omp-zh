import { describe, expect, test } from "bun:test";
import { emptyCatalog, Translator } from "../src/i18n/engine";
import { createArgumentTranslator } from "../src/patches/chrome";
import { bindTranslator, commandCompleter, completeArguments, helpText, SUBCOMMANDS } from "../src/zh-command";

describe("completeArguments", () => {
	test("空参数列出全部子命令", () => {
		const items = completeArguments("");
		expect(items).not.toBeNull();
		expect(items?.map(item => item.label)).toEqual(SUBCOMMANDS.map(item => item.name));
		expect(items?.every(item => item.description && item.description.length > 0)).toBe(true);
	});

	test("按前缀过滤；无匹配返回 null", () => {
		expect(completeArguments(" s").map(item => item.label)).toEqual(["status", "scope"]);
		expect(completeArguments("doc").map(item => item.label)).toEqual(["doctor"]);
		expect(completeArguments("zzz")).toBeNull();
	});

	test("取值补全带上子命令名；无取值的子命令返回 null", () => {
		expect(completeArguments("scope ")).toEqual([
			{ value: "scope all", label: "all", description: "限定汉化范围" },
			{ value: "scope settings", label: "settings", description: "限定汉化范围" },
			{ value: "scope commands", label: "commands", description: "限定汉化范围" },
			{ value: "scope chrome", label: "chrome", description: "限定汉化范围" },
		]);
		expect(completeArguments("scope c").map(item => item.label)).toEqual(["commands", "chrome"]);
		expect(completeArguments("capture o").map(item => item.label)).toEqual(["on", "off"]);
		expect(completeArguments("doctor ")).toBeNull();
	});
});

describe("命令注册项", () => {
	test("registerCommand 的 getArgumentCompletions 在输入空格后给出全部子命令", () => {
		const completer = commandCompleter(() => new Translator(), () => true, new Map());
		expect(completer("").map(item => item.label)).toEqual(SUBCOMMANDS.map(item => item.name));
		expect(completer("  ").map(item => item.label)).toEqual(SUBCOMMANDS.map(item => item.name));
		expect(completer("s").map(item => item.label)).toEqual(["status", "scope"]);
		expect(completer("help").map(item => item.label)).toEqual(["help"]);
	});

	test("补全说明与帮助都查当前词表：reload 后立即生效", () => {
		// 子命令说明本身是中文且不含拉丁字母，引擎对这类文案直接原样返回（`text` 的首个短路），
		// 热更新只能验证“每次现查当前词表”，所以临时把一条说明改成英文来测。
		const doctor = SUBCOMMANDS.find(item => item.name === "doctor")!;
		const original = doctor.description;
		doctor.description = "Run doctor";
		const translator = new Translator({ ...emptyCatalog(), exact: { "Run doctor": "跑自检" } });
		bindTranslator(translator);
		try {
			const completer = commandCompleter(() => new Translator(), () => true, new Map());
			expect(completer("do").find(item => item.label === "doctor")?.description).toBe("跑自检");
			expect(helpText()).toContain("跑自检");
			translator.replace(emptyCatalog());
			expect(completer("do").find(item => item.label === "doctor")?.description).toBe("Run doctor");
		} finally {
			doctor.description = original;
			bindTranslator(new Translator());
		}
	});

	test("帮助覆盖全部子命令", () => {
		const help = helpText();
		for (const sub of SUBCOMMANDS) expect(help).toContain(sub.name);
	});
});

describe("帮助排版", () => {
	test("中文与英文子命令的说明列对齐", () => {
		const rows = helpText()
			.split("\n")
			.filter(line => /^ {2}\S/.test(line))
			.map(line => line.trimStart());
		const starts = rows.map(row => {
			const description = SUBCOMMANDS.find(item => row.startsWith(`${item.name} `))?.description;
			return description ? row.lastIndexOf(description) : -1;
		});
		expect(starts.every(start => start > 0)).toBe(true);
		expect(new Set(starts).size).toBe(1);
	});
});

describe("参数层候选翻译", () => {
	test("内置命令清单的说明跟着当前词表翻译；关闭时原样透传", () => {
		const translator = new Translator({ ...emptyCatalog(), exact: { "List the models": "列出模型" } });
		const inner = (text: string) => (text === "" ? [{ value: "model", label: "model", description: "List the models" }] : null);
		const translate = createArgumentTranslator(translator, () => true, new Map())(inner);
		expect(translate("")?.[0]).toEqual({ value: "model", label: "model", description: "列出模型" });
		const off = createArgumentTranslator(translator, () => false, new Map())(inner);
		expect(off?.("")?.[0]?.description).toBe("List the models");
	});
});
