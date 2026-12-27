/** finish_dish / undo_finish_dish 工具 - 做完一道菜：记晚餐、扣库存、更新周计划，可撤销。 */
import { Type } from "typebox";
import type { Static } from "typebox";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { finishDish, undoFinishedDish } from "../services/cookedDish.js";
import type { StockUseRow } from "../services/stockUse.js";
import type { ConversationEvent } from "../services/usageEvidence.js";
import { stripInjectedContext } from "../utils/userTurnContext.js";
import { isValidIsoDate } from "../utils/date.js";

const FinishParams = Type.Object({
  userId: Type.String({ description: "用户 ID" }),
  dish: Type.String({ description: "做完的菜名或菜谱 ID" }),
  date: Type.Optional(Type.String({ description: "哪天做的 (YYYY-MM-DD)，默认今天" })),
  usage: Type.Optional(Type.Array(Type.Object({
    name: Type.String({ description: "库存里的食材名" }),
    used: Type.Optional(Type.Number({ minimum: 0, description: "用了多少；库存没记数量时不要传，改用 result" })),
    unit: Type.Optional(Type.String({ description: "used 的单位，例如 个、克；不传则按库存里的单位" })),
    result: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("left"), Type.Literal("none")], { description: "说不清数量时：all=用完了，left=还剩一些，none=没用到" })),
  }), { description: "用户亲口说过或确认过的用量。用户没说就不要传，不得自行填写估计值" })),
});

const UndoParams = Type.Object({
  userId: Type.String({ description: "用户 ID" }),
  dish: Type.Optional(Type.String({ description: "要撤销哪道菜；不传则撤销最近一次" })),
});

function estimate(item: StockUseRow): string {
  if (item.used !== undefined) return `${item.name}：库存 ${item.amount}，估计用了 ${item.used}${item.unit}`;
  const stock = item.planned ? "还在采购清单上" : item.amount ? `库存 ${item.amount}` : "库存没记数量";
  return `${item.name}：${stock}，估计${item.mode === "all" ? "用完了" : item.mode === "left" ? "还剩一些" : "没用到"}`;
}

/** 从当前会话分支取出用户原话和之前的确认清单；读不到会话时返回空，等于每次都要确认。 */
export function conversationEvents(ctx: Pick<ExtensionContext, "sessionManager"> | undefined): ConversationEvent[] {
  return (ctx?.sessionManager?.getBranch() ?? []).flatMap((entry): ConversationEvent[] => {
    if (entry.type !== "message") return [];
    const { message } = entry;
    if (message.role === "user") {
      const text = typeof message.content === "string" ? message.content : message.content.map((part) => part.type === "text" ? part.text : "").join("\n");
      return [{ type: "user", text: stripInjectedContext(text) }];
    }
    if (message.role !== "toolResult" || (message.toolName !== "finish_dish" && message.toolName !== "undo_finish_dish")) return [];
    const details = message.details as { saved?: boolean; undone?: boolean; recipeId?: string; items?: StockUseRow[] } | undefined;
    if (details?.saved || details?.undone) return [{ type: "settled" }];
    return details?.recipeId && details.items ? [{ type: "offer", recipeId: details.recipeId, items: details.items }] : [];
  });
}

const reply = (text: string, details: Record<string, unknown>) => ({ content: [{ type: "text" as const, text }], details });
const unknownDish = (dish: string) => `菜谱库里没有"${dish}"。可以用 log_meal 记这一餐，用 mark_ingredient_used 更新用完的食材。`;
const whichDish = (names: string[]) => `有好几道相近的菜，请先问用户是哪一道：${names.join("、")}。`;

export const finishDishTool: ToolDefinition<typeof FinishParams> = defineTool({
  name: "finish_dish",
  label: "做完一道菜",
  description:
    "用户说'XX做完了''今晚做了XX'时调用：一次记好晚餐、扣掉用到的库存、标记周计划完成。用量在用户的话里找不到、也没经用户确认时不会保存，会返回清单让你先问用户。",
  parameters: FinishParams,
  async execute(_toolCallId: string, params: Static<typeof FinishParams>, _signal, _onUpdate, ctx) {
    if (params.date !== undefined && !isValidIsoDate(params.date)) throw new Error("date 必须是有效的 YYYY-MM-DD 日期。");
    const result = finishDish(params.userId, { ...params, events: conversationEvents(ctx) });
    switch (result.status) {
      case "not_found": return reply(unknownDish(params.dish), { saved: false, notFound: true });
      case "ambiguous": return reply(whichDish(result.names), { saved: false, clarificationRequired: true });
      case "future_date": return reply("这天还没到，不能记成已做完。请和用户核对日期。", { saved: false, clarificationRequired: true });
      case "already_done": return reply(`${result.name}这天已经记过了，没有重复记录或重复扣库存。要改用量，先用 undo_finish_dish 撤销再重记。`, { saved: false });
      case "needs_usage": return reply([
        `还没有保存。${result.problems.length ? `${result.problems.join("；")}。` : ""}请把下面的用量列给用户看，这一轮不要再调用；等用户回复确认或更正后，再带上 usage 调用一次：`,
        ...result.items.map((item) => `- ${estimate(item)}`),
      ].join("\n"), { saved: false, clarificationRequired: true, recipeId: result.recipeId, items: result.items });
      case "saved": return reply([
        `已记录：${result.name}。`,
        `- 晚餐：${result.mealLogged ? "已记入" : "之前已记过，没有重复记"}`,
        `- 库存：${result.summary.join("；") || "没有变化"}`,
        ...(result.planCompleted ? ["- 周计划：这一天已标记完成"] : []),
        "记错了可以说\"撤销\"。可以顺便问一句这道菜怎么样，评价用 log_cooking_feedback 保存。",
      ].join("\n"), { saved: true, summary: result.summary, mealLogged: result.mealLogged, planCompleted: result.planCompleted });
    }
  },
});

export const undoFinishDishTool: ToolDefinition<typeof UndoParams> = defineTool({
  name: "undo_finish_dish",
  label: "撤销做完的菜",
  description:
    "撤销 finish_dish 或页面上\"做完了\"的记录：恢复库存，删掉当时一起记的晚餐，周计划改回未完成。用户说'刚才做完那条记错了''撤销，没做这道菜'时调用。只能撤销最近 7 天的。",
  parameters: UndoParams,
  async execute(_toolCallId: string, params: Static<typeof UndoParams>) {
    const result = undoFinishedDish(params.userId, params.dish);
    if (result.status === "ambiguous") return reply(whichDish(result.names), { undone: false, clarificationRequired: true });
    if (result.status === "not_found") return reply("最近 7 天没有可以撤销的做菜记录。", { undone: false, notFound: true });
    return reply([
      `已撤销：${result.date} 的${result.name}。`,
      `- 库存：恢复了 ${result.restored} 样${result.skipped.length ? `；${result.skipped.join("、")}后来又改过，没有动，请用户自己核对` : ""}`,
      ...(result.mealRemoved ? ["- 晚餐记录已删除"] : []),
      ...(result.planReopened ? ["- 周计划已改回未完成"] : []),
    ].join("\n"), { undone: true, restored: result.restored, skipped: result.skipped });
  },
});
