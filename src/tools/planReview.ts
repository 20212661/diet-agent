/** review_week_plan / adjust_week_plan 工具 - 主动规划：发现该处理的事，用户同意后只改需要改的那一天。 */
import { Type } from "typebox";
import type { Static } from "typebox";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { hasConsent, hasRefused, type SpokenMessage } from "../services/planConsent.js";
import { applyProposal, dismissProposal, reviewPlan } from "../services/planReview.js";
import { replacementMatches, replacePlanDayRecipe, swapPlanDays } from "../services/weeklyPlanService.js";
import * as store from "../store/index.js";
import { isValidIsoDate, mondayOf } from "../utils/date.js";
import { stripInjectedContext } from "../utils/userTurnContext.js";

const ReviewParams = Type.Object({ userId: Type.String({ description: "用户 ID" }) });
const AdjustParams = Type.Object({
  userId: Type.String({ description: "用户 ID" }),
  proposalId: Type.Optional(Type.String({ description: "review_week_plan 或【今日检查】给出的建议编号" })),
  dismiss: Type.Optional(Type.Boolean({ description: "用户说不用管这条建议时传 true，以后不再提；要和 proposalId 一起传" })),
  date: Type.Optional(Type.String({ description: "不用现成建议、按用户要求改某一天时：要改的日期 (YYYY-MM-DD)" })),
  swapWith: Type.Optional(Type.String({ description: "和同一周的另一天对调 (YYYY-MM-DD)" })),
  recipe: Type.Optional(Type.String({ description: "换成哪道菜（菜名或菜谱 ID）" })),
});

const reply = (text: string, details: Record<string, unknown>) => ({ content: [{ type: "text" as const, text }], details });
const askFirst = (what: string) => reply(`还没有改。请先告诉用户打算${what}，等用户明确同意后再调用；这一轮不要再调用。`, { saved: false, clarificationRequired: true });
const notChanged = (text: string) => reply(text, { saved: false });

/** 用户和助手说过的话；读不到会话时为空，等于必须先问。 */
export function spokenMessages(ctx: Pick<ExtensionContext, "sessionManager"> | undefined): SpokenMessage[] {
  return (ctx?.sessionManager?.getBranch() ?? []).flatMap((entry): SpokenMessage[] => {
    if (entry.type !== "message") return [];
    const { message } = entry;
    if (message.role !== "user" && message.role !== "assistant") return [];
    const text = typeof message.content === "string" ? message.content
      : message.content.map((part) => part.type === "text" ? part.text : "").join("\n");
    if (!text.trim()) return [];
    return [{ role: message.role, text: message.role === "user" ? stripInjectedContext(text) : text }];
  });
}

export const reviewWeekPlanTool: ToolDefinition<typeof ReviewParams> = defineTool({
  name: "review_week_plan",
  label: "检查计划和库存",
  description:
    "对照库存、临期食材和周计划，列出现在该处理的事和已核对过的改法。用户问'有什么要注意的''菜单要不要调整''有什么快坏了要先吃'时调用。只读；用户同意后用 adjust_week_plan 执行。",
  parameters: ReviewParams,
  async execute(_toolCallId: string, params: Static<typeof ReviewParams>) {
    const proposals = reviewPlan(params.userId);
    if (proposals.length === 0) return reply("检查过了：没有要处理的事。", { proposals: [] });
    return reply([
      "按要紧程度排列。告诉用户时用自己的话，不要念编号；用户同意后才能执行：",
      ...proposals.map((item) => `- [${item.id}] ${item.finding}。建议：${item.suggestion}${item.link ? "（这条要用户自己到页面上处理，或用对应工具）" : ""}`),
    ].join("\n"), { proposals });
  },
});

export const adjustWeekPlanTool: ToolDefinition<typeof AdjustParams> = defineTool({
  name: "adjust_week_plan",
  label: "调整周计划",
  description:
    "只改周计划里需要改的地方，其他天不动。执行一条建议传 proposalId；用户自己说'周三换成XX''把周四的菜提到今晚'时传 date 加 recipe 或 swapWith。必须先说清楚要改什么并得到用户同意，程序会核对对话，没同意不会写入。整周重排用 generate_weekly_plan。",
  parameters: AdjustParams,
  async execute(_toolCallId: string, params: Static<typeof AdjustParams>, _signal, _onUpdate, ctx) {
    const { userId } = params;
    const messages = spokenMessages(ctx);
    if (params.proposalId) {
      const proposal = reviewPlan(userId).find((item) => item.id === params.proposalId);
      if (!proposal) return notChanged("这条建议已经不成立了，可能计划或库存刚变过。请重新调用 review_week_plan。");
      if (params.dismiss) {
        if (!hasRefused(messages.filter((message) => message.role === "user").at(-1)?.text ?? "")) return askFirst("忽略这条建议");
        dismissProposal(userId, proposal.id);
        return reply("好的，这件事以后不再提。", { saved: true, dismissed: true });
      }
      if (proposal.link) return notChanged(`这条不能直接执行：${proposal.suggestion}。`);
      if (!hasConsent(messages, proposal.mentions[0] ?? "")) return askFirst(proposal.suggestion);
      const result = applyProposal(userId, proposal.id);
      return result.status === "applied" ? reply(`${result.summary}。`, { saved: true }) : notChanged("没有改成：计划或库存刚变过。请重新调用 review_week_plan。");
    }

    const { date, swapWith, recipe } = params;
    if (!date || !isValidIsoDate(date) || Boolean(swapWith) === Boolean(recipe)) throw new Error("请传 proposalId，或者传 date 加 swapWith、recipe 其中一个。");
    const weekStartDate = mondayOf(date);
    const plan = store.getWeeklyPlan(userId, weekStartDate);
    const day = plan?.days.find((item) => item.date === date);
    if (!plan || !day) return notChanged(`${date} 还没有安排菜。可以先用 generate_weekly_plan 生成。`);

    if (swapWith) {
      if (!isValidIsoDate(swapWith) || mondayOf(swapWith) !== weekStartDate) return notChanged("只能对调同一周里的两天。");
      const other = plan.days.find((item) => item.date === swapWith);
      if (!other) return notChanged(`${swapWith} 还没有安排菜，不能对调。`);
      const what = `把 ${date} 的${day.mainRecipe.name}和 ${swapWith} 的${other.mainRecipe.name}对调`;
      if (!hasConsent(messages, day.mainRecipe.name) && !hasConsent(messages, other.mainRecipe.name)) return askFirst(what);
      const result = swapPlanDays(userId, weekStartDate, [date, swapWith], plan.updatedAt);
      return result.status === "updated" ? reply(`已${what}。`, { saved: true })
        : notChanged("不能对调：其中一天已经过去、做完了，或者菜不符合现在的条件。");
    }

    const matches = replacementMatches(userId, plan, day);
    const wanted = recipe!.trim();
    const exact = matches.filter(({ recipe: item }) => item.id === wanted || item.name === wanted);
    const found = exact.length > 0 ? exact : matches.filter(({ recipe: item }) => item.name.includes(wanted));
    if (found.length === 0) return notChanged(`"${wanted}"不能排在这天：菜谱库里没有，或者不符合过敏忌口、厨房设备和时间限制，或者这周已经有了。`);
    if (found.length > 1) return reply(`有好几道相近的菜，请先问用户是哪一道：${found.slice(0, 5).map((item) => item.recipe.name).join("、")}。`, { saved: false, clarificationRequired: true });
    const next = found[0]!.recipe;
    const what = `把 ${date} 的${day.mainRecipe.name}换成${next.name}`;
    if (!hasConsent(messages, next.name) && !(next.name !== wanted && hasConsent(messages, wanted))) return askFirst(what);
    if (day.completed || day.hasDinnerLog) return notChanged("这天已经做完或记过晚餐，没有改动。");
    const result = replacePlanDayRecipe(userId, weekStartDate, date, plan.updatedAt, next.id);
    return result.status === "updated" ? reply(`已${what}。`, { saved: true }) : notChanged("没有改成：计划刚变过，请重新查看。");
  },
});
