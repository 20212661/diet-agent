/**
 * "今晚吃什么"一键推荐：点选手边主料 + 累不累，直接给 1 个首选和 2 个备选。
 *
 * 不调用大模型，也不要求先录库存；只读，不改库存、清单或任务状态。
 * 过敏/忌口/设备/时间沿用现有硬过滤（matchRecipes + recipeBlockReason），
 * 本模块只负责挑选：优先用上点选的主料、避开最近吃过的、三道之间有变化。
 */
import * as store from "../store/index.js";
import { todayDate } from "../store/shared.js";
import { isAvailable, type IngredientItem, type RecipeRecord } from "../types/diet.js";
import { recipeBlockReason } from "../recipes/executionConstraints.js";
import { normalizeIngredientId } from "../recipes/ingredientTaxonomy.js";
import { learnFromFeedback } from "../recipes/learnedPreference.js";
import { isMainIngredient, mainIngredientsOf } from "../recipes/mainIngredients.js";
import { ingredientMatched, matchRecipes, type MatchRecipeResult } from "../recipes/recipeMatcher.js";
import { rejectedRecipeIdsForUser } from "../tasks/taskStateService.js";
import { advancePrepOf, buildSchedule, clockLabel, parseEatAt, type AdvancePrep, type DinnerSchedule } from "./dinnerSchedule.js";
import { unwantedRecipeIds } from "./dishFeedback.js";
import { diningProfileForMatching, resolveDiningMembers } from "./household.js";

/** 累的时候主动操作不超过这个时长。 */
const TIRED_ACTIVE_MINUTES = 15;
/** 最近几天吃过的菜不再推荐。 */
const RECENT_DAYS = 3;
const ALTERNATIVE_COUNT = 2;
/** 没说买菜要多久时，按下单后这么久送到估算；页面上可以改。 */
export const DEFAULT_SHOPPING_MINUTES = 45;

export interface TonightRequest {
  /** 点选或手填的主料。 */
  have?: readonly string[];
  tired?: boolean;
  /** "换一批"时已经看过的菜谱 ID。 */
  excludeRecipeIds?: readonly string[];
  /** 开饭时间 "HH:MM"；不填则从现在顺推最早几点能吃。 */
  eatAt?: string;
  /** 缺主料时多久能买到（分钟）；null 表示今晚不买菜。 */
  shoppingMinutes?: number | null;
}

export interface TonightDish {
  id: string;
  name: string;
  activeMinutes: number;
  totalMinutes: number;
  /** 用到的现有主料（点选 + 库存），沿用用户自己的叫法。 */
  uses: string[];
  /** 还需要买的主料；alreadyListed 表示已在采购清单。 */
  missing: Array<{ name: string; alreadyListed: boolean }>;
  /** 没在库存里登记的常备调料，提醒确认即可。 */
  checkPantry: string[];
  ingredients: string[];
  steps: string[];
  /** 从评价里学到的加分理由。 */
  why: string[];
  schedule: DinnerSchedule;
  /** 标称总时长之外的提前准备（泡发、腌制、吐沙）。 */
  advancePrep?: AdvancePrep;
}

export interface TonightResult {
  dishes: TonightDish[];
  /** 本次避开的过敏原与忌口（全部用餐成员的并集）。 */
  avoided: string[];
  /** 没有结果时说明原因；不拿用不上所选食材的菜凑数。 */
  emptyReason?: string;
}

/** 按日期给同分的菜一个稳定的小扰动：同一天结果不变，隔天不会总是同一道。 */
function dailyJitter(date: string, recipeId: string, range: number): number {
  let hash = 0;
  for (const char of `${date}:${recipeId}`) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return (hash % 1000) / 1000 * range;
}

function recentDates(date: string): string[] {
  return Array.from({ length: RECENT_DAYS }, (_, index) => {
    const day = new Date(`${date}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() - index);
    return day.toISOString().slice(0, 10);
  });
}

/** 导入菜谱的文字里残留的图片链接和 Markdown 标记不展示。 */
function plainText(value: string): string {
  return value
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .trim();
}

/** 购物用的短名："老豆腐（推荐北豆腐）" → "老豆腐"。 */
function shortName(ingredient: string): string {
  const text = plainText(ingredient);
  return text.replace(/[（(].*$/, "").split(/或者?/)[0]!.replace(/(一个|\s*\d+\s*[个只根块克g]+)$/, "").trim() || text;
}

function mainIds(recipe: RecipeRecord): Set<string> {
  return new Set(mainIngredientsOf(recipe.ingredients).map(normalizeIngredientId));
}

function overlap(a: Set<string>, b: Set<string>): number {
  const shared = [...a].filter((id) => b.has(id)).length;
  return shared / Math.max(1, Math.min(a.size, b.size));
}

interface Timing {
  schedule: DinnerSchedule;
  feasible: boolean;
  advancePrep?: AdvancePrep;
}

function toDish(match: MatchRecipeResult, ownedNames: readonly string[], listedNames: string[], timing: Timing, why: string[]): TonightDish {
  const { recipe, ingredientReadiness } = match;
  const missing = ingredientReadiness.filter((item) => item.status !== "owned");
  const mains = mainIngredientsOf(recipe.ingredients);
  return {
    id: recipe.id,
    name: recipe.name,
    activeMinutes: recipe.activeMinutes,
    totalMinutes: recipe.totalMinutes,
    uses: [...new Set(ownedNames.filter((name) => mains.some((ingredient) => ingredientMatched(ingredient, [name]))))],
    missing: missing.filter((item) => isMainIngredient(item.ingredient))
      .map((item) => ({ name: shortName(item.ingredient), alreadyListed: ingredientMatched(item.ingredient, listedNames) })),
    checkPantry: missing.filter((item) => !isMainIngredient(item.ingredient)).map((item) => shortName(item.ingredient)),
    ingredients: recipe.ingredients.map(plainText).filter(Boolean),
    steps: recipe.steps.map(plainText).filter(Boolean),
    why,
    schedule: timing.schedule,
    ...(timing.advancePrep ? { advancePrep: { ...timing.advancePrep, step: plainText(timing.advancePrep.step) } } : {}),
  };
}

export function recommendTonight(userId: string, request: TonightRequest = {}, now = new Date()): TonightResult {
  const date = todayDate(now);
  const selected = [...new Set((request.have ?? []).map((name) => name.trim()).filter(Boolean))];
  const kitchen = store.getKitchenProfile(userId);
  const inventory = store.getIngredientInventory(userId);
  const dining = resolveDiningMembers(userId);
  const profile = diningProfileForMatching(userId, dining);
  const timeLimit = request.tired ? Math.min(TIRED_ACTIVE_MINUTES, kitchen.maxActiveMinutes) : kitchen.maxActiveMinutes;
  const avoided = [...new Set([...(profile.allergies ?? []), ...(profile.avoidFoods ?? [])])];

  const owned: IngredientItem[] = [
    ...inventory.availableIngredients.filter(isAvailable),
    ...selected.map((name) => ({ name, status: "available" as const })),
  ];
  const shoppingMinutes = request.shoppingMinutes === undefined ? DEFAULT_SHOPPING_MINUTES : request.shoppingMinutes;
  const eatAt = request.eatAt ? parseEatAt(request.eatAt, now) : undefined;
  if (request.eatAt && !eatAt) {
    return { dishes: [], avoided, emptyReason: `${request.eatAt} 已经过了，换个开饭时间，或者清空时间按现在开始算。` };
  }
  const listedNames = inventory.shoppingList.filter((item) => item.status === "planned").map((item) => item.name);
  const excluded = new Set(request.excludeRecipeIds ?? []);
  const recentlyEaten = new Set(recentDates(date).flatMap((day) =>
    store.getMealLogsByDate(userId, day).flatMap((meal) => meal.foods.map((food) => food.name.trim()))));

  const dinnerRecipes = store.getRecipeBookForUser(userId).filter((recipe) => recipe.mealTypes.includes("dinner"));
  const feedback = store.getCookingFeedback(userId);
  const learned = learnFromFeedback(feedback, dinnerRecipes);
  const unwanted = unwantedRecipeIds(feedback, dinnerRecipes);
  const eligible = matchRecipes({
    recipes: dinnerRecipes,
    rejectedRecipeIds: rejectedRecipeIdsForUser(userId),
    availableIngredients: owned,
    // 待购的还没到手，不能当成今晚就能用；只在结果里标出已在清单上
    shoppingList: [],
    kitchenProfile: kitchen,
    userProfile: profile,
    diningMembers: dining,
    feedback,
    timeLimitMinutes: timeLimit,
    energyLevel: request.tired ? "low" : undefined,
    date,
  }).filter(({ recipe }) => !excluded.has(recipe.id) && !unwanted.has(recipe.id) && !recentlyEaten.has(recipe.name)
    && !recipeBlockReason(recipe, kitchen, profile, timeLimit));

  const timingOf = (match: MatchRecipeResult): Timing => {
    const advancePrep = advancePrepOf(match.recipe);
    const needsShopping = mainIngredientsOf(match.missingIngredients).length > 0;
    const { schedule, feasible } = buildSchedule({
      totalMinutes: match.recipe.totalMinutes,
      advanceMinutes: advancePrep?.minutes ?? 0,
      shoppingMinutes: needsShopping ? shoppingMinutes ?? 0 : 0,
    }, now, eatAt);
    return {
      schedule,
      ...(advancePrep ? { advancePrep } : {}),
      feasible: feasible && !(needsShopping && shoppingMinutes === null)
        // 没说几点开饭就是想马上做：加上泡发腌制后仍要在总时长上限内
        && (eatAt !== undefined || !advancePrep || match.recipe.totalMinutes + advancePrep.minutes <= kitchen.maxTotalMinutes),
    };
  };
  const selectedHits = (recipe: RecipeRecord) => {
    const mains = mainIngredientsOf(recipe.ingredients);
    return selected.filter((name) => mains.some((ingredient) => ingredientMatched(ingredient, [name]))).length;
  };
  // 手边什么都没有时全库几乎同分，扰动放大一些，不然每天都是那几道
  const jitterRange = owned.length > 0 ? 5 : 16;
  const usable = eligible
    .map((match) => ({ match, ids: mainIds(match.recipe), hits: selectedHits(match.recipe), timing: timingOf(match) }))
    // 点选了主料就必须用上至少一样，否则等于没听用户的
    .filter(({ hits }) => selected.length === 0 || hits > 0);
  const candidates = usable
    // 来不及买、来不及泡的菜直接不出现，剩下的都是赶得上的
    .filter(({ timing }) => timing.feasible)
    .map((entry) => ({
      ...entry,
      score: entry.match.score + entry.hits * 8 + dailyJitter(date, entry.match.recipe.id, jitterRange)
        // 没说几点开饭就是现在想吃：马上能做的排在要先等买菜的前面
        - (!eatAt && entry.timing.schedule.orderBy ? 15 : 0),
    }));

  const picked: typeof candidates = [];
  while (picked.length < 1 + ALTERNATIVE_COUNT) {
    const rest = candidates.filter((entry) => !picked.includes(entry));
    if (rest.length === 0) break;
    // 备选与已选的主料越像扣分越多，避免三道都是同一种菜
    const value = (entry: typeof candidates[number]) =>
      entry.score - 16 * Math.max(0, ...picked.map((other) => overlap(entry.ids, other.ids)));
    picked.push(rest.reduce((best, entry) => (value(entry) > value(best) ? entry : best)));
  }

  return {
    dishes: picked.map(({ match, timing }) => toDish(match, owned.map((item) => item.name), listedNames, timing, learned.adjust(match.recipe).pros)),
    avoided,
    ...(picked.length === 0 ? { emptyReason: explainEmpty() } : {}),
  };

  /** 说清楚是没有这类菜、都看过了，还是被时间/设备/过敏挡住了。 */
  function explainEmpty(): string {
    const label = selected.join("、");
    if (usable.length > 0) return explainTooLate();
    const related = dinnerRecipes.filter((recipe) => selected.length === 0 || selectedHits(recipe) > 0);
    if (related.length === 0) return `菜谱库里没有用到${label}的晚饭。换一样食材试试。`;
    const reasons = new Map<string, number>();
    for (const recipe of related) {
      const reason = recipeBlockReason(recipe, kitchen, profile, timeLimit);
      if (reason) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
    const blocked = [...reasons.values()].reduce((sum, count) => sum + count, 0);
    if (blocked < related.length) return "符合条件的菜都看过了，或者最近刚吃过。换几样食材，或重新开始。";
    const [topReason] = [...reasons].sort((a, b) => b[1] - a[1])[0]!;
    return `有 ${related.length} 道${label ? `用到${label}的` : ""}菜，但今晚都做不了，最常见的原因：${topReason}`
      + (/耗时/.test(topReason) ? `当前上限是主动操作 ${timeLimit} 分钟、总共 ${kitchen.maxTotalMinutes} 分钟，可以在厨房设置里调整。` : "");
  }

  /** 有合适的菜但时间不够：说清最早几点能吃，而不是只说没有。 */
  function explainTooLate(): string {
    const withoutShopping = usable.filter(({ match }) => mainIngredientsOf(match.missingIngredients).length === 0);
    const pool = shoppingMinutes === null ? withoutShopping : usable;
    if (pool.length === 0 && excluded.size > 0) return "不用买菜就能做的都看过了。改成可以买菜，或重新开始。";
    if (pool.length === 0) return "不买菜的话，手边的主料还凑不齐一道。多选几样，或者改成可以买菜。";
    const fastest = pool.map(({ match }) => {
      const advanceMinutes = advancePrepOf(match.recipe)?.minutes ?? 0;
      const needsShopping = mainIngredientsOf(match.missingIngredients).length > 0;
      const { schedule } = buildSchedule({ totalMinutes: match.recipe.totalMinutes, advanceMinutes, shoppingMinutes: needsShopping ? shoppingMinutes ?? 0 : 0 }, now);
      return { name: match.recipe.name, needsShopping, readyAt: new Date(schedule.eatAt) };
    }).reduce((best, item) => (item.readyAt < best.readyAt ? item : best));
    return `${eatAt ? `${clockLabel(eatAt)} 开饭来不及了` : "这些菜都要提前泡发或腌制"}。剩下的菜里最快的是${fastest.name}，${fastest.needsShopping ? "算上买菜，" : ""}最早 ${clockLabel(fastest.readyAt)} 能吃。`;
  }
}
