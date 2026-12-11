/**
 * `/zh-cn` 子命令清单：补全、帮助、参数校验的唯一真源。
 *
 * 两处消费：
 *  1. `registerCommand` 的 `getArgumentCompletions` —— 输入 `/zh-cn ` 后列出子命令，宿主参数层直接调用它；
 *  2. `/zh-cn help` 与未知子命令提示。
 *
 * `values` 是该子命令的取值补全。扩展命令的参数校验交给 handler 自己做：
 * 注册项上的 `param` 是命令级 ArkType 校验，写成 `string` 就没校验、写成子命令联合类型又会
 * 在“输入 `/zh-cn ` 后只想看补全”时被查成非法参数，摘掉反而干净。
 */
import type { Translator } from "./i18n/engine";
import { createArgumentTranslator, type InputHook } from "./patches/chrome";

export interface ZhSubcommand {
	name: string;
	description: string;
	group: "state" | "content" | "inspect";
	/** 取值补全；缺省表示无参数。 */
	values?: readonly string[];
}

export const SUBCOMMANDS: readonly ZhSubcommand[] = [
	{ name: "status", description: "查看状态与各面统计（默认）", group: "state" },
	{ name: "on", description: "启用中文界面", group: "state", values: [] },
	{ name: "off", description: "关闭并还原为英文界面", group: "state", values: [] },
	{ name: "toggle", description: "切换开关", group: "state", values: [] },
	{
		name: "scope",
		description: "限定汉化范围",
		group: "state",
		values: ["all", "settings", "commands", "chrome"],
	},
	{
		name: "capture",
		description: "收集未翻译的界面文案（无参切换）",
		group: "state",
		values: ["on", "off"],
	},
	{ name: "reload", description: "重新读取词表（先还原再应用）", group: "content" },
	{ name: "doctor", description: "全量自检：宿主入口、各面改写、孤儿/缺失词条、诊断", group: "inspect" },
	{ name: "help", description: "显示用法", group: "inspect" },
];

export interface Candidate {
	value: string;
	label: string;
	description?: string;
}

/** 助记分组标题。 */
export const GROUP_LABEL: Record<ZhSubcommand["group"], string> = {
	state: "开关与范围",
	content: "词表",
	inspect: "自检",
};

/**
 * 参数补全。`text` 是 `/zh-cn` 之后的原文（宿主传入的是 `/zh-cn ` 之后的 "参数前缀"，可能含前导空格）。
 * 第一段尚未输入完时列出匹配的子命令；已有空格后给出该子命令的取值。
 * 无候选返回 `null`（宿主约定：空数组与无候选等同）。
 *
 * 说明文案走 `liveTranslator`（`bindTranslator()` 绑定），每次调用现取，`/zh-cn reload` 后立即跟着变。
 */
export function completeArguments(text: string): Candidate[] | null {
	const body = text.replace(/^\s+/, "");
	const parts = body.length > 0 ? body.split(/\s+/) : [""];
	const name = parts[0].toLowerCase();
	if (parts.length > 1) {
		const sub = SUBCOMMANDS.find(item => item.name === name);
		if (!sub?.values?.length) return null;
		const typed = parts[parts.length - 1].toLowerCase();
		const values = sub.values.filter(value => value.startsWith(typed));
		return values.length > 0
			? values.map(value => ({ value: `${name} ${value}`, label: value, description: meaning(sub.description) }))
			: null;
	}
	const matched = SUBCOMMANDS.filter(item => item.name.startsWith(name));
	return matched.length > 0
		? matched.map(item => ({ value: item.name, label: item.name, description: meaning(item.description) }))
		: null;
}

/** 帮助文本；说明文案与补全同源。 */
export function helpText(): string {
	const rows = SUBCOMMANDS.map(item => {
		const values = item.values && item.values.length > 0 ? ` <${item.values.join("|")}>` : "";
		return { name: item.name, group: item.group, head: `${item.name}${values}`, description: meaning(item.description) };
	});
	// 按显示宽度补空格：中文占两列，`padEnd` 数的是码点。
	const width = (text: string) => [...text].reduce((sum, ch) => sum + (ch.codePointAt(0)! > 0x2000 ? 2 : 1), 0);
	const column = Math.max(...rows.map(row => width(row.head))) + 2;
	const lines = ["用法：/zh-cn <子命令>"];
	for (const group of Object.keys(GROUP_LABEL) as ZhSubcommand["group"][]) {
		lines.push(`【${GROUP_LABEL[group]}】`);
		for (const row of rows) {
			if (row.group !== group) continue;
			lines.push(`  ${row.head}${" ".repeat(column - width(row.head))}${row.description}`);
		}
	}
	return lines.join("\n");
}

/**
 * 当前词表的取用口：入口在注册命令前 `bindTranslator(translator)` 一次，
 * `completeArguments` / `helpText` 的说明文案都从这里现取，`/zh-cn reload` 后立即生效。
 */
let liveTranslator: Translator | undefined;

export function bindTranslator(translator: Translator): void {
	liveTranslator = translator;
}

function meaning(en: string): string {
	return liveTranslator?.text(en) ?? en;
}

/**
 * 给宿主 `registerCommand` 用的 `getArgumentCompletions`：自带文案（查 `liveTranslator`），
 * 其余候选（文件路径、内置命令清单）经 `live` 的当前词表翻译说明；`isActive` 为假时原样透传。
 */
export function commandCompleter(live: () => Translator, isActive: () => boolean, sources: Map<string, string>): InputHook {
	const translate = createArgumentTranslator(live(), isActive, sources);
	return translate((text: string) => completeArguments(text));
}
