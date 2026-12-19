/**
 * `/wrapped` 年度回顾界面的汉化。
 *
 * 覆盖两条链路：
 *  1. 卡片正文：`showWrapped` 构造 `WrappedDeck`（`deck.cards`）后交给 overlay 工厂。
 *     在 overlay 工厂返回节点后找到 `term.deck`，原地翻译每张卡片的展示字段（幂等）。
 *  2. 底部快捷键提示：终端 painter 直接拼 `back / next / pause / ...`。
 *     用同角色 painter 包一层，只翻译最后一行提示里的可见片段，保留 ANSI 颜色。
 *
 * 卡片里的用户原文（会话标题、提示词、模型名、项目名）保持不动，只翻译界面叙述与单位。
 */
/** 当前是否启用汉化（`/zh-cn off` 或范围不含 chrome 时返回 false）。 */
let wrappedActive: () => boolean = () => false;

/** 由宿主侧 painter 安装器设置/清除启用状态。 */
export function setWrappedActive(active: () => boolean): void {
	wrappedActive = active;
}

export interface WrappedCardLike {
	id?: string;
	kicker?: string;
	hero?: string;
	unit?: string;
	copy?: string;
	foot?: string;
	visual?: Record<string, unknown>;
}

const MONTH_NUM: Record<string, number> = {
	January: 1, February: 2, March: 3, April: 4, May: 5, June: 6,
	July: 7, August: 8, September: 9, October: 10, November: 11, December: 12,
	Jan: 1, Feb: 2, Mar: 3, Apr: 4, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
};

const WEEKDAY_ZH: Record<string, string> = {
	Sunday: "周日", Monday: "周一", Tuesday: "周二", Wednesday: "周三",
	Thursday: "周四", Friday: "周五", Saturday: "周六",
	Sun: "周日", Mon: "周一", Tue: "周二", Wed: "周三", Thu: "周四", Fri: "周五", Sat: "周六",
};

const MONTH_PATTERN = "January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec";
const WEEKDAY_PATTERN = "Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sun|Mon|Tue|Wed|Thu|Fri|Sat";

/** `Aug 2` / `December 5` → `8 月 2 日`；`August` → `8 月`。 */
export function zhDates(text: string): string {
	return text
		.replace(new RegExp(`\\b(${MONTH_PATTERN})\\s+(\\d{1,2})\\b`, "g"), (_, m: string, d: string) => `${MONTH_NUM[m]} 月 ${d} 日`)
		.replace(new RegExp(`\\b(${MONTH_PATTERN})\\b`, "g"), (_, m: string) => `${MONTH_NUM[m]} 月`)
		.replace(new RegExp(`\\b(${WEEKDAY_PATTERN})\\b`, "g"), (_, w: string) => WEEKDAY_ZH[w] ?? w)
		.replace(/\bto\b/g, "至")
		.replace(/(\d) 月 (\d) 日/g, "$1 月 $2 日")
		.replace(/日\s+(?=[\u4e00-\u9fff])/g, "日")
		.replace(/(\d{1,2}) 月\s+(?=[\u4e00-\u9fff])/g, "$1 月");
}

/** `4:50 PM` → `16:50`；`12 AM` → `0 点`；`6 PM` → `18 点`。 */
export function zhClock(text: string): string {
	return text.replace(/\b(\d{1,2})(?::(\d{2}))?\s*(AM|PM)\b/g, (_, h: string, min: string | undefined, ap: string) => {
		let hour = Number(h) % 12;
		if (ap === "PM") hour += 12;
		return min === undefined ? `${hour} 点` : `${String(hour).padStart(2, "0")}:${min}`;
	});
}

/** 宿主在次日凌晨只留下 12 小时制时刻（已去掉 AM/PM），这里换算成 24 小时制。 */
function zhClockAfterMidnight(clock: string): string {
	return clock.replace(/^(\d{1,2})(?::(\d{2}))?$/, (_, h: string, min: string | undefined) => {
		const hour = Number(h) % 12;
		return min === undefined ? `${hour} 点` : `${String(hour).padStart(2, "0")}:${min}`;
	});
}

/** `287 million` → `2.87 亿`；`1.2 billion` → `12 亿`；`3.5 million` → `350 万`。 */
function zhBigNumber(text: string): string {
	return text
		.replace(/\b([\d,.]+)\s+billion\b/g, (_, n: string) => `${+(Number(n.replace(/,/g, "")) * 10).toFixed(2)} 亿`)
		.replace(/\b([\d,.]+)\s+million\b/g, (_, n: string) => {
			const value = Number(n.replace(/,/g, "")) * 100;
			return value >= 10000 ? `${+(value / 10000).toFixed(2)} 亿` : `${+value.toFixed(1)} 万`;
		});
}

/** 把数字 + 英文单位换成中文单位（单复数都接受）。 */
function zhUnits(text: string, map: Record<string, string>): string {
	return text.replace(/\b(\d[\d,.]*)\s+([A-Za-z][A-Za-z-]*(?: [A-Za-z][A-Za-z-]*)?)\b/g, (whole, n: string, u: string) => {
		const zh = map[u] ?? (u.endsWith("s") ? map[u.slice(0, -1)] : undefined);
		return zh ? `${n} ${zh}` : whole;
	});
}

const UNIT_WORDS: Record<string, string> = {
	hour: "小时", day: "天", full_days: "整天", "full day": "整天",
	"forty-hour work week": "个四十小时工作周", "forty-hour work weeks": "个四十小时工作周",
	prompt: "条提示词", word: "个词", model: "个模型", provider: "家提供方",
	agent: "个 Agent", era: "个时代", title: "个标题", time: "次",
	interruption: "次打断", request: "次请求", call: "次调用", "tool call": "次工具调用",
	tool_calls: "次工具调用", "tool calls": "次工具调用", token: "个 token", page: "页",
	novel: "本小说", tweet: "条推文", copy: "本", shelf: "个书架", session: "次会话",
	subagent: "个 Subagent", "different day": "天", minute: "分钟", year: "年",
};

/** 逐条替换后的句子级清理：月份/时间/单位/大数。 */
function zhCommon(text: string): string {
	return zhUnits(
		zhBigNumber(zhClock(zhDates(text))),
		UNIT_WORDS,
	);
}

function joinParts(parts: string[]): string {
	return parts.filter(Boolean).join("，或 ");
}

/** 按卡片 id 翻译一张卡片的展示字段；幂等（英文原文不在了就保持中文）。 */
export function translateWrappedCard(card: WrappedCardLike): void {
	translateCard(card);
}

function translateCard(card: WrappedCardLike): void {
	const id = card.id;
	if (id === "intro") {
		card.kicker = "omp 团队呈现";
		card.unit = card.unit?.replace(/^omp Wrapped (\d+)$/, "omp 年度回顾 $1");
		card.copy = card.copy
			?.replace(/^([\d,.]+) days\. ([\d,.]+) prompts\. One terminal\. Here's your year\.$/, "$1 天，$2 条提示词，一个终端。这就是你的年度。");
		const visual = card.visual;
		if (visual && typeof visual.scroller === "string") {
			visual.scroller = visual.scroller
				.replace(/^\*\*\* omp Wrapped (\d+) \*\*\* cracked by the omp crew \*\*\* /, "*** omp 年度回顾 $1 *** omp 团队呈现 *** ")
				.replace(/ \*\*\* greetz to every subagent who never complained \*\*\* press → to start \*\*\*$/, " *** 向每一位从不抱怨的 Subagent 致敬 *** 按 → 开始 ***");
			visual.scroller = zhCommon(visual.scroller);
		}
		return;
	}
	if (id === "hours") {
		card.kicker = "与 omp 共度的时光";
		card.unit = card.unit === "hour" || card.unit === "hours" ? "小时" : card.unit;
		card.copy = card.copy
			?.replace(
				/^That's how long you and omp spent together in (\d+): (.+)\.$/,
				(_, year: string, parts: string) => {
					const zhParts = parts
						.split(", or ")
						.map(part => part
							.replace(/^([\d,.]+) full days?$/, "整整 $1 天")
							.replace(/^([\d,.]+) forty-hour work weeks?$/, "$1 个四十小时工作周"));
					return `这是你和 omp 在 ${year} 年共度的时光：${zhParts.join("，或 ")}。`;
				},
			)
			.replace(/^That's how long you and omp spent together in (\d+)\.$/, "这是你和 omp 在 $1 年共度的时光。");
		if (card.foot) card.foot = "并行会话合并到同一条时间线；间隔不超过 15 分钟视为连续。";
		const visual = card.visual;
		if (visual && typeof visual.caption === "string") visual.caption = visual.caption.replace(/^of every hour of (\d+)$/, "$1 年每小时中的占比");
		return;
	}
	if (id === "streak") {
		card.kicker = "连续纪录";
		card.unit = "天不间断";
		card.copy = card.copy
			?.replace(/^(.+) to (.+) without skipping a day\. You showed up on ([\d,.]+) of ([\d,.]+) days(.*)$/, (whole, from: string, to: string, active: string, total: string, rest: string) => {
				const tail = rest === "." ? "。" : rest.replace(/, and you're ([\d,.]+) days into another streak right now\.$/, "；如今又一段连续纪录已走到 $1 天。");
				return `${zhDates(from)}至 ${zhDates(to)}，一天不落。${total} 天里你有 ${active} 天来过${tail}`;
			});
		setLegend(card, ["连续日", "其他活跃日", "休息日"]);
		return;
	}
	if (id === "latest-night") {
		card.kicker = "最晚的一夜";
		card.hero = zhClock(card.hero ?? "");
		card.unit = "终于停下的时刻";
		card.copy = card.copy?.replace(
			/^On (.+) you sat down with omp at (.+)\. Your last prompt came at (.+?)( the next morning)?, ([\d.]+) hours and ([\d,.]+) prompts? later\.$/,
			(_, startDate: string, startClock: string, endClock: string, nextMorning: string | undefined, hours: string, prompts: string) =>
				`${zhDates(startDate)} ${zhClock(startClock)}，你在 omp 前坐下。最后一条提示词${nextMorning ? `直到次日凌晨 ${zhClockAfterMidnight(endClock)}` : `停在 ${zhClock(endClock)}`}——${hours} 小时、${prompts} 条提示词之后。`,
		);
		const visual = card.visual;
		if (visual && typeof visual.caption === "string") {
			visual.caption = visual.caption.replace(/^([\d,.]+) prompts? · ([\d.]+) hours · no bedtime$/, "$1 条提示词 · $2 小时 · 没有就寝时间");
		}
		return;
	}
	if (id === "biggest-month") {
		card.kicker = "最忙碌的月份";
		card.hero = zhDates(card.hero ?? "");
		card.copy = card.copy
			?.replace(/^You came in hot and never topped your first month\.$/, "开局即巅峰，此后再未超越首月。")
			.replace(/^(.+) was ([\d,.]+) hours?\. By (.+) you'd (more than tripled|more than doubled|grown it by ([\d.]+)%:)(?: it\.| ([\d,.]+) hours?\.)$/, (whole, first: string, firstHours: string, big: string, verb: string, pct: string | undefined, bigHours: string | undefined) => {
				const growth = verb === "more than tripled" ? "它涨到了原来的三倍以上" : verb === "more than doubled" ? "它涨到了原来的两倍以上" : `它增长了 ${pct}%，达到 ${bigHours} 小时`;
				return `${zhDates(first)}是 ${firstHours} 小时；到了 ${zhDates(big)}，${growth}。`;
			});
		card.unit = card.unit ? zhUnits(card.unit, UNIT_WORDS) : card.unit;
		const visual = card.visual;
		if (visual && typeof visual.peak === "string") visual.peak = visual.peak.replace(/^([\d,.]+)h$/, "$1 小时");
		return;
	}
	if (id === "night-owl") {
		card.kicker = "夜猫子";
		card.unit = "的提示词发于午夜后";
		card.copy = card.copy
			?.replace(/^([\d,.]+) prompts? between midnight and 5 AM\. omp kept the lights on\.$/, "午夜到凌晨 5 点，你发了 $1 条提示词。omp 一直为你留着灯。");
		return;
	}
	if (id === "peak-hour") {
		card.kicker = "你的主场时刻";
		card.hero = zhClock(card.hero ?? "");
		card.unit = "你的高峰时段";
		card.copy = card.copy
			?.replace(/^([\d,.]+) prompts? in that hour alone\. omp kept office hours with you\.$/, "单是这一个小时，你就发了 $1 条提示词。omp 陪你一起上班。");
		return;
	}
	if (id === "words") {
		card.kicker = "你写下了一整座图书馆";
		card.unit = "个词";
		card.copy = card.copy
			?.replace(/^That's (.+), all of them about code: ([\d,.]+) prompts? on ([\d,.]+) (?:different )?days?\.(.*)$/, (_, worth: string, prompts: string, days: string, pasted: string) => {
				const pastedZh = pasted.replace(/^ Plus (.+) of pasted logs on top\.$/, "此外还贴了 $1 的日志。");
				return `折合 ${zhWorth(worth)}，字字皆代码：${prompts} 条提示词，分布在 ${days} 天里。${pastedZh}`;
			});
		return;
	}
	if (id === "sentences") {
		card.kicker = "彼此心照不宣";
		card.unit = "每条提示词的字数";
		card.copy = card.copy
			?.replace(/^In (.+) your typical prompt was ([\d,.]+) words?\. By (.+), ([\d,.]+)\. (.+)$/, (_, fromMonth: string, from: string, toMonth: string, to: string, trend: string) => {
				const trendZh = trend
					.replace(/^You don't explain yourself anymore\. You don't have to\.$/, "你不再多费口舌解释自己，也无需解释。")
					.replace(/^You started spelling it out\. omp appreciates the detail\.$/, "你开始把细节说清楚了。omp 很欣赏这份细致。")
					.replace(/^Same length all year\. You found your voice early\.$/, "一整年长度都没变。你很早就找到了自己的表达方式。");
				return `${zhDates(fromMonth)}，你的典型提示词是 ${from} 个词；到了 ${zhDates(toMonth)}，是 ${to} 个词。${trendZh}`;
			});
		return;
	}
	if (id === "swear-jar") {
		card.kicker = "脏话存钱罐";
		card.unit = card.unit === "clean mouth" ? "嘴很干净" : "每说一句脏话欠 1 美元";
		if (card.unit === "每说一句脏话欠 1 美元") {
			card.copy = card.copy
				?.replace(/^Your go-to: (.+?)\.(.*)$/, (whole, quote: string, rest: string) => {
					const goZh = quote.replace(/” \((\d+)\)$/, "”（$1 次）");
					const runners = rest
						.replace(/^ Runners-up: (.+)\.$/, (__, list: string) => {
							const items = list.replace(/” \((\d+)\)/g, "”（$1 次）").replace(/ and /g, "、");
							return `其次是：${items}。`;
						});
					return `你的口头禅是：${goZh}。${runners}`;
				})
				.replace(/^omp heard every one of them\.$/, "omp 全都听见了。");
		} else {
			card.copy = card.copy?.replace(/^Not a single swear all year\. omp noticed, and it's grateful\.$/, "一整年，一句脏话都没说。omp 都看在眼里，也很感激。");
		}
		// visual.label 里的 EMPTY 是 deck 分支标记（空罐子不画硬币），保持原样。
		return;
	}
	if (id === "manners") {
		card.kicker = "请与谢谢";
		card.unit = "请 : 谢谢";
		card.copy = card.copy
			?.replace(/^No please, no thanks\. Straight to business\.(.*)$/, (_, apology: string) => `没有请，也没有谢谢，直奔主题。${zhApology(apology)}`)
			.replace(/^Your agent did all the work and got a thanks once every ([\d,.]+) prompts?\.(.*)$/, (_, every: string, apology: string) => `你的 Agent 包揽了所有工作，每 ${every} 条提示词才换来一句谢谢。${zhApology(apology)}`)
			.replace(/^Your agent did all the work and never once got a thanks\.(.*)$/, (_, apology: string) => `你的 Agent 包揽了所有工作，却连一句谢谢都没收到。${zhApology(apology)}`);
		const visual = card.visual;
		if (visual && Array.isArray(visual.rows)) {
			for (const row of visual.rows as Array<{ label?: string }>) {
				if (row.label === "please") row.label = "请";
				else if (row.label === "thank you") row.label = "谢谢";
			}
		}
		return;
	}
	if (id === "esc") {
		if (card.kicker === "The patient one") {
			card.kicker = "耐心之王";
			card.unit = card.unit?.replace(/^times? you hit Esc$/, "次按下 Esc");
			card.copy = "你总让 omp 把已经开始的事做完——几乎每一次都是。";
		} else {
			card.kicker = "Esc 键 MVP";
			card.unit = card.unit?.replace(/^times? you hit Esc$/, "次按下 Esc");
			card.copy = card.copy?.replace(
				/^([\d,.]+) per day\. You don't wait for wrong answers\.(.*)$/,
				(_, perDay: string, worst: string) => `每天 ${perDay} 次。错误答案别想说完。${zhWorstDay(worst)}`,
			);
		}
		return;
	}
	if (id === "ride-or-die") {
		card.kicker = "生死之交";
		card.unit = card.unit?.replace(/^prompts to (.+)$/, "发给 $1 的提示词");
		card.copy = card.copy?.replace(
			/^(.+?) of everything you typed this year\. You met on (.+)\. Since then it took ([\d.]+)% of your prompts(.*)$/,
			(whole, share: string, met: string, shareSince: string, there: string) => {
				const shareZh = share === "1 in 1"
					? "今年你敲下的每一条，都给了它"
					: /^1 in (\d+)$/.test(share)
						? `今年你敲下的内容，每 ${share.replace(/^1 in /, "")} 条就有 1 条给了它`
						: share === "A slice"
							? "今年你敲下的内容，有一小部分给了它"
							: `今年你敲下的内容，有 ${share} 给了它`;
				const thereZh = there
					.replace(/^, and it was there on every one of the ([\d,.]+) days? you coded\.$/, "，在你写代码的 $1 天里从未缺席。")
					.replace(/^, and showed up on ([\d,.]+) of the ([\d,.]+) days? you coded\.$/, "，在你写代码的 $2 天里出现了 $1 天。");
				return `${shareZh}。你们在 ${zhDates(met)}相遇。自那以后，它接下了你 ${shareSince}% 的提示词${thereZh}`;
			},
		);
		if (card.foot) {
			card.foot = card.foot.replace(
				/^every square: a day since (.+) · (?:all ([\d,.]+)|([\d,.]+) of ([\d,.]+)) lit$/,
				(_, met: string, all: string | undefined, withN: string | undefined, of: string | undefined) => {
					const lit = all !== undefined ? `全部 ${all} 天已点亮` : `${withN} / ${of} 已点亮`;
					return `每格代表自 ${zhDates(met)}起的一天 · ${lit}`;
				},
			);
		}
		return;
	}
	if (id === "eras") {
		card.kicker = "你的时代";
		card.hero = card.hero?.replace(/^([\d,.]+) eras?$/, "$1 个时代");
		card.unit = card.unit === "one crown all year" ? "一整年只有一位王者" : "一顶王冠，多位王者";
		card.copy = card.copy
			?.replace(/^(.+) led every month you used omp\. Loyal to the core\.$/, "$1 在你使用 omp 的每个月里都稳居榜首，从一而终。")
			.replace(/^The month's top model changed ([\d,.]+) times?\. (.+) has held the crown since (.+?)(?:, with ([\d.]+)% of your prompts)?\.$/, (_, changes: string, model: string, since: string, share: string | undefined) => `月度冠军换过 ${changes} 次。${model} 自 ${zhDates(since)}起稳坐王座${share ? `，拿下你 ${share}% 的提示词` : ""}。`);
		return;
	}
	if (id === "explorer") {
		card.kicker = "探索者";
		card.unit = card.unit?.replace(/^models · ([\d,.]+) providers?$/, "个模型 · $1 家提供方");
		card.copy = card.copy?.replace(
			/^A new model every ([\d,.]+) days\. You prompted ([\d,.]+) of them yourself(\.|, yet ([\d.]+)% of your prompts went to just ([\d,.]+) (.+?) models?\.)$/,
			(_, every: string, prompted: string, dot: string, tailShare: string | undefined, leadCount: string | undefined, lab: string | undefined) => {
				const tail = tailShare !== undefined ? `，可你 ${tailShare}% 的提示词只给了 ${leadCount} 个 ${zhLabName(lab ?? "")} 模型。` : "。";
				return `平均每 ${every} 天，就有一个新模型登场。你亲自试过其中 ${prompted} 个${tail}`;
			},
		);
		const visual = card.visual;
		if (visual && Array.isArray(visual.groups)) {
			for (const group of visual.groups as Array<{ label?: string }>) {
				if (group.label === "Open weights & others") group.label = "开放权重与其他";
			}
		}
		return;
	}
	if (id === "receipt") {
		card.kicker = "账单";
		card.unit = "按 API 价格计";
		card.copy = card.copy
			?.replace(/^Prompt caching took (\$.+?) off: ([\d.]+)% of your input came straight from cache\.$/, "提示词缓存为你省下 $1：$2% 的输入直接命中缓存。")
			.replace(/^Every token at list price\.$/, "每个 token 都按标价计费。");
		const visual = card.visual;
		if (visual) {
			if (Array.isArray(visual.lines)) {
				for (const line of visual.lines as Array<{ label?: string }>) {
					if (line.label === "Model usage") line.label = "模型用量";
					else if (line.label === "Caching discount") line.label = "缓存折扣";
					else if (line.label === "Cache hit rate") line.label = "缓存命中率";
					else if (line.label === "Requests") line.label = "请求数";
				}
			}
			const total = visual.total as { label?: string } | undefined;
			if (total?.label === "API-equivalent") total.label = "等效 API 费用";
			if (typeof visual.note === "string" && visual.note === "Estimate at public API prices. Not your bill.") visual.note = "按公开 API 价格估算，并非你的实际账单。";
		}
		return;
	}
	if (id === "first-prompt") {
		card.kicker = "初见即倾心";
		card.hero = card.hero?.replace(/^([\d,.]+) of ([\d,.]+)$/, "$1 / $2");
		card.unit = "2 天内拿下日榜第一";
		card.copy = card.copy
			?.replace(/^You don't do slow burns\./, "你向来不慢热。")
			.replace(/^You let them earn it\./, "你让它们凭实力赢得青睐。")
			.replace(/(.+?) has been #1 every day for ([\d,.]+) days?\.$/, "$1 已连续 $2 天稳居日榜第一。")
			.replace(/(.+?) held #1 for ([\d,.]+) days? straight\.$/, "$1 曾连续 $2 天稳居第一。")
			.replace(/。 /g, "。");
		const visual = card.visual;
		if (visual && Array.isArray(visual.points)) {
			for (const point of visual.points as Array<{ label?: string; sub?: string }>) {
				if (point.label === "today") point.label = "今天";
				else if (point.label) point.label = zhDates(point.label);
				if (point.sub === "hello") point.sub = "你好";
				else if (point.sub === "#1 streak starts") point.sub = "#1 连胜起点";
				else if (point.sub) point.sub = point.sub.replace(/^#1 for ([\d,.]+) days?$/, "连续 $1 天第一");
			}
		}
		return;
	}
	if (id === "read-library") {
		card.kicker = "omp 读了一整座图书馆";
		card.unit = "读过的工具输出";
		card.copy = card.copy?.replace(
			/^File contents, grep hits, command output: (.+)\. A human reading nonstop would need (.+)\.$/,
			(whole, worth: string, reading: string) => `文件内容、grep 命中、命令输出：折合 ${zhWorth(worth)}。换成一个人不眠不休地读，也要读上 ${zhDuration(reading)}。`,
		);
		if (card.foot) {
			card.foot = card.foot.replace(/^…and ([\d,.]+) shelves' worth$/, "……还有 $1 个书架的分量");
		}
		return;
	}
	if (id === "top-tools") {
		card.kicker = "你的常用工具";
		card.unit = card.unit?.replace(/^#1 tool · ([\d.]+)% of all calls$/, "最常用工具 · 占全部调用的 $1%");
		card.copy = card.copy?.replace(/^Your agent's greatest hits of (\d+)\.$/, "你的 Agent $1 年的高光工具榜。");
		return;
	}
	if (id === "type-once") {
		card.kicker = "你只需输入一次";
		card.unit = card.unit?.replace(/^tool calls? per prompt$/, "次工具调用 / 条提示词");
		card.copy = card.copy?.replace(
			/^You typed ([\d,.]+) prompts?\. omp answered with ([\d,.]+) tool calls?\.$/,
			"你敲下 $1 条提示词，omp 回以 $2 次工具调用。",
		);
		const visual = card.visual;
		if (visual && visual.caption === "one prompt") visual.caption = "一条提示词";
		return;
	}
	if (id === "army") {
		card.kicker = "你的大军";
		card.unit = "个 Subagent 已派出";
		card.copy = card.copy
			?.replace(/^Work you handed off, and omp handed off again\.(.*)$/, (_, rest: string) => {
				const biggest = rest.replace(
					/^ Biggest swarm: ([\d,.]+) agents? (?:in “(.+)”|in one session) \((.+)\)\.$/,
					(whole, n: string, title: string | undefined, when: string) => ` 最大规模的一次集群：${n} 个 Agent${title ? ` 在“${title}”中` : " 在同一会话中"}（${zhDates(when)}）。`,
				);
				return `你交出去的工作，omp 又交了出去。${biggest}`.replace(/。 /g, "。");
			});
		const visual = card.visual;
		if (visual && typeof visual.caption === "string") visual.caption = visual.caption.replace(/^([\d,.]+) at once$/, "同时 $1 个");
		return;
	}
	if (id === "marathon") {
		card.kicker = "你的马拉松";
		card.unit = "单次会话的工具调用";
		card.copy = card.copy?.replace(
			/^(.+?) started (.+) and ran for ([\d.]+) hours?\.$/,
			(_, title: string, started: string, hours: string) => `${title.replace(/^Your longest session$/, "你最长的会话")}始于 ${zhDates(started)}，一路跑了 ${hours} 小时。`,
		);
		const visual = card.visual;
		if (visual) {
			if (Array.isArray(visual.points)) {
				for (const point of visual.points as Array<{ label?: string }>) {
					if (!point.label) continue;
					if (point.label.startsWith("+")) point.label = point.label.replace(/^\+([\d.]+) h$/, "+$1 小时");
					else {
						const [weekday, date, clock] = point.label.split(" · ");
						point.label = `${zhDates(weekday ?? "")} ${zhDates(date ?? "")} · ${zhClock(clock ?? "")}`.trim();
					}
				}
			}
			if (typeof visual.caption === "string") {
				visual.caption = visual.caption.replace(/^(.+) tokens through one session$/, "单次会话消耗 $1 token").replace(/([\d,.]+) (billion|million)/g, (whole, n: string, unit: string) => zhBigNumber(`${n} ${unit}`));
			}
		}
		return;
	}
	if (id === "milestones") {
		card.kicker = "你的年度里程碑";
		card.unit = "条提示词，一步一脚印";
		card.copy = card.copy
			?.replace(/^It started (?:with “(.+)” )?on (.+) at (.+)\.$/, (_, first: string | undefined, date: string, clock: string) => {
				const when = `${zhDates(date)} ${zhClock(clock)}`;
				return first ? `故事始于 ${when} 的“${first}”。` : `故事始于 ${when}。`;
			})
			.replace(/^One prompt at a time\.$/, "一条一条来。");
		const visual = card.visual;
		if (visual && Array.isArray(visual.rows)) {
			for (const row of visual.rows as Array<{ lead?: string; text?: string }>) {
				if (row.lead) row.lead = zhDates(row.lead);
				if (row.text === "still going") row.text = "仍在继续";
			}
		}
		return;
	}
	if (id === "project") {
		card.kicker = "不离不弃的项目";
		card.hero = card.hero?.replace(/^([\d,.]+) days?$/, "$1 天");
		card.unit = card.unit?.replace(/^in (.+)$/, "于 $1");
		card.copy = card.copy
			?.replace(/^([\d.]+)% of the days you used omp, you were in (.+?)(\.|\. It got ([\d.]+)% of everything you typed\.)$/, (whole, pct: string, name: string, _, extraPct: string | undefined) => {
				const extra = extraPct !== undefined ? `你敲下的内容，有 ${extraPct}% 给了它。` : "";
				return `在你使用 omp 的日子里，有 ${pct}% 都待在 ${name}。${extra}`;
			});
		const visual = card.visual;
		if (visual && Array.isArray(visual.rows)) {
			for (const row of visual.rows as Array<{ text?: string }>) {
				if (row.text) row.text = row.text.replace(/^([\d,.]+)d$/, "$1 天");
			}
		}
		return;
	}
	if (id === "titles") {
		card.kicker = card.kicker?.replace(/^Your year in ([\d,.]+) sessions$/, "$1 次会话里的这一年");
		card.hero = card.hero?.replace(/^([\d,.]+) titles?$/, "$1 个标题");
		card.unit = "";
		card.copy = "每月一次会话：你聊得最多的那一次。";
		const visual = card.visual;
		if (visual && Array.isArray(visual.rows)) {
			for (const row of visual.rows as Array<{ lead?: string }>) {
				if (row.lead) row.lead = zhDates(row.lead);
			}
		}
		return;
	}
	if (id === "comeback") {
		card.kicker = "回归";
		card.hero = card.hero?.replace(/^([\d,.]+) days?$/, "$1 天");
		card.unit = card.unit?.replace(/^away from (.+)$/, "离开 $1");
		card.copy = card.copy?.replace(
			/^You left on (.+) and came back on (.+)\. Some things are worth returning to\.$/,
			(_, from: string, to: string) => `你在 ${zhDates(from)}离开，又在 ${zhDates(to)}回来。有些东西，值得回头。`,
		);
		const visual = card.visual;
		if (visual) {
			if (Array.isArray(visual.points)) {
				for (const point of visual.points as Array<{ label?: string }>) {
					if (point.label) point.label = zhDates(point.label);
				}
			}
			if (typeof visual.caption === "string") visual.caption = visual.caption.replace(/^([\d,.]+) days apart$/, "相隔 $1 天");
		}
		return;
	}
	if (id === "growth") {
		card.kicker = "增长曲线";
		card.unit = card.unit === "more omp, same you" ? "omp 用得更多，你还是你" : "omp 用得更多";
		card.copy = card.copy?.replace(
			/^You typed about as much in (.+) as in (.+) \(([\d.]+)×\)\. omp did ([\d.]+)× more with it: ([\d,.]+) requests? became ([\d,.]+)\.$/,
			(_, peak: string, first: string, typedGrowth: string, growth: string, fromReq: string, toReq: string) =>
				`${zhDates(peak)}和 ${zhDates(first)}，你输入的体量不相上下（${typedGrowth}×）。omp 用这些输入完成了 ${growth}× 的工作：请求数从 ${fromReq} 涨到 ${toReq}。`,
		);
		card.copy = card.copy?.replace(
			/^You typed ([\d.]+)× more in (.+) than in (.+)\. omp did ([\d.]+)× more with it: ([\d,.]+) requests? became ([\d,.]+)\.$/,
			(_, typedGrowth: string, peak: string, first: string, growth: string, fromReq: string, toReq: string) =>
				`${zhDates(peak)}你输入的体量是 ${zhDates(first)}的 ${typedGrowth} 倍。omp 用这些输入完成了 ${growth}× 的工作：请求数从 ${fromReq} 涨到 ${toReq}。`,
		);
		setLegend(card, ["omp 请求", "你的提示词"]);
		return;
	}
	if (id === "outro") {
		card.kicker = card.kicker?.replace(/^omp Wrapped (\d+)$/, "omp 年度回顾 $1");
		card.unit = "到此收官";
		card.copy = card.copy?.replace(/^Thanks for building with omp\. See you in (\d+)\.$/, "感谢你与 omp 一起构建。$1 年见。");
		const visual = card.visual;
		if (visual && Array.isArray(visual.rows)) {
			for (const row of visual.rows as Array<{ label?: string; value?: string }>) {
				if (row.label === "Hours") row.label = "小时";
				else if (row.label === "Prompts") row.label = "提示词";
				else if (row.label === "Top model") row.label = "最常用模型";
				else if (row.label === "Top project") row.label = "最常用项目";
				else if (row.label === "Longest streak") row.label = "最长连续纪录";
				if (row.label === "最长连续纪录" && typeof row.value === "string") row.value = zhUnits(row.value, UNIT_WORDS);
			}
		}
	}
}

function setLegend(card: WrappedCardLike, legend: string[]): void {
	const visual = card.visual;
	if (visual && "legend" in visual) visual.legend = legend;
}

function zhApology(apology: string): string {
	return apology.replace(/^ You also apologized to it ([\d,.]+) times?\.$/, "你还向它道了 $1 次歉。");
}

function zhWorstDay(worst: string): string {
	return worst.replace(/^ Worst day: (.+), (.+), with ([\d,.]+) interruptions?\.$/, (_, weekday: string, date: string, count: string) => `最频繁的一天：${zhDates(weekday)}，${zhDates(date)}，共 ${count} 次打断。`);
}

function zhWorth(worth: string): string {
	return worth
		.replace(/^([\d,.]+) copies? of War and Peace$/, "$1 本《战争与和平》")
		.replace(/^([\d,.]+) pages?$/, "$1 页")
		.replace(/^([\d,.]+) tweets?' worth$/, "相当于 $1 条推文");
}

function zhDuration(reading: string): string {
	return reading
		.replace(/^([\d.]+) years?$/, "$1 年")
		.replace(/^([\d,.]+) days?$/, "$1 天")
		.replace(/^([\d,.]+) hours?$/, "$1 小时");
}

function zhLabName(lab: string): string {
	return lab === "Open weights & others" ? "开放权重及其他" : lab;
}

/** 把 deck.cards 的展示字段就地翻成中文；幂等。 */
export function translateWrappedCards(cards: WrappedCardLike[]): void {
	for (const card of cards) translateCard(card);
}

/** 给 deck 加上 `say` 包装：提示句也翻成中文；幂等。 */
export function patchWrappedDeck(deck: Record<string, unknown>): void {
	if (!Array.isArray(deck.cards)) return;
	translateWrappedCards(deck.cards as WrappedCardLike[]);
	const currentSay = deck.say;
	if (typeof currentSay !== "function" || (currentSay as { __ompZh?: boolean }).__ompZh) return;
	const original = currentSay as (text: string, hold?: boolean) => void;
	const wrapped = function (this: unknown, text: string, hold?: boolean): void {
		const zh = typeof text === "string" ? translateNotice(text) : text;
		return original.call(this, zh, hold);
	};
	(deck as { say: unknown }).say = Object.assign(wrapped, { __ompZh: true });
}

/** `deck.say` 弹出的提示句。 */
export function translateNotice(text: string): string {
	return text
		.replace(/^This card shows your own words, so it stays out of the GIF$/, "这张卡片是你的原话，不会收进 GIF")
		.replace(/^No cards starred: g saves the card shown$/, "还没有收藏卡片：g 保存当前这张")
		.replace(/^This card shows your own words: star others with s, then save them with g$/, "这张卡片是你的原话：用 s 收藏其他卡片，再用 g 保存")
		.replace(/^★ (\d+) starred · g saves (it|them) as a GIF$/, (_, n: string, it: string) => `★ 已收藏 ${n} 张 · g 将它${it === "them" ? "们" : ""}保存为 GIF`)
		.replace(/^Saving (\d+) cards? as a GIF…$/, "正在将 $1 张卡片保存为 GIF…")
		.replace(/^Saved (.+) · prompts and project names hidden$/, "已保存 $1 · 提示词和项目名已隐藏")
		.replace(/^Could not save the GIF: (.*)$/, "无法保存 GIF：$1");
}

function findDeck(node: unknown): Record<string, unknown> | undefined {
	if (!node || typeof node !== "object") return undefined;
	const record = node as { props?: () => Record<string, unknown>; children?: () => unknown[] };
	let props: Record<string, unknown> | undefined;
	try {
		props = typeof record.props === "function" ? record.props() : undefined;
	} catch {
		props = undefined;
	}
	const term = props?.term;
	const deck = term && typeof term === "object" && "deck" in term ? term.deck : undefined;
	if (deck && typeof deck === "object") return deck as Record<string, unknown>;
	let children: unknown[] = [];
	try {
		const value = typeof record.children === "function" ? record.children() : undefined;
		if (Array.isArray(value)) children = value;
	} catch {
		children = [];
	}
	for (const child of children) {
		const found = findDeck(child);
		if (found) return found;
	}
	return undefined;
}

/** 在 overlay 视图工厂返回后找到 deck，并翻译卡片与提示句。 */
export function patchWrappedView<T>(node: T): T {
	if (!wrappedActive()) return node;
	const deck = findDeck(node);
	if (deck) patchWrappedDeck(deck);
	return node;
}

const HINT_WORDS: Array<[RegExp, string]> = [
	[/\bsave (\d+) as gif\b/g, "保存 $1 张为 GIF"],
	[/\bsave gif\b/g, "保存 GIF"],
	[/\bunstar\b/g, "取消收藏"],
	[/\bunmute\b/g, "取消静音"],
	[/\bpaused\b/g, "已暂停"],
	[/\bmuted\b/g, "已静音"],
	[/\bback\b/g, "上一步"],
	[/\bnext\b/g, "下一步"],
	[/\bpause\b/g, "暂停"],
	[/\bplay\b/g, "继续"],
	[/\bmute\b/g, "静音"],
	[/\bstar\b/g, "收藏"],
	[/\bclose\b/g, "关闭"],
	[/\bstep\b/g, "翻页"],
];

const ESCAPE_SPLIT = /(\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_]))/g;

/** 翻译底部提示行的一处可见片段（保留 ANSI 序列在外层）。 */
export function translateHintSegment(seg: string): string {
	let out = seg;
	for (const [re, zh] of HINT_WORDS) out = out.replace(re, zh);
	return out;
}

/** 翻译一行底部快捷键提示，保留 ANSI 序列原样。 */
export function translateHintLine(line: string): string {
	return line.split(ESCAPE_SPLIT).map((part, i) => (i % 2 === 1 ? part : translateHintSegment(part))).join("");
}
