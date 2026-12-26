import { beforeEach, afterEach, describe, expect, it } from "vitest";
import type { Server } from "node:http";

process.env.DIET_AGENT_DB_PATH = ":memory:";
const store = await import("../store/index.js");
const { recommendTonight } = await import("../services/tonightService.js");
const { isMainIngredient } = await import("../recipes/mainIngredients.js");
const { ingredientMatched, matchRecipes } = await import("../recipes/recipeMatcher.js");
const { createWebServer } = await import("../web/server.js");

const userId = "今晚用户";
const names = (result: ReturnType<typeof recommendTonight>) => result.dishes.map((dish) => dish.name);
beforeEach(() => store.closeDatabase());
afterEach(() => store.closeDatabase());

describe("今晚吃什么", () => {
  it("没有库存也没有模型 Key 时，点两样主料就给出 1 个首选和 2 个备选", () => {
    const result = recommendTonight(userId, { have: ["鸡蛋", "番茄"] });
    expect(result.dishes).toHaveLength(3);
    expect(new Set(names(result)).size).toBe(3);
    expect(result.dishes[0]).toMatchObject({ missing: [], uses: ["鸡蛋", "番茄"] });
    for (const dish of result.dishes) expect(dish.uses.length).toBeGreaterThan(0);
    expect(store.getIngredientInventory(userId).availableIngredients).toEqual([]);
  });

  it("什么都不选也有答案", () => {
    expect(recommendTonight(userId).dishes).toHaveLength(3);
  });

  it("海鲜过敏的人选了虾，得不到任何含虾的菜，也不拿别的菜凑数", () => {
    store.upsertUserProfile(userId, { allergies: ["海鲜"] });
    const result = recommendTonight(userId, { have: ["虾"] });
    expect(result.dishes).toEqual([]);
    expect(result.emptyReason).toContain("过敏");
    expect(result.avoided).toEqual(["海鲜"]);
  });

  it("家人的过敏同样生效：连续换批直到换完，都不出现鸡蛋", () => {
    store.upsertHouseholdMember(userId, undefined, { name: "小明", allergies: ["鸡蛋"], avoidFoods: [], preferences: [] });
    const seen: string[] = [];
    for (let round = 0; round < 60; round += 1) {
      const { dishes } = recommendTonight(userId, { excludeRecipeIds: seen });
      if (dishes.length === 0) break;
      for (const dish of dishes) {
        expect(seen).not.toContain(dish.id);
        expect([...dish.ingredients, ...dish.steps].join().replace(/鸡蛋大小/g, "")).not.toMatch(/鸡蛋|蛋液/);
        seen.push(dish.id);
      }
    }
    expect(seen.length).toBeGreaterThan(20);
  });

  it("很累时首选和备选的动手时间都不超过 15 分钟", () => {
    for (const have of [["牛肉", "青椒"], ["五花肉"], ["鸡腿", "土豆"], []]) {
      for (const dish of recommendTonight(userId, { have, tired: true }).dishes) expect(dish.activeMinutes).toBeLessThanOrEqual(15);
    }
  });

  it("刚吃过的菜几天内不再推荐，过几天恢复", () => {
    const [first] = names(recommendTonight(userId, { have: ["鸡蛋", "番茄"] }, new Date("2030-04-08T18:00:00")));
    store.addMealLog({ userId, date: "2030-04-08", mealType: "dinner", foods: [{ name: first!, amount: "1份" }] });
    expect(names(recommendTonight(userId, { have: ["鸡蛋", "番茄"] }, new Date("2030-04-09T18:00:00")))).not.toContain(first);
    expect(names(recommendTonight(userId, { have: ["鸡蛋", "番茄"] }, new Date("2030-04-12T18:00:00")))).toContain(first);
  });

  it("被时间上限挡住时说明原因，而不是推荐用不上所选食材的菜", () => {
    const result = recommendTonight(userId, { have: ["排骨"] });
    expect(result.dishes).toEqual([]);
    expect(result.emptyReason).toMatch(/耗时上限.*35 分钟/);
    expect(recommendTonight(userId, { have: ["火龙果"] }).emptyReason).toContain("没有用到火龙果");
  });

  it("缺的主料标明是否已在采购清单，常备调料单独列出", () => {
    store.upsertIngredientInventory(userId, { shoppingList: [{ name: "番茄", status: "planned" }] });
    const dishes = recommendTonight(userId, { have: ["鸡蛋"] }).dishes;
    const tomato = dishes.flatMap((dish) => dish.missing).find((item) => item.name === "番茄");
    expect(tomato?.alreadyListed).toBe(true);
    // 番茄还没买到手，首选必须是现在就能做的菜
    expect(dishes[0]!.missing).toEqual([]);
    for (const dish of dishes) for (const item of dish.missing) expect(item.name).not.toMatch(/^(盐|生抽|葱|姜|蒜)$/);
  });
});

describe("主料与排序", () => {
  it.each(["盐", "生抽", "葱花", "蒜末", "姜片", "食用油", "白砂糖（中和西红柿的酸味）", "小米辣", "香菜（可选）", "放得下玉米的锅"])("%s 不算主料", (name) => {
    expect(isMainIngredient(name)).toBe(false);
  });
  it.each(["鸡蛋", "蒜苗", "尖椒", "小米", "五花肉", "洋葱", "粉条"])("%s 是主料", (name) => {
    expect(isMainIngredient(name)).toBe(true);
  });
  it("过敏口径相同但做菜不能顶替的食材，不算已有", () => {
    expect(ingredientMatched("五花肉", ["排骨"])).toBe(false);
    expect(ingredientMatched("皮蛋（松花蛋）", ["鸡蛋"])).toBe(false);
    expect(ingredientMatched("黄油", ["牛奶"])).toBe(false);
    expect(ingredientMatched("肋排", ["排骨"])).toBe(true);
    expect(ingredientMatched("肋排", ["排骨酱"])).toBe(false);
    expect(ingredientMatched("西红柿", ["番茄"])).toBe(true);
  });
  it("把葱姜蒜和盐都写全的菜谱，得分不低于只写主料的同一道菜", () => {
    const base = store.getRecipeBook().find((recipe) => recipe.name === "番茄炒蛋")!;
    const run = (ingredients: string[]) => matchRecipes({
      recipes: [{ ...base, ingredients }], availableIngredients: [{ name: "番茄" }, { name: "鸡蛋" }], shoppingList: [],
      kitchenProfile: store.getKitchenProfile(userId), feedback: [],
    })[0]!.score;
    expect(run(["番茄", "鸡蛋", "盐", "葱", "姜", "蒜", "食用油", "白糖"])).toBe(run(["番茄", "鸡蛋"]));
  });
});

describe("GET /api/tonight", () => {
  let server: Server;
  let base: string;
  beforeEach(async () => {
    server = createWebServer({ userId, host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

  it("返回推荐；数量或长度超限时返回 400", async () => {
    const ok = await fetch(`${base}/api/tonight?have=${encodeURIComponent("豆腐")}&tired=1`);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { dishes: unknown[] }).dishes).toHaveLength(3);
    expect((await fetch(`${base}/api/tonight?${"have=a&".repeat(21)}`)).status).toBe(400);
    expect((await fetch(`${base}/api/tonight?have=${"a".repeat(41)}`)).status).toBe(400);
  });
});
