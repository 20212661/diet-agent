import type { RouteContext } from "../context.js";
import { applyProposal, dismissProposal, reviewPlan } from "../../services/planReview.js";
import { readJson, sendJson, sendWriteError } from "../helpers/http.js";

/** 主动规划：查看、执行、忽略建议。执行前会重新核对。 */
export async function handlePlanReviewRoutes(ctx: RouteContext): Promise<boolean> {
  const { request, response, url } = ctx;
  if (url.pathname === "/api/review" && request.method === "GET") {
    sendJson(response, 200, { review: reviewPlan(ctx.userId) });
    return true;
  }
  const match = /^\/api\/review\/([a-f0-9]{10})\/(apply|dismiss)$/.exec(url.pathname);
  if (!match || request.method !== "POST") return false;
  const [, id, decision] = match;
  try {
    const payload = await readJson(request);
    const result = await ctx.executeWebWriteOnce(url.pathname, payload, () =>
      decision === "apply" ? applyProposal(ctx.userId, id!) : { status: dismissProposal(ctx.userId, id!) ? "dismissed" as const : "stale" as const });
    if (result.status === "stale") sendJson(response, 409, { error: "计划或库存刚变过，这条建议已经不成立了。" });
    else if (result.status === "manual") sendJson(response, 422, { error: result.suggestion });
    else sendJson(response, 200, { saved: true, ...result });
  } catch (error) {
    sendWriteError(response, error, "没有改成，请重试。");
  }
  return true;
}
