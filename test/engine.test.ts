import { describe, expect, test } from "bun:test";
import {
	emptyCatalog,
	patchProperty,
	restoreProperty,
	stripAnsi,
	Translator,
	visibleSpan,
} from "../src/i18n/engine";

function catalog(patch: Partial<ReturnType<typeof emptyCatalog>>) {
	return { ...emptyCatalog(), ...patch };
}

describe("Translator.text", () => {
	const t = new Translator(
		catalog({
			exact: { "Enable the advisor": "启用顾问" },
			regex: [["^(\\d+) tokens$", "$1 个 token"]],
			prefix: [["Recalled", "已召回"]],
			span: [["memories", "条记忆"], ["Job", "任务"]],
		}),
	);

	test("exact 命中", () => {
		expect(t.text("Enable the advisor")).toBe("启用顾问");
	});

	test("exact 命中保留首尾空白", () => {
		expect(t.text("  Enable the advisor  ")).toBe("  启用顾问  ");
	});

	test("regex 模板用捕获组", () => {
		expect(t.text("128 tokens")).toBe("128 个 token");
	});

	test("prefix 命中后剩余部分走 span", () => {
		expect(t.text("Recalled 3 memories")).toBe("已召回 3 条记忆");
	});

	test("span 遵守整词边界", () => {
		expect(t.text("Job failed")).toBe("任务 failed");
		expect(t.text("Jobber failed")).toBe("Jobber failed");
		expect(t.text("Job, done")).toBe("任务, done");
	});

	test("无命中原样返回同一引用；无拉丁字母不查表", () => {
		const line = "hello world";
		expect(t.text(line)).toBe(line);
		expect(t.text("你好")).toBe("你好");
	});

	test("坏正则被跳过，其余词表照常工作", () => {
		const bad = new Translator(catalog({ regex: [["(", "x"]], exact: { a: "b" } }));
		expect(bad.text("a")).toBe("b");
		expect(bad.text("a(")).toBe("a(");
	});

	test("replace 后缓存失效；LRU 上限生效", () => {
		const small = new Translator(catalog({ exact: { a: "甲" } }), 4);
		expect(small.text("a")).toBe("甲");
		for (let i = 0; i < 10; i++) small.text(`filler ${i}`);
		expect(small.text("a")).toBe("甲");
		small.replace(catalog({ exact: { a: "乙" } }));
		expect(small.text("a")).toBe("乙");
	});
});

describe("Translator.line", () => {
	test("保留 ANSI 颜色、缩进与行尾补位空格", () => {
		const t = new Translator(catalog({ exact: { "Enable the advisor": "启用顾问" } }));
		const line = "\x1b[38;5;110m  Enable the advisor  \x1b[0m   ";
		const out = t.line(line);
		expect(stripAnsi(out).trim()).toBe("启用顾问");
		expect(out.startsWith("\x1b[38;5;110m")).toBe(true);
		expect(out.endsWith("\x1b[0m   ")).toBe(true);
	});

	test("只替换最外层可见区间，内部嵌套样式随文字一起被替换", () => {
		const t = new Translator(catalog({ exact: { "Enable the advisor": "启用顾问" } }));
		const line = "  \x1b[1mEnable the\x1b[0m advisor  ";
		const out = t.line(line);
		expect(stripAnsi(out)).toBe("  启用顾问  ");
		expect(out).not.toContain("\x1b[1mEnable");
	});

	test("无命中时原样返回同一引用", () => {
		const line = "\x1b[31mhello world\x1b[0m";
		expect(new Translator().line(line)).toBe(line);
	});

	test("visibleSpan 忽略转义序列与空白", () => {
		expect(visibleSpan("\x1b[31m  hi \x1b[0m ")).toEqual([7, 9]);
		expect(visibleSpan("\x1b[31m   \x1b[0m")).toEqual([-1, -1]);
	});
});

describe("查找接口与统计", () => {
	const t = new Translator(
		catalog({
			settings: { "advisor.enabled": { label: "启用顾问", description: "被动审查" } },
			options: { Global: "全局" },
			groups: { Theme: "主题" },
			commands: { advisor: "切换顾问", "advisor:on": "启用顾问" },
		}),
	);

	test("setting / option / group / command", () => {
		// 两个参数：key 是注入面拿到的唯一键（设置项是 `id.label`），en 是首次抓到的英文原文。
		expect(t.setting("advisor.enabled.label", "Enable advisor")).toEqual({ label: "启用顾问", description: "被动审查" });
		expect(t.setting("advisor.enabled", "Enable advisor")).toEqual({ label: "启用顾问", description: "被动审查" });
		expect(t.setting("missing.label", "Missing")).toBeUndefined();
		expect(t.option("Global", "Global")).toBe("全局");
		expect(t.option("Global", "global")).toBe("全局");
		expect(t.group("Theme", "Theme")).toBe("主题");
		expect(t.group("group:advisor.enabled", "Theme")).toBe("主题");
		expect(t.command("advisor")).toBe("切换顾问");
		expect(t.command("advisor", "on")).toBe("启用顾问");
	});

	test("stats.total 汇总所有类别", () => {
		const stats = t.stats;
		expect(stats.settings).toBe(1);
		expect(stats.total).toBe(1 + 1 + 1 + 2);
	});
});

describe("Translator.current（热更新）", () => {
	test("当前词表命中就用新译文，未命中回落到首次抓到的原文", () => {
		// sources 存“英文枚举标签 -> 英文原文”，值即 label 原文；命中词表时优先用当前译文。
		const sources = new Map([["Dark", "Dark"], ["Dark theme", "Dark theme"]]);
		const t = new Translator(catalog({ options: { Dark: "深色" } }));
		expect(t.current("Dark", sources)).toBe("深色");
		t.replace(catalog({ options: { Dark: "暗色" } }));
		expect(t.current("Dark", sources)).toBe("暗色");
		// 新词表把这条撤掉：回到英文原文，而不是保留旧译文。
		t.replace(catalog({}));
		expect(t.current("Dark", sources)).toBe("Dark");
	});
});

describe("参数词", () => {
	test("思考档位与开关枚举保持原文", () => {
		const c = catalog({
			options: {
				Auto: "Auto",
				Minimal: "Minimal",
				Off: "Off",
				auto: "auto",
				min: "min",
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: "xhigh",
				max: "max",
				persistent: "persistent",
			},
			exact: { off: "off" },
		});
		const t = new Translator(c);
		for (const word of ["Auto", "Minimal", "Off", "auto", "min", "low", "medium", "high", "xhigh", "max", "persistent", "off"]) {
			expect(t.text(word)).toBe(word);
		}
	});
});

describe("按 key 译文", () => {
	test("静态原文命中按 key 译文；动态描述回落到文案模板", () => {
		const t = new Translator(
			catalog({
				commands: { plan: "开关计划模式" },
				exact: { "Plan: off": "计划：关闭" },
			}),
		);
		t.setTranslation("plan", t.command("plan"), "Toggle plan mode");
		expect(t.translation("plan", "Toggle plan mode")).toBe("开关计划模式");
		expect(t.translation("plan", "Plan: off")).toBe("计划：关闭");
		// 没有按 key 记录时也走普通文案模板。
		expect(t.translation("todos", "Plan: off")).toBe("计划：关闭");
	});
});

describe("描述符快照", () => {
	test("改写可写数据属性后逐字还原", () => {
		const target = Object.defineProperty({}, "label", { value: "Dark", writable: true, enumerable: false, configurable: true });
		const before = JSON.stringify(Object.getOwnPropertyDescriptor(target, "label"));
		const outcome = patchProperty(target, "label", () => "深色");
		expect(outcome.ok).toBe(true);
		expect(target).toHaveProperty("label", "深色");
		if (outcome.ok) restoreProperty(outcome.snapshot);
		expect(JSON.stringify(Object.getOwnPropertyDescriptor(target, "label"))).toBe(before);
	});

	test("getter 属性按描述符还原", () => {
		const spec = Object.defineProperty({}, "description", {
			get: () => "original",
			enumerable: true,
			configurable: true,
		});
		const outcome = patchProperty(spec, "description", () => "译文");
		expect(outcome.ok).toBe(true);
		expect(spec).toHaveProperty("description", "译文");
		if (outcome.ok) restoreProperty(outcome.snapshot);
		expect(spec).toHaveProperty("description", "original");
		expect(typeof Object.getOwnPropertyDescriptor(spec, "description")!.get).toBe("function");
	});

	test("装上去的 getter 每次读都重新求值，词表换了立即生效", () => {
		const target = { label: "Dark" };
		let zh = "深色";
		const outcome = patchProperty(target, "label", () => zh);
		expect(outcome.ok).toBe(true);
		expect(target.label).toBe("深色");
		zh = "暗色";
		expect(target.label).toBe("暗色");
		if (outcome.ok) restoreProperty(outcome.snapshot);
		expect(target.label).toBe("Dark");
	});

	test("原本不存在的属性还原时被删除", () => {
		const target: Record<string, unknown> = {};
		const outcome = patchProperty(target, "x", () => 1);
		expect(outcome.ok).toBe(true);
		if (outcome.ok) restoreProperty(outcome.snapshot);
		expect("x" in target).toBe(false);
	});

	test("不可写不可配置的属性拒绝改写", () => {
		const frozen = Object.defineProperty({}, "label", { value: "Frozen", writable: false, configurable: false });
		const outcome = patchProperty(frozen, "label", () => "x");
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.reason).toContain("不可写");
		expect(frozen).toHaveProperty("label", "Frozen");
	});
});
