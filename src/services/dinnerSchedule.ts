/**
 * 从开饭时间倒推：几点下单、几点提前准备、几点开火。纯函数，不依赖任何配送平台。
 */
import type { RecipeRecord } from "../types/diet.js";

const MINUTE = 60_000;
/** 步骤只写"泡发"、没写多久的干货，按这个时长预留。 */
const DEFAULT_SOAK_MINUTES = 30;
/** 几分钟的腌制可以和切菜同时进行，不单独提醒。 */
const MIN_ADVANCE_MINUTES = 10;

const WAIT_STEP = /(?:腌|泡|浸|吐沙|静置|醒面|发酵|冷藏|解冻)[^。；;]{0,12}?(\d+(?:\.\d+)?|半|一|两|二|三|四)(?:\s*[-~～至到]\s*\d+(?:\.\d+)?)?\s*个?(小时|分钟)(?!\s*(?:更|（可选))/g;
const UNTIMED_SOAK = /(?:木耳|香菇)[^。；;，,]{0,6}泡发|泡发[^。；;，,]{0,6}(?:木耳|香菇)/;
const CHINESE_NUMBERS: Record<string, number> = { 半: 0.5, 一: 1, 两: 2, 二: 2, 三: 3, 四: 4 };

export interface AdvancePrep {
  minutes: number;
  /** 菜谱里对应的那一步原文。 */
  step: string;
}

/**
 * 菜谱标称总时长没有包含的提前准备。
 * 例如蜜汁叉烧标 40 分钟，步骤却要腌 2 小时；照标称时间倒推会误了开饭。
 */
export function advancePrepOf(recipe: Pick<RecipeRecord, "steps" | "activeMinutes" | "totalMinutes">): AdvancePrep | undefined {
  let longest: AdvancePrep | undefined;
  for (const step of recipe.steps) {
    const waits = [...step.matchAll(WAIT_STEP)].map((match) =>
      (CHINESE_NUMBERS[match[1]!] ?? Number(match[1])) * (match[2] === "小时" ? 60 : 1));
    if (waits.length === 0 && UNTIMED_SOAK.test(step)) waits.push(DEFAULT_SOAK_MINUTES);
    const minutes = Math.max(0, ...waits);
    if (minutes > (longest?.minutes ?? 0)) longest = { minutes, step };
  }
  if (!longest) return undefined;
  // 等待比总时长还长，说明完全没算进去；否则只补"等待 + 动手"超出的部分
  const uncounted = longest.minutes > recipe.totalMinutes
    ? longest.minutes
    : longest.minutes + recipe.activeMinutes - recipe.totalMinutes;
  return uncounted >= MIN_ADVANCE_MINUTES ? { minutes: Math.ceil(uncounted), step: longest.step } : undefined;
}

export interface DinnerSchedule {
  /** 以下均为 ISO 时间。 */
  orderBy?: string;
  prepAt?: string;
  cookAt: string;
  eatAt: string;
}

export interface ScheduleInput {
  totalMinutes: number;
  advanceMinutes: number;
  /** 缺主料时，从下单到拿到手的分钟数；不缺则为 0。 */
  shoppingMinutes: number;
}

/** 指定开饭时间就倒推；没指定就从现在顺推最早几点能吃。 */
export function buildSchedule(input: ScheduleInput, now: Date, eatAt?: Date): { schedule: DinnerSchedule; feasible: boolean } {
  const { totalMinutes, advanceMinutes, shoppingMinutes } = input;
  const start = floorToMinute(now);
  const needed = (totalMinutes + advanceMinutes + shoppingMinutes) * MINUTE;
  const eat = eatAt ? eatAt.getTime() : start + needed;
  const cook = eat - totalMinutes * MINUTE;
  const prep = cook - advanceMinutes * MINUTE;
  const order = prep - shoppingMinutes * MINUTE;
  const iso = (time: number) => new Date(time).toISOString();
  return {
    schedule: {
      ...(shoppingMinutes > 0 ? { orderBy: iso(order) } : {}),
      ...(advanceMinutes > 0 ? { prepAt: iso(prep) } : {}),
      cookAt: iso(cook),
      eatAt: iso(eat),
    },
    feasible: order >= start,
  };
}

function floorToMinute(date: Date): number {
  return Math.floor(date.getTime() / MINUTE) * MINUTE;
}

/** "19:30" → 今晚的 19:30；深夜填凌晨时间（23 点填 00:30）算第二天。已经过了返回 undefined。 */
export function parseEatAt(value: string, now: Date): Date | undefined {
  const [hours, minutes] = value.split(":").map(Number);
  const eat = new Date(now);
  eat.setHours(hours!, minutes!, 0, 0);
  if (eat.getTime() < floorToMinute(now) && now.getHours() >= 18 && hours! < 4) eat.setDate(eat.getDate() + 1);
  return eat.getTime() >= floorToMinute(now) ? eat : undefined;
}

export function isClockTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function clockLabel(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
