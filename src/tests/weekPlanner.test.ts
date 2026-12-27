import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { WeeklyPlan } from "../types/diet.js";

process.env.DIET_AGENT_DB_PATH = ":memory:";
const store = await import("../store/index.js");
const { addWeekShopping, generateWeekPlan } = await import("../services/weekPlanner.js");
const { stockAfterCooking } = await import("../recipes/stockEstimate.js");
const { ingredientMatched } = await import("../recipes/recipeMatcher.js");
const { mainIngredientsOf } = await import("../recipes/mainIngredients.js");
const { addDays, dayOfWeek, mondayOf } = await import("../utils/date.js");
const { createWebServer } = await import("../web/server.js");

const userId = "周菜单用户";
const WEEK = "2030-04-08";
const setNow = (value: string) => vi.useFakeTimers({ now: new Date(value), toFake: ["Date"] });
const stock = (items: Array<{ name: string; amount?: string }>) =>
  store.upsertIngredientInventory(userId, { availableIngredients: items.map((item) => ({ ...item, status: "available" as const })) });
const recipe = (id: string) => store.getRecipeBookForUser(userId).find((item) => item.id === id)!;
function generate(options: Partial<Parameters<typeof generateWeekPlan>[1]> = {}): WeeklyPlan {
  const result = generateWeekPlan(userId, { weekStartDate: WEEK, expectedUpdatedAt: store.getWeeklyPlan(userId, WEEK)?.updatedAt ?? null, ...options });
  if (result.status !== "saved") throw new Error(result.status);
  return result.plan;
}

beforeEach(() => { store.closeDatabase(); setNow("2030-04-08T09:00:00"); });
afterEach(() => { vi.useRealTimers(); store.closeDatabase(); });

describe("一键周菜单", () => {
  it("没有库存和模型 Key 也能排满七天：都是晚饭，主菜配菜不重复", () => {
    const plan = generate();
    expect(plan.days.map((day) => day.date)).toEqual(Array.from({ length: 7 }, (_, index) => addDays(WEEK, index)));
    const ids = plan.days.flatMap((day) => [day.mainRecipe.id, ...(day.sideRecipe ? [day.sideRecipe.id] : [])]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(recipe(id).mealTypes).toContain("dinner");
  });

  it("前几天用完的主料，后几天要列进采购，不会显示够做一周", () => {
    stock([{ name: "鸡蛋", amount: "4个" }, { name: "番茄", amount: "1个" }]);
    const plan = generate();
    const eggDays = plan.days.filter((day) => day.ingredientReadiness?.some((item) => item.status === "owned" && /鸡蛋/.test(item.ingredient)));
    expect(eggDays.length).toBeGreaterThan(0);
    expect(eggDays.length).toBeLessThanOrEqual(2);
    expect(stockAfterCooking([{ name: "鸡蛋", amount: "4个" }], ["鸡蛋", "盐"])).toEqual([{ name: "鸡蛋", amount: "2个" }]);
    expect(stockAfterCooking([{ name: "鸡蛋" }], ["鸡蛋"])).toEqual([{ name: "鸡蛋" }]);
  });

  it("全家人的过敏都拦下，重新生成也一样", () => {
    store.upsertUserProfile(userId, { allergies: ["海鲜"] });
    store.upsertHouseholdMember(userId, undefined, { name: "小明", allergies: ["鸡蛋"], avoidFoods: [], preferences: [] });
    stock([{ name: "虾" }, { name: "鸡蛋" }, { name: "土豆" }]);
    for (let round = 0; round < 4; round += 1) {
      for (const day of generate().days) {
        expect(day.executionBlockedReason).toBeUndefined();
        const text = [day.mainRecipe.id, ...(day.sideRecipe ? [day.sideRecipe.id] : [])].flatMap((id) => [...recipe(id).ingredients, ...recipe(id).steps]).join();
        expect(text.replace(/鸡蛋大小/g, "")).not.toMatch(/虾|鱼|蟹|贝|蛤|蚝|鱿|鸡蛋|蛋液/);
      }
    }
  });

  it("能做的菜不够时轮着重复，不连着两天同一道", () => {
    store.upsertUserProfile(userId, { allergies: ["海鲜", "鸡蛋", "小麦"] });
    const names = generate().days.map((day) => day.mainRecipe.name);
    expect(names).toHaveLength(7);
    for (let index = 1; index < names.length; index += 1) expect(names[index]).not.toBe(names[index - 1]);
  });

  it("不做的日子空着，会累的日子整顿不超过 15 分钟", () => {
    const tiredDates = [addDays(WEEK, 1), addDays(WEEK, 3)];
    stock([{ name: "土豆" }, { name: "青菜" }, { name: "番茄" }, { name: "鸡蛋" }]);
    const plan = generate({ skipDates: [addDays(WEEK, 2)], tiredDates });
    expect(plan.days.map((day) => day.date)).not.toContain(addDays(WEEK, 2));
    expect(plan.days).toHaveLength(6);
    for (const day of plan.days.filter((item) => tiredDates.includes(item.date))) {
      expect(day.mainRecipe.activeMinutes + (day.sideRecipe?.activeMinutes ?? 0)).toBeLessThanOrEqual(15);
    }
  });

  it("重新生成：已完成和已过去的原样保留，其余换一批", () => {
    const first = generate();
    store.setWeeklyPlanDayCompleted(userId, WEEK, WEEK, first.days[0]!.mainRecipe.id, first.updatedAt, true);
    setNow("2030-04-10T09:00:00");
    const second = generate();
    expect(second.days).toHaveLength(7);
    expect(second.days[0]).toMatchObject({ completed: true, mainRecipe: { id: first.days[0]!.mainRecipe.id } });
    expect(second.days[1]).toMatchObject({ completed: false, mainRecipe: { id: first.days[1]!.mainRecipe.id } });
    const before = first.days.slice(2).map((day) => day.mainRecipe.id);
    for (const day of second.days.slice(2)) expect(before).not.toContain(day.mainRecipe.id);
  });

  it("保留的日子因新增过敏被拦下时，菜名不会被覆盖丢失", () => {
    const first = generate();
    const name = first.days[0]!.mainRecipe.name;
    store.setWeeklyPlanDayCompleted(userId, WEEK, WEEK, first.days[0]!.mainRecipe.id, first.updatedAt, true);
    setNow("2030-04-09T09:00:00");
    store.upsertKitchenProfile(userId, { maxActiveMinutes: 1, maxTotalMinutes: 1 });
    expect(store.getWeeklyPlan(userId, WEEK)?.days[0]?.mainRecipe.name).toBe("需重新安排");
    store.upsertKitchenProfile(userId, { hasOven: false, maxActiveMinutes: 5, maxTotalMinutes: 40 });
    generate();
    store.upsertKitchenProfile(userId, { hasOven: true, maxActiveMinutes: 60, maxTotalMinutes: 120 });
    expect(store.getWeeklyPlan(userId, WEEK)?.days[0]).toMatchObject({ mainRecipe: { name }, completed: true });
  });

  it("页面看到的是旧版本时不覆盖", () => {
    const plan = generate();
    expect(generateWeekPlan(userId, { weekStartDate: WEEK, expectedUpdatedAt: null }).status).toBe("conflict");
    expect(store.getWeeklyPlan(userId, WEEK)?.updatedAt).toBe(plan.updatedAt);
  });

  it("什么都做不了时说明原因，不动原计划；整周跳过则没有可排的", () => {
    const plan = generate();
    store.upsertKitchenProfile(userId, { burners: 0, hasOven: false, hasMicrowave: false, hasRiceCooker: false, cookware: [], maxActiveMinutes: 1, maxTotalMinutes: 1 });
    expect(generateWeekPlan(userId, { weekStartDate: WEEK, expectedUpdatedAt: plan.updatedAt })).toMatchObject({ status: "no_match" });
    expect(store.getWeeklyPlan(userId, WEEK)?.updatedAt).toBe(plan.updatedAt);
    expect(generateWeekPlan(userId, { weekStartDate: WEEK, expectedUpdatedAt: plan.updatedAt, skipDates: plan.days.map((day) => day.date) }).status).toBe("nothing_to_plan");
  });

  it("说过不想再做的、上周刚排过的不再排", () => {
    const names = generate().days.map((day) => day.mainRecipe);
    store.addCookingFeedback({ userId, recipeId: names[0]!.id, recipeName: names[0]!.name, wouldCookAgain: false });
    const next = generate({ weekStartDate: addDays(WEEK, 7), expectedUpdatedAt: null }).days.map((day) => day.mainRecipe.id);
    expect(next).not.toContain(names[0]!.id);
    expect(next.filter((id) => names.some((item) => item.id === id)).length).toBeLessThanOrEqual(1);
  });

  it("采购只列主料，一次加进清单后不再提示要买", () => {
    const plan = generate();
    const names = plan.shopping!.toBuy.map((item) => item.name);
    expect(names.length).toBeGreaterThan(3);
    expect(mainIngredientsOf(names)).toEqual(names);
    expect(plan.shopping!.checkPantry.join()).not.toMatch(/可选/);
    expect(addWeekShopping(userId, WEEK, plan.updatedAt, ["不在计划里的东西"]).status).toBe("invalid_items");
    const result = addWeekShopping(userId, WEEK, plan.updatedAt, names);
    if (result.status !== "updated") throw new Error(result.status);
    expect(result.plan?.shopping?.toBuy).toEqual([]);
    expect(result.inventory.shoppingList).toHaveLength(names.length);
  });

  it("全库每一样主料的短名，加进清单后都认得出来", async () => {
    const { shortName } = await import("../recipes/recipeText.js");
    const lost = store.getRecipeBook().flatMap((item) => mainIngredientsOf(item.ingredients)).filter((name) => !ingredientMatched(name, [shortName(name)]));
    expect(lost).toEqual([]);
  });

  it("周一和星期几按日历算", () => {
    expect(mondayOf("2026-12-27")).toBe("2026-12-21");
    expect(dayOfWeek("2026-12-27")).toBe(7);
    expect(addDays("2026-12-28", 7)).toBe("2027-01-04");
  });
});

describe("周菜单接口", () => {
  let server: Server | undefined;
  let base = "";
  const post = async (path: string, payload: Record<string, unknown>) => {
    const response = await fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(payload),
      headers: { "Content-Type": "application/json", "X-Diet-User-Id": encodeURIComponent(userId) } });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  beforeEach(async () => {
    server = createWebServer({ userId, port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => { await new Promise((resolve) => server?.close(resolve)); });

  it("下周也能排，重复提交只生效一次，首页数据里能读到", async () => {
    const payload = { weekStartDate: addDays(WEEK, 7), updatedAt: null, skipDates: [], tiredDates: [], operationId: "week-op-0001" };
    const first = await post("/api/weekly-plan/generate", payload);
    expect(first.status).toBe(200);
    expect((await post("/api/weekly-plan/generate", payload)).body.plan.updatedAt).toBe(first.body.plan.updatedAt);
    const dashboard = await (await fetch(`${base}/api/dashboard`)).json() as Record<string, any>;
    expect(dashboard.nextWeekPlan.days).toHaveLength(7);
    expect(dashboard.weeklyPlan).toBeUndefined();
    const items = dashboard.nextWeekPlan.shopping.toBuy.map((item: { name: string }) => item.name);
    const added = await post("/api/shopping-list/add-from-week", { weekStartDate: payload.weekStartDate, updatedAt: dashboard.nextWeekPlan.updatedAt, items, operationId: "week-op-0002" });
    expect(added).toMatchObject({ status: 200, body: { plan: { shopping: { toBuy: [] } } } });
    expect((await post("/api/weekly-plan/generate", { ...payload, operationId: "week-op-0003" })).status).toBe(409);
  });

  it("拒绝其他周、周外日期和无效版本", async () => {
    const valid = { weekStartDate: WEEK, updatedAt: null, operationId: "week-op-0010" };
    for (const patch of [{ weekStartDate: addDays(WEEK, 14) }, { weekStartDate: addDays(WEEK, 1) }, { skipDates: [addDays(WEEK, 7)] }, { tiredDates: "x" }, { updatedAt: 3 }]) {
      expect((await post("/api/weekly-plan/generate", { ...valid, ...patch })).status).toBe(400);
    }
    expect(store.getWeeklyPlan(userId, WEEK)).toBeUndefined();
  });
});
