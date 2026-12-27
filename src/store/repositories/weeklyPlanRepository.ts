import { assessFoodSafety } from "../../recipes/foodSafety.js";
import { recipeBlockReason } from "../../recipes/executionConstraints.js";
import { isAvailableOn, type IngredientReadiness, type WeeklyDayPlan, type WeeklyPlan } from "../../types/diet.js";
import { computeIngredientReadiness } from "../../recipes/recipeMatcher.js";
import { getRecipeBookForUser } from "./userRecipeRepository.js";
import { getIngredientInventory } from "./inventoryRepository.js";
import { getKitchenProfile } from "./kitchenProfileRepository.js";
import { getUserProfile } from "./userProfileRepository.js";
import { getDatabase } from "../database.js";
import { nowISO, parseJsonArray, stringifyJson, todayDate } from "../shared.js";
import { getMealLogsByDate } from "./mealRepository.js";
import { listHouseholdMembers } from "./householdMemberRepository.js";
import { mergeDiningProfile, resolveDiningRefs, selfMemberFromProfile, toDiningMember } from "../../services/diningMembers.js";
import { resurfaceDismissedWarnings, resurfaceReason } from "../../recipes/allergenResurface.js";
import { isTraceableNutrition } from "../../nutrition/nutritionEstimate.js";
import { isMainIngredient, OPTIONAL_INGREDIENT } from "../../recipes/mainIngredients.js";
import { normalizeIngredientId } from "../../recipes/ingredientTaxonomy.js";
import { shortName } from "../../recipes/recipeText.js";
import { stockAfterCooking } from "../../recipes/stockEstimate.js";
import { mondayOf } from "../../utils/date.js";
import { mealFitsTimeLimits } from "../../recipes/mealTiming.js";

function getMondayOfWeek(): string {
  return mondayOf(todayDate());
}

export function upsertWeeklyPlan(userId: string, weekStartDate: string, days: WeeklyDayPlan[], diningMembers?: string[], keepStatusDates: readonly string[] = []): WeeklyPlan {
  const db = getDatabase();
  const now = nowISO();
  const row = db.prepare(
    "SELECT created_at, updated_at FROM weekly_plans WHERE user_id = ? AND week_start_date = ?"
  ).get(userId, weekStartDate) as { created_at: string; updated_at: string } | undefined;
  const updatedAt = row ? nextUpdatedAt(row.updated_at) : now;
  const plan: WeeklyPlan = {
    userId, weekStartDate, days, status: "active",
    ...(diningMembers && diningMembers.length > 0 ? { diningMembers } : {}),
    createdAt: row?.created_at ?? now, updatedAt,
  };
  db.transaction(() => {
    db.prepare(`
      INSERT INTO weekly_plans (user_id, week_start_date, days_json, status, dining_members_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, week_start_date) DO UPDATE SET
        days_json = excluded.days_json, status = excluded.status,
        dining_members_json = excluded.dining_members_json, updated_at = excluded.updated_at
    `).run(userId, weekStartDate, stringifyJson(days), "active",
      plan.diningMembers ? stringifyJson(plan.diningMembers) : null, plan.createdAt, updatedAt);
    // 保留的日子（已完成的）不清掉完成状态
    db.prepare(`DELETE FROM weekly_plan_day_status WHERE user_id = ? AND week_start_date = ?
      AND date NOT IN (SELECT value FROM json_each(?))`).run(userId, weekStartDate, stringifyJson([...keepStatusDates]));
  })();
  return plan;
}

/** 保存时的原样，不做重校验：给重新生成时保留已完成的日子用，不能直接展示。 */
export function getStoredWeeklyPlan(userId: string, weekStartDate: string): { days: WeeklyDayPlan[] } | undefined {
  const row = getDatabase().prepare("SELECT days_json FROM weekly_plans WHERE user_id = ? AND week_start_date = ? AND status = 'active'")
    .get(userId, weekStartDate) as { days_json: string } | undefined;
  return row ? { days: parseJsonArray<WeeklyDayPlan>(row.days_json) } : undefined;
}

export function getWeeklyPlan(userId: string, weekStartDate?: string): WeeklyPlan | undefined {
  const row = getDatabase().prepare(`
    SELECT * FROM weekly_plans
    WHERE user_id = ? AND week_start_date = ? AND status = 'active'
  `).get(userId, weekStartDate ?? getMondayOfWeek()) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  const inventory = getIngredientInventory(userId);
  const recipeBook = getRecipeBookForUser(userId);
  const recipesById = new Map(recipeBook.map((recipe) => [recipe.id, recipe]));
  const kitchen = getKitchenProfile(userId);
  // 读取时重校验：按计划保存时的用餐成员重放过敏/忌口并集（已删除成员的引用被忽略）
  const savedProfile = getUserProfile(userId);
  const savedDining = resolveDiningRefs(
    [selfMemberFromProfile(savedProfile), ...listHouseholdMembers(userId).map(toDiningMember)],
    parseJsonArray<string>(row.dining_members_json as string | null),
  ).members;
  const profile = mergeDiningProfile(savedProfile, savedDining);
  // 被忽略的过敏原警告命中未确认的用餐成员：与过敏冲突同样拦截（理由写明成员）
  const blockedReasonById = new Map(recipeBook.flatMap((recipe) => {
    if (!recipe.dismissedAllergenWarnings?.length) return [];
    const resurfaced = resurfaceDismissedWarnings(recipe.dismissedAllergenWarnings, savedDining);
    return resurfaced.length > 0 ? [[recipe.id, resurfaced.map((warning) => resurfaceReason(warning)).join(" ")]] : [];
  }));
  const safeRecipeIds = new Set(recipeBook
    .filter((recipe) => !blockedReasonById.has(recipe.id))
    .filter((recipe) => !recipeBlockReason(recipe, kitchen, profile)).map((recipe) => recipe.id));
  const today = todayDate();
  // 往后几天的备料要扣掉前几天会用掉的，否则 2 个鸡蛋会显示够做一周
  let stock = inventory.availableIngredients;
  const toBuy = new Map<string, { name: string; meals: number }>();
  const checkPantry = new Map<string, string>();
  const days = parseJsonArray<WeeklyDayPlan>(row.days_json as string).map((day) => {
    const completion = getDatabase().prepare(`
      SELECT completed_at FROM weekly_plan_day_status
      WHERE user_id = ? AND week_start_date = ? AND date = ? AND recipe_id = ?
    `).get(userId, row.week_start_date, day.date, day.mainRecipe.id) as { completed_at: string } | undefined;
    const dinnerLogs = getMealLogsByDate(userId, day.date).some((log) => log.mealType === "dinner");
    const currentMain = recipesById.get(day.mainRecipe.id);
    const currentSide = day.sideRecipe ? recipesById.get(day.sideRecipe.id) : undefined;
    const mainSafe = safeRecipeIds.has(day.mainRecipe.id);
    const sideSafe = Boolean(day.sideRecipe && safeRecipeIds.has(day.sideRecipe.id)
      && currentMain && currentSide && mealFitsTimeLimits(currentMain, currentSide, kitchen));
    const upcoming = mainSafe && !completion && !dinnerLogs && day.date >= today;
    const readiness: IngredientReadiness[] = (() => {
      if (!mainSafe) return [];
      const main = recipesById.get(day.mainRecipe.id);
      const side = sideSafe && day.sideRecipe ? recipesById.get(day.sideRecipe.id) : undefined;
      return main
        ? computeIngredientReadiness(
          [...main.ingredients, ...(side?.ingredients ?? [])],
          (upcoming ? stock : inventory.availableIngredients).filter((item) => isAvailableOn(item, day.date)),
          inventory.shoppingList,
          day.date,
        )
        : day.ingredientReadiness ?? day.missingIngredients.map((ingredient) => ({ ingredient, status: "to_add_to_list" as const }));
    })();
    const dayToBuy = new Map<string, string>();
    if (upcoming) {
      for (const { ingredient, status } of readiness) {
        if (status !== "to_add_to_list" || OPTIONAL_INGREDIENT.test(ingredient)) continue;
        const id = normalizeIngredientId(ingredient);
        if (isMainIngredient(ingredient)) dayToBuy.set(id, shortName(ingredient));
        else if (!checkPantry.has(id)) checkPantry.set(id, shortName(ingredient));
      }
      for (const [id, name] of dayToBuy) toBuy.set(id, { name: toBuy.get(id)?.name ?? name, meals: (toBuy.get(id)?.meals ?? 0) + 1 });
      stock = stockAfterCooking(stock, readiness.filter((item) => item.status === "owned").map((item) => item.ingredient));
    }
    const mainRecipe = {
      ...day.mainRecipe,
      ...(currentMain ? { activeMinutes: currentMain.activeMinutes, totalMinutes: currentMain.totalMinutes } : {}),
      name: mainSafe ? day.mainRecipe.name : "需重新安排",
      nutrition: isTraceableNutrition(day.mainRecipe.nutrition) ? day.mainRecipe.nutrition : undefined,
      estimatedCalories: undefined,
    };
    return {
      ...day,
      mainRecipe,
      sideRecipe: mainSafe && sideSafe && currentSide ? { id: currentSide.id, name: currentSide.name,
        activeMinutes: currentSide.activeMinutes, totalMinutes: currentSide.totalMinutes } : undefined,
      staplesSuggestion: day.staplesSuggestion.split(/[或、，,]/).filter((staple) =>
        assessFoodSafety([staple], profile).status === "clear").join("或") || "主食建议待核实",
      executionBlockedReason: mainSafe
        ? undefined
        : blockedReasonById.get(day.mainRecipe.id)
          ?? "当前过敏、忌口、厨房设备或时间条件与计划生成时不同，请选择符合条件的候选或重新生成计划。",
      ingredientReadiness: readiness,
      missingIngredients: readiness.filter((item) => item.status !== "owned").map((item) => item.ingredient),
      ...(upcoming ? { toBuy: [...dayToBuy.values()] } : {}),
      completed: mainSafe && Boolean(completion),
      hasDinnerLog: dinnerLogs,
      completedAt: mainSafe ? completion?.completed_at : undefined,
    };
  });
  return {
    userId: row.user_id as string,
    weekStartDate: row.week_start_date as string,
    days,
    status: row.status as WeeklyPlan["status"],
    ...(row.dining_members_json ? { diningMembers: parseJsonArray<string>(row.dining_members_json as string) } : {}),
    shopping: { toBuy: [...toBuy.values()], checkPantry: [...checkPantry.values()] },
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

export type WeeklyPlanMutationResult =
  | { status: "updated"; plan: WeeklyPlan }
  | { status: "conflict"; plan?: WeeklyPlan }
  | { status: "not_found" };

function nextUpdatedAt(previous: string): string {
  const value = Date.parse(previous);
  return new Date(Math.max(Date.now(), Number.isFinite(value) ? value + 1 : 0)).toISOString();
}

export function replaceWeeklyPlanDayMainRecipe(
  userId: string,
  weekStartDate: string,
  date: string,
  expectedUpdatedAt: string,
  dayPatch: Pick<WeeklyDayPlan, "mainRecipe" | "sideRecipe" | "staplesSuggestion" | "reasons" | "missingIngredients" | "ingredientReadiness">,
): WeeklyPlanMutationResult {
  const db = getDatabase();
  const result = db.transaction(() => {
    const row = db.prepare(`SELECT * FROM weekly_plans WHERE user_id = ? AND week_start_date = ? AND status = 'active'`)
      .get(userId, weekStartDate) as Record<string, unknown> | undefined;
    if (!row) return { status: "not_found" } as const;
    if (row.updated_at !== expectedUpdatedAt) return { status: "conflict" } as const;
    const days = parseJsonArray<WeeklyDayPlan>(row.days_json as string);
    const index = days.findIndex((day) => day.date === date);
    if (index < 0) return { status: "not_found" } as const;
    days[index] = { ...days[index]!, ...dayPatch, completed: false, completedAt: undefined };
    // A completion belongs to a specific selected recipe. Clearing the date also prevents a later switch-back inheriting it.
    db.prepare("DELETE FROM weekly_plan_day_status WHERE user_id = ? AND week_start_date = ? AND date = ?")
      .run(userId, weekStartDate, date);
    const updatedAt = nextUpdatedAt(row.updated_at as string);
    db.prepare("UPDATE weekly_plans SET days_json = ?, updated_at = ? WHERE user_id = ? AND week_start_date = ?")
      .run(stringifyJson(days), updatedAt, userId, weekStartDate);
    return { status: "updated", updatedAt } as const;
  })();
  if (result.status === "conflict") return { status: "conflict", plan: getWeeklyPlan(userId, weekStartDate) };
  if (result.status === "not_found") return result;
  const plan = getWeeklyPlan(userId, weekStartDate);
  return plan ? { status: "updated", plan } : { status: "not_found" };
}

export function setWeeklyPlanDayCompleted(
  userId: string,
  weekStartDate: string,
  date: string,
  recipeId: string,
  expectedUpdatedAt: string,
  completed: boolean,
): WeeklyPlanMutationResult {
  const db = getDatabase();
  const result = db.transaction(() => {
    const row = db.prepare(`SELECT * FROM weekly_plans WHERE user_id = ? AND week_start_date = ? AND status = 'active'`)
      .get(userId, weekStartDate) as Record<string, unknown> | undefined;
    if (!row) return { status: "not_found" } as const;
    if (row.updated_at !== expectedUpdatedAt) return { status: "conflict" } as const;
    const days = parseJsonArray<WeeklyDayPlan>(row.days_json as string);
    const targetDay = days.find((day) => day.date === date && day.mainRecipe.id === recipeId);
    if (!targetDay) return { status: "conflict" } as const;
    if (completed) {
      const kitchen = getKitchenProfile(userId);
      const baseProfile = getUserProfile(userId);
      const dining = resolveDiningRefs(
        [selfMemberFromProfile(baseProfile), ...listHouseholdMembers(userId).map(toDiningMember)],
        parseJsonArray<string>(row.dining_members_json as string | null),
      ).members;
      const profile = mergeDiningProfile(baseProfile, dining);
      const recipe = getRecipeBookForUser(userId).find((r) => r.id === recipeId);
      if (!recipe || recipeBlockReason(recipe, kitchen, profile)
        || resurfaceDismissedWarnings(recipe.dismissedAllergenWarnings, dining).length > 0) {
        return { status: "conflict" } as const;
      }
      db.prepare(`INSERT INTO weekly_plan_day_status (user_id, week_start_date, date, recipe_id, completed_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, week_start_date, date, recipe_id)
        DO UPDATE SET completed_at = excluded.completed_at`).run(userId, weekStartDate, date, recipeId, nowISO());
    } else {
      db.prepare(`DELETE FROM weekly_plan_day_status WHERE user_id = ? AND week_start_date = ? AND date = ? AND recipe_id = ?`)
        .run(userId, weekStartDate, date, recipeId);
    }
    const updatedAt = nextUpdatedAt(row.updated_at as string);
    db.prepare("UPDATE weekly_plans SET updated_at = ? WHERE user_id = ? AND week_start_date = ?")
      .run(updatedAt, userId, weekStartDate);
    return { status: "updated", updatedAt } as const;
  })();
  if (result.status === "conflict") return { status: "conflict", plan: getWeeklyPlan(userId, weekStartDate) };
  if (result.status === "not_found") return result;
  const plan = getWeeklyPlan(userId, weekStartDate);
  return plan ? { status: "updated", plan } : { status: "not_found" };
}

export function clearWeeklyPlan(userId: string, weekStartDate?: string): boolean {
  const result = getDatabase().prepare(`
    UPDATE weekly_plans SET status = 'archived', updated_at = ?
    WHERE user_id = ? AND week_start_date = ? AND status = 'active'
  `).run(nowISO(), userId, weekStartDate ?? getMondayOfWeek());
  return result.changes > 0;
}
