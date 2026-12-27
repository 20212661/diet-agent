import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";

process.env.DIET_AGENT_DB_PATH = ":memory:";
const store = await import("../store/index.js");
const { dietAgentTools } = await import("../agent/createDietAgent.js");
const { wrapToolsForUser } = await import("../agent/modelAdapter.js");
const { WRITE_TOOLS, safeToolOutcome, toolResultIndicatesSuccess } = await import("../agent/toolOutcomes.js");
const { toolUsagePrompt } = await import("../agent/prompts/index.js");
const { generateWeekPlan } = await import("../services/weekPlanner.js");
const { createWebServer } = await import("../web/server.js");

const userId = "对话用户";
const TODAY = "2030-04-08";
/** 真实对话里工具能读到的会话；say 相当于用户又发了一条消息。 */
let session = SessionManager.inMemory();
const say = (text: string) => session.appendMessage({ role: "user", content: `〔当前时间：2030-04-08 周一 18:05（Asia/Shanghai）〕\n\n${text}`, timestamp: Date.now() });
/** 和真实对话一样，走参数修复和 userId 注入这层包装。 */
async function call(name: string, args: Record<string, unknown> = {}) {
  const tool = wrapToolsForUser(userId, dietAgentTools).find((item) => item.name === name)!;
  const params = tool.prepareArguments!({ userId: "模型乱填的", ...args });
  const result = await tool.execute("t", params, undefined, undefined, { sessionManager: session } as unknown as ExtensionContext);
  session.appendMessage({ role: "toolResult", toolCallId: "t", toolName: name, content: result.content, details: result.details as never, isError: false, timestamp: Date.now() });
  return { text: result.content.map((item) => item.type === "text" ? item.text : "").join("\n"), details: result.details as Record<string, any>, result };
}
const stock = (items: Array<{ name: string; amount?: string }>) =>
  store.upsertIngredientInventory(userId, { availableIngredients: items.map((item) => ({ ...item, status: "available" as const })) });
const amounts = () => store.getIngredientInventory(userId).availableIngredients.filter((item) => item.isAvailable).map((item) => `${item.name} ${item.amount}`);
const dinners = (date = TODAY) => store.getMealLogsByDate(userId, date).flatMap((meal) => meal.foods.map((food) => food.name));

beforeEach(() => { store.closeDatabase(); session = SessionManager.inMemory(); vi.useFakeTimers({ now: new Date(`${TODAY}T18:00:00`), toFake: ["Date"] }); });
afterEach(() => { vi.useRealTimers(); store.closeDatabase(); });

describe("recommend_tonight", () => {
  it("按开饭时间倒推，参数是字符串也认得；只读，不改库存", async () => {
    stock([{ name: "鸡蛋", amount: "4个" }, { name: "番茄", amount: "2个" }]);
    const { text, details } = await call("recommend_tonight", { have: "鸡蛋，番茄", tired: "是", eatAt: "19:30", shoppingMinutes: "30" });
    expect(details).toMatchObject({ status: "matched" });
    expect(details.dishes).toHaveLength(3);
    expect(text).toMatch(/首选：/);
    expect(text).toMatch(/19:30 开饭/);
    expect(text).toMatch(/做法：/);
    expect(amounts()).toEqual(["鸡蛋 4个", "番茄 2个"]);
    expect(WRITE_TOOLS.has("recommend_tonight")).toBe(false);
  });

  it("换一批不重复；不买菜时不出现要买的菜", async () => {
    stock([{ name: "鸡蛋" }, { name: "番茄" }, { name: "土豆" }, { name: "青菜" }]);
    const first = await call("recommend_tonight", { canShop: false });
    expect(first.text.match(/要买：不用买/g)).toHaveLength(first.details.dishes.length);
    const ids = first.details.dishes.map((dish: { id: string }) => dish.id);
    const second = await call("recommend_tonight", { excludeRecipeIds: ids });
    for (const dish of second.details.dishes) expect(ids).not.toContain(dish.id);
  });

  it("长期过敏和今晚临时忌口都硬过滤；认不出的用餐成员报错，不当作没有过敏", async () => {
    store.upsertUserProfile(userId, { allergies: ["海鲜"] });
    expect((await call("recommend_tonight", { have: ["虾"] })).details).toMatchObject({ status: "no_match", dishes: [] });
    const eggs = await call("recommend_tonight", { have: ["鸡蛋"], temporaryAvoidFoods: ["鸡蛋"] });
    expect(eggs.details.status).toBe("no_match");
    expect(store.getUserProfile(userId)?.avoidFoods ?? []).toEqual([]);
    await expect(call("recommend_tonight", { diningMembers: ["不存在的人"] })).rejects.toThrow();
  });

  it("时间已过、格式不对都说清楚", async () => {
    expect((await call("recommend_tonight", { eatAt: "17:00" })).text).toContain("已经过了");
    await expect(call("recommend_tonight", { eatAt: "七点半" })).rejects.toThrow("19:30");
  });
});

describe("finish_dish / undo_finish_dish", () => {
  it("用户没说用量时什么都不写，只返回估计值；确认后一次记晚餐并扣库存", async () => {
    stock([{ name: "鸡蛋", amount: "10个" }, { name: "番茄", amount: "3个" }]);
    say("番茄炒蛋做完了");
    const ask = await call("finish_dish", { dish: "番茄炒蛋" });
    expect(ask.details).toMatchObject({ saved: false, clarificationRequired: true });
    expect(ask.text).toMatch(/还没有保存[\s\S]*鸡蛋：库存 10个，估计用了 2个/);
    expect(toolResultIndicatesSuccess(ask.result)).toBe(false);
    expect(dinners()).toEqual([]);

    say("用了三个鸡蛋");
    const partial = await call("finish_dish", { dish: "番茄炒蛋", usage: [{ name: "鸡蛋", used: 3 }] });
    expect(partial.details.saved).toBe(false);
    expect(amounts()).toEqual(["鸡蛋 10个", "番茄 3个"]);

    say("番茄就1个");
    const done = await call("finish_dish", { dish: "番茄炒蛋", usage: [{ name: "鸡蛋", used: 3 }, { name: "番茄", used: 1 }] });
    expect(safeToolOutcome(done.result, false)).toBe("saved=true");
    expect(amounts()).toEqual(["鸡蛋 7个", "番茄 2个"]);
    expect(dinners()).toEqual(["番茄炒蛋"]);

    const again = await call("finish_dish", { dish: "番茄炒蛋", usage: [{ name: "鸡蛋", used: 3 }, { name: "番茄", used: 1 }] });
    expect(again.details.saved).toBe(false);
    expect(amounts()).toEqual(["鸡蛋 7个", "番茄 2个"]);

    const undone = await call("undo_finish_dish");
    expect(undone.details).toMatchObject({ undone: true, restored: 2, skipped: [] });
    expect(amounts()).toEqual(["鸡蛋 10个", "番茄 3个"]);
    expect(dinners()).toEqual([]);
    expect((await call("undo_finish_dish")).details).toMatchObject({ undone: false, notFound: true });
  });

  it("单位能换算就换算，换算不了或超过库存就再问，不写入", async () => {
    stock([{ name: "牛肉", amount: "1斤" }, { name: "青椒", amount: "2个" }]);
    const usage = (beef: Record<string, unknown>) => [{ name: "牛肉", ...beef }, { name: "青椒", result: "all" }];
    for (const beef of [{ used: 1, unit: "块" }, { used: 800, unit: "克" }]) {
      expect((await call("finish_dish", { dish: "青椒牛肉快炒", usage: usage(beef) })).details.saved).toBe(false);
    }
    expect(amounts()).toEqual(["牛肉 1斤", "青椒 2个"]);
    say("青椒牛肉快炒做完了，牛肉用了四两，青椒用完了");
    expect((await call("finish_dish", { dish: "青椒牛肉快炒", usage: usage({ used: 200, unit: "克" }) })).details.saved).toBe(true);
    expect(amounts()).toEqual(["牛肉 0.6斤"]);
  });

  it("晚餐已经记过就不重复记，撤销时也不删掉原来那条", async () => {
    store.addMealLog({ userId, date: TODAY, mealType: "dinner", foods: [{ name: "番茄炒蛋", amount: "1份" }] });
    expect((await call("finish_dish", { dish: "番茄炒蛋" })).details).toMatchObject({ saved: true, mealLogged: false });
    expect(dinners()).toEqual(["番茄炒蛋"]);
    await call("undo_finish_dish", { dish: "番茄炒蛋" });
    expect(dinners()).toEqual(["番茄炒蛋"]);
  });

  it("计划里的菜会标记完成；对话撤销或页面撤销都恢复原样", async () => {
    const result = generateWeekPlan(userId, { weekStartDate: TODAY, expectedUpdatedAt: null });
    if (result.status !== "saved") throw new Error(result.status);
    const { mainRecipe } = result.plan.days[0]!;
    const today = () => store.getWeeklyPlan(userId, TODAY)!.days[0]!;
    expect((await call("finish_dish", { dish: mainRecipe.name })).details).toMatchObject({ saved: true, planCompleted: true });
    expect(today().completed).toBe(true);
    expect((await call("undo_finish_dish")).text).toContain("周计划已改回未完成");
    expect(today().completed).toBe(false);
    await call("finish_dish", { dish: mainRecipe.name });
    expect(dinners()).toContain(mainRecipe.name);
    const server = createWebServer({ userId, port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${port}/api/weekly-plan/${TODAY}/day/${TODAY}/complete`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-Diet-User-Id": encodeURIComponent(userId) },
        body: JSON.stringify({ recipeId: mainRecipe.id, updatedAt: store.getWeeklyPlan(userId, TODAY)!.updatedAt, completed: false, operationId: "undo-from-page" }),
      });
      expect(response.status).toBe(200);
    } finally { await new Promise((resolve) => server.close(resolve)); }
    expect(today().completed).toBe(false);
    expect(dinners()).toEqual([]);
  });

  it("菜名不清楚、库里没有、日期没到，都不写入", async () => {
    expect((await call("finish_dish", { dish: "豆腐" })).details).toMatchObject({ saved: false, clarificationRequired: true });
    expect((await call("finish_dish", { dish: "火星炖土豆泥" })).details).toMatchObject({ saved: false, notFound: true });
    expect((await call("finish_dish", { dish: "番茄炒蛋", date: "2030-04-09" })).details.saved).toBe(false);
    expect(dinners()).toEqual([]);
    expect(dinners("2030-04-09")).toEqual([]);
  });
});

describe("用量必须来自用户", () => {
  const cook = (egg: Record<string, unknown>, tomato: Record<string, unknown>) =>
    call("finish_dish", { dish: "番茄炒蛋", usage: [{ name: "鸡蛋", ...egg }, { name: "番茄", ...tomato }] });
  beforeEach(() => stock([{ name: "鸡蛋", amount: "10个" }, { name: "番茄", amount: "3个" }]));

  it("模型自己编用量、同一轮里自己确认，都不写入", async () => {
    say("番茄炒蛋做完了");
    const invented = await cook({ used: 2 }, { used: 1 });
    expect(invented.details).toMatchObject({ saved: false, clarificationRequired: true });
    expect(invented.text).toContain("鸡蛋、番茄的用量用户没有说过");
    expect((await cook({ used: 2 }, { used: 1 })).details.saved).toBe(false);
    expect((await cook({ result: "all" }, { result: "all" })).details.saved).toBe(false);
    expect(amounts()).toEqual(["鸡蛋 10个", "番茄 3个"]);
    expect(dinners()).toEqual([]);
  });

  it("看过清单后回一句对就能记；换成清单上没有的数字仍不行", async () => {
    say("番茄炒蛋做完了");
    await call("finish_dish", { dish: "番茄炒蛋" });
    say("对");
    expect((await cook({ used: 5 }, { used: 1 })).details.saved).toBe(false);
    say("嗯，5个");
    expect((await cook({ used: 5 }, { used: 1 })).details.saved).toBe(true);
    expect(amounts()).toEqual(["鸡蛋 5个", "番茄 2个"]);
  });

  it("用户否认时不拿估计值充数", async () => {
    say("番茄炒蛋做完了");
    await call("finish_dish", { dish: "番茄炒蛋" });
    say("不对，先别记");
    expect((await cook({ used: 2 }, { used: 1 })).details.saved).toBe(false);
    say("鸡蛋其实用了4个");
    expect((await cook({ used: 4 }, { used: 1 })).details.saved).toBe(true);
  });

  it("张冠李戴、拿库存数量或时间当用量，都不算用户说过", async () => {
    say("番茄炒蛋做完了，鸡蛋用了2个");
    expect((await cook({ used: 2 }, { used: 2 })).details.saved).toBe(false);
    session = SessionManager.inMemory();
    say("冰箱里有10个鸡蛋，3个番茄");
    say("七点二十做完的番茄炒蛋，3个人吃，花了10分钟");
    expect((await cook({ used: 10 }, { used: 3 })).details.saved).toBe(false);
    expect(dinners()).toEqual([]);
  });

  it("没用完不会被当成用完了", async () => {
    say("番茄炒蛋做完了，鸡蛋没用完，番茄用了1个");
    expect((await cook({ result: "all" }, { used: 1 })).details.saved).toBe(false);
    expect(amounts()).toEqual(["鸡蛋 10个", "番茄 3个"]);
  });

  it.each([
    ["用了3个鸡蛋1个番茄", { used: 3 }, { used: 1 }],
    ["鸡蛋三个，番茄两颗", { used: 3 }, { used: 2 }],
    ["鸡蛋还剩7个，番茄用完了", { used: 3 }, { result: "all" }],
    ["鸡蛋用了一半，番茄一个半", { used: 5 }, { used: 1.5 }],
    ["鸡蛋和番茄，都用完了", { result: "all" }, { used: 3 }],
    ["鸡蛋用了一些，番茄没用", { result: "left" }, { result: "none" }],
    ["蛋打了俩，西红柿1个", { used: 2 }, { used: 1 }],
    ["鸡蛋没用完，番茄一点没剩", { result: "left" }, { result: "all" }],
  ])("听得懂：%s", async (text, egg, tomato) => {
    say(`番茄炒蛋做完了，${text}`);
    expect((await cook(egg, tomato)).details.saved).toBe(true);
  });

  it("撤销后重记要用新说的数字；读不到会话时一律先问", async () => {
    say("番茄炒蛋做完了，鸡蛋2个，番茄1个");
    expect((await cook({ used: 2 }, { used: 1 })).details.saved).toBe(true);
    say("记错了，撤销");
    await call("undo_finish_dish");
    say("重新记一下");
    expect((await cook({ used: 2 }, { used: 1 })).details.saved).toBe(false);
    session = undefined as unknown as SessionManager;
    const { finishDishTool: tool } = await import("../tools/finishDish.js");
    const result = await tool.execute("t", { userId, dish: "番茄炒蛋", usage: [{ name: "鸡蛋", used: 2 }, { name: "番茄", used: 1 }] }, undefined, undefined, {} as ExtensionContext);
    expect(result.details).toMatchObject({ saved: false });
  });
});

describe("对话工具的一致性", () => {
  it("重新生成周菜单时保留已完成的日子", async () => {
    await call("generate_weekly_plan");
    const before = store.getWeeklyPlan(userId, TODAY)!;
    const first = before.days[0]!.mainRecipe;
    await call("finish_dish", { dish: first.name });
    const { details } = await call("generate_weekly_plan");
    expect(details.days).toHaveLength(7);
    const after = store.getWeeklyPlan(userId, TODAY)!;
    expect(after.days[0]).toMatchObject({ completed: true, mainRecipe: { id: first.id } });
    const old = before.days.slice(1).map((day) => day.mainRecipe.id);
    for (const day of after.days.slice(1)) expect(old).not.toContain(day.mainRecipe.id);
  });

  it("提示词里说明了每一个新工具，写入工具都登记了", () => {
    for (const name of ["recommend_tonight", "finish_dish", "undo_finish_dish"]) {
      expect(dietAgentTools.filter((tool) => tool.name === name)).toHaveLength(1);
      expect(toolUsagePrompt).toContain(`- ${name}：`);
    }
    expect(WRITE_TOOLS.has("finish_dish") && WRITE_TOOLS.has("undo_finish_dish")).toBe(true);
  });
});
