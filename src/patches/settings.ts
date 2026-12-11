/**
 * 设置面板汉化。
 *
 * 入口：`config/registry` 的 `all()`（`setting.ui` 是渲染层按引用读取的活元数据对象）
 * 与 `config/settings-defs` 的 `TAB_GROUPS`（分组排序用）。
 *
 * 分组必须**成对**改：`ui.group` 与 `TAB_GROUPS[tab]` 里的同名元素同时替换，否则
 * `getSettingsForTab` 用 `order.indexOf(group)` 排序会得到 -1，分组顺序错乱。
 *
 * 注入方式是把属性换成**查当前词表的 getter**（英文原文首见即存进 `sources`），宿主每次读都即时求值：
 * `/zh-cn reload`、`/zh-cn scope`、`on/off` 之后无需重开面板。每处改动都保存属性描述符快照，
 * 还原时逐字放回；失败时记录具体 key + 字段 + 原因，不静默跳过。
 */
// 根包的副作用会注册全部设置项；不先加载它，registry.all() 会返回空数组。
import "@oh-my-pi/pi-coding-agent";
import * as defsMod from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import * as registryMod from "@oh-my-pi/pi-coding-agent/config/registry";
import type { Diagnostics } from "../diagnostics";
import { patchProperty, type PropertySnapshot, restoreProperty, type Translator } from "../i18n/engine";

interface UiMeta {
	label?: unknown;
	description?: unknown;
	warning?: unknown;
	group?: unknown;
	tab?: unknown;
	options?: unknown;
}

interface SettingDef {
	id?: unknown;
	ui?: UiMeta;
}

/** 宿主子路径不带类型声明，只能按运行时形状断言；读不到时 `all` 不是函数，由 available 兜住。 */
const registry = registryMod as unknown as { all?: () => readonly SettingDef[] };
const defs = defsMod as unknown as { TAB_GROUPS?: Record<string, unknown>; SETTING_TABS?: unknown };

export interface FaceFailure {
	key: string;
	field: string;
	reason: string;
}

export interface SettingsStats {
	/** 改名（装上取词表的 getter）的设置项条目数。 */
	settings: number;
	/** 设置项 label 中命中词表的条数。 */
	labels: number;
	/** 设置项 description 中命中词表的条数。 */
	descriptions: number;
	/** 改写的选项标签/说明数。 */
	options: number;
	/** 改写的 ui.group 数。 */
	groups: number;
	/** 改写的 TAB_GROUPS 分组标题数。 */
	groupTitles: number;
	skipped: number;
	failed: FaceFailure[];
}

const EMPTY_STATS = (): SettingsStats => ({
	settings: 0,
	labels: 0,
	descriptions: 0,
	options: 0,
	groups: 0,
	groupTitles: 0,
	skipped: 0,
	failed: [],
});

/**
 * `TAB_GROUPS` 槽位 → 英文原文。
 *
 * `ui.group` 与 `TAB_GROUPS[i]` 必须成对改（排序靠 `order.indexOf(group)`），改完再读就只剩译文，
 * 校准快照、分组缺词判定都拿不到原文。所以在 apply 之前先抓一份。
 */
let capturedGroups: string[][] | undefined;

/** 在 apply 之前调用：把每个分组的英文标题抄下来（只认字符串槽位）。 */
export function captureGroups(): void {
	capturedGroups = Object.values(defs.TAB_GROUPS ?? {}).map(list => (Array.isArray(list) ? list.map((item: unknown) => String(item)) : []));
}

/** 分组槽位的英文原文；没捕获过就返回当前读取值。 */
function originalGroup(list: readonly unknown[], index: number): string {
	if (!capturedGroups) return String(list[index]);
	const tabIndex = Object.values(defs.TAB_GROUPS ?? {}).indexOf(list);
	const captured = tabIndex >= 0 ? capturedGroups[tabIndex]?.[index] : undefined;
	return captured ?? String(list[index]);
}

export class SettingsPatch {
	#restores: PropertySnapshot[] = [];
	#applied = false;
	#stats: SettingsStats = EMPTY_STATS();

	get applied(): boolean {
		return this.#applied;
	}

	get stats(): SettingsStats {
		return { ...this.#stats, failed: [...this.#stats.failed] };
	}

	get available(): boolean {
		return typeof registry.all === "function";
	}

	/**
	 * 上游清单（用于 doctor 比对与快照校准）：全部设置项 id、去重分组标题、标签页顺序，
	 * 以及原始 `settings` / `TAB_GROUPS` 数据（在生产译文之前抓，才是英文原文）。
	 *
	 * 分组标题在 `apply()` 之后读会拿到译文（getter），所以用 `captureGroups()` 抢先抄下的原文，
	 * 否则“缺词”判定会把已译分组全报成缺词。
	 */
	static upstream(): {
		settingIds: string[];
		groups: string[];
		tabs: string[];
		source: Array<{
			id: string;
			tab: string | null;
			group: string | null;
			label: string | null;
			description: string | null;
			warning: string | null;
			options: Array<{ value: string; label: string | null; description: string | null }> | null;
		}>;
		tabsRaw: { settingTabs: string[]; groups: Record<string, unknown[]> };
	} {
		const settingIds: string[] = [];
		for (const setting of typeof registry.all === "function" ? registry.all() : []) {
			if (typeof setting.id === "string") settingIds.push(setting.id);
		}
		const groups: string[] = [];
		const seen = new Set<string>();
		for (const list of Object.values(defs.TAB_GROUPS ?? {})) {
			if (!Array.isArray(list)) continue;
			for (let i = 0; i < list.length; i++) {
				const group = originalGroup(list, i);
				if (seen.has(group)) continue;
				seen.add(group);
				groups.push(group);
			}
		}
		const tabs = Array.isArray(defs.SETTING_TABS) ? (defs.SETTING_TABS as unknown[]).filter((tab): tab is string => typeof tab === "string") : [];
		// 与 extract.ts 探针同口径：只收字符串，选项缺 label 也是 null。
		const text = (value: unknown) => (typeof value === "string" ? value : null);
		const source = (typeof registry.all === "function" ? registry.all() : []).flatMap(setting => {
			if (typeof setting.id !== "string") return [];
			const ui = setting.ui ?? ({} as UiMeta);
			const options = Array.isArray(ui.options)
				? ui.options.map(option => {
						const item = (option ?? {}) as { value?: unknown; label?: unknown; description?: unknown };
						return { value: String(item.value), label: text(item.label), description: text(item.description) };
					})
				: null;
			return [
				{
					id: setting.id,
					tab: text(ui.tab),
					group: text(ui.group),
					label: text(ui.label),
					description: text(ui.description),
					warning: text(ui.warning),
					options,
				},
			];
		});
		const tabsRaw = {
			settingTabs: tabs,
			groups: Object.fromEntries(
				Object.entries(defs.TAB_GROUPS ?? {}).map(([tab, list]) => [
					tab,
					Array.isArray(list) ? list.map((_, index) => originalGroup(list, index)) : [],
				]),
			),
		};
		return { settingIds, groups, tabs, source, tabsRaw };
	}

	/** 只有带 ui 元数据（label 或 description）的设置项会进词表与设置面板。 */
	static upstreamUiIds(): string[] {
		const ids: string[] = [];
		for (const setting of typeof registry.all === "function" ? registry.all() : []) {
			if (typeof setting.id !== "string") continue;
			const ui = setting.ui;
			if (!ui || typeof ui !== "object") continue;
			if (typeof ui.label === "string" || typeof ui.description === "string") ids.push(setting.id);
		}
		return ids;
	}

	/**
	 * 装 getter：label / description / 选项标签与说明 / `TAB_GROUPS` 元素都按当前词表即时求值，
	 * `/zh-cn reload`、`/zh-cn scope` 改动后设置面板无需重开也会跟着变；`warning` 只有一次改写。
	 *
	 * `sources` 存上游英文原文（每个 key 首见即存，之后不覆盖）：装过 getter 的属性再读会拿到译文，
	 * 不能拿它当输入。
	 */
	apply(translator: Translator, diagnostics: Diagnostics, sources: Map<string, string>): SettingsStats {
		if (this.#applied) return this.stats;
		if (!this.available) {
			const reason = "config/registry 未导出 all()";
			diagnostics.error({ area: "settings", symbol: "config/registry", field: "all", reason });
			throw new Error(reason);
		}
		const stats = EMPTY_STATS();
		const restores: PropertySnapshot[] = [];
		// 装 getter 并记快照；失败逐键报诊断，不静默跳过。
		const set = (target: object, key: string, get: () => unknown, field: string, ownerKey: string): boolean => {
			const outcome = patchProperty(target, key, get);
			if (outcome.ok) {
				restores.push(outcome.snapshot);
				return true;
			}
			stats.failed.push({ key: ownerKey, field, reason: outcome.reason });
			diagnostics.error({ area: "settings", symbol: "setting.ui", key: ownerKey, field, reason: outcome.reason });
			return false;
		};
		// 原文首见即存（装过 getter 的属性再读会拿到译文，不能当输入），getter 每次读都重新求值。
		// 按 key 取译文：`id` 是词表键，`original` 是这一层首次见到的英文原文。
		const hook = (target: object, key: string, sourceKey: string, original: string, translate: (sourceKey: string, en: string) => string, field: string) => {
			if (!sources.has(sourceKey)) sources.set(sourceKey, original);
			return set(target, key, () => translate(sourceKey, sources.get(sourceKey)!), field, sourceKey);
		};


		for (const setting of registry.all?.() ?? []) {
			const ui = setting.ui;
			if (!ui || typeof ui !== "object") continue;
			const id = typeof setting.id === "string" ? setting.id : "(unknown)";

			let changed = false;
			if (typeof ui.label === "string" && ui.label.length > 0) {
				stats.labels++;
				changed = hook(ui, "label", `${id}.label`, ui.label, (key, en) => translator.setting(key, en)?.label ?? en, "ui.label") || changed;
			}
			if (typeof ui.description === "string" && ui.description.length > 0) {
				stats.descriptions++;
				changed = hook(ui, "description", `${id}.description`, ui.description, (key, en) => translator.setting(key, en)?.description ?? en, "ui.description") || changed;
			}
			if (changed) stats.settings++;

			if (typeof ui.warning === "string" && ui.warning.length > 0) {
				const key = `${id}.warning`;
				sources.set(key, ui.warning);
				set(ui, "warning", () => translator.text(sources.get(key)!), "ui.warning", key);
			}

			if (typeof ui.group === "string" && ui.group.length > 0) {
				if (hook(ui, "group", `group:${id}`, ui.group, (key, en) => translator.group(key, en) ?? en, "ui.group")) stats.groups++;
			}

			if (Array.isArray(ui.options)) {
				ui.options.forEach((option, index) => {
					if (!option || typeof option !== "object") {
						stats.skipped++;
						diagnostics.warning({ area: "settings", key: id, field: `ui.options[${index}]`, reason: "选项不是对象，已跳过" });
						return;
					}
					const item = option as Record<string, unknown>;
					if (typeof item.label === "string" && item.label.length > 0) {
						const key = `${id}.options[${index}].label`;
						if (hook(item, "label", key, item.label, (key, en) => translator.option(key, en) ?? en, `ui.options[${index}].label`)) stats.options++;
					}
					if (typeof item.description === "string" && item.description.length > 0) {
						const key = `${id}.options[${index}].description`;
						if (hook(item, "description", key, item.description, (_key, en) => translator.text(en), `ui.options[${index}].description`)) stats.options++;
					}
				});
			}
		}

		// 成对改 TAB_GROUPS：与 ui.group 使用同一张分组词表，保证排序索引仍然命中。
		const groups = defs.TAB_GROUPS;
		if (!groups || typeof groups !== "object") {
			diagnostics.error({
				area: "settings",
				symbol: "config/settings-defs",
				field: "TAB_GROUPS",
				reason: "读不到 TAB_GROUPS，分组标题与排序不会汉化（ui.group 已改，排序可能错乱）",
			});
		} else {
			for (const [tab, list] of Object.entries(groups)) {
				if (!Array.isArray(list)) {
					diagnostics.warning({ area: "settings", key: tab, field: "TAB_GROUPS", reason: "不是数组，已跳过" });
					continue;
				}
				for (let i = 0; i < list.length; i++) {
					const en = list[i];
					if (typeof en !== "string") continue;
					const key = `TAB_GROUPS:${tab}:${i}`;
					if (hook(list, String(i), key, en, (key, src) => translator.group(key, src) ?? src, `TAB_GROUPS.${tab}[${i}]`)) stats.groupTitles++;
				}
			}
		}

		this.#restores = restores;
		this.#stats = stats;
		this.#applied = true;
		return this.stats;
	}

	/** 逐条还原；失败逐条报诊断。 */
	revert(diagnostics: Diagnostics): void {
		for (let i = this.#restores.length - 1; i >= 0; i--) {
			const snapshot = this.#restores[i];
			const failure = restoreProperty(snapshot);
			if (failure) {
				diagnostics.error({
					area: "settings",
					symbol: "restoreProperty",
					key: snapshot.key,
					field: String(snapshot.key),
					reason: failure,
				});
			}
		}
		this.#restores = [];
		this.#applied = false;
		this.#stats = EMPTY_STATS();
	}
}
