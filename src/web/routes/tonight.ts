import type { RouteContext } from "../context.js";
import { recommendTonight } from "../../services/tonightService.js";
import { sendJson } from "../helpers/http.js";

const MAX_ITEMS = 20;
const MAX_NAME_LENGTH = 40;
const MAX_EXCLUDED = 200;

/** GET /api/tonight?have=鸡蛋&have=番茄&tired=1&exclude=<菜谱ID>：只读，不调用大模型。 */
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
  sendJson(response, 200, recommendTonight(ctx.userId, { have, tired: url.searchParams.get("tired") === "1", excludeRecipeIds }));
  return true;
}
