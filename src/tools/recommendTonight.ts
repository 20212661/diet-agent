/** recommend_tonight 工具 - 今晚吃什么：1 个首选 + 2 个备选，可按开饭时间倒推。只读。 */
import { Type } from "typebox";
import type { Static } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { clockLabel, isClockTime } from "../services/dinnerSchedule.js";
import { DEFAULT_SHOPPING_MINUTES, recommendTonight, type TonightDish } from "../services/tonightService.js";
import { noteSuggestedRecipes } from "../tasks/taskStateService.js";

const Params = Type.Object({
  userId: Type.String({ description: "用户 ID" }),
  have: Type.Optional(Type.Array(Type.String(), { description: "用户说手边有、今晚想用掉的主料；库存会自动算上，不用重复传" })),
  tired: Type.Optional(Type.Boolean({ description: "用户说累、不想折腾时传 true，动手时间控制在 15 分钟内" })),
  eatAt: Type.Optional(Type.String({ description: "开饭时间，24 小时制 HH:MM，例如晚上七点半传 19:30；用户没说就不传" })),
  canShop: Type.Optional(Type.Boolean({ description: "今晚能不能买菜，用户说不想出门、不买菜时传 false" })),
  shoppingMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 240, description: `缺的菜多久能到手（分钟），用户没说就不传，默认按 ${DEFAULT_SHOPPING_MINUTES} 估算` })),
  temporaryAvoidFoods: Type.Optional(Type.Array(Type.String(), { description: "只在今晚避开的食材；长期过敏忌口会自动生效" })),
  diningMembers: Type.Optional(Type.Array(Type.String(), { description: "今晚一起吃的成员（成员名或 memberId）；不传=全部成员" })),
  excludeRecipeIds: Type.Optional(Type.Array(Type.String(), { description: "用户要求换一批时，传之前推荐过的菜谱 ID" })),
});

const clock = (iso: string) => clockLabel(new Date(iso));

function describe(dish: TonightDish, index: number): string {
  const { schedule } = dish;
  const missing = dish.missing.map((item) => item.name + (item.alreadyListed ? "（已在采购清单）" : ""));
  const times = [
    schedule.orderBy ? `${clock(schedule.orderBy)} 前买好或下单` : "",
    schedule.prepAt ? `${clock(schedule.prepAt)} 开始提前准备（${dish.advancePrep?.step ?? "泡发或腌制"}）` : "",
    `${clock(schedule.cookAt)} 开火`,
    `${clock(schedule.eatAt)} 开饭`,
  ].filter(Boolean);
  return [
    `### ${index === 0 ? "首选" : `备选 ${index}`}：${dish.name}（菜谱 ID：${dish.id}）`,
    `- 动手 ${dish.activeMinutes} 分钟，总共 ${dish.totalMinutes} 分钟`,
    `- 时间：${times.join(" → ")}`,
    `- 用上：${dish.uses.join("、") || "没有现成主料"}`,
    `- 要买：${missing.join("、") || "不用买"}`,
    ...(dish.checkPantry.length ? [`- 确认家里有：${dish.checkPantry.join("、")}`] : []),
    ...(dish.why.length ? [`- 理由：${dish.why.join("；")}`] : []),
    ...(index === 0 ? [`- 食材：${dish.ingredients.join("、")}`, "- 做法：", ...dish.steps.map((step, order) => `  ${order + 1}. ${step}`)] : []),
  ].join("\n");
}

export const recommendTonightTool: ToolDefinition<typeof Params> = defineTool({
  name: "recommend_tonight",
  label: "推荐今晚吃什么",
  description:
    "直接给出今晚的 1 个首选和 2 个备选，并按开饭时间倒推几点买菜、几点开火；来不及的菜不会出现。用户说'今晚吃什么''手边有XX做什么好''七点半开饭来得及吗''换一批'时调用。只读，不保存任何内容。",
  parameters: Params,
  async execute(_toolCallId: string, params: Static<typeof Params>) {
    if (params.eatAt !== undefined && !isClockTime(params.eatAt)) throw new Error("eatAt 必须是 19:30 这样的 24 小时制时间。");
    const result = recommendTonight(params.userId, {
      have: params.have,
      tired: params.tired,
      eatAt: params.eatAt,
      shoppingMinutes: params.canShop === false ? null : params.shoppingMinutes,
      excludeRecipeIds: params.excludeRecipeIds,
      avoidFoods: params.temporaryAvoidFoods,
      diningMembers: params.diningMembers,
    });
    const details = {
      status: result.dishes.length > 0 ? "matched" as const : "no_match" as const,
      dishes: result.dishes.map(({ id, name, schedule }) => ({ id, name, schedule })),
      avoided: result.avoided,
    };
    if (result.dishes.length === 0) {
      return { content: [{ type: "text" as const, text: `没有可推荐的菜：${result.emptyReason ?? "请调整条件后再试。"}` }], details };
    }
    noteSuggestedRecipes(params.userId, result.dishes.map((dish) => dish.id));
    const notes = [
      ...(result.dishes.some((dish) => dish.schedule.orderBy) ? [`买菜按 ${params.shoppingMinutes ?? DEFAULT_SHOPPING_MINUTES} 分钟到手估算，不是平台的实时送达时间。`] : []),
      ...(result.avoided.length ? [`已避开：${result.avoided.join("、")}。仅按已知食材筛选，请核对包装标签。`] : []),
    ];
    return { content: [{ type: "text" as const, text: [...result.dishes.map(describe), ...notes].join("\n\n") }], details };
  },
});
