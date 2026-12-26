import type { RouteContext } from "../context.js";
import { recommendTonight } from "../../services/tonightService.js";
import { isClockTime } from "../../services/dinnerSchedule.js";
import { sendJson } from "../helpers/http.js";

const MAX_ITEMS = 20;
const MAX_NAME_LENGTH = 40;
const MAX_EXCLUDED = 200;

const MAX_SHOPPING_MINUTES = 240;

/** GET /api/tonight?have=鸡蛋&tired=1&eatAt=19:30&shopping=45|none&exclude=<菜谱ID>：只读，不调用大模型。 */
export function handleTonightRoutes(ctx: RouteContext): boolean {
  const { request, response, url } = ctx;
  if (request.method !== "GET" || url.pathname !== "/api/tonight") return false;

  const have = url.searchParams.getAll("have").map((name) => name.trim()).filter(Boolean);
  const excludeRecipeIds = url.searchParams.getAll("exclude");
  if (have.length > MAX_ITEMS || have.some((name) => name.length > MAX_NAME_LENGTH)) {
    sendJson(response, 400, { error: `最多选择 ${MAX_ITEMS} 样食材，每样不超过 ${MAX_NAME_LENGTH} 个字。` });
    return true;
  }
  if (excludeRecipeIds.length > MAX_EXCLUDED) {
    sendJson(response, 400, { error: "已经换了很多批，请重新开始。" });
    return true;
  }
  const eatAt = url.searchParams.get("eatAt") || undefined;
  if (eatAt !== undefined && !isClockTime(eatAt)) {
    sendJson(response, 400, { error: "开饭时间应为 19:30 这样的格式。" });
    return true;
  }
  const shopping = url.searchParams.get("shopping") || undefined;
  const shoppingMinutes = shopping === undefined ? undefined : shopping === "none" ? null : Number(shopping);
  if (typeof shoppingMinutes === "number" && !(Number.isInteger(shoppingMinutes) && shoppingMinutes >= 1 && shoppingMinutes <= MAX_SHOPPING_MINUTES)) {
    sendJson(response, 400, { error: `买菜时间应为 1 到 ${MAX_SHOPPING_MINUTES} 分钟。` });
    return true;
  }
  sendJson(response, 200, recommendTonight(ctx.userId, {
    have, tired: url.searchParams.get("tired") === "1", excludeRecipeIds, eatAt, shoppingMinutes,
  }));
  return true;
}
