import { describe, expect, test } from "bun:test";
import {
	patchWrappedDeck,
	translateHintLine,
	translateHintSegment,
	translateNotice,
	translateWrappedCards,
	type WrappedCardLike,
} from "../src/wrapped";

describe("wrapped 卡片翻译", () => {
	test("小时、连续纪录与最新夜", () => {
		const cards: WrappedCardLike[] = [
			{
				id: "hours",
				kicker: "Time with omp",
				hero: "212",
				unit: "hours",
				copy: "That's how long you and omp spent together in 2026: 9 full days, or 5 forty-hour work weeks.",
				foot: "Parallel sessions folded into one timeline; gaps over 15 minutes.",
				visual: { caption: "of every hour of 2026" },
			},
			{
				id: "streak",
				kicker: "Streak",
				hero: "17",
				unit: "days long",
				copy: "November 16 to December 2 without skipping a day. You showed up on 93 of 353 days, and you're 11 days into another streak right now.",
			},
			{
				id: "latest-night",
				kicker: "Latest night",
				hero: "12:56 AM",
				unit: "when you finally stopped",
				copy: "On December 5 you sat down with omp at 11:44 PM. Your last prompt came at 12:56 the next morning, 1.2 hours and 16 prompts later.",
				visual: { caption: "16 prompts · 1.2 hours · no bedtime" },
			},
		];
		translateWrappedCards(cards);
		expect(cards[0]).toMatchObject({
			kicker: "与 omp 共度的时光",
			unit: "小时",
			copy: "这是你和 omp 在 2026 年一起度过的时间：9 个整天，或 5 个四十小时工作周。",
			foot: "并行会话合并到同一条时间线；空闲间隔 15 分钟。",
			visual: { caption: "2026 年每小时中的占比" },
		});
		expect(cards[1].copy).toBe("11 月 16 日至 12 月 2 日，一天都没落下。你在 353 天里出现了 93 天，而且你当前的另一段连续纪录已经到 11 天了。");
		expect(cards[2]).toMatchObject({
			hero: "00:56",
			unit: "你终于停下来的时刻",
			copy: "你在 12 月 5 日的 23:44 坐到 omp 前。最后一条提示词出现在 12:56（次日凌晨），1.2 小时后，共 16 条提示词。",
			visual: { caption: "16 条提示词 · 1.2 小时 · 没有就寝时间" },
		});
	});

	test("最忙碌月份与 Esc 最频繁日", () => {
		const cards: WrappedCardLike[] = [
			{
				id: "biggest-month",
				kicker: "Biggest month",
				hero: "December",
				unit: "66 hours",
				copy: "August was 66 hours. By December you'd grown it by 0%: 66 hours.",
			},
			{
				id: "esc",
				kicker: "Esc key MVP",
				hero: "530",
				unit: "times you hit Esc",
				copy: "6 per day. You don't wait for wrong answers. Worst day: Wednesday, Dec 16, with 121 interruptions.",
			},
		];
		translateWrappedCards(cards);
		expect(cards[0]).toMatchObject({
			hero: "12 月",
			unit: "66 小时",
			copy: "8 月有 66 小时。到了 12 月，你增长了 0%：66 小时。",
		});
		expect(cards[1].copy).toBe("每天 6 次。你不等错误答案说完。最频繁的一天：周三，12 月 16 日，共 121 次打断。");
	});

	test("项目、里程碑与 outro 汇总保留用户原文", () => {
		const cards: WrappedCardLike[] = [
			{
				id: "project",
				kicker: "Ride-or-die project",
				hero: "15 days",
				unit: "in AUR_package",
				copy: "16% of the days you used omp, you were in AUR_package. It got 6% of everything you typed.",
				visual: { rows: [{ text: "15d" }] },
			},
			{
				id: "milestones",
				kicker: "Your year in milestones",
				hero: "1,551",
				unit: "prompts, one at a time",
				copy: "It started with “你有哪些技能” on August 2 at 11:31 PM.",
				visual: { rows: [{ lead: "Aug 2", text: "still going" }] },
			},
			{
				id: "outro",
				kicker: "omp Wrapped 2026",
				hero: "GG",
				unit: "that's a wrap",
				copy: "Thanks for building with omp. See you in 2027.",
				visual: {
					rows: [
						{ label: "Hours", value: "212" },
						{ label: "Top model", value: "DeepSeek V4 Flash" },
						{ label: "Longest streak", value: "17 days" },
					],
				},
			},
		];
		translateWrappedCards(cards);
		expect(cards[0]).toMatchObject({
			hero: "15 天",
			unit: "于 AUR_package",
			copy: "在你使用 omp 的日子里，有 16% 都在 AUR_package。这个项目得到了你输入内容的 6%。",
			visual: { rows: [{ text: "15 天" }] },
		});
		expect(cards[1]).toMatchObject({
			copy: "一切始于 8 月 2 日 23:31 的“你有哪些技能”。",
			visual: { rows: [{ lead: "8 月 2 日", text: "仍在继续" }] },
		});
		expect(cards[2]).toMatchObject({
			kicker: "omp 年度回顾 2026",
			unit: "到此收官",
			copy: "感谢你用 omp 构建东西。2027 年见。",
			visual: {
				rows: [
					{ label: "小时", value: "212" },
					{ label: "最常用模型", value: "DeepSeek V4 Flash" },
					{ label: "最长连续纪录", value: "17 天" },
				],
			},
		});
	});

	test("重复翻译幂等", () => {
		const card: WrappedCardLike = {
			id: "comeback",
			kicker: "The comeback",
			hero: "62 days",
			unit: "away from baoxiao",
			copy: "You left on September 8 and came back on November 9. Some things are worth returning to.",
		};
		translateWrappedCards([card]);
		const once = { ...card };
		translateWrappedCards([card]);
		expect(card).toEqual(once);
		expect(card.copy).toBe("你在 9 月 8 日离开，于 11 月 9 日回来。有些东西值得回头再来。");
	});
});

describe("wrapped 提示与 deck.say", () => {
	test("底部快捷键提示逐词翻译且不碰 ANSI 序列", () => {
		expect(translateHintSegment(" ← back  ·  → next  ·  p pause  ·  m mute  ·  s star  ·  g save gif  ·  close")).toBe(
			" ← 上一步  ·  → 下一步  ·  p 暂停  ·  m 静音  ·  s 收藏  ·  g 保存 GIF  ·  关闭",
		);
		expect(translateHintSegment(" ★ paused 1/27 ")).toBe(" ★ 已暂停 1/27 ");
		expect(translateHintSegment(" g save 3 as gif ")).toBe(" g 保存 3 张为 GIF ");
	});

	test("deck.say 翻译提示句并可重复 patch", () => {
		const said: string[] = [];
		const deck: Record<string, unknown> = {
			cards: [],
			say(text: string) {
				said.push(text);
			},
		};
		patchWrappedDeck(deck);
		patchWrappedDeck(deck);
		(deck.say as (text: string) => void)("No cards starred: g saves the card shown");
		expect(said).toEqual(["没有收藏任何卡片：g 保存当前卡片"]);
		expect(translateNotice("Saved omp-wrapped.gif · prompts and project names hidden")).toBe("已保存 omp-wrapped.gif · 提示词和项目名已隐藏");
	});
});

describe("wrapped 提示行 ANSI 保留", () => {
	test("只替换可见片段，颜色序列原样保留", () => {
		const line = "\x1b[36m ← back  ·  → next  ·  p pause  ·  󱊷 close \x1b[0m";
		expect(translateHintLine(line)).toBe("\x1b[36m ← 上一步  ·  → 下一步  ·  p 暂停  ·  󱊷 关闭 \x1b[0m");
	});
});
