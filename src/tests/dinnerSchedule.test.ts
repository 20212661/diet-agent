import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { advancePrepOf, buildSchedule, clockLabel, isClockTime, parseEatAt } from "../services/dinnerSchedule.js";
import { recipeBook } from "../recipes/recipeBook.js";

process.env.DIET_AGENT_DB_PATH = ":memory:";
const store = await import("../store/index.js");
const { recommendTonight } = await import("../services/tonightService.js");

const userId = "倒推用户";
const at = (time: string) => new Date(`2030-04-08T${time}:00`);
const label = (iso?: string) => (iso ? clockLabel(new Date(iso)) : undefined);
const recipe = (name: string) => recipeBook.find((item) => item.name === name)!;
beforeEach(() => store.closeDatabase());
afterEach(() => store.closeDatabase());

describe("从开饭时间倒推", () => {
  it("依次算出下单、提前准备、开火时间", () => {
    const { schedule, feasible } = buildSchedule({ totalMinutes: 40, advanceMinutes: 120, shoppingMinutes: 45 }, at("15:00"), at("19:30"));
    expect([schedule.orderBy, schedule.prepAt, schedule.cookAt, schedule.eatAt].map(label)).toEqual(["16:05", "16:50", "18:50", "19:30"]);
    expect(feasible).toBe(true);
  });
  it("刚好来得及算来得及，差一分钟就不行；不缺菜就没有下单时间", () => {
    const input = { totalMinutes: 30, advanceMinutes: 0, shoppingMinutes: 0 };
    expect(buildSchedule(input, new Date("2030-04-08T19:00:40"), at("19:30")).feasible).toBe(true);
    expect(buildSchedule(input, at("19:01"), at("19:30")).feasible).toBe(false);
    expect(buildSchedule(input, at("19:00"), at("19:30")).schedule.orderBy).toBeUndefined();
  });
  it("没说几点开饭时从现在顺推", () => {
    expect(label(buildSchedule({ totalMinutes: 15, advanceMinutes: 0, shoppingMinutes: 45 }, at("18:00")).schedule.eatAt)).toBe("19:00");
  });
  it("已过的时间无效，深夜填凌晨算第二天", () => {
    expect(parseEatAt("19:00", at("19:30"))).toBeUndefined();
    expect(parseEatAt("00:30", at("23:00"))?.getDate()).toBe(9);
    expect(["19:30", "00:00"].every(isClockTime)).toBe(true);
    expect(["24:00", "9:30", "19:60", "abc"].some(isClockTime)).toBe(false);
  });
});

describe("标称时长没包含的提前准备", () => {
  it.each([["蜜汁叉烧", 120], ["花蛤豆腐汤", 60], ["凉拌木耳", 30], ["包菜炒鸡蛋粉丝", 20], ["鱼香肉丝", 30]])("%s 另需 %i 分钟", (name, minutes) => {
    expect(advancePrepOf(recipe(name))?.minutes).toBe(minutes);
  });
  it.each(["番茄炒蛋", "皮蛋豆腐", "烤鸡翅", "甜辣烤全翅", "辣椒炒肉"])("%s 没有额外等待，或已计入总时长", (name) => {
    expect(advancePrepOf(recipe(name))).toBeUndefined();
  });
});

describe("推荐只给赶得上的菜", () => {
  it("20 分钟后开饭：不出现要买菜或做不完的菜", () => {
    const { dishes } = recommendTonight(userId, { have: ["鸡蛋", "番茄", "豆腐"], eatAt: "19:20" }, at("19:00"));
    expect(dishes.length).toBeGreaterThan(0);
    for (const dish of dishes) {
      expect(dish.missing).toEqual([]);
      expect(new Date(dish.schedule.cookAt).getTime()).toBeGreaterThanOrEqual(at("19:00").getTime());
      expect(label(dish.schedule.eatAt)).toBe("19:20");
    }
  });
  it("时间充裕时缺主料的菜带最晚下单时间，且不早于现在", () => {
    const { dishes } = recommendTonight(userId, { have: ["鸡蛋"], eatAt: "19:30", shoppingMinutes: 60 }, at("16:00"));
    const buying = dishes.filter((dish) => dish.missing.length > 0);
    expect(buying.length).toBeGreaterThan(0);
    for (const { schedule } of buying) {
      expect(Date.parse(schedule.cookAt) - Date.parse(schedule.orderBy!)).toBeGreaterThanOrEqual(60 * 60_000);
      expect(Date.parse(schedule.orderBy!)).toBeGreaterThanOrEqual(at("16:00").getTime());
    }
  });
  it("今晚不买菜：只给主料齐全的菜，凑不齐就说明", () => {
    for (const dish of recommendTonight(userId, { have: ["鸡蛋", "番茄"], shoppingMinutes: null }, at("18:00")).dishes) expect(dish.missing).toEqual([]);
    expect(recommendTonight(userId, { shoppingMinutes: null }, at("18:00")).emptyReason).toContain("凑不齐");
  });
  it("来不及时说最早几点能吃；时间已过时要求换时间", () => {
    const late = recommendTonight(userId, { have: ["鸡蛋", "番茄"], eatAt: "19:05" }, at("19:00"));
    expect(late.dishes).toEqual([]);
    expect(late.emptyReason).toMatch(/19:05 开饭来不及了.*最早 19:\d\d 能吃/);
    expect(recommendTonight(userId, { eatAt: "18:00" }, at("19:00")).emptyReason).toContain("已经过了");
  });
  it("没说开饭时间时，首选是现在就能做的菜", () => {
    for (const have of [["鸡蛋", "豆腐"], ["鸡蛋", "番茄"], ["鸡腿", "土豆"], ["牛肉", "青椒"]]) {
      expect(recommendTonight(userId, { have }, at("18:00")).dishes[0]!.missing).toEqual([]);
    }
  });
  it("没说开饭时间时，不推荐加上泡发腌制就超出总时长上限的菜", () => {
    const seen: string[] = [];
    for (let round = 0; round < 60; round += 1) {
      const { dishes } = recommendTonight(userId, { excludeRecipeIds: seen }, at("18:00"));
      if (!dishes.length) break;
      seen.push(...dishes.map((dish) => dish.id));
      for (const dish of dishes) expect(dish.totalMinutes + (dish.advancePrep?.minutes ?? 0)).toBeLessThanOrEqual(35);
    }
    expect(seen.length).toBeGreaterThan(20);
  });
});

describe("到点提醒", () => {
  const dish = { name: "番茄豆腐一锅炖", missing: [{ name: "豆腐" }], schedule: { orderBy: at("18:00").toISOString(), cookAt: at("18:45").toISOString(), eatAt: at("19:00").toISOString() } };
  function setup(saved = new Map<string, string>()) {
    const state = { now: at("17:50").getTime(), tick: () => {} };
    const area = { innerHTML: "" };
    const toast = vi.fn();
    const code = ["viewFormatters", "dinnerReminder"].map((name) => readFileSync(new URL(`../../public/${name}.js`, import.meta.url), "utf8")
      .replace(/^import .*;\r?\n/gm, "").replace(/export (function|const)/g, "$1")).join("\n");
    const create = runInNewContext(`${code}\ncreateDinnerReminder`, {
      localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value), removeItem: (key: string) => saved.delete(key) },
      setTimeout: (callback: () => void) => { state.tick = callback; return 1; }, clearTimeout: () => {},
    });
    const reminder = create({ root: { querySelector: () => area, addEventListener: () => {} }, toast, now: () => state.now });
    reminder.bind(userId);
    return { state, area, toast, reminder, saved };
  }

  it("到点各提醒一次，刷新网页后不重复提醒", async () => {
    const first = setup();
    await first.reminder.set(dish);
    expect(first.toast).not.toHaveBeenCalled();
    expect(first.area.innerHTML).toContain("还有 10 分钟");
    first.state.now = at("18:00").getTime();
    first.state.tick();
    first.state.tick();
    expect(first.toast.mock.calls).toEqual([["该下单买菜了：豆腐"]]);
    const reloaded = setup(first.saved);
    reloaded.state.now = at("18:46").getTime();
    reloaded.state.tick();
    expect(reloaded.toast.mock.calls).toEqual([["该开火做番茄豆腐一锅炖了"]]);
  });
  it("错过很久不补弹；晚饭过后自动清掉", async () => {
    const { reminder, state, toast, area, saved } = setup();
    await reminder.set(dish);
    state.now = at("18:30").getTime();
    state.tick();
    expect(toast).not.toHaveBeenCalled();
    state.now = at("21:01").getTime();
    state.tick();
    expect(area.innerHTML).toBe("");
    expect(saved.size).toBe(0);
  });
});
