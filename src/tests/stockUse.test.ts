import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import type { IngredientInventory, IngredientItem } from "../types/diet.js";

process.env.DIET_AGENT_DB_PATH = ":memory:";
const store = await import("../store/index.js");
const { previewStockUse } = await import("../services/stockUse.js");
const { createWebServer } = await import("../web/server.js");

const userId = "扣库存用户";
const date = "2030-04-08";
const recipeId = (name: string) => store.getRecipeBook().find((recipe) => recipe.name === name)!.id;
const stock = (items: IngredientItem[], shopping: IngredientItem[] = []) =>
  store.upsertIngredientInventory(userId, { availableIngredients: items, shoppingList: shopping });
const preview = (name = "番茄炒蛋") => previewStockUse(userId, [recipeId(name)], date)!;
const find = (inventory: IngredientInventory, name: string) =>
  [...inventory.availableIngredients, ...inventory.shoppingList].filter((item) => item.name === name);

beforeEach(() => store.closeDatabase());
afterEach(() => store.closeDatabase());

describe("预填估计用量", () => {
  it.each([
    ["鸡蛋", "10个", { used: 2, mode: "left" }],
    ["鸡蛋", "2 枚", { used: 2, mode: "all" }],
    ["鸡蛋", "1盒", { mode: "left" }],
    ["鸡蛋", undefined, { mode: "left" }],
    ["番茄", "1 公斤", { used: 0.3, mode: "left" }],
    ["番茄", "320克", { used: 320, mode: "all" }],
    ["番茄", "3个", { used: 1, mode: "left" }],
    ["番茄", undefined, { mode: "all" }],
    ["番茄", "一些", { mode: "all" }],
  ])("%s %s", (name, amount, expected) => {
    stock([{ name, ...(amount ? { amount } : {}) }]);
    const [row] = preview().items;
    expect(row).toMatchObject(expected);
    if (!("used" in expected)) expect(row!.used).toBeUndefined();
  });
  it("只列用到的主料：调料、过期的、不能顶替的都不出现", () => {
    stock([{ name: "番茄" }, { name: "盐" }, { name: "食用油" }, { name: "皮蛋" }, { name: "番茄酱" }, { name: "土豆" }, { name: "鸡蛋", expiresAt: "2020-01-01" }]);
    expect(preview().items.map((item) => item.name)).toEqual(["番茄"]);
  });
  it("同一样有两份时只预填先到期的那份", () => {
    stock([
      { id: "late", name: "番茄", storage: "freezer", expiresAt: "2099-02-01" },
      { id: "soon", name: "番茄", storage: "fridge", expiresAt: "2099-01-01" },
    ]);
    expect(preview().items.map((item) => [item.id, item.mode])).toEqual([["soon", "all"], ["late", "none"]]);
  });
  it("菜谱不存在时返回 undefined", () => {
    expect(previewStockUse(userId, ["没有这道菜"], date)).toBeUndefined();
  });
});

describe("用完后再买，不带上旧的数量和到期日", () => {
  it("新买的替换已用完的旧记录", () => {
    stock([{ name: "番茄", amount: "5个", expiresAt: "2020-01-01", status: "used" }]);
    const [tomato, ...rest] = find(stock([{ name: "番茄" }]), "番茄");
    expect(rest).toEqual([]);
    expect(tomato).toMatchObject({ status: "available", isAvailable: true });
    expect(tomato!.amount).toBeUndefined();
    expect(tomato!.expiresAt).toBeUndefined();
  });
  it("待采购标记买到后单独成一批，不覆盖家里已有的", () => {
    const before = stock([{ name: "鸡蛋", amount: "3个" }], [{ id: "buy", name: "鸡蛋", amount: "10个" }]);
    store.updateIngredientInventoryItem(userId, "buy", before.updatedAt, { status: "available" });
    const eggs = find(stock([{ name: "土豆" }]), "鸡蛋");
    expect(eggs.map((item) => item.amount).sort()).toEqual(["10个", "3个"]);
    expect(eggs.find((item) => item.id === "buy")!.purchasedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("确认、撤销与周计划", () => {
  let server: Server;
  let base: string;
  let sequence = 0;
  beforeEach(async () => {
    server = createWebServer({ userId, host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

  async function post(path: string, body: Record<string, unknown>, operationId = `operation-${sequence += 1}`) {
    const response = await fetch(base + path, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Diet-User-Id": encodeURIComponent(userId) },
      body: JSON.stringify({ ...body, operationId }),
    });
    return { status: response.status, body: await response.json() as any };
  }
  const cook = (items: unknown[], extra: Record<string, unknown> = {}, operationId?: string) => post("/api/cooked", {
    recipeId: recipeId("番茄炒蛋"), date, inventoryUpdatedAt: store.getIngredientInventory(userId).updatedAt, items, ...extra,
  }, operationId);

  it("一次记下晚餐并扣库存，重发同一请求不会扣两次，撤销后全部恢复", async () => {
    stock([{ id: "egg", name: "鸡蛋", amount: "10 个" }, { id: "tomato", name: "番茄", amount: "2个" }]);
    const items = [{ id: "egg", used: 3 }, { id: "tomato", used: 2 }];
    const updatedAt = store.getIngredientInventory(userId).updatedAt;
    const first = await cook(items, { inventoryUpdatedAt: updatedAt }, "same-operation");
    expect(first.status).toBe(201);
    expect(first.body.summary).toEqual(["鸡蛋 10 个 → 7 个", "番茄 用完了"]);
    expect((await cook(items, { inventoryUpdatedAt: updatedAt }, "same-operation")).body.id).toBe(first.body.id);
    const after = store.getIngredientInventory(userId);
    expect(find(after, "鸡蛋")[0]!.amount).toBe("7 个");
    expect(find(after, "番茄")[0]).toMatchObject({ status: "used", isAvailable: false });
    expect(store.getMealLogsByDate(userId, date)).toHaveLength(1);

    const undone = await post(`/api/cooked/${first.body.id}/undo`, {});
    expect(undone.body.skipped).toEqual([]);
    expect(find(undone.body.inventory, "鸡蛋")[0]!.amount).toBe("10 个");
    expect(find(undone.body.inventory, "番茄")[0]).toMatchObject({ amount: "2个", isAvailable: true });
    expect(store.getMealLogsByDate(userId, date)).toEqual([]);
    expect((await post(`/api/cooked/${first.body.id}/undo`, {})).status).toBe(404);
  });

  it("采购清单上的食材：用完则移出清单，有剩则入库，没买则不动；撤销后回到清单", async () => {
    stock([], [{ id: "egg", name: "鸡蛋" }, { id: "tomato", name: "番茄" }]);
    expect(preview().items.map((item) => [item.id, item.planned, item.mode])).toEqual([["tomato", true, "all"], ["egg", true, "left"]]);
    const saved = await cook([{ id: "tomato", mode: "all" }, { id: "egg", mode: "left" }]);
    expect(saved.body.inventory.shoppingList).toEqual([]);
    expect(saved.body.inventory.availableIngredients).toEqual([expect.objectContaining({ id: "egg", status: "available" })]);
    const undone = await post(`/api/cooked/${saved.body.id}/undo`, {});
    expect(undone.body.inventory.availableIngredients).toEqual([]);
    expect(undone.body.inventory.shoppingList.map((item: IngredientItem) => [item.name, item.status]).sort()).toEqual([["番茄", "planned"], ["鸡蛋", "planned"]].sort());
  });

  it("库存中途变化时整笔不写入，晚餐也不记", async () => {
    stock([{ id: "egg", name: "鸡蛋", amount: "10个" }]);
    const stale = store.getIngredientInventory(userId).updatedAt;
    stock([{ name: "土豆" }]);
    expect((await cook([{ id: "egg", used: 2 }], { inventoryUpdatedAt: stale })).status).toBe(409);
    expect(store.getMealLogsByDate(userId, date)).toEqual([]);
    expect(find(store.getIngredientInventory(userId), "鸡蛋")[0]!.amount).toBe("10个");
  });

  it("撤销不覆盖之后又改过的食材，并告诉用户", async () => {
    stock([{ id: "egg", name: "鸡蛋", amount: "10个" }, { id: "tomato", name: "番茄", amount: "3个" }]);
    const saved = await cook([{ id: "egg", used: 2 }, { id: "tomato", used: 1 }]);
    store.updateIngredientInventoryItem(userId, "egg", saved.body.inventory.updatedAt, { amount: "20个" });
    const undone = await post(`/api/cooked/${saved.body.id}/undo`, {});
    expect(undone.body.skipped).toEqual(["鸡蛋"]);
    expect(find(undone.body.inventory, "鸡蛋")[0]!.amount).toBe("20个");
    expect(find(undone.body.inventory, "番茄")[0]!.amount).toBe("3个");
  });

  it("无效的确认内容返回 400，不改任何东西", async () => {
    stock([{ id: "egg", name: "鸡蛋" }]);
    for (const items of [[{ id: "egg", used: -1 }], [{ id: "egg", used: 1 }], [{ id: "egg" }], [{ id: "egg", mode: "all" }, { id: "egg", mode: "all" }], "全部"]) {
      expect((await cook(items as unknown[])).status).toBe(400);
    }
    expect((await fetch(`${base}/api/cooked/preview?recipe=x&date=bad`)).status).toBe(400);
    expect((await fetch(`${base}/api/cooked/preview?recipe=x`)).status).toBe(404);
    expect(store.getMealLogsByDate(userId, date)).toEqual([]);
  });

  it("周计划标记完成时扣库存，同一道菜不重复扣，撤销完成后恢复", async () => {
    stock([{ id: "egg", name: "鸡蛋", amount: "10个" }]);
    const main = store.getRecipeBook().find((recipe) => recipe.name === "番茄炒蛋")!;
    store.upsertWeeklyPlan(userId, date, [{
      date, dayLabel: "周一", mainRecipe: { id: main.id, name: main.name, mode: main.mode, activeMinutes: main.activeMinutes, totalMinutes: main.totalMinutes },
      staplesSuggestion: "米饭", reasons: [], missingIngredients: [], ingredientReadiness: [], completed: false,
    }] as unknown as Parameters<typeof store.upsertWeeklyPlan>[2]);
    const path = `/api/weekly-plan/${date}/day/${date}/complete`;
    const complete = (completed: boolean, extra = {}) =>
      post(path, { recipeId: main.id, updatedAt: store.getWeeklyPlan(userId, date)!.updatedAt, completed, ...extra });
    const done = await complete(true, { inventoryUpdatedAt: store.getIngredientInventory(userId).updatedAt, stockItems: [{ id: "egg", used: 2 }] });
    expect(done.status).toBe(200);
    expect(done.body.summary).toEqual(["鸡蛋 10个 → 8个"]);
    expect(done.body.plan.days[0].completed).toBe(true);
    expect(preview()).toMatchObject({ items: [], alreadyUpdated: true });
    expect((await cook([{ id: "egg", used: 2 }])).status).toBe(409);

    const undone = await complete(false);
    expect(undone.body.plan.days[0].completed).toBe(false);
    expect(find(store.getIngredientInventory(userId), "鸡蛋")[0]!.amount).toBe("10个");
  });

  it("删除用户数据时一并清掉扣减记录", async () => {
    stock([{ id: "egg", name: "鸡蛋", amount: "10个" }]);
    await cook([{ id: "egg", used: 2 }]);
    store.clearUserData(userId);
    expect(store.getDatabase().prepare("SELECT COUNT(*) AS count FROM stock_uses").get()).toEqual({ count: 0 });
  });
});
