import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";
import { describeToolCall, describeToolResult } from "../agent/toolSteps.js";
import { dietAgentTools } from "../agent/createDietAgent.js";
import * as store from "../store/index.js";
import { todayDate } from "../store/shared.js";
import { addDays } from "../utils/date.js";

const userId = "步骤用户";
const today = todayDate();

/** 用真实工具的返回值，免得工具改了结构而这里还照着旧样子写。 */
async function run(name: string, params: Record<string, unknown> = {}) {
  const tool = dietAgentTools.find((item) => item.name === name) as unknown as { execute: (id: string, params: unknown) => Promise<unknown> };
  const result = await tool.execute("call", { userId, ...params });
  return describeToolResult(name, result, false);
}

describe("把智能体的步骤写给用户看", () => {
  beforeAll(() => {
    store.upsertIngredientInventory(userId, { availableIngredients: [
      { name: "鸡蛋", amount: "6个", status: "available", expiresAt: addDays(today, 1) },
      { name: "番茄", amount: "3个", status: "available" },
    ] });
  });

  it("说清楚带了什么条件", () => {
    expect(describeToolCall("recommend_tonight", { userId, have: ["白菜"], tired: true, eatAt: "19:30", canShop: false, temporaryAvoidFoods: ["辣椒"] }))
      .toBe("手边有白菜，19:30 开饭，要省事，不买菜，避开辣椒");
    expect(describeToolCall("adjust_week_plan", { date: "2030-04-10", swapWith: "2030-04-12" })).toBe("4月10日和4月12日对调");
    expect(describeToolCall("finish_dish", { dish: "番茄炒蛋", usage: [{ name: "鸡蛋", used: 3, unit: "个" }] })).toBe("番茄炒蛋，用了鸡蛋3个");
    expect(describeToolCall("recommend_tonight", null)).toBe("");
    expect(describeToolCall("search_recipes", { query: "辣".repeat(300) }).length).toBeLessThanOrEqual(90);
  });

  it("说清楚看到了什么", async () => {
    expect(await run("get_ingredient_inventory")).toBe("2 样，快到期：鸡蛋");
    expect(await run("get_weekly_plan")).toBe("没有找到");
    expect(await run("search_recipes", { query: "番茄" })).toMatch(/^\d+ 道：/);
    expect(await run("recommend_tonight", { have: ["鸡蛋", "番茄"] })).toContain("、");
    expect(await run("generate_weekly_plan")).toMatch(/^\d 天的菜单，已保存$/);
    expect(await run("review_week_plan")).toMatch(/件事要处理|没有要处理的事/);
    expect(await run("get_today_summary")).toBe("今天还没有记录");
  });

  it("没写入就不说已保存", async () => {
    expect(await run("finish_dish", { dish: "番茄炒蛋" })).toBe("要先问你，还没有写入");
    expect(describeToolResult("log_meal", { details: { status: "unconfirmed" } }, false)).toBe("没法确认有没有保存");
    expect(describeToolResult("adjust_week_plan", { details: { saved: false } }, false)).toBe("没有改动");
    expect(describeToolResult("log_meal", undefined, true)).toBe("没成功");
  });
});

describe("对比前后数据得出实际改动", () => {
  const source = ["viewFormatters", "planAgentViews", "homeView"].map((name) => readFileSync(new URL(`../../public/${name}.js`, import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "").replace(/export (?=function)/g, "")).join("\n");
  const describeChanges = runInNewContext(`${source}\ndescribeChanges;`, {}) as (a: unknown, b: unknown) => { lines: string[]; keys: Set<string> };
  const snapshot = (dish: string, egg: Record<string, unknown>, meals: unknown[] = []) => ({
    userId, date: "2030-04-08", profile: { updatedAt: "1" }, today: { meals },
    weeklyPlan: { days: [{ date: "2030-04-08", mainRecipe: { id: dish, name: dish } }] },
    inventory: { availableIngredients: [{ id: "egg", name: "鸡蛋", ...egg }], shoppingList: [] },
  });

  it("列出换掉的菜、用量变化和新记录，并给出要标记的条目", () => {
    const { lines, keys } = describeChanges(snapshot("番茄炒蛋", { isAvailable: true, amount: "10个" }), snapshot("青椒肉丝", { isAvailable: true, amount: "8个" }, [{}]));
    expect([...lines]).toEqual(["今晚：番茄炒蛋 → 青椒肉丝", "鸡蛋：10个 → 8个", "今天的饮食：多记了 1 餐"]);
    expect([...keys]).toEqual(["plan:2030-04-08", "stock:鸡蛋", "meals"]);
  });
  it("什么都没变就没有改动；换了用户不比较", () => {
    const same = snapshot("番茄炒蛋", { isAvailable: true, amount: "10个" });
    expect([...describeChanges(same, structuredClone(same)).lines]).toEqual([]);
    expect([...describeChanges(same, { ...snapshot("青椒肉丝", {}), userId: "别人" }).lines]).toEqual([]);
  });
});
