import type { RouteContext } from "../context.js";
import * as store from "../../store/index.js";
import { findRecipe, getWeeklyPlanAlternatives, replacePlanDayRecipe, swapPlanDays } from "../../services/weeklyPlanService.js";
import { confirmStockUse, parseStockChoices, undoStockUse, type StockUseResult, type UndoStockUseResult } from "../../services/stockUse.js";
import { addWeekShopping, generateWeekPlan } from "../../services/weekPlanner.js";
import { todayDate } from "../../store/shared.js";
import { addDays, isValidIsoDate, mondayOf } from "../../utils/date.js";
import { readJson, sendJson, sendWriteError } from "../helpers/http.js";

function dateList(value: unknown, weekStartDate: string): string[] {
  if (value === undefined) return [];
  const week = new Set(Array.from({ length: 7 }, (_, index) => addDays(weekStartDate, index)));
  if (!Array.isArray(value) || value.length > 7 || value.some((date) => typeof date !== "string" || !week.has(date))) {
    throw new Error("跳过或省事的日期必须在这一周内。");
  }
  return value as string[];
}

export async function handleWeeklyPlanRoutes(ctx: RouteContext): Promise<boolean> {
  const { request, response, url } = ctx;

  const recipeMatch = /^\/api\/recipes\/([^/]+)$/.exec(url.pathname);
  if (request.method === "GET" && recipeMatch) {
    const recipe = findRecipe(ctx.userId, decodeURIComponent(recipeMatch[1]!));
    sendJson(response, recipe ? 200 : 404, recipe ? { recipe } : { error: "找不到这道菜谱。" });
    return true;
  }

  const alternativesMatch = /^\/api\/weekly-plan\/([^/]+)\/day\/([^/]+)\/alternatives$/.exec(url.pathname);
  if (request.method === "GET" && alternativesMatch) {
    const weekStartDate = decodeURIComponent(alternativesMatch[1]!);
    const date = decodeURIComponent(alternativesMatch[2]!);
    if (!isValidIsoDate(weekStartDate) || !isValidIsoDate(date)) {
      sendJson(response, 400, { error: "日期格式无效。" });
      return true;
    }
    const result = getWeeklyPlanAlternatives(ctx.userId, weekStartDate, date);
    sendJson(response, result.status === "ok" ? 200 : 404, result);
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/weekly-plan/generate") {
    try {
      const payload = await readJson(request);
      const weekStartDate = payload.weekStartDate;
      const thisMonday = mondayOf(todayDate());
      if (typeof weekStartDate !== "string" || ![thisMonday, addDays(thisMonday, 7)].includes(weekStartDate)) {
        throw new Error("只能生成本周或下周的菜单，请刷新后重试。");
      }
      if (payload.updatedAt !== null && typeof payload.updatedAt !== "string") throw new Error("计划版本无效。");
      const skipDates = dateList(payload.skipDates, weekStartDate);
      const tiredDates = dateList(payload.tiredDates, weekStartDate);
      const expectedUpdatedAt = payload.updatedAt as string | null;
      const result = await ctx.executeWebWriteOnce(url.pathname, payload, () =>
        generateWeekPlan(ctx.userId, { weekStartDate, expectedUpdatedAt, skipDates, tiredDates }));
      if (result.status === "conflict") sendJson(response, 409, { error: "计划已更新，请核对后再生成。", plan: result.plan });
      else if (result.status === "nothing_to_plan") sendJson(response, 422, { error: "没有需要安排的日子。" });
      else if (result.status === "no_match") sendJson(response, 422, { error: result.reason });
      else sendJson(response, 200, { saved: true, plan: result.plan, emptyDates: result.emptyDates });
    } catch (error) {
      sendWriteError(response, error, "生成菜单失败。");
    }
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/shopping-list/add-from-week") {
    try {
      const payload = await readJson(request);
      const { weekStartDate, updatedAt, items } = payload;
      if (typeof weekStartDate !== "string" || !isValidIsoDate(weekStartDate) || typeof updatedAt !== "string"
        || !Array.isArray(items) || items.length === 0 || items.length > 100 || items.some((item) => typeof item !== "string")) {
        throw new Error("计划版本和待加入食材无效。");
      }
      const result = await ctx.executeWebWriteOnce(url.pathname, payload, () =>
        addWeekShopping(ctx.userId, weekStartDate, updatedAt, items as string[]));
      if (result.status === "conflict") sendJson(response, 409, { error: "计划已变化，请刷新后核对。", plan: result.plan });
      else if (result.status === "invalid_items") sendJson(response, 422, { error: "备料状态已变化，请刷新后核对。" });
      else sendJson(response, 200, { saved: true, inventory: result.inventory, plan: result.plan });
    } catch (error) {
      sendWriteError(response, error, "加入采购清单失败。");
    }
    return true;
  }

  const swapMatch = /^\/api\/weekly-plan\/([^/]+)\/swap$/.exec(url.pathname);
  if (request.method === "POST" && swapMatch) {
    const weekStartDate = decodeURIComponent(swapMatch[1]!);
    try {
      const payload = await readJson(request);
      const { dates, updatedAt } = payload;
      if (!isValidIsoDate(weekStartDate) || typeof updatedAt !== "string" || !Array.isArray(dates) || dates.length !== 2
        || dates.some((date) => typeof date !== "string" || !isValidIsoDate(date))) throw new Error("要对调的日期无效。");
      const result = await ctx.executeWebWriteOnce(url.pathname, payload, () =>
        swapPlanDays(ctx.userId, weekStartDate, dates as [string, string], updatedAt));
      if (result.status === "conflict") sendJson(response, 409, { error: "计划已更新，请刷新后重试。", plan: result.plan });
      else if (result.status === "not_found") sendJson(response, 404, { error: "找不到要对调的两天。" });
      else if (result.status === "settled") sendJson(response, 422, { error: "已经过去、做完或不能做的日子不能对调。" });
      else sendJson(response, 200, { saved: true, plan: result.plan });
    } catch (error) {
      sendWriteError(response, error, "对调失败。");
    }
    return true;
  }

  const planReplaceMatch = /^\/api\/weekly-plan\/([^/]+)\/day\/([^/]+)\/replace$/.exec(url.pathname);
  if (request.method === "POST" && planReplaceMatch) {
    const weekStartDate = decodeURIComponent(planReplaceMatch[1]!);
    const date = decodeURIComponent(planReplaceMatch[2]!);
    try {
      const payload = await readJson(request);
      if (!isValidIsoDate(weekStartDate) || !isValidIsoDate(date) || typeof payload.updatedAt !== "string" || typeof payload.recipeId !== "string") {
        throw new Error("计划日期、版本或菜谱 ID 无效。");
      }
      const result = await ctx.executeWebWriteOnce(url.pathname, payload, () =>
        replacePlanDayRecipe(ctx.userId, weekStartDate, date, payload.updatedAt as string, payload.recipeId as string));
      if (result.status === "conflict") sendJson(response, 409, { error: "计划已更新，请刷新后重试。", plan: result.plan });
      else if (result.status === "not_found") sendJson(response, 404, { error: "找不到这一天的计划。" });
      else if (result.status === "invalid_recipe") sendJson(response, 422, { error: "所选菜谱不在当前安全筛选后的候选中，请重新选择。" });
      else sendJson(response, 200, { saved: true, plan: result.plan });
    } catch (error) {
      sendWriteError(response, error, "更换菜谱失败。");
    }
    return true;
  }

  const planCompleteMatch = /^\/api\/weekly-plan\/([^/]+)\/day\/([^/]+)\/complete$/.exec(url.pathname);
  if (request.method === "POST" && planCompleteMatch) {
    const weekStartDate = decodeURIComponent(planCompleteMatch[1]!);
    const date = decodeURIComponent(planCompleteMatch[2]!);
    try {
      const payload = await readJson(request);
      if (!isValidIsoDate(weekStartDate) || !isValidIsoDate(date) || typeof payload.updatedAt !== "string" || typeof payload.recipeId !== "string" || typeof payload.completed !== "boolean") {
        throw new Error("计划日期、版本或完成状态无效。");
      }
      const recipeId = payload.recipeId;
      const completed = payload.completed;
      const planKey = `${weekStartDate}/${date}/${recipeId}`;
      const items = payload.stockItems === undefined ? [] : parseStockChoices(payload.stockItems);
      const result = await ctx.executeWebWriteOnce(url.pathname, payload, () => {
        const change = store.setWeeklyPlanDayCompleted(ctx.userId, weekStartDate, date, recipeId, payload.updatedAt as string, completed);
        let stock: StockUseResult | UndoStockUseResult | undefined;
        if (change.status === "updated" && completed) {
          const side = change.plan?.days.find((day) => day.date === date)?.sideRecipe;
          stock = confirmStockUse(ctx.userId, {
            recipeIds: [recipeId, ...(side ? [side.id] : [])], date, items, planKey,
            ...(typeof payload.inventoryUpdatedAt === "string" ? { inventoryUpdatedAt: payload.inventoryUpdatedAt } : {}),
          });
        } else if (change.status === "updated" && !completed) {
          stock = undoStockUse(ctx.userId, { planKey });
          if (stock?.mealLogId) store.undoMealLog(ctx.userId, stock.mealLogId, payload.operationId as string);
        }
        // 库存变了，计划里的备料状态要重新算
        return { ...change, ...(stock ? { stock, plan: store.getWeeklyPlan(ctx.userId, weekStartDate) } : {}) };
      });
      if (result.status === "conflict") sendJson(response, 409, { error: "计划已更新，请刷新后重试。", plan: result.plan });
      else if (result.status === "not_found") sendJson(response, 404, { error: "找不到这一天的计划。" });
      else sendJson(response, 200, {
        saved: true, plan: result.plan,
        ...(result.stock ? { inventory: result.stock.inventory, ...("skipped" in result.stock ? { restored: result.stock.restored, skipped: result.stock.skipped } : { summary: result.stock.summary }) } : {}),
      });
    } catch (error) {
      sendWriteError(response, error, "更新完成状态失败。");
    }
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/shopping-list/add-from-plan") {
    try {
      const payload = await readJson(request);
      if (typeof payload.weekStartDate !== "string" || typeof payload.date !== "string" || typeof payload.updatedAt !== "string" || !Array.isArray(payload.items) || !payload.items.length || payload.items.length > 100 || !Array.isArray(payload.recipeIds)) {
        throw new Error("计划版本和待加入食材无效。");
      }
      const result = await ctx.executeWebWriteOnce(url.pathname, payload, () => {
        const plan = store.getWeeklyPlan(ctx.userId, payload.weekStartDate as string);
        if (!plan || plan.updatedAt !== payload.updatedAt) return { status: "conflict" as const, plan };
        const day = plan.days.find((item) => item.date === payload.date);
        if (!day) return { status: "not_found" as const };
        const currentRecipeIds = [day.mainRecipe.id, ...(day.sideRecipe ? [day.sideRecipe.id] : [])].sort();
        const rawRecipeIds = payload.recipeIds as unknown[];
        const requestedRecipeIds = rawRecipeIds.filter((item): item is string => typeof item === "string").sort();
        if (requestedRecipeIds.length !== rawRecipeIds.length || JSON.stringify(currentRecipeIds) !== JSON.stringify(requestedRecipeIds)) return { status: "conflict" as const, plan };
        const eligible = new Set(day.ingredientReadiness?.filter((item) => item.status === "to_add_to_list").map((item) => item.ingredient) ?? []);
        const rawItems = payload.items as unknown[];
        const requested = [...new Set(rawItems.map((item) => typeof item === "string" ? item.trim() : "").filter(Boolean))];
        if (!requested.length || requested.length !== rawItems.length || requested.some((item) => !eligible.has(item))) return { status: "invalid_items" as const };
        const inventory = store.upsertIngredientInventory(ctx.userId, {
          shoppingList: requested.map((name) => ({ name, status: "planned" as const })),
        });
        return { status: "updated" as const, inventory, plan: store.getWeeklyPlan(ctx.userId, payload.weekStartDate as string) };
      });
      if (result.status === "conflict") sendJson(response, 409, { error: "计划或库存状态已变化，请刷新后核对。", plan: result.plan });
      else if (result.status === "not_found") sendJson(response, 404, { error: "找不到这一天的计划。" });
      else if (result.status === "invalid_items") sendJson(response, 422, { error: "只能加入当前标记为待加入采购清单的食材。" });
      else sendJson(response, 200, { saved: true, inventory: result.inventory, plan: result.plan, updatedAt: result.inventory.updatedAt });
    } catch (error) {
      sendWriteError(response, error, "加入采购清单失败。");
    }
    return true;
  }

  return false;
}
