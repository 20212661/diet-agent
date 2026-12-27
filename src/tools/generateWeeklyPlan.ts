import { Type } from "typebox";
import type { Static } from "typebox";
import type { AgentToolResult, ToolDefinition, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import * as store from "../store/index.js";
import { noteMealPlanToolCall, noteSuggestedRecipes } from "../tasks/taskStateService.js";
import type { WeeklyDayPlan } from "../types/diet.js";
import { formatNutritionCalories } from "../nutrition/nutritionEstimate.js";
import { todayDate } from "../store/shared.js";
import { addDays, dayOfWeek, isValidIsoDate, mondayOf } from "../utils/date.js";
import { diningProfileForMatching, resolveDiningMembers } from "../services/household.js";
import { planWeekDays } from "../services/weekPlanner.js";

const Params = Type.Object({
  userId: Type.String({ description: "用户 ID" }),
  weekStartDate: Type.Optional(
    Type.String({ description: "指定那一周的周一日期 (YYYY-MM-DD)，默认本周" } as const)
  ),
  avoidDays: Type.Optional(
    Type.Array(Type.Number(), { description: "要跳过的星期几 (1-7, 1=周一)" } as const)
  ),
  preferredStyles: Type.Optional(
    Type.Array(Type.String(), { description: "偏好风格，如 清淡、烤箱" } as const)
  ),
  energyOverrides: Type.Optional(
    Type.Array(
      Type.Object({
        dayOfWeek: Type.Number({ description: "1-7" } as const),
        energyLevel: Type.Union(
          [Type.Literal("low"), Type.Literal("normal")],
          { description: "精力状态" } as const
        ),
      }),
      { description: "按天的精力水平覆盖" } as const
    )
  ),
  diningMembers: Type.Optional(Type.Array(Type.String(), { description: "本周一起吃饭的成员（成员名或 memberId，来自 get_household_members；\"我\"/\"self\"=你本人）。不传=全部成员一起吃" } as const)),
});

type ParamsType = Static<typeof Params>;

const DAY_LABELS = ["", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];

export const generateWeeklyPlanTool: ToolDefinition<typeof Params> = defineTool({
  name: "generate_weekly_plan",
  label: "生成一周菜单",
  description:
    "基于菜谱库、用户画像、库存、厨房条件、反馈和精力状态，生成完整 7 天晚餐计划并保存。用户说'帮我安排一周菜单 / 这周吃什么 / 生成一周计划'时调用。",
  parameters: Params,
  promptGuidelines: [
    "生成一周菜单时，必须确保 7 天内主菜不重复（除非菜谱库候选不足）。",
    "必须避开用户的 avoidFoods 和 allergies；涉及家庭成员时先调用 get_household_members，把当次用餐成员传入 diningMembers（不传=全部成员），过敏忌口按用餐成员并集硬过滤。",
    "优先使用库存已有食材，优先处理快过期食材。",
    "如果存在 medicalNotes，提醒用户这不是医疗饮食方案。",
  ],
  async execute(
    _toolCallId: string,
    params: ParamsType,
    _signal?: AbortSignal,
    _onUpdate?: unknown,
    _ctx?: ExtensionContext
  ): Promise<AgentToolResult<{ userId: string; weekStartDate: string; days: WeeklyDayPlan[]; recipeCount: number; status: "matched" | "no_match" }>> {
    if (params.weekStartDate !== undefined && !isValidIsoDate(params.weekStartDate)) {
      throw new Error("weekStartDate 必须是有效的 YYYY-MM-DD 日期。");
    }
    if (params.avoidDays?.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) {
      throw new Error("avoidDays 只能包含 1 到 7 的整数。");
    }
    if (params.energyOverrides?.some((override) =>
      !Number.isInteger(override.dayOfWeek) || override.dayOfWeek < 1 || override.dayOfWeek > 7)) {
      throw new Error("energyOverrides 的星期只能是 1 到 7 的整数。");
    }
    // 家庭多人模式："谁吃"的过敏/忌口并集合成画像（"我"的健康字段保持单人语义）
    const dining = resolveDiningMembers(params.userId, params.diningMembers, { onUnresolved: "strict" });
    const diningMemberIds = dining.map((member) => member.memberId);
    const dietProfile = diningProfileForMatching(params.userId, dining);
    const monday = mondayOf(params.weekStartDate ?? todayDate());
    const avoidSet = new Set(params.avoidDays ?? []);
    const weekDays = Array.from({ length: 7 }, (_, index) => addDays(monday, index)).filter((date) => !avoidSet.has(dayOfWeek(date)));
    const tiredDays = new Set((params.energyOverrides ?? []).filter((item) => item.energyLevel === "low").map((item) => item.dayOfWeek));
    // 已经做完的日子不重排，和页面上的按钮一致
    const doneDates = new Set((store.getWeeklyPlan(params.userId, monday)?.days ?? []).filter((day) => day.completed).map((day) => day.date));
    const doneDays = (store.getStoredWeeklyPlan(params.userId, monday)?.days ?? []).filter((day) => doneDates.has(day.date));
    const planned = planWeekDays(params.userId, {
      dates: weekDays.filter((date) => !doneDates.has(date)),
      fixedDays: doneDays,
      tiredDates: new Set(weekDays.filter((date) => tiredDays.has(dayOfWeek(date)))),
      preferredStyles: params.preferredStyles,
      diningMembers: params.diningMembers,
      avoidRecipeIds: new Set(store.getStoredWeeklyPlan(params.userId, monday)?.days.map((day) => day.mainRecipe.id)),
      seed: store.getWeeklyPlan(params.userId, monday)?.updatedAt,
    });
    const days = planned.length > 0 ? [...doneDays, ...planned].sort((a, b) => a.date.localeCompare(b.date)) : [];

    if (days.length === 0) {
      const noMatchResult = {
        content: [{ type: "text" as const, text: weekDays.length === 0
          ? "这一周的七天都被跳过，没有生成或覆盖周计划。"
          : weekDays.every((date) => doneDates.has(date)) ? "要安排的日子都已经做完了，没有改动周计划。"
          : "当前厨房设备、过敏忌口和时间上限下没有可执行菜谱；没有覆盖已有周计划。请调整可变条件后重试。" }],
        details: { userId: params.userId, weekStartDate: monday, days: [], recipeCount: 0, status: "no_match" as const },
      };
      noteMealPlanToolCall(params.userId, "generate_weekly_plan", {
        ok: false,
        styles: params.preferredStyles,
        diningMembers: diningMemberIds,
      });
      return noMatchResult;
    }

    // 持久化
    const plan = store.upsertWeeklyPlan(params.userId, monday, days, diningMemberIds, [...doneDates]);
    // 结构化任务状态（确定性写入）：成功即已保存（weeklyPlanWeekStartDate=周一起始）
    noteMealPlanToolCall(params.userId, "generate_weekly_plan", {
      ok: true,
      weeklyPlanWeekStartDate: monday,
      styles: params.preferredStyles,
      diningMembers: diningMemberIds,
    });
    noteSuggestedRecipes(params.userId, days.flatMap((day) => [
      day.mainRecipe.id,
      ...(day.sideRecipe ? [day.sideRecipe.id] : []),
    ]));

    // 生成可读文本
    const avoidFoods = [...(dietProfile?.avoidFoods ?? []), ...(dietProfile?.allergies ?? [])];
    const lines: string[] = [];
    lines.push(`## 一周菜单（${monday} 起）`);
    lines.push("");

    for (const day of days) {
      const label = DAY_LABELS[day.dayOfWeek] ?? `周${day.dayOfWeek}`;
      const sideText = day.sideRecipe ? ` + ${day.sideRecipe.name}` : "";
      const calories = formatNutritionCalories(day.mainRecipe.nutrition);
      const calText = calories ? `，${calories}（${day.mainRecipe.nutrition!.foodName} ${day.mainRecipe.nutrition!.amount}${day.mainRecipe.nutrition!.unit}，${day.mainRecipe.nutrition!.cookingMethod}；来源 ${day.mainRecipe.nutrition!.source} ${day.mainRecipe.nutrition!.sourceRecordId}，版本 ${day.mainRecipe.nutrition!.sourceVersion}）` : "";
      lines.push(`### ${label} (${day.date})${doneDates.has(day.date) ? "（已完成，未改动）" : ""}`);
      lines.push(`- 主菜：${day.mainRecipe.name}（主动 ${day.mainRecipe.activeMinutes} 分钟，总计 ${day.mainRecipe.totalMinutes} 分钟${calText}）`);
      if (day.sideRecipe) {
        lines.push(`- 配菜：${day.sideRecipe.name}（主动 ${day.sideRecipe.activeMinutes} 分钟）`);
      }
      lines.push(`- 主食：${day.staplesSuggestion}`);
      if (day.missingIngredients.length > 0) {
        lines.push(`- 缺少食材：${day.missingIngredients.join("、")}`);
      }
      const alreadyOnList = day.ingredientReadiness?.filter((item) => item.status === "already_on_list").map((item) => item.ingredient) ?? [];
      const toAdd = day.ingredientReadiness?.filter((item) => item.status === "to_add_to_list").map((item) => item.ingredient) ?? [];
      if (alreadyOnList.length > 0) lines.push(`- 已列待购：${alreadyOnList.join("、")}`);
      if (toAdd.length > 0) lines.push(`- 待加入采购清单：${toAdd.join("、")}`);
      for (const reason of day.reasons) {
        lines.push(`  - ${reason}`);
      }
      lines.push("");
    }

    // 汇总缺少食材
    const allMissing = [...new Set(days.flatMap((d) => d.missingIngredients))];
    if (allMissing.length > 0) {
      lines.push("### 需要购买的食材汇总");
      lines.push(allMissing.join("、"));
      lines.push("");
    }

    if (avoidFoods.length > 0) {
      lines.push(`已避开：${avoidFoods.join("、")}`);
      lines.push("⚠️ 仅按已知食材和菜谱标签筛选，不代表已确认安全；请核对包装标签与交叉接触风险。");
    }

    if (dietProfile?.medicalNotes && dietProfile.medicalNotes.length > 0) {
      lines.push("⚠️ 你有健康备注记录。本计划仅为日常参考，不是医疗饮食方案。如有疾病、孕期、用药等情况，请咨询医生或专业营养师。");
    }

    return {
      content: [{ type: "text" as const, text: lines.join("\n") }],
      details: {
        userId: params.userId,
        weekStartDate: monday,
        days: plan.days,
        recipeCount: new Set(days.map((day) => day.mainRecipe.id)).size,
        status: "matched",
      },
    };
  },
});
