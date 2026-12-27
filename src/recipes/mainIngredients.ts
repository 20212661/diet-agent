/**
 * 主料判定：区分"决定今晚能不能做这道菜"的食材，与厨房常备的油盐酱醋、葱姜蒜。
 *
 * 只影响推荐排序、配菜筛选和展示分组；过敏判断永远看完整食材列表，不经过这里。
 */
import { normalizeIngredientId } from "./ingredientTaxonomy.js";

const PANTRY_IDS = new Set([
  "salt", "sugar", "honey", "water", "drinking_water", "water_or_stock",
  "cooking_oil", "vegetable_oil", "peanut_oil", "olive_oil", "corn_oil", "rapeseed_oil", "sesame_oil", "chili_oil",
  "soy_sauce", "oyster_sauce", "vinegar", "aromatic_vinegar", "cooking_wine", "htc_cooking_wine",
  "tomato_paste", "chili_sauce", "sesame_paste", "mustard", "wasabi", "garlic_sauce",
  "starch", "corn_starch", "potato_starch", "pea_starch", "baking_powder", "yeast",
  "chicken_essence", "msg", "pepper_powder", "black_pepper", "chili_powder", "cumin_powder",
  "five_spice_powder", "thirteen_spice", "peppercorn", "star_anise", "bay_leaf", "cassia_bark",
  "stir_fry_seasoning", "meat_flavoring", "salt_baked_chicken_powder",
  "scallion", "ginger", "garlic", "chili", "cilantro", "sesame",
]);

/** 与常备调料同 ID、但本身是一道菜的主料（分类表按过敏口径合并，这里要拆开）。 */
const MAIN_DESPITE_ID = /^(蒜苗|蒜苔|蒜薹|尖椒|青辣椒)/;
/** 菜谱里标着"可选"却放在必需食材里的条目。 */
export const OPTIONAL_INGREDIENT = /可选|可不加|可不放|可以不放|不吃辣/;
/** 小米辣会被别名"小米"归到主食。 */
const FRESH_CHILI = /^(干)?小米[辣椒]/;

export function isMainIngredient(name: string): boolean {
  if (OPTIONAL_INGREDIENT.test(name)) return false;
  // 只看括号前的名字："白砂糖（中和西红柿的酸味）"是糖，不是番茄
  const text = name.trim().replace(/[（(].*$/, "").trim() || name.trim();
  if (FRESH_CHILI.test(text) || /锅$/.test(text)) return false;
  if (MAIN_DESPITE_ID.test(text)) return true;
  return !PANTRY_IDS.has(normalizeIngredientId(text));
}

export function mainIngredientsOf(ingredients: readonly string[]): string[] {
  return ingredients.filter(isMainIngredient);
}
