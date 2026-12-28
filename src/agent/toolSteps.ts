/**
 * 把一次工具调用写成给用户看的一句话：智能体带了什么条件、看到了什么结果。
 * 只发给用户自己的界面，不写日志、不进 trace（那边只用 toolOutcomes 的状态码）。
 */
import { toolResultIndicatesUnconfirmed, WRITE_TOOLS } from "./toolOutcomes.js";

const MAX_NAMES = 4;
const MAX_LENGTH = 90;

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const word = (value: unknown): string => typeof value === "string" || typeof value === "number" ? String(value).replace(/\s+/g, " ").trim() : "";
const nameOf = (value: unknown): string => word(value) || word(fields(value).name);

function names(value: unknown): string {
  const all = (Array.isArray(value) ? value : [value]).map(nameOf).filter(Boolean);
  return all.slice(0, MAX_NAMES).join("、") + (all.length > MAX_NAMES ? `等 ${all.length} 样` : "");
}
function clip(text: string): string {
  return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH - 1)}…` : text;
}
const when = (prefix: string, text: string) => text ? `${prefix}${text}` : "";
const day = (value: unknown) => word(value).replace(/^\d{4}-0?(\d+)-0?(\d+)$/, "$1月$2日");

/** 智能体这一步带的条件；没有值得说的就是空串。 */
export function describeToolCall(toolName: string, args: unknown): string {
  const a = fields(args);
  const usage = list(a.usage).map((item) => {
    const row = fields(item);
    return `${word(row.name)}${word(row.used)}${word(row.used) ? word(row.unit) : ""}`;
  }).filter(Boolean).join("、");
  const parts = [
    names(a.dish ?? a.recipeName ?? a.ingredientName ?? a.foodName),
    when("用了", usage),
    when("找", word(a.query)),
    when("手边有", names(a.have ?? a.ingredients ?? (toolName === "generate_cooking_plan" ? a.availableIngredients : undefined))),
    toolName === "update_ingredient_inventory"
      ? names([...list(a.availableItems), ...list(a.availableIngredients), ...list(a.shoppingItems), ...list(a.shoppingList)]) : "",
    names(a.foods),
    toolName === "adjust_week_plan" && a.date ? `${day(a.date)}${a.swapWith ? `和${day(a.swapWith)}对调` : when("换成", word(a.recipe))}` : "",
    word(a.eatAt) ? `${word(a.eatAt)} 开饭` : "",
    word(a.timeLimitMinutes) ? `${word(a.timeLimitMinutes)} 分钟内` : "",
    a.tired === true || a.energyLevel === "low" ? "要省事" : "",
    a.canShop === false ? "不买菜" : "",
    word(a.desiredStyle),
    when("避开", names(a.temporaryAvoidFoods)),
    toolName === "update_user_profile" || toolName === "upsert_household_member" ? when("过敏：", names(a.allergies)) : "",
    toolName === "update_user_profile" || toolName === "upsert_household_member" ? when("忌口：", names(a.avoidFoods)) : "",
    when("一起吃的：", names(a.diningMembers)),
    list(a.avoidDays).length ? `${list(a.avoidDays).length} 天不做` : "",
    list(a.excludeRecipeIds).length ? `换掉前面 ${list(a.excludeRecipeIds).length} 道` : "",
  ];
  return clip(parts.filter(Boolean).join("，"));
}

/** 智能体这一步看到的结果。 */
export function describeToolResult(toolName: string, result: unknown, isError: boolean): string {
  if (isError) return "没成功";
  if (toolResultIndicatesUnconfirmed(result)) return "没法确认有没有保存";
  const d = fields(fields(result).details);
  if (d.clarificationRequired === true || d.confirmationRequired === true) return WRITE_TOOLS.has(toolName) ? "要先问你，还没有写入" : "信息不够，要先问你";
  if (d.notFound === true || d.found === false || d.matched === false) return "没有找到";
  if (d.status === "no_match") return "没有符合条件的";
  if (d.undone === true) return "已撤销";
  if (d.saved === true) return d.dismissed === true ? "以后不再提" : "已保存";
  if (d.saved === false) return "没有改动";
  const count = (value: unknown, unit: string, none: string) => list(value).length ? `${list(value).length} ${unit}` : none;
  switch (toolName) {
    case "recommend_tonight": return clip(names(d.dishes));
    case "generate_cooking_plan": return clip(names(d.selectedRecipes));
    case "search_recipes": {
      const found = list(d.matches).map((match) => fields(match).recipe ?? match);
      return found.length ? clip(`${found.length} 道：${names(found)}`) : "没有符合条件的";
    }
    case "review_week_plan": return count(d.proposals, "件事要处理", "没有要处理的事");
    case "get_ingredient_inventory": {
      const stock = list(d.availableIngredients).map(fields).filter((item) => item.isAvailable === true);
      const soon = stock.filter((item) => item.expiresSoon === true);
      return stock.length ? clip(`${stock.length} 样${soon.length ? `，快到期：${names(soon)}` : ""}`) : "家里还没有录入食材";
    }
    case "get_weekly_plan": return count(fields(d.plan).days, "天的菜单", "还没排菜单");
    case "generate_weekly_plan": return count(d.days, "天的菜单，已保存", "没排出来");
    case "get_today_summary": return count(d.meals, "餐", "今天还没有记录");
    case "get_household_members": return count(d.members, "位家人", "没有登记家人");
    case "get_user_profile": {
      const known = [when("过敏：", names(list(d.allergies))), when("忌口：", names(list(d.avoidFoods)))].filter(Boolean);
      return known.length ? clip(known.join("，")) : "没有过敏和忌口记录";
    }
    default: return WRITE_TOOLS.has(toolName) ? "已保存" : "";
  }
}
