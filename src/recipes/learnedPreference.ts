/**
 * 从做菜反馈里归纳规律，推广到相似的菜。纯函数，不调用大模型。
 *
 * 原则：
 * - 同一道菜只看最近一次反馈，改主意了以最新的为准；
 * - 至少两道不同的菜指向同一结论才推广，一次抱怨只影响那一道；
 * - 只调整排序，过敏、忌口、设备等硬过滤不受影响；
 * - 每条结论都能用一句话说给用户听。
 */
import type { CookingFeedback, RecipeRecord } from "../types/diet.js";
import { normalizeIngredientId } from "./ingredientTaxonomy.js";
import { mainIngredientsOf } from "./mainIngredients.js";

/** 只学最近三个月，口味和忙闲都会变。 */
const LEARN_DAYS = 90;
const MIN_EVIDENCE = 2;
/** 太泛的标签学不出口味。 */
const GENERIC_TASTES = new Set(["下饭", "家常", "快手", "鲜", "原味"]);
/** 主动操作低于这个时长的菜不算费事。 */
const EASY_MINUTES = 10;

export interface LearnedPreference {
  /** 给用户看的结论。 */
  facts: string[];
  /** pros 是 reasons 里的加分理由，用来告诉用户为什么推荐。 */
  adjust(recipe: RecipeRecord): { delta: number; reasons: string[]; pros: string[] };
}

/** 反馈对应的菜谱：先按 ID，再按完整菜名；都对不上时才接受包含关系（对话里常说简称）。 */
export function feedbackMatcher(recipes: readonly RecipeRecord[]): (feedback: CookingFeedback, recipe: RecipeRecord) => boolean {
  const ids = new Set(recipes.map((recipe) => recipe.id));
  const names = new Set(recipes.map((recipe) => recipe.name));
  return (feedback, recipe) => {
    if (feedback.recipeId && ids.has(feedback.recipeId)) return feedback.recipeId === recipe.id;
    const name = feedback.recipeName?.trim();
    if (!name) return false;
    return names.has(name) ? name === recipe.name : name.includes(recipe.name) || recipe.name.includes(name);
  };
}

export const isLiked = (item: CookingFeedback): boolean => item.wouldCookAgain ?? (item.rating != null && item.rating >= 4);
/** 嫌累、嫌洗碗而不想再做，不代表不爱吃这个食材。 */
const dislikesTaste = (item: CookingFeedback): boolean =>
  (item.wouldCookAgain === false || (item.rating != null && item.rating <= 2)) && !item.tooTiring && !item.tooManyDishes;

function median(values: number[]): number {
  return [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)]!;
}

const shortName = (name: string): string => name.replace(/[（(].*$/, "").trim();

/** 每道菜最近一次评价，新的在前。简称对上好几道菜时说不清是哪道，不算。 */
export function latestReviews(feedback: readonly CookingFeedback[], recipes: readonly RecipeRecord[]): Array<{ item: CookingFeedback; recipe: RecipeRecord }> {
  const matches = feedbackMatcher(recipes);
  const latest = new Map<string, { item: CookingFeedback; recipe: RecipeRecord }>();
  for (const item of [...feedback].sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
    const related = recipes.filter((recipe) => matches(item, recipe));
    if (related.length === 1 && !latest.has(related[0]!.id)) latest.set(related[0]!.id, { item, recipe: related[0]! });
  }
  return [...latest.values()];
}

export function learnFromFeedback(feedback: readonly CookingFeedback[], recipes: readonly RecipeRecord[], now = new Date()): LearnedPreference {
  const since = now.getTime() - LEARN_DAYS * 86_400_000;
  const entries = latestReviews(feedback, recipes).filter(({ item }) => Date.parse(item.createdAt) >= since);
  const facts: string[] = [];

  const tiring = entries.filter(({ item }) => item.tooTiring);
  const effortLimit = tiring.length ? Math.max(EASY_MINUTES, median(tiring.map(({ recipe }) => recipe.activeMinutes))) : Infinity;
  // 同样费事但说过还想做的，是反证
  const fineWithEffort = entries.filter(({ item, recipe }) => isLiked(item) && !item.tooTiring && recipe.activeMinutes >= effortLimit).length;
  const tiringCount = tiring.length - fineWithEffort;
  const effortPenalty = tiringCount >= MIN_EVIDENCE ? Math.min(15, tiringCount * 5) : 0;
  if (effortPenalty) facts.push(`有 ${tiring.length} 道菜你说太累，要动手 ${effortLimit} 分钟以上的菜往后排`);

  const messy = entries.filter(({ item }) => item.tooManyDishes).length;
  const messyPenalty = messy >= MIN_EVIDENCE ? Math.min(10, messy * 4) : 0;
  if (messyPenalty) facts.push(`有 ${messy} 道菜你说洗碗太多，少洗碗的菜往前排`);

  const count = (features: (recipe: RecipeRecord) => Map<string, string>) => {
    const totals = new Map<string, { label: string; liked: number; disliked: number }>();
    for (const { item, recipe } of entries) {
      const liked = isLiked(item);
      if (!liked && !dislikesTaste(item)) continue;
      for (const [key, label] of features(recipe)) {
        const total = totals.get(key) ?? { label, liked: 0, disliked: 0 };
        total[liked ? "liked" : "disliked"] += 1;
        totals.set(key, total);
      }
    }
    return new Map([...totals].filter(([, { liked, disliked }]) => Math.abs(liked - disliked) >= MIN_EVIDENCE));
  };
  const mainsOf = (recipe: RecipeRecord) => new Map(mainIngredientsOf(recipe.ingredients).map((name) => [normalizeIngredientId(name), shortName(name)]));
  const tastesOf = (recipe: RecipeRecord) => new Map((recipe.tasteTags ?? []).filter((tag) => !GENERIC_TASTES.has(tag)).map((tag) => [tag, tag]));
  const learned = [
    { features: mainsOf, totals: count(mainsOf), describe: (label: string) => `用${label}的菜` },
    { features: tastesOf, totals: count(tastesOf), describe: (label: string) => `${label}口味的菜` },
  ];
  for (const { totals, describe } of learned) {
    for (const { label, liked, disliked } of totals.values()) {
      facts.push(liked > disliked ? `你喜欢${describe(label)}，往前排` : `你不太喜欢${describe(label)}，往后排`);
    }
  }

  return {
    facts,
    adjust(recipe) {
      let delta = 0;
      const cons: string[] = [];
      const pros: string[] = [];
      if (effortPenalty && recipe.activeMinutes >= effortLimit) {
        delta -= effortPenalty;
        cons.push("你最近常说太累，这道比较费事");
      }
      if (messyPenalty) {
        const easyToClean = (recipe.preferenceTags ?? []).some((tag) => tag.includes("少洗碗"));
        delta += easyToClean ? messyPenalty / 2 : -messyPenalty / 2;
        if (easyToClean) pros.push("你嫌洗碗多，这道少洗碗");
      }
      let taste = 0;
      for (const { features, totals, describe } of learned) {
        for (const key of features(recipe).keys()) {
          const total = totals.get(key);
          if (!total) continue;
          const net = total.liked - total.disliked;
          taste += Math.sign(net) * Math.min(9, Math.abs(net) * 3);
          (net > 0 ? pros : cons).push(`${net > 0 ? "你喜欢" : "你不太喜欢"}${describe(total.label)}`);
        }
      }
      return { delta: delta + Math.max(-12, Math.min(12, taste)), reasons: [...pros, ...cons], pros };
    },
  };
}
