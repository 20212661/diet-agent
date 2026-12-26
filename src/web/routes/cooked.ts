import type { RouteContext } from "../context.js";
import * as store from "../../store/index.js";
import { todayDate } from "../../store/shared.js";
import { confirmStockUse, parseStockChoices, previewStockUse, undoStockUse } from "../../services/stockUse.js";
import { isValidIsoDate } from "../../utils/date.js";
import { readJson, sendJson, sendWriteError } from "../helpers/http.js";

/** 做完一道菜：预览会动到的库存、确认（记晚餐 + 更新库存）、撤销。 */
export async function handleCookedRoutes(ctx: RouteContext): Promise<boolean> {
  const { request, response, url } = ctx;

  if (request.method === "GET" && url.pathname === "/api/cooked/preview") {
    const recipeIds = url.searchParams.getAll("recipe");
    const date = url.searchParams.get("date") ?? todayDate();
    if (!recipeIds.length || recipeIds.length > 5 || !isValidIsoDate(date)) {
      sendJson(response, 400, { error: "菜谱或日期无效。" });
      return true;
    }
    const preview = previewStockUse(ctx.userId, recipeIds, date);
    sendJson(response, preview ? 200 : 404, preview ?? { error: "找不到这道菜谱。" });
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/cooked") {
    try {
      const payload = await readJson(request);
      const { recipeId, date, inventoryUpdatedAt } = payload;
      if (typeof recipeId !== "string" || typeof date !== "string" || !isValidIsoDate(date)) throw new Error("菜谱或日期无效。");
      const items = parseStockChoices(payload.items);
      const result = await ctx.executeWebWriteOnce(url.pathname, payload, () => {
        const recipe = store.getRecipeBookForUser(ctx.userId).find((entry) => entry.id === recipeId);
        if (!recipe) throw new Error("找不到这道菜谱。");
        const meal = store.addMealLog({
          userId: ctx.userId, date, mealType: "dinner", foods: [{ name: recipe.name, amount: "1份" }],
          note: "来自今晚吃什么", operationId: payload.operationId as string,
        });
        return confirmStockUse(ctx.userId, {
          recipeIds: [recipeId], date, items, mealLogId: meal.id,
          ...(typeof inventoryUpdatedAt === "string" ? { inventoryUpdatedAt } : {}),
        });
      });
      sendJson(response, 201, { saved: true, ...result });
    } catch (error) {
      sendWriteError(response, error, "记录失败。");
    }
    return true;
  }

  const undoMatch = /^\/api\/cooked\/([^/]+)\/undo$/.exec(url.pathname);
  if (request.method === "POST" && undoMatch) {
    try {
      const id = decodeURIComponent(undoMatch[1]!);
      const payload = await readJson(request);
      const result = await ctx.executeWebWriteOnce(url.pathname, payload, () => {
        const undone = undoStockUse(ctx.userId, { id });
        if (undone?.mealLogId) store.undoMealLog(ctx.userId, undone.mealLogId, payload.operationId as string);
        return undone ?? null;
      });
      if (result) sendJson(response, 200, { undone: true, inventory: result.inventory, skipped: result.skipped });
      else sendJson(response, 404, { error: "找不到这次记录，可能已经撤销过了。" });
    } catch (error) {
      sendWriteError(response, error, "撤销失败。");
    }
    return true;
  }

  return false;
}
