/** 库存数量的读取与一餐用量估计。菜谱几乎都没写用量，这里全是估计值。 */
import type { IngredientItem } from "../types/diet.js";
import { mainIngredientsOf } from "./mainIngredients.js";
import { ingredientMatched } from "./recipeMatcher.js";

const AMOUNT = /^(\d+(?:\.\d+)?)(\s*)(千克|公斤|kg|克|g|斤|两|毫升|ml|升|l|个|枚|只|颗|根|条|块|片|盒|袋|包|把|棵|朵|瓣|罐|瓶|份)$/i;
const GRAMS: Record<string, number> = { 千克: 1000, 公斤: 1000, kg: 1000, 斤: 500, 两: 50, 克: 1, g: 1 };
const MILLILITRES: Record<string, number> = { 升: 1000, l: 1000, 毫升: 1, ml: 1 };
const PACKAGE = /^(盒|袋|包|罐|瓶)$/;
const EGG = /^(土|柴|草|鲜|笨)?鸡?蛋$|^鸭蛋$|^鹌鹑蛋$/;
/** 一次很少用完的东西：蛋、米面干货、奶制品。 */
export const LASTS = /蛋$|^米$|大米|糙米|糯米|^小米$|面条|挂面|面粉|意面|粉丝|粉条|燕麦|吐司|面包|年糕|饺子|馄饨|牛奶|黄油|芝士|奶酪/;
/** 剩这么一点就当用完，避免留下"20克"的零头。 */
const NEGLIGIBLE_GRAMS = 50;

export const round = (value: number): number => Number(value.toFixed(2));

export function parseAmount(amount: string | undefined): { value: number; gap: string; unit: string } | null {
  const match = AMOUNT.exec(amount?.trim() ?? "");
  if (!match || !(Number(match[1]) > 0)) return null;
  return { value: Number(match[1]), gap: match[2]!, unit: match[3]! };
}

/** 单位换算；"斤"和"个"这类换算不了的返回 undefined。 */
export function convertAmount(value: number, from: string, to: string): number | undefined {
  const [a, b] = [from.trim().toLowerCase(), to.trim().toLowerCase()];
  if (a === b) return value;
  for (const table of [GRAMS, MILLILITRES]) if (table[a] && table[b]) return round(value * table[a] / table[b]);
  return undefined;
}

/** 估计一餐用量；拿不准（例如一盒鸡蛋用了几分之几）返回 undefined。 */
export function estimateUsed(name: string, value: number, unit: string): number | undefined {
  const key = unit.toLowerCase();
  const lasts = LASTS.test(name.trim());
  if (GRAMS[key]) {
    const total = value * GRAMS[key];
    const used = lasts ? 200 : 300;
    return total - used < NEGLIGIBLE_GRAMS ? value : round(used / GRAMS[key]);
  }
  if (MILLILITRES[key]) return Math.min(value, round(250 / MILLILITRES[key]));
  if (PACKAGE.test(unit) && lasts) return undefined;
  if (/片|朵|瓣/.test(unit)) return value;
  return Math.min(value, EGG.test(name.trim()) ? 2 : 1);
}

/** 同一样有几份时，先用名字完全一致的，再用先到期的。 */
export function byUseOrder(ingredient: string): (a: IngredientItem, b: IngredientItem) => number {
  return (a, b) => Number(b.name === ingredient) - Number(a.name === ingredient)
    || (a.expiresAt ?? "9999").localeCompare(b.expiresAt ?? "9999");
}

/**
 * 预估做完一顿后还剩什么，用来往后排几天的菜。
 * 只扣写了数量的主料；没写数量的不知道有多少，当作还有。
 */
export function stockAfterCooking(items: readonly IngredientItem[], ingredients: readonly string[]): IngredientItem[] {
  let left = [...items];
  for (const main of mainIngredientsOf(ingredients)) {
    const item = left.filter((entry) => ingredientMatched(main, [entry.name])).sort(byUseOrder(main))[0];
    const amount = parseAmount(item?.amount);
    const used = item && amount ? estimateUsed(item.name, amount.value, amount.unit) : undefined;
    if (!item || !amount || used === undefined) continue;
    left = used >= amount.value
      ? left.filter((entry) => entry !== item)
      : left.map((entry) => entry === item ? { ...item, amount: `${round(amount.value - used)}${amount.gap}${amount.unit}` } : entry);
  }
  return left;
}
