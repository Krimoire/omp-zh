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
			copy: "这是你和 omp 在 2026 年共度的时光：整整 9 天，或 5 个四十小时工作周。",
			foot: "并行会话合并到同一条时间线；间隔不超过 15 分钟视为连续。",
			visual: { caption: "2026 年每小时中的占比" },
		});
		expect(cards[1]).toMatchObject({ kicker: "连续纪录", unit: "天不间断" });
		expect(cards[1].copy).toBe("11 月 16 日至 12 月 2 日，一天不落。353 天里你有 93 天来过；如今又一段连续纪录已走到 11 天。");
		expect(cards[2]).toMatchObject({
			kicker: "最晚的一夜",
			hero: "00:56",
			unit: "终于停下的时刻",
			copy: "12 月 5 日 23:44，你在 omp 前坐下。最后一条提示词直到次日凌晨 00:56——1.2 小时、16 条提示词之后。",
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
			copy: "8 月是 66 小时；到了 12 月，它增长了 0%，达到 66 小时。",
		});
		expect(cards[1].copy).toBe("每天 6 次。错误答案别想说完。最频繁的一天：周三，12 月 16 日，共 121 次打断。");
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
			copy: "在你使用 omp 的日子里，有 16% 都待在 AUR_package。你敲下的内容，有 6% 给了它。",
			visual: { rows: [{ text: "15 天" }] },
		});
		expect(cards[1]).toMatchObject({
			unit: "条提示词，一步一脚印",
			copy: "故事始于 8 月 2 日 23:31 的“你有哪些技能”。",
			visual: { rows: [{ lead: "8 月 2 日", text: "仍在继续" }] },
		});
		expect(cards[2]).toMatchObject({
			kicker: "omp 年度回顾 2026",
			unit: "到此收官",
			copy: "感谢你与 omp 一起构建。2027 年见。",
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
		expect(card.copy).toBe("你在 9 月 8 日离开，又在 11 月 9 日回来。有些东西，值得回头。");
	});

	test("分支变体：无时长拆分、同日深夜、推文单位与连续纪录收尾", () => {
		const cards: WrappedCardLike[] = [
			{
				id: "hours",
				kicker: "Hours with omp",
				hero: "1",
				unit: "hour",
				copy: "That's how long you and omp spent together in 2026.",
			},
			{
				id: "streak",
				kicker: "The streak",
				hero: "17",
				unit: "days in a row",
				copy: "November 16 to December 2 without skipping a day. You showed up on 93 of 353 days.",
			},
			{
				id: "latest-night",
				kicker: "Your latest night",
				hero: "11:56 PM",
				unit: "when you finally stopped",
				copy: "On December 5 you sat down with omp at 10:00 PM. Your last prompt came at 11:56, 1.2 hours and 16 prompts later.",
			},
			{
				id: "words",
				kicker: "You wrote a library",
				hero: "3,800",
				unit: "words typed",
				copy: "That's 95 tweets' worth, all of them about code: 1,551 prompts on 93 different days.",
			},
		];
		translateWrappedCards(cards);
		expect(cards[0]).toMatchObject({ unit: "小时", copy: "这是你和 omp 在 2026 年共度的时光。" });
		expect(cards[1].copy).toBe("11 月 16 日至 12 月 2 日，一天不落。353 天里你有 93 天来过。");
		expect(cards[2]).toMatchObject({
			hero: "23:56",
			copy: "12 月 5 日 22:00，你在 omp 前坐下。最后一条提示词停在 23:56——1.2 小时、16 条提示词之后。",
		});
		expect(cards[3].copy).toBe("折合 95 条推文，字字皆代码：1,551 条提示词，分布在 93 天里。");
	});

	test("分支变体：share 与附加句、growth 两种句式、biggest-month 倍数分支", () => {
		const cards: WrappedCardLike[] = [
			{
				id: "ride-or-die",
				kicker: "Ride or die",
				hero: "1,162",
				unit: "prompts to DeepSeek V4 Flash",
				copy: "1 in 1 of everything you typed this year. You met on Aug 2. Since then it took 75% of your prompts, and it was there on every one of the 93 days you coded.",
				foot: "every square: a day since Aug 2 · all 93 lit",
			},
			{
				id: "ride-or-die",
				kicker: "Ride or die",
				hero: "500",
				unit: "prompts to DeepSeek V4 Flash",
				copy: "1 in 4 of everything you typed this year. You met on Aug 2. Since then it took 99% of your prompts, and showed up on 66 of the 93 days you coded.",
				foot: "every square: a day since Aug 2 · 66 of 93 lit",
			},
			{
				id: "growth",
				kicker: "Growth curve",
				hero: "1.2×",
				unit: "more omp, same you",
				copy: "You typed about as much in December as in August (1.2×). omp did 3.5× more with it: 12,306 requests became 42,588.",
			},
			{
				id: "growth",
				kicker: "Growth curve",
				hero: "3.5×",
				unit: "more omp",
				copy: "You typed 2.4× more in December than in August. omp did 3.5× more with it: 12,306 requests became 42,588.",
			},
			{
				id: "biggest-month",
				kicker: "Your biggest month",
				hero: "December",
				unit: "90 hours",
				copy: "August was 10 hours. By December you'd more than tripled it.",
			},
			{
				id: "biggest-month",
				kicker: "Your biggest month",
				hero: "December",
				unit: "30 hours",
				copy: "August was 10 hours. By December you'd more than doubled it.",
			},
		];
		translateWrappedCards(cards);
		expect(cards[0]).toMatchObject({
			copy: "今年你敲下的每一条，都给了它。你们在 8 月 2 日相遇。自那以后，它接下了你 75% 的提示词，在你写代码的 93 天里从未缺席。",
			foot: "每格代表自 8 月 2 日起的一天 · 全部 93 天已点亮",
		});
		expect(cards[1]).toMatchObject({
			copy: "今年你敲下的内容，每 4 条就有 1 条给了它。你们在 8 月 2 日相遇。自那以后，它接下了你 99% 的提示词，在你写代码的 93 天里出现了 66 天。",
			foot: "每格代表自 8 月 2 日起的一天 · 66 / 93 已点亮",
		});
		expect(cards[2].copy).toBe("12 月和 8 月，你输入的体量不相上下（1.2×）。omp 用这些输入完成了 3.5× 的工作：请求数从 12,306 涨到 42,588。");
		expect(cards[3].copy).toBe("12 月你输入的体量是 8 月的 2.4 倍。omp 用这些输入完成了 3.5× 的工作：请求数从 12,306 涨到 42,588。");
		expect(cards[4].copy).toBe("8 月是 10 小时；到了 12 月，它涨到了原来的三倍以上。");
		expect(cards[5].copy).toBe("8 月是 10 小时；到了 12 月，它涨到了原来的两倍以上。");
	});

	test("保留 Agent / Subagent 专名并润色口头禅列表", () => {
		const cards: WrappedCardLike[] = [
			{
				id: "manners",
				kicker: "Please & thank you",
				hero: "3 : 0",
				unit: "please : thank you",
				copy: "Your agent did all the work and never once got a thanks.",
			},
			{
				id: "army",
				kicker: "Your army",
				hero: "225",
				unit: "subagents spawned",
				copy: "Work you handed off, and omp handed off again. Biggest swarm: 30 agents in “Release prep” (December 19).",
			},
			{
				id: "swear-jar",
				kicker: "The swear jar",
				hero: "$5",
				unit: "owed at $1 a swear",
				copy: "Your go-to: “d*mn” (4). Runners-up: “h*ll” (2), “cr*p” (1) and “d*rn” (1).",
			},
		];
		translateWrappedCards(cards);
		expect(cards[0].copy).toBe("你的 Agent 包揽了所有工作，却连一句谢谢都没收到。");
		expect(cards[1]).toMatchObject({
			unit: "个 Subagent 已派出",
			copy: "你交出去的工作，omp 又交了出去。最大规模的一次集群：30 个 Agent 在“Release prep”中（12 月 19 日）。",
		});
		expect(cards[2]).toMatchObject({
			kicker: "脏话存钱罐",
			copy: "你的口头禅是：“d*mn”（4 次）。其次是：“h*ll”（2 次）、“cr*p”（1 次）、“d*rn”（1 次）。",
		});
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
		expect(said).toEqual(["还没有收藏卡片：g 保存当前这张"]);
		expect(translateNotice("Saved omp-wrapped.gif · prompts and project names hidden")).toBe("已保存 omp-wrapped.gif · 提示词和项目名已隐藏");
	});
});

describe("wrapped 提示行 ANSI 保留", () => {
	test("只替换可见片段，颜色序列原样保留", () => {
		const line = "\x1b[36m ← back  ·  → next  ·  p pause  ·  󱊷 close \x1b[0m";
		expect(translateHintLine(line)).toBe("\x1b[36m ← 上一步  ·  → 下一步  ·  p 暂停  ·  󱊷 关闭 \x1b[0m");
	});
});
