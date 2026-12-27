import type { RouteContext } from "../context.js";
import { forgetDishReviews, getTasteSummary, saveDishReview } from "../../services/dishFeedback.js";
import { readJson, sendJson, sendWriteError } from "../helpers/http.js";

/** 做完菜的一键评价：保存、删除。 */
export async function handleFeedbackRoutes(ctx: RouteContext): Promise<boolean> {
  const { request, response, url } = ctx;
  const forget = url.pathname === "/api/feedback/forget";
  if (request.method !== "POST" || (url.pathname !== "/api/feedback" && !forget)) return false;
  try {
    const payload = await readJson(request);
    const { recipeId, again, tooTiring, tooManyDishes } = payload;
    if (typeof recipeId !== "string" || !recipeId) throw new Error("菜谱无效。");
    if (!forget && ((again !== null && typeof again !== "boolean") || typeof tooTiring !== "boolean" || typeof tooManyDishes !== "boolean")) {
      throw new Error("评价内容无效。");
    }
    const taste = await ctx.executeWebWriteOnce(url.pathname, payload, () => {
      if (forget) forgetDishReviews(ctx.userId, recipeId);
      else saveDishReview(ctx.userId, recipeId, { again: again as boolean | null, tooTiring: tooTiring as boolean, tooManyDishes: tooManyDishes as boolean });
      return getTasteSummary(ctx.userId);
    });
    sendJson(response, 200, { saved: true, taste });
  } catch (error) {
    sendWriteError(response, error, "保存评价失败。");
  }
  return true;
}
