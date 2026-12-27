/**
 * 对话里"做完了一道菜"：记晚餐、扣库存、标记周计划完成，可一起撤销。
 *
 * 用量必须由用户说出或确认：有库存主料没交代，或模型填的数字在对话里找不到依据，
 * 都只返回待确认的清单，不写任何数据（见 usageEvidence）。这是代码层的约束，不依赖模型是否听话。
 */
import * as store from "../store/index.js";
import { getDatabase } from "../store/database.js";
import { generateId, todayDate } from "../store/shared.js";
import { convertAmount } from "../recipes/stockEstimate.js";
import { ingredientMatched } from "../recipes/recipeMatcher.js";
import type { RecipeRecord } from "../types/diet.js";
import { addDays, mondayOf } from "../utils/date.js";
import { unconfirmedUsage, withProposed, type ConversationEvent } from "./usageEvidence.js";
import { confirmStockUse, findStockUse, previewStockUse, undoStockUse, type StockUseChoice, type StockUseMode, type StockUseRow } from "./stockUse.js";

/** 多久以前的记录还能在对话里撤销。 */
const UNDO_DAYS = 7;

export interface DishUsage {
  name: string;
  /** 用了多少，按 unit；不给 unit 时按库存里的单位。 */
  used?: number;
  unit?: string;
  /** 说不清数量时：all 用完了，left 还剩，none 没用到。 */
  result?: StockUseMode;
}

export type FindDishResult = { status: "found"; recipe: RecipeRecord } | { status: "ambiguous"; names: string[] } | { status: "not_found" };

export function findDish(userId: string, dish: string): FindDishResult {
  const text = dish.trim();
  const book = store.getRecipeBookForUser(userId);
  const exact = book.find((recipe) => recipe.id === text) ?? book.find((recipe) => recipe.name === text);
  if (exact) return { status: "found", recipe: exact };
  const partial = text.length >= 2 ? book.filter((recipe) => recipe.name.includes(text) || text.includes(recipe.name)) : [];
  if (partial.length === 1) return { status: "found", recipe: partial[0]! };
  return partial.length > 1 ? { status: "ambiguous", names: partial.slice(0, 8).map((recipe) => recipe.name) } : { status: "not_found" };
}

export type FinishDishResult =
  | Exclude<FindDishResult, { status: "found" }>
  | { status: "future_date" }
  | { status: "already_done"; name: string }
  | { status: "needs_usage"; name: string; recipeId: string; items: StockUseRow[]; problems: string[] }
  | { status: "saved"; name: string; summary: string[]; mealLogged: boolean; planCompleted: boolean };

function toChoices(rows: readonly StockUseRow[], usage: readonly DishUsage[]): { choices: StockUseChoice[]; problems: string[] } {
  const problems: string[] = [];
  const choices = new Map<string, StockUseChoice>();
  for (const entry of usage) {
    const row = rows.find((item) => item.name === entry.name.trim()) ?? rows.find((item) => ingredientMatched(item.name, [entry.name]));
    if (!row) { problems.push(`库存里没有和这道菜对应的"${entry.name}"`); continue; }
    if (entry.used === undefined) {
      if (entry.result) choices.set(row.id, { id: row.id, mode: entry.result });
      continue;
    }
    if (!Number.isFinite(entry.used) || entry.used < 0) { problems.push(`${row.name}的用量无效`); continue; }
    if (row.total === undefined) { problems.push(`${row.name}没有记录数量，只能说用完、还剩或没用到`); continue; }
    const used = convertAmount(entry.used, entry.unit ?? row.unit!, row.unit!);
    if (used === undefined) { problems.push(`${row.name}库存按"${row.unit}"记，不能换算"${entry.unit}"`); continue; }
    if (used > row.total) { problems.push(`${row.name}库存只有 ${row.amount}`); continue; }
    choices.set(row.id, { id: row.id, used });
  }
  return { choices: [...choices.values()], problems };
}

export function finishDish(userId: string, input: { dish: string; date?: string; usage?: readonly DishUsage[]; events: readonly ConversationEvent[] }): FinishDishResult {
  const found = findDish(userId, input.dish);
  if (found.status !== "found") return found;
  const { recipe } = found;
  const date = input.date ?? todayDate();
  if (date > todayDate()) return { status: "future_date" };
  if (findStockUse(userId, { recipeId: recipe.id, since: date, until: date })) return { status: "already_done", name: recipe.name };

  const plan = store.getWeeklyPlan(userId, mondayOf(date));
  const planDay = plan?.days.find((day) => day.date === date && day.mainRecipe.id === recipe.id && !day.completed && !day.executionBlockedReason);
  const recipeIds = [recipe.id, ...(planDay?.sideRecipe ? [planDay.sideRecipe.id] : [])];
  const name = [recipe.name, ...(planDay?.sideRecipe ? [planDay.sideRecipe.name] : [])].join(" + ");
  const preview = previewStockUse(userId, recipeIds, date)!;
  if (preview.alreadyUpdated) return { status: "already_done", name };
  const { choices, problems } = toChoices(preview.items, input.usage ?? []);
  const answered = new Set(choices.map((choice) => choice.id));
  const pending = preview.items.filter((item) => item.mode !== "none" && !answered.has(item.id));
  const dishNames = [input.dish.trim(), recipe.name, ...(planDay?.sideRecipe ? [planDay.sideRecipe.name] : [])];
  const unconfirmed = unconfirmedUsage({ events: input.events, recipeId: recipe.id, dishNames, rows: preview.items, choices });
  if (unconfirmed.length > 0) problems.push(`${unconfirmed.join("、")}的用量用户没有说过，也还没有确认`);
  if (pending.length > 0 || problems.length > 0) {
    return { status: "needs_usage", name, recipeId: recipe.id, items: withProposed(preview.items, choices), problems };
  }

  return getDatabase().transaction((): FinishDishResult => {
    const logged = store.getMealLogsByDate(userId, date).some((meal) => meal.mealType === "dinner" && meal.foods.some((food) => food.name.trim() === recipe.name));
    const meal = logged ? undefined : store.addMealLog({
      userId, date, mealType: "dinner", note: "来自对话：做完了",
      foods: [recipe.name, ...(planDay?.sideRecipe ? [planDay.sideRecipe.name] : [])].map((food) => ({ name: food, amount: "1份" })),
    });
    const completed = planDay && plan
      ? store.setWeeklyPlanDayCompleted(userId, plan.weekStartDate, date, recipe.id, plan.updatedAt, true).status === "updated"
      : false;
    const { summary } = confirmStockUse(userId, {
      recipeIds, date, items: choices, inventoryUpdatedAt: preview.inventoryUpdatedAt,
      ...(meal ? { mealLogId: meal.id } : {}),
      ...(completed ? { planKey: `${plan!.weekStartDate}/${date}/${recipe.id}` } : {}),
    });
    return { status: "saved", name, summary, mealLogged: Boolean(meal), planCompleted: completed };
  })();
}

export type UndoFinishResult =
  | { status: "not_found" }
  | { status: "undone"; name: string; date: string; restored: number; skipped: string[]; mealRemoved: boolean; planReopened: boolean };

/** 撤销最近一次；说了菜名就撤销那道菜最近一次。 */
export function undoFinishedDish(userId: string, dish?: string): UndoFinishResult | Exclude<FindDishResult, { status: "found" }> {
  const found = dish?.trim() ? findDish(userId, dish) : undefined;
  if (found && found.status !== "found") return found;
  const today = todayDate();
  const use = findStockUse(userId, { recipeId: found?.recipe.id, since: addDays(today, -UNDO_DAYS), until: today });
  if (!use) return { status: "not_found" };
  return getDatabase().transaction((): UndoFinishResult => {
    const undone = undoStockUse(userId, { id: use.id })!;
    const mealRemoved = undone.mealLogId ? store.undoMealLog(userId, undone.mealLogId, generateId("undo")).undone : false;
    let planReopened = false;
    if (use.planKey) {
      const [weekStartDate, date, recipeId] = use.planKey.split("/") as [string, string, string];
      const plan = store.getWeeklyPlan(userId, weekStartDate);
      planReopened = plan !== undefined
        && store.setWeeklyPlanDayCompleted(userId, weekStartDate, date, recipeId, plan.updatedAt, false).status === "updated";
    }
    const book = store.getRecipeBookForUser(userId);
    const name = use.recipeIds.map((id) => book.find((recipe) => recipe.id === id)?.name).filter(Boolean).join(" + ");
    return { status: "undone", name, date: use.date, restored: undone.restored, skipped: undone.skipped, mealRemoved, planReopened };
  })();
}
