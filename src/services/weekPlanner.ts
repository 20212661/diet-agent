/**
 * 一周晚饭的排法：页面一键生成和对话工具共用，不调用大模型。
 *
 * 逐天挑分最高的菜，但和单独推荐一顿不同：
 * - 前一天用掉的库存，后一天不能再用；
 * - 主菜、配菜一周内不重复，相邻几天的主料尽量错开；
 * - 上周排过、最近吃过的往后排，重新生成时换一批。
 * 过敏/忌口/设备/时间沿用现有硬过滤，找不到合适的菜就空着那天，不拿不合格的凑数。
 */
import * as store from "../store/index.js";
import { todayDate } from "../store/shared.js";
import { recipeBlockReason } from "../recipes/executionConstraints.js";
import { assessFoodSafety } from "../recipes/foodSafety.js";
import { normalizeIngredientId } from "../recipes/ingredientTaxonomy.js";
import { mainIngredientsOf } from "../recipes/mainIngredients.js";
import { mealFitsTimeLimits } from "../recipes/mealTiming.js";
import { computeIngredientReadiness, ingredientMatched, matchRecipes } from "../recipes/recipeMatcher.js";
import { stockAfterCooking } from "../recipes/stockEstimate.js";
import { rejectedRecipeIdsForUser } from "../tasks/taskStateService.js";
import { isAvailableOn, type IngredientItem, type RecipeRecord, type UserProfile, type WeeklyDayPlan, type WeeklyPlan } from "../types/diet.js";
import { addDays, dayOfWeek, mondayOf } from "../utils/date.js";
import { advancePrepOf } from "./dinnerSchedule.js";
import { unwantedRecipeIds } from "./dishFeedback.js";
import { diningProfileForMatching, resolveDiningMembers } from "./household.js";
import { dailyJitter, mainIds, overlap, TIRED_ACTIVE_MINUTES } from "./tonightService.js";

/** 清汤、白粥、一盘青菜当主菜不顶饱，往后排但不排除。 */
const FILLING = /肉|鸡|鸭|鹅|鱼|鳕|鳝|虾|蟹|贝|蛤|蛏|鱿|排骨|肋排|牛腩|羊|培根|火腿|腊肠|香肠|蛋|豆腐|豆干|腐竹|饺子|馄饨/;
const VARIETY_DAYS = 2;

export interface WeekPlanRequest {
  /** 要排的日期，按先后顺序。 */
  dates: readonly string[];
  tiredDates?: ReadonlySet<string>;
  preferredStyles?: readonly string[];
  /** 用餐成员引用；不传为全家。 */
  diningMembers?: readonly string[];
  /** 本周已经定下、不重排的日子（例如做完的），新菜要避开它们。 */
  fixedDays?: readonly WeeklyDayPlan[];
  /** 尽量不再出现的菜：重新生成时传上一版。 */
  avoidRecipeIds?: ReadonlySet<string>;
  /** 每次生成不同的扰动种子。 */
  seed?: string;
}

function staplesFor(main: RecipeRecord, side: RecipeRecord | undefined, profile: Partial<UserProfile>): string {
  const isSafe = (staple: string) => assessFoodSafety([staple], profile).status === "clear";
  const unverified = "主食待核实（请核对食材与产品标签）";
  const suggested = main.staples?.length ? main.staples : side?.staples ?? [];
  return (suggested.length > 0 ? suggested : ["米饭", "面条", "馒头"]).filter(isSafe).join("或") || unverified;
}

function recentlyEatenNames(userId: string, before: string): Set<string> {
  return new Set(Array.from({ length: 7 }, (_, index) => addDays(before, -index)).flatMap((date) =>
    store.getMealLogsByDate(userId, date).flatMap((meal) => meal.foods.map((food) => food.name.trim()))));
}

/** 只计算不保存。 */
export function planWeekDays(userId: string, request: WeekPlanRequest): WeeklyDayPlan[] {
  const kitchen = store.getKitchenProfile(userId);
  const inventory = store.getIngredientInventory(userId);
  const dining = resolveDiningMembers(userId, request.diningMembers, { onUnresolved: "strict" });
  const profile = diningProfileForMatching(userId, dining);
  const feedback = store.getCookingFeedback(userId);
  const recipes = store.getRecipeBookForUser(userId).filter((recipe) => recipe.mealTypes.includes("dinner"));
  const byId = new Map(recipes.map((recipe) => [recipe.id, recipe]));
  const unwanted = unwantedRecipeIds(feedback, recipes);
  const rejectedRecipeIds = rejectedRecipeIdsForUser(userId);
  const fixedDays = request.fixedDays ?? [];
  const firstDate = request.dates[0];
  if (!firstDate) return [];
  const today = todayDate();
  const eaten = recentlyEatenNames(userId, firstDate < today ? firstDate : today);
  const lastWeek = new Set((store.getStoredWeeklyPlan(userId, addDays(mondayOf(firstDate), -7))?.days ?? []).map((day) => day.mainRecipe.id));

  const usedIds = new Set(fixedDays.flatMap((day) => [day.mainRecipe.id, ...(day.sideRecipe ? [day.sideRecipe.id] : [])]));
  const mainsByDate = new Map(fixedDays.flatMap((day) => {
    const recipe = byId.get(day.mainRecipe.id);
    return recipe ? [[day.date, mainIds(recipe)] as const] : [];
  }));
  const mainCounts = new Map<string, number>();
  let stock: IngredientItem[] = inventory.availableIngredients;
  const days: WeeklyDayPlan[] = [];

  for (const date of request.dates) {
    const tired = request.tiredDates?.has(date) ?? false;
    const timeLimit = tired ? Math.min(TIRED_ACTIVE_MINUTES, kitchen.maxActiveMinutes) : kitchen.maxActiveMinutes;
    const available = stock.filter((item) => isAvailableOn(item, date));
    const matches = matchRecipes({
      recipes,
      rejectedRecipeIds,
      date,
      availableIngredients: available,
      shoppingList: inventory.shoppingList,
      kitchenProfile: kitchen,
      userProfile: profile,
      diningMembers: dining,
      feedback,
      timeLimitMinutes: timeLimit,
      energyLevel: tired ? "low" : "normal",
      desiredStyle: request.preferredStyles?.join("、") || undefined,
    }).filter(({ recipe }) => !unwanted.has(recipe.id) && !recipeBlockReason(recipe, kitchen, profile, timeLimit));

    const ranked = matches.map((match) => {
      const { recipe } = match;
      const ids = mainIds(recipe);
      let score = match.score + dailyJitter(`${date}:${request.seed ?? ""}`, recipe.id, available.length > 0 ? 6 : 16);
      for (const [other, otherIds] of mainsByDate) {
        const gap = Math.abs(Date.parse(other) - Date.parse(date)) / 86_400_000;
        score -= overlap(ids, otherIds) * (gap <= VARIETY_DAYS ? 20 : 10);
      }
      if (!mainIngredientsOf(recipe.ingredients).some((name) => FILLING.test(name))) score -= 16;
      if (lastWeek.has(recipe.id) || eaten.has(recipe.name)) score -= 15;
      if (request.avoidRecipeIds?.has(recipe.id)) score -= 20;
      return { match, score };
    }).sort((a, b) => b.score - a.score);

    if (ranked.length === 0) continue;
    // 过敏忌口很多时能做的菜可能不够七道：宁可重复也别空着，但轮着来
    const timesUsed = (id: string) => mainCounts.get(id) ?? (usedIds.has(id) ? 1 : 0);
    const picked = ranked.reduce((best, entry) => timesUsed(entry.match.recipe.id) < timesUsed(best.match.recipe.id) ? entry : best);
    const main = picked.match.recipe;
    mainCounts.set(main.id, timesUsed(main.id) + 1);
    usedIds.add(main.id);
    mainsByDate.set(date, mainIds(main));

    const leftNames = stockAfterCooking(available, main.ingredients).map((item) => item.name);
    const side = matches.map((match) => match.recipe)
      .filter((recipe) => !usedIds.has(recipe.id)
        && (recipe.vegetables ?? []).length > 0
        && overlap(mainIds(recipe), mainIds(main)) === 0
        // 配菜只用现成的主料，不为它专门去买
        && mainIngredientsOf(recipe.ingredients).every((ingredient) => ingredientMatched(ingredient, leftNames))
        && main.activeMinutes + recipe.activeMinutes <= timeLimit
        && mealFitsTimeLimits(main, recipe, kitchen))
      .sort((a, b) => a.dishCount - b.dishCount || a.activeMinutes - b.activeMinutes)[0];
    if (side) usedIds.add(side.id);

    const ingredients = [...main.ingredients, ...(side?.ingredients ?? [])];
    const ingredientReadiness = computeIngredientReadiness(ingredients, available, inventory.shoppingList, date);
    stock = stockAfterCooking(stock, ingredientReadiness.filter((item) => item.status === "owned").map((item) => item.ingredient));
    const advance = advancePrepOf(main);
    days.push({
      dayOfWeek: dayOfWeek(date),
      date,
      mainRecipe: { id: main.id, name: main.name, activeMinutes: main.activeMinutes, totalMinutes: main.totalMinutes, nutrition: main.nutrition },
      sideRecipe: side ? { id: side.id, name: side.name, activeMinutes: side.activeMinutes, totalMinutes: side.totalMinutes } : undefined,
      staplesSuggestion: staplesFor(main, side, profile),
      reasons: [...(advance ? [`要提前约 ${advance.minutes} 分钟泡发或腌制`] : []), ...picked.match.reasons].slice(0, 3),
      missingIngredients: ingredientReadiness.filter((item) => item.status !== "owned").map((item) => item.ingredient),
      ingredientReadiness,
      completed: false,
    });
  }
  return days;
}

export interface GenerateWeekRequest {
  weekStartDate: string;
  /** 页面上看到的那一版；没有计划时为 null。 */
  expectedUpdatedAt: string | null;
  skipDates?: readonly string[];
  tiredDates?: readonly string[];
}

export type GenerateWeekResult =
  | { status: "saved"; plan: WeeklyPlan; emptyDates: string[] }
  | { status: "conflict"; plan?: WeeklyPlan }
  | { status: "nothing_to_plan" }
  | { status: "no_match"; reason: string };

/** 页面"一键生成"：只排今天及以后的日子，已过去、已完成或已有晚餐记录的原样保留。 */
export function generateWeekPlan(userId: string, request: GenerateWeekRequest): GenerateWeekResult {
  const { weekStartDate } = request;
  const current = store.getWeeklyPlan(userId, weekStartDate);
  if ((current?.updatedAt ?? null) !== request.expectedUpdatedAt) return { status: "conflict", ...(current ? { plan: current } : {}) };
  const today = todayDate();
  const settled = new Set((current?.days ?? []).filter((day) => day.date < today || day.completed || day.hasDinnerLog).map((day) => day.date));
  const stored = store.getStoredWeeklyPlan(userId, weekStartDate)?.days ?? [];
  const kept = stored.filter((day) => settled.has(day.date));
  const replaced = stored.filter((day) => !settled.has(day.date));
  const skip = new Set(request.skipDates ?? []);
  const dates = Array.from({ length: 7 }, (_, index) => addDays(weekStartDate, index))
    .filter((date) => date >= today && !settled.has(date) && !skip.has(date));
  if (dates.length === 0) return { status: "nothing_to_plan" };

  const diningMembers = resolveDiningMembers(userId).map((member) => member.memberId);
  const planned = planWeekDays(userId, {
    dates, tiredDates: new Set(request.tiredDates ?? []), fixedDays: kept,
    avoidRecipeIds: new Set(replaced.map((day) => day.mainRecipe.id)),
    seed: current?.updatedAt,
  });
  if (planned.length === 0) {
    const kitchen = store.getKitchenProfile(userId);
    return { status: "no_match", reason: `按现在的过敏忌口、设备和时间上限（动手 ${kitchen.maxActiveMinutes} 分钟、总共 ${kitchen.maxTotalMinutes} 分钟），没有能做的晚饭。原来的计划没有改动。` };
  }
  const days = [...kept, ...planned].sort((a, b) => a.date.localeCompare(b.date));
  store.upsertWeeklyPlan(userId, weekStartDate, days, diningMembers, kept.map((day) => day.date));
  const plannedDates = new Set(planned.map((day) => day.date));
  return { status: "saved", plan: store.getWeeklyPlan(userId, weekStartDate)!, emptyDates: dates.filter((date) => !plannedDates.has(date)) };
}

/** 把这一周还缺的主料一次加进采购清单。 */
export function addWeekShopping(userId: string, weekStartDate: string, expectedUpdatedAt: string, items: readonly string[]) {
  const plan = store.getWeeklyPlan(userId, weekStartDate);
  if (!plan || plan.updatedAt !== expectedUpdatedAt) return { status: "conflict" as const, plan };
  const eligible = new Set(plan.shopping?.toBuy.map((item) => item.name));
  // 同一种东西的不同写法只买一份
  const wanted = [...new Map(items.map((name) => [normalizeIngredientId(name), name])).values()];
  if (wanted.length === 0 || items.some((name) => !eligible.has(name))) return { status: "invalid_items" as const };
  const inventory = store.upsertIngredientInventory(userId, { shoppingList: wanted.map((name) => ({ name, status: "planned" as const })) });
  return { status: "updated" as const, inventory, plan: store.getWeeklyPlan(userId, weekStartDate) };
}
