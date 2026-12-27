import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import type { CookingFeedback, RecipeRecord } from "../types/diet.js";
import { latestReviews, learnFromFeedback } from "../recipes/learnedPreference.js";
import { matchRecipes } from "../recipes/recipeMatcher.js";
import { recipeBook as seedBook } from "../recipes/recipeBook.js";

const recipeBook: RecipeRecord[] = seedBook.map((recipe) => ({ ...recipe, updatedAt: "2030-01-01T00:00:00.000Z" }));

process.env.DIET_AGENT_DB_PATH = ":memory:";
const store = await import("../store/index.js");
const { todayDate } = await import("../store/shared.js");
const { getTasteSummary } = await import("../services/dishFeedback.js");
const { recommendTonight } = await import("../services/tonightService.js");
const { createWebServer } = await import("../web/server.js");

const userId = "评价用户";
let sequence = 0;
const review = (recipe: { id: string; name: string }, patch: Partial<CookingFeedback>): CookingFeedback =>
  ({ id: `fb-${sequence += 1}`, userId, recipeId: recipe.id, recipeName: recipe.name, createdAt: new Date().toISOString(), ...patch });
const dish = (name: string, patch: Partial<RecipeRecord> = {}): RecipeRecord =>
  ({ ...recipeBook[0]!, id: name, name, ingredients: ["豆腐"], tasteTags: [], preferenceTags: [], activeMinutes: 10, ...patch });
const book = (name: string) => recipeBook.find((recipe) => recipe.name === name)!;

beforeEach(() => store.closeDatabase());
afterEach(() => store.closeDatabase());

describe("从评价归纳规律", () => {
  const slowA = dish("慢菜甲", { activeMinutes: 20 });
  const slowB = dish("慢菜乙", { activeMinutes: 25 });
  const slowC = dish("慢菜丙", { activeMinutes: 30 });
  const fast = dish("快菜", { activeMinutes: 8 });
  const all = [slowA, slowB, slowC, fast];

  it("一道菜说太累不推广；两道不同的菜才推广到同样费事的菜，快菜不受影响", () => {
    expect(learnFromFeedback([review(slowA, { tooTiring: true }), review(slowA, { tooTiring: true })], all).facts).toEqual([]);
    const learned = learnFromFeedback([review(slowA, { tooTiring: true }), review(slowB, { tooTiring: true })], all);
    expect(learned.facts).toEqual(["有 2 道菜你说太累，要动手 20 分钟以上的菜往后排"]);
    expect(learned.adjust(slowC).delta).toBeLessThan(0);
    expect(learned.adjust(fast).delta).toBe(0);
  });
  it("同样费事但还想做的菜是反证", () => {
    expect(learnFromFeedback([
      review(slowA, { tooTiring: true }), review(slowB, { tooTiring: true }), review(slowC, { wouldCookAgain: true }),
    ], all).facts).toEqual([]);
  });
  it("喜欢和不喜欢按主料推广；嫌累而不想做，不算不爱吃这个食材", () => {
    const beef = ["甲", "乙", "丙"].map((name) => dish(`牛肉${name}`, { ingredients: ["牛肉", "生抽"] }));
    const liked = learnFromFeedback(beef.slice(0, 2).map((item) => review(item, { wouldCookAgain: true })), beef);
    expect(liked.adjust(beef[2]!)).toMatchObject({ delta: 6, pros: ["你喜欢用牛肉的菜"] });
    expect(liked.facts.join()).not.toContain("生抽");
    const disliked = learnFromFeedback(beef.slice(0, 2).map((item) => review(item, { wouldCookAgain: false })), beef);
    expect(disliked.adjust(beef[2]!)).toMatchObject({ delta: -6, pros: [] });
    const tired = learnFromFeedback(beef.slice(0, 2).map((item) => review(item, { wouldCookAgain: false, tooTiring: true })), beef);
    expect(tired.facts.join()).not.toContain("不太喜欢");
  });
  it("改主意以最近一次为准；三个月前的不再影响；调整幅度有上限", () => {
    const old = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    expect(latestReviews([review(fast, { wouldCookAgain: false, createdAt: old(5) }), review(fast, { wouldCookAgain: true, createdAt: old(1) })], all)[0]!.item.wouldCookAgain).toBe(true);
    expect(learnFromFeedback([review(slowA, { tooTiring: true, createdAt: old(100) }), review(slowB, { tooTiring: true, createdAt: old(100) })], all).facts).toEqual([]);
    const many = Array.from({ length: 12 }, (_, index) => dish(`牛肉${index}号`, { ingredients: ["牛肉", "土豆", "洋葱"], tasteTags: ["酱香"] }));
    expect(learnFromFeedback(many.map((item) => review(item, { wouldCookAgain: true })), many).adjust(many[0]!).delta).toBe(12);
  });
  it("简称对上多道菜时不拿来归纳", () => {
    const two = [dish("番茄牛腩"), dish("番茄牛腩煲")];
    expect(latestReviews([review(two[0]!, { recipeId: undefined, recipeName: "番茄" })], two)).toEqual([]);
  });
  it("同一道菜反复反馈不累加", () => {
    const run = (feedback: CookingFeedback[]) => matchRecipes({
      recipes: recipeBook, availableIngredients: [], shoppingList: [], kitchenProfile: store.getKitchenProfile(userId), feedback,
    }).find(({ recipe }) => recipe.name === "番茄炒蛋")!.score;
    const once = [review(book("番茄炒蛋"), { tooTiring: true })];
    expect(run(once)).toBeLessThan(run([]));
    expect(run([...once, review(book("番茄炒蛋"), { tooTiring: true })])).toBe(run(once));
  });
});

describe("今晚推荐与评价接口", () => {
  let server: Server;
  let base: string;
  beforeEach(async () => {
    server = createWebServer({ userId, host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  async function post(path: string, body: Record<string, unknown>) {
    const response = await fetch(base + path, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Diet-User-Id": encodeURIComponent(userId) },
      body: JSON.stringify({ ...body, operationId: `operation-${sequence += 1}` }),
    });
    return { status: response.status, body: await response.json() as any };
  }
  const have = ["番茄", "鸡蛋"];
  const names = () => recommendTonight(userId, { have }).dishes.map((item) => item.name);

  it("做完后询问评价；说不想再做就不再出现，删除评价后恢复", async () => {
    const recipe = book("番茄炒蛋");
    expect(names()).toContain(recipe.name);
    expect(getTasteSummary(userId).pending).toBeUndefined();
    const cooked = await post("/api/cooked", { recipeId: recipe.id, date: todayDate(), items: [] });
    const dashboard = await (await fetch(`${base}/api/dashboard`)).json() as any;
    expect(dashboard.taste.pending).toMatchObject({ recipeId: recipe.id, name: recipe.name });
    const saved = await post("/api/feedback", { recipeId: recipe.id, again: false, tooTiring: false, tooManyDishes: true });
    expect(saved.body.taste.pending).toBeUndefined();
    expect(saved.body.taste.reviews).toEqual([{ recipeId: recipe.id, name: recipe.name, labels: ["不想再做", "洗碗太多"], hidden: true }]);
    await post(`/api/cooked/${cooked.body.id}/undo`, {}); // 排除"最近吃过"的影响
    expect(names()).not.toContain(recipe.name);
    await post("/api/feedback/forget", { recipeId: recipe.id });
    expect(names()).toContain(recipe.name);
  });
  it("说过太累的首选让位给别的菜", () => {
    const pick = () => recommendTonight(userId, { have: ["排骨", "土豆"], eatAt: "23:00" }, new Date("2030-04-08T12:00:00")).dishes[0]!;
    store.upsertKitchenProfile(userId, { maxTotalMinutes: 120 });
    const first = pick();
    store.addCookingFeedback({ userId, recipeId: first.id, recipeName: first.name, tooTiring: true });
    expect(pick().id).not.toBe(first.id);
  });
  it("推荐理由会说明学到的喜好", () => {
    for (const recipe of recipeBook.filter((item) => item.ingredients.some((name) => name.startsWith("豆腐"))).slice(0, 3)) {
      store.addCookingFeedback({ userId, recipeId: recipe.id, recipeName: recipe.name, wouldCookAgain: true });
    }
    const { dishes } = recommendTonight(userId, { have: ["豆腐"] });
    expect(dishes.some((item) => item.why.includes("你喜欢用豆腐的菜"))).toBe(true);
  });
  it("同一天重新评价会替换，但保留对话里记的评分", async () => {
    const recipe = book("番茄炒蛋");
    store.addCookingFeedback({ userId, recipeId: recipe.id, recipeName: recipe.name, rating: 5, note: "很香" });
    await post("/api/feedback", { recipeId: recipe.id, again: false, tooTiring: false, tooManyDishes: false });
    await post("/api/feedback", { recipeId: recipe.id, again: true, tooTiring: false, tooManyDishes: false });
    const rows = store.getCookingFeedback(userId);
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => row.rating === 5)).toBe(true);
    expect(rows.some((row) => row.wouldCookAgain === false)).toBe(false);
  });
  it("撤销做菜记录后不再询问；周计划标记完成也会询问", async () => {
    const recipe = book("番茄炒蛋");
    const cooked = await post("/api/cooked", { recipeId: recipe.id, date: todayDate(), items: [] });
    await post(`/api/cooked/${cooked.body.id}/undo`, {});
    expect(getTasteSummary(userId).pending).toBeUndefined();
    const week = todayDate();
    store.upsertWeeklyPlan(userId, week, [{
      date: week, dayLabel: "今天", mainRecipe: { id: recipe.id, name: recipe.name, mode: recipe.mode, activeMinutes: recipe.activeMinutes, totalMinutes: recipe.totalMinutes },
      staplesSuggestion: "米饭", reasons: [], missingIngredients: [], ingredientReadiness: [], completed: false,
    }] as unknown as Parameters<typeof store.upsertWeeklyPlan>[2]);
    await post(`/api/weekly-plan/${week}/day/${week}/complete`, { recipeId: recipe.id, updatedAt: store.getWeeklyPlan(userId, week)!.updatedAt, completed: true });
    expect(getTasteSummary(userId).pending?.name).toBe(recipe.name);
  });
  it("空评价、无效内容和不存在的菜返回 400", async () => {
    const recipeId = book("番茄炒蛋").id;
    expect((await post("/api/feedback", { recipeId, again: null, tooTiring: false, tooManyDishes: false })).status).toBe(400);
    expect((await post("/api/feedback", { recipeId, again: "yes", tooTiring: false, tooManyDishes: false })).status).toBe(400);
    expect((await post("/api/feedback", { recipeId: "没有", again: true, tooTiring: false, tooManyDishes: false })).status).toBe(400);
    expect(store.getCookingFeedback(userId)).toEqual([]);
  });
});
