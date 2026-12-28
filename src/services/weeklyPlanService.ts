import * as store from "../store/index.js";
import { matchRecipes, computeIngredientReadiness, type MatchRecipeResult } from "../recipes/recipeMatcher.js";
import { rejectedRecipeIdsForUser } from "../tasks/taskStateService.js";
import { assessFoodSafety } from "../recipes/foodSafety.js";
import { recipeBlockReason } from "../recipes/executionConstraints.js";
import { mealFitsTimeLimits } from "../recipes/mealTiming.js";
import { todayDate } from "../store/shared.js";
import type { IngredientItem, WeeklyDayPlan, WeeklyPlan } from "../types/diet.js";
import { diningProfileForMatching, resolveDiningMembers } from "./household.js";

/** 按 userId 查菜谱：自己的导入 + 全局库（跨用户隔离）。 */
export function findRecipe(userId: string, recipeId: string) {
  return store.getRecipeBookForUser(userId).find((recipe) => recipe.id === recipeId);
}

export function getWeeklyPlanAlternatives(userId: string, weekStartDate: string, date: string) {
  const plan = store.getWeeklyPlan(userId, weekStartDate);
  const day = plan?.days.find((item) => item.date === date);
  if (!plan || !day) return { status: "not_found" as const };
  const kitchen = store.getKitchenProfile(userId);
  const inventory = store.getIngredientInventory(userId);
  const matches = getSafeMatches(userId, day, plan.days, inventory.availableIngredients, inventory.shoppingList, plan.diningMembers);
  return {
    status: "ok" as const,
    updatedAt: plan.updatedAt,
    currentRecipeId: day.mainRecipe.id,
    alternatives: matches.filter((match) => match.recipe.id !== day.mainRecipe.id).slice(0, 8).map((match) => ({
      recipe: match.recipe,
      reasons: match.reasons,
      ingredientReadiness: computeIngredientReadiness(match.recipe.ingredients, inventory.availableIngredients, inventory.shoppingList, date),
    })),
    kitchen,
  };
}

export function replacePlanDayRecipe(
  userId: string,
  weekStartDate: string,
  date: string,
  expectedUpdatedAt: string,
  recipeId: string,
) {
  const plan = store.getWeeklyPlan(userId, weekStartDate);
  if (!plan) return { status: "not_found" as const };
  if (plan.updatedAt !== expectedUpdatedAt) return { status: "conflict" as const, plan };
  const day = plan.days.find((item) => item.date === date);
  if (!day) return { status: "not_found" as const };
  const inventory = store.getIngredientInventory(userId);
  const matches = getSafeMatches(userId, day, plan.days, inventory.availableIngredients, inventory.shoppingList, plan.diningMembers);
  const candidate = matches.find((match) => match.recipe.id === recipeId);
  if (!candidate || recipeId === day.mainRecipe.id) return { status: "invalid_recipe" as const };
  const sideRecipe = day.sideRecipe
    ? matches.find((match) => match.recipe.id === day.sideRecipe!.id)?.recipe
    : undefined;
  const side = sideRecipe && sideRecipe.id !== candidate.recipe.id
    && mealFitsTimeLimits(candidate.recipe, sideRecipe, store.getKitchenProfile(userId)) ? sideRecipe : undefined;
  const ingredientReadiness = computeIngredientReadiness(
    [...candidate.recipe.ingredients, ...(side?.ingredients ?? [])],
    inventory.availableIngredients,
    inventory.shoppingList,
    date,
  );
  const replaceProfile = diningProfileForMatching(userId, resolveDiningMembers(userId, plan.diningMembers));
  const safeStaples = (candidate.recipe.staples ?? []).filter((staple) =>
    assessFoodSafety([staple], replaceProfile).status === "clear"
  );
  const safeDefaultStaples = ["米饭", "面条", "馒头"].filter((staple) =>
    assessFoodSafety([staple], replaceProfile).status === "clear"
  );
  const patch: Pick<WeeklyDayPlan, "mainRecipe" | "sideRecipe" | "staplesSuggestion" | "reasons" | "missingIngredients" | "ingredientReadiness"> = {
    mainRecipe: {
      id: candidate.recipe.id,
      name: candidate.recipe.name,
      activeMinutes: candidate.recipe.activeMinutes,
      totalMinutes: candidate.recipe.totalMinutes,
      nutrition: candidate.recipe.nutrition,
    },
    sideRecipe: side ? { id: side.id, name: side.name, activeMinutes: side.activeMinutes, totalMinutes: side.totalMinutes } : undefined,
    staplesSuggestion: safeStaples.length ? safeStaples.join("或") : safeDefaultStaples.join("或") || "主食建议待核实",
    reasons: candidate.reasons.slice(0, 3),
    ingredientReadiness,
    missingIngredients: ingredientReadiness.filter((item) => item.status !== "owned").map((item) => item.ingredient),
  };
  return store.replaceWeeklyPlanDayMainRecipe(userId, weekStartDate, date, expectedUpdatedAt, patch);
}

/** 某一天能换成的菜，已过滤过敏、设备、时间和本周重复，按分数从高到低。 */
export function replacementMatches(userId: string, plan: WeeklyPlan, day: WeeklyDayPlan): MatchRecipeResult[] {
  const inventory = store.getIngredientInventory(userId);
  return getSafeMatches(userId, day, plan.days, inventory.availableIngredients, inventory.shoppingList, plan.diningMembers);
}

/** 对调同一周里两天的菜。已完成、已有晚餐记录或已过去的日子不能动。 */
export function swapPlanDays(userId: string, weekStartDate: string, dates: readonly [string, string], expectedUpdatedAt: string) {
  const plan = store.getWeeklyPlan(userId, weekStartDate);
  const stored = store.getStoredWeeklyPlan(userId, weekStartDate)?.days;
  if (!plan || !stored) return { status: "not_found" as const };
  if (plan.updatedAt !== expectedUpdatedAt) return { status: "conflict" as const, plan };
  const [first, second] = dates.map((date) => plan.days.find((day) => day.date === date));
  if (!first || !second || first === second) return { status: "not_found" as const };
  const today = todayDate();
  if ([first, second].some((day) => day.date < today || day.completed || day.hasDinnerLog || day.executionBlockedReason)) return { status: "settled" as const };
  const byDate = new Map(stored.map((day) => [day.date, day]));
  const move = (from: string, to: WeeklyDayPlan): WeeklyDayPlan => ({ ...byDate.get(from)!, date: to.date, dayOfWeek: to.dayOfWeek });
  const days = stored.map((day) => day.date === first.date ? move(second.date, day) : day.date === second.date ? move(first.date, day) : day);
  store.upsertWeeklyPlan(userId, weekStartDate, days, plan.diningMembers, days.map((day) => day.date).filter((date) => !dates.includes(date)));
  return { status: "updated" as const, plan: store.getWeeklyPlan(userId, weekStartDate)! };
}

function getSafeMatches(
  userId: string,
  day: WeeklyDayPlan,
  days: WeeklyDayPlan[],
  ownedItems: IngredientItem[],
  shoppingItems: IngredientItem[],
  diningMemberRefs?: string[],
): MatchRecipeResult[] {
  const kitchen = store.getKitchenProfile(userId);
  const usedIds = new Set(days.filter((item) => item.date !== day.date).map((item) => item.mainRecipe.id));
  // 换菜/备选按计划保存时的用餐成员重放并集（ignore：成员已删除则跳过，不抛错）
  const dining = resolveDiningMembers(userId, diningMemberRefs);
  const profile = diningProfileForMatching(userId, dining);
  return matchRecipes({
    recipes: store.getRecipeBookForUser(userId),
    rejectedRecipeIds: rejectedRecipeIdsForUser(userId),
    date: day.date,
    availableIngredients: ownedItems,
    shoppingList: shoppingItems,
    kitchenProfile: kitchen,
    userProfile: profile,
    diningMembers: dining,
    feedback: store.getCookingFeedback(userId),
    timeLimitMinutes: kitchen.maxActiveMinutes,
  }).filter((match) => !usedIds.has(match.recipe.id)
    && !recipeBlockReason(match.recipe, kitchen, profile));
}
