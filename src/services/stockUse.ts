/**
 * 做完一道菜后更新库存：列出用到的库存主料并预填估计用量，用户确认后一次写入，可撤销。
 *
 * 菜谱几乎都没写用量，所以这里只给估计值，绝不在用户没看到的情况下扣减。
 * 调料、葱姜蒜不参与（见 mainIngredients）。
 */
import * as store from "../store/index.js";
import { generateId, nowISO, todayDate } from "../store/shared.js";
import { getDatabase } from "../store/database.js";
import type { IngredientInventory, IngredientItem } from "../types/diet.js";
import { mainIngredientsOf } from "../recipes/mainIngredients.js";
import { ingredientMatched } from "../recipes/recipeMatcher.js";
import { WebWriteConflictError } from "../web/writeOnce.js";

/** all 用完；left 用了一些还有剩；none 没用到（待采购的则是没买）。 */
export type StockUseMode = "all" | "left" | "none";

export interface StockUseRow {
  id: string;
  name: string;
  amount?: string;
  /** 还在采购清单上：确认用过就等于买到了。 */
  planned: boolean;
  /** 数量能读成"数字 + 单位"时给出，可以按数量扣。 */
  total?: number;
  unit?: string;
  /** 预填的估计用量，仅在有 total 时给出。 */
  used?: number;
  mode: StockUseMode;
}

export interface StockUsePreview {
  items: StockUseRow[];
  inventoryUpdatedAt: string;
  /** 这道菜当天已经扣过一次，不再重复扣。 */
  alreadyUpdated: boolean;
}

export type StockUseChoice = { id: string; used: number } | { id: string; mode: StockUseMode };

/** before 为改动前的整条记录；after 为改动后的，null 表示已从清单移除。 */
interface StockChange {
  before: IngredientItem;
  after: IngredientItem | null;
}

export interface StockUseResult {
  id: string;
  /** 给用户看的变化，例如"鸡蛋 10个 → 8个"。 */
  summary: string[];
  inventory: IngredientInventory;
}

const AMOUNT = /^(\d+(?:\.\d+)?)(\s*)(千克|公斤|kg|克|g|斤|两|毫升|ml|升|l|个|枚|只|颗|根|条|块|片|盒|袋|包|把|棵|朵|瓣|罐|瓶|份)$/i;
const GRAMS: Record<string, number> = { 千克: 1000, 公斤: 1000, kg: 1000, 斤: 500, 两: 50, 克: 1, g: 1 };
const MILLILITRES: Record<string, number> = { 升: 1000, l: 1000, 毫升: 1, ml: 1 };
const PACKAGE = /^(盒|袋|包|罐|瓶)$/;
const EGG = /^(土|柴|草|鲜|笨)?鸡?蛋$|^鸭蛋$|^鹌鹑蛋$/;
/** 一次很少用完的东西：蛋、米面干货、奶制品。 */
const LASTS = /蛋$|^米$|大米|糙米|糯米|^小米$|面条|挂面|面粉|意面|粉丝|粉条|燕麦|吐司|面包|年糕|饺子|馄饨|牛奶|黄油|芝士|奶酪/;
/** 剩这么一点就当用完，避免留下"20克"的零头。 */
const NEGLIGIBLE_GRAMS = 50;

const round = (value: number): number => Number(value.toFixed(2));

function parseAmount(amount: string | undefined): { value: number; gap: string; unit: string } | null {
  const match = AMOUNT.exec(amount?.trim() ?? "");
  if (!match || !(Number(match[1]) > 0)) return null;
  return { value: Number(match[1]), gap: match[2]!, unit: match[3]! };
}

/** 估计一餐用量；拿不准（例如一盒鸡蛋用了几分之几）返回 undefined。 */
function estimateUsed(name: string, value: number, unit: string): number | undefined {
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

function suggest(item: IngredientItem, planned: boolean, needed: boolean): StockUseRow {
  const row = { id: item.id!, name: item.name, ...(item.amount ? { amount: item.amount } : {}), planned };
  if (!needed) {
    const amount = planned ? null : parseAmount(item.amount);
    return { ...row, ...(amount ? { total: amount.value, unit: amount.unit, used: 0 } : {}), mode: "none" };
  }
  const amount = planned ? null : parseAmount(item.amount);
  const used = amount ? estimateUsed(item.name, amount.value, amount.unit) : undefined;
  if (amount && used !== undefined) {
    return { ...row, total: amount.value, unit: amount.unit, used, mode: used >= amount.value ? "all" : "left" };
  }
  return { ...row, mode: LASTS.test(item.name.trim()) ? "left" : "all" };
}

function hasActiveUse(userId: string, recipeIds: readonly string[], date: string): boolean {
  const rows = getDatabase().prepare("SELECT recipe_ids_json, changes_json FROM stock_uses WHERE user_id = ? AND date = ? AND undone_at IS NULL")
    .all(userId, date) as { recipe_ids_json: string; changes_json: string }[];
  return rows.some((row) => row.changes_json !== "[]" && (JSON.parse(row.recipe_ids_json) as string[]).some((id) => recipeIds.includes(id)));
}

/** 只读：做完这些菜会动到哪些库存。菜谱不存在时返回 undefined。 */
export function previewStockUse(userId: string, recipeIds: readonly string[], date = todayDate()): StockUsePreview | undefined {
  const book = store.getRecipeBookForUser(userId);
  const recipes = recipeIds.map((id) => book.find((recipe) => recipe.id === id));
  if (!recipes.length || recipes.some((recipe) => !recipe)) return undefined;
  const inventory = store.getIngredientInventory(userId);
  if (hasActiveUse(userId, recipeIds, date)) return { items: [], inventoryUpdatedAt: inventory.updatedAt, alreadyUpdated: true };

  const stocked = inventory.availableIngredients.filter((item) => item.isAvailable);
  const planned = inventory.shoppingList.filter((item) => item.status === "planned");
  const rows = new Map<string, { item: IngredientItem; planned: boolean; needed: boolean }>();
  for (const main of mainIngredientsOf(recipes.flatMap((recipe) => recipe!.ingredients))) {
    // 同一样有几份时先用名字完全一致的，再用先到期的
    const inStock = stocked.filter((item) => ingredientMatched(main, [item.name])).sort((a, b) =>
      Number(b.name === main) - Number(a.name === main) || (a.expiresAt ?? "9999").localeCompare(b.expiresAt ?? "9999"));
    const onList = planned.filter((item) => ingredientMatched(main, [item.name]));
    [...inStock, ...onList].forEach((item, index) => {
      const known = rows.get(item.id!);
      rows.set(item.id!, { item, planned: item.status === "planned", needed: index === 0 || known?.needed === true });
    });
  }
  return {
    items: [...rows.values()].map(({ item, planned: isPlanned, needed }) => suggest(item, isPlanned, needed)),
    inventoryUpdatedAt: inventory.updatedAt,
    alreadyUpdated: false,
  };
}

export interface ConfirmStockUse {
  recipeIds: readonly string[];
  date: string;
  inventoryUpdatedAt?: string;
  items: readonly StockUseChoice[];
  /** 一起撤销的饮食记录。 */
  mealLogId?: string;
  /** 来自周计划时的定位键，撤销"已完成"时用它找回。 */
  planKey?: string;
}

/** 按用户确认的结果更新库存并留下撤销记录。调用方负责放进事务。 */
export function confirmStockUse(userId: string, input: ConfirmStockUse): StockUseResult {
  const preview = previewStockUse(userId, input.recipeIds, input.date);
  if (!preview) throw new Error("找不到这道菜谱。");
  let inventory = store.getIngredientInventory(userId);
  const changes: StockChange[] = [];
  const summary: string[] = [];
  if (input.items.length > 0) {
    if (preview.alreadyUpdated) throw new WebWriteConflictError("这道菜今天已经更新过库存，没有重复扣。");
    if (input.inventoryUpdatedAt !== inventory.updatedAt) throw new WebWriteConflictError("库存刚刚有变化，请核对后再确认。");
    const available = [...inventory.availableIngredients];
    let shopping = [...inventory.shoppingList];
    for (const choice of input.items) {
      const row = preview.items.find((item) => item.id === choice.id);
      if (!row) throw new WebWriteConflictError("库存刚刚有变化，请核对后再确认。");
      if (row.planned) {
        const mode = "mode" in choice ? choice.mode : "none";
        if (mode === "none") continue;
        const before = shopping.find((item) => item.id === row.id)!;
        shopping = shopping.filter((item) => item.id !== row.id);
        if (mode === "all") {
          changes.push({ before, after: null });
          summary.push(`${row.name} 已移出采购清单`);
        } else {
          const after = store.receivedItem(before);
          available.push(after);
          changes.push({ before, after });
          summary.push(`${row.name} 已放进库存`);
        }
        continue;
      }
      const index = available.findIndex((item) => item.id === row.id);
      const before = available[index]!;
      const used = "used" in choice ? choice.used : undefined;
      if (used !== undefined && row.total === undefined) throw new Error(`${row.name}没有记录数量，请选择用完或还剩。`);
      const mode = "mode" in choice ? choice.mode : choice.used >= row.total! ? "all" : choice.used > 0 ? "left" : "none";
      if (mode === "none" || (mode === "left" && used === undefined)) continue;
      let after: IngredientItem;
      if (mode === "all") {
        after = { ...before, status: "used" };
        summary.push(`${row.name} 用完了`);
      } else {
        const amount = parseAmount(before.amount)!;
        after = { ...before, amount: `${round(amount.value - used!)}${amount.gap}${amount.unit}` };
        summary.push(`${row.name} ${before.amount} → ${after.amount}`);
      }
      available[index] = after;
      changes.push({ before, after });
    }
    if (changes.length > 0) inventory = saveInventory(userId, inventory, available, shopping);
  }
  const id = generateId("use");
  getDatabase().prepare(`INSERT INTO stock_uses (id, user_id, date, recipe_ids_json, plan_key, meal_log_id, changes_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, userId, input.date, JSON.stringify(input.recipeIds), input.planKey ?? null,
    input.mealLogId ?? null, JSON.stringify(changes), nowISO());
  return { id, summary, inventory };
}

function saveInventory(userId: string, current: IngredientInventory, available: IngredientItem[], shopping: IngredientItem[]): IngredientInventory {
  const saved = store.replaceIngredientInventoryIfCurrent(userId, current.updatedAt, available, shopping);
  if (saved.status !== "updated") throw new WebWriteConflictError("库存刚刚有变化，请核对后再确认。");
  return saved.inventory;
}

export interface UndoStockUseResult {
  inventory: IngredientInventory;
  mealLogId?: string;
  /** 实际还原了几样。 */
  restored: number;
  /** 之后又被改过、没法安全还原的食材，需要用户自己核对。 */
  skipped: string[];
}

/** 撤销一次扣减；找不到或已撤销时返回 undefined。之后改动过的食材不会被覆盖。 */
export function undoStockUse(userId: string, by: { id: string } | { planKey: string }): UndoStockUseResult | undefined {
  const db = getDatabase();
  const [column, value] = "id" in by ? ["id", by.id] : ["plan_key", by.planKey];
  const row = db.prepare(`SELECT id, meal_log_id, changes_json FROM stock_uses
    WHERE user_id = ? AND ${column} = ? AND undone_at IS NULL ORDER BY created_at DESC LIMIT 1`)
    .get(userId, value) as { id: string; meal_log_id: string | null; changes_json: string } | undefined;
  if (!row) return undefined;
  let inventory = store.getIngredientInventory(userId);
  let available = [...inventory.availableIngredients];
  const shopping = [...inventory.shoppingList];
  const skipped: string[] = [];
  const changes = JSON.parse(row.changes_json) as StockChange[];
  for (const { before, after } of changes) {
    const index = available.findIndex((item) => item.id === before.id);
    const current = available[index];
    if (!after) {
      if (shopping.some((item) => item.id === before.id || item.name === before.name)) skipped.push(before.name);
      else shopping.push(before);
    } else if (!current || current.status !== after.status || (current.amount ?? "") !== (after.amount ?? "")) {
      skipped.push(before.name);
    } else if (before.status === "planned") {
      available = available.filter((item) => item.id !== before.id);
      shopping.push(before);
    } else {
      // 只还原数量和状态，期间改过的位置、到期日保留
      available[index] = { ...current, status: before.status, amount: before.amount };
    }
  }
  if (changes.length > skipped.length) inventory = saveInventory(userId, inventory, available, shopping);
  db.prepare("UPDATE stock_uses SET undone_at = ? WHERE id = ?").run(nowISO(), row.id);
  return { inventory, ...(row.meal_log_id ? { mealLogId: row.meal_log_id } : {}), restored: changes.length - skipped.length, skipped };
}

/** 校验网页传来的确认结果。 */
export function parseStockChoices(value: unknown): StockUseChoice[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error("库存确认内容无效。");
  const seen = new Set<string>();
  return value.map((raw) => {
    const { id, used, mode } = (raw ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || !id || seen.has(id)) throw new Error("库存确认内容无效。");
    seen.add(id);
    if (typeof used === "number" && Number.isFinite(used) && used >= 0) return { id, used };
    if (mode === "all" || mode === "left" || mode === "none") return { id, mode };
    throw new Error("请填写用了多少，或选择用完、还剩。");
  });
}
