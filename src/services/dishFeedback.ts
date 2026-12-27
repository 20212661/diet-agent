/** 做完菜后的一键评价：保存、删除、列出，以及找出还没评价的上一顿。 */
import * as store from "../store/index.js";
import { getDatabase } from "../store/database.js";
import { todayDate } from "../store/shared.js";
import type { CookingFeedback, RecipeRecord } from "../types/diet.js";
import { feedbackMatcher, isLiked, latestReviews, learnFromFeedback } from "../recipes/learnedPreference.js";

const ASK_WITHIN_DAYS = 3;
const MAX_REVIEWS = 30;

export interface DishReviewInput {
  /** true 还想做；false 不想再做；null 没表态。 */
  again: boolean | null;
  tooTiring: boolean;
  tooManyDishes: boolean;
}

export interface TasteSummary {
  /** 最近做完、还没评价的一道菜。 */
  pending?: { useId: string; recipeId: string; name: string };
  /** 从评价里归纳出、正在影响排序的结论。 */
  facts: string[];
  /** 每道菜最近一次评价；hidden 表示今晚推荐不再出现。 */
  reviews: Array<{ recipeId: string; name: string; labels: string[]; hidden: boolean }>;
}

/** 说过不想再做的菜，"今晚吃什么"直接不出现。 */
export function unwantedRecipeIds(feedback: readonly CookingFeedback[], recipes: readonly RecipeRecord[]): Set<string> {
  return new Set(latestReviews(feedback, recipes).filter(({ item }) => item.wouldCookAgain === false).map(({ recipe }) => recipe.id));
}

function labelsOf(item: CookingFeedback): string[] {
  return [
    item.wouldCookAgain === false ? "不想再做" : isLiked(item) ? "好吃，还想做" : "",
    item.rating != null ? `${item.rating} 分` : "",
    item.tooTiring ? "太累" : "",
    item.tooManyDishes ? "洗碗太多" : "",
  ].filter(Boolean);
}

export function getTasteSummary(userId: string, now = new Date()): TasteSummary {
  const recipes = store.getRecipeBookForUser(userId);
  const feedback = store.getCookingFeedback(userId);
  const latest = latestReviews(feedback, recipes);
  const use = getDatabase().prepare(`SELECT id, recipe_ids_json, created_at FROM stock_uses
    WHERE user_id = ? AND undone_at IS NULL AND created_at >= ? ORDER BY created_at DESC LIMIT 1`)
    .get(userId, new Date(now.getTime() - ASK_WITHIN_DAYS * 86_400_000).toISOString()) as { id: string; recipe_ids_json: string; created_at: string } | undefined;
  const cooked = use && recipes.find((recipe) => recipe.id === (JSON.parse(use.recipe_ids_json) as string[])[0]);
  const reviewed = cooked && (latest.find(({ recipe }) => recipe.id === cooked.id)?.item.createdAt ?? "") >= use.created_at;
  return {
    ...(cooked && !reviewed ? { pending: { useId: use.id, recipeId: cooked.id, name: cooked.name } } : {}),
    facts: learnFromFeedback(feedback, recipes, now).facts,
    reviews: latest.map(({ recipe, item }) => ({
      recipeId: recipe.id, name: recipe.name, labels: labelsOf(item), hidden: item.wouldCookAgain === false,
    })).filter((review) => review.labels.length > 0).slice(0, MAX_REVIEWS),
  };
}

export function saveDishReview(userId: string, recipeId: string, review: DishReviewInput): void {
  const recipe = store.getRecipeBookForUser(userId).find((entry) => entry.id === recipeId);
  if (!recipe) throw new Error("找不到这道菜谱。");
  if (review.again === null && !review.tooTiring && !review.tooManyDishes) throw new Error("请至少选一项。");
  // 同一天重新评价就是改主意，替换掉当天从网页点的那条；对话里记的评分和备注保留
  for (const item of store.getCookingFeedback(userId)) {
    if (item.recipeId === recipeId && item.rating == null && !item.note && item.actualActiveMinutes == null && item.actualTotalMinutes == null
      && todayDate(new Date(item.createdAt)) === todayDate()) store.deleteCookingFeedback(userId, item.id);
  }
  store.addCookingFeedback({
    userId, recipeId, recipeName: recipe.name, tooTiring: review.tooTiring, tooManyDishes: review.tooManyDishes,
    ...(review.again === null ? {} : { wouldCookAgain: review.again }),
  });
}

/** 删除一道菜的全部评价，它带来的排序影响随之消失。返回删除条数。 */
export function forgetDishReviews(userId: string, recipeId: string): number {
  const recipes = store.getRecipeBookForUser(userId);
  const recipe = recipes.find((entry) => entry.id === recipeId);
  if (!recipe) return 0;
  const matches = feedbackMatcher(recipes);
  const own = store.getCookingFeedback(userId).filter((item) =>
    matches(item, recipe) && recipes.filter((entry) => matches(item, entry)).length === 1);
  for (const item of own) store.deleteCookingFeedback(userId, item.id);
  return own.length;
}
