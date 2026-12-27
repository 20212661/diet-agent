/**
 * 饮食管理智能体 - 核心数据类型定义
 */
import { isValidIsoDate } from "../utils/date.js";

/** 用户目标类型 */
export type UserGoal =
  | "fat_loss"
  | "muscle_gain"
  | "maintain"
  | "healthier_eating"
  | "custom";

/** 活动水平 */
export type ActivityLevel = "low" | "medium" | "high";

/** 餐次类型 */
export type MealType = "breakfast" | "lunch" | "dinner" | "snack" | "unknown";

/** 用户饮食画像 */
export interface UserProfile {
  userId: string;
  goal?: UserGoal;
  customGoal?: string;
  heightCm?: number;
  weightKg?: number;
  age?: number;
  gender?: string;
  activityLevel?: ActivityLevel;
  avoidFoods?: string[];
  preferences?: string[];
  allergies?: string[];
  medicalNotes?: string[];
  createdAt: string;
  updatedAt: string;
}

/** 单项食物记录 */
export interface NutritionEstimate {
  status: "verified" | "range" | "unavailable";
  calories?: number;
  lowerCalories?: number;
  upperCalories?: number;
  foodName: string;
  amount: number;
  unit: string;
  grams?: number;
  cookingMethod: string;
  source: string;
  sourceRecordId: string;
  sourceVersion: string;
}

export interface MealFood {
  name: string;
  amount: string;
  nutrition?: NutritionEstimate;
  /** @deprecated Legacy untraceable value; never display or include in totals. */
  estimatedCalories?: number;
  note?: string;
}

/** 一餐记录 */
export interface MealLog {
  id: string;
  userId: string;
  date: string; // YYYY-MM-DD
  operationId?: string;
  mealType: MealType;
  foods: MealFood[];
  note?: string;
  createdAt: string;
  deletedAt?: string;
}

/** 今日饮食总结 */
export interface TodaySummary {
  userId: string;
  date: string;
  meals: MealLog[];
  estimatedTotalCalories?: number;
  summaryText: string;
}

/** 更新用户画像的输入参数 */
export interface UpdateUserProfileInput {
  userId: string;
  goal?: UserGoal;
  customGoal?: string;
  heightCm?: number;
  weightKg?: number;
  age?: number;
  gender?: string;
  activityLevel?: ActivityLevel;
  avoidFoods?: string[];
  preferences?: string[];
  allergies?: string[];
  medicalNotes?: string[];
}

/**
 * 家庭成员（家庭多人模式）：归属单账号的其他用餐人（"我"不建物理行，
 * 运行时从 UserProfile 投影为虚拟成员，见 services/household.ts）。
 * 各自带过敏/忌口/口味，排菜时按"今晚谁吃"取并集做安全过滤。
 */
export interface HouseholdMember {
  userId: string;
  /** 稳定成员 ID（"m_" 前缀）；任务状态与计划里只存它，不存过敏内容。 */
  memberId: string;
  /** 显示名；同账号内唯一（重名会让"谁吃"解析产生歧义）。 */
  name: string;
  allergies: string[];
  avoidFoods: string[];
  /** 口味偏好（排菜时按成员等权加权）。 */
  preferences: string[];
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

/** 新增家庭成员的输入参数 */
export interface AddHouseholdMemberInput {
  userId: string;
  name: string;
  allergies?: string[];
  avoidFoods?: string[];
  preferences?: string[];
  notes?: string;
}

/** 添加饮食记录的输入参数 */
export interface AddMealLogInput {
  userId: string;
  operationId?: string;
  date?: string;
  mealType: MealType;
  foods: MealFood[];
  note?: string;
}

export interface UpdateMealLogInput {
  userId: string;
  operationId: string;
  mealLogId: string;
  date?: string;
  mealType?: MealType;
  foods?: MealFood[];
  note?: string;
}

export type EnergyLevel = "low" | "normal";

export interface KitchenProfile {
  userId: string;
  burners: number;
  hasOven: boolean;
  hasMicrowave: boolean;
  hasRiceCooker: boolean;
  cookware: string[];
  maxActiveMinutes: number;
  maxTotalMinutes: number;
  tastePreferences: string[];
  cookingPreferences: string[];
  updatedAt: string;
}

export interface IngredientItem {
  /** Stable source receipt: keeps independent purchase batches from being deduplicated. */
  purchaseBatchId?: string;
  id?: string;
  name: string;
  amount?: string;
  unit?: string;
  category?: "protein" | "vegetable" | "staple" | "seasoning" | "dairy" | "fruit" | "other";
  storage?: "fridge" | "freezer" | "pantry" | "room_temp";
  status?: IngredientStatus;
  expiresAt?: string; // YYYY-MM-DD
  purchasedAt?: string; // YYYY-MM-DD
  expiresSoon?: boolean;
  /** Computed from expiresAt using the local calendar date. */
  isExpired?: boolean;
  /** Computed from status by the inventory repository. */
  isAvailable?: boolean;
  note?: string;
}

export type IngredientStatus = "available" | "planned" | "used" | "expired" | "discarded";

/** The single availability rule used by inventory and recipe selection. */
export function isExpired(item: Pick<IngredientItem, "expiresAt">): boolean {
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return isExpiredOn(item, today);
}

export function isExpiredOn(item: Pick<IngredientItem, "expiresAt">, date: string): boolean {
  return Boolean(item.expiresAt && (!isValidIsoDate(item.expiresAt) || item.expiresAt < date));
}

export function isAvailable(item: Pick<IngredientItem, "status"> & Pick<IngredientItem, "expiresAt">): boolean {
  return (item.status === undefined || item.status === "available") && !isExpired(item);
}

export function isAvailableOn(item: Pick<IngredientItem, "status" | "expiresAt">, date: string): boolean {
  return (item.status === undefined || item.status === "available") && !isExpiredOn(item, date);
}

export interface IngredientInventory {
  userId: string;
  availableIngredients: IngredientItem[];
  shoppingList: IngredientItem[];
  updatedAt: string;
}

export interface CookingPlanRequest {
  userId: string;
  availableIngredients?: string[];
  shoppingList?: string[];
  timeLimitMinutes?: number;
  energyLevel?: EnergyLevel;
  desiredStyle?: string;
}

/** 做饭反馈 */
export interface CookingFeedback {
  id: string;
  userId: string;
  recipeId?: string;
  recipeName?: string;
  rating?: number;
  actualActiveMinutes?: number;
  actualTotalMinutes?: number;
  tooTiring?: boolean;
  tooManyDishes?: boolean;
  wouldCookAgain?: boolean;
  note?: string;
  createdAt: string;
}

/** 菜谱餐次类型 */
export type RecipeMealType = "breakfast" | "lunch" | "dinner" | "snack";

/** 菜谱烹饪模式 */
export type RecipeMode =
  | "quick"
  | "oven"
  | "stovetop"
  | "one_pot"
  | "low_energy"
  | "prep"
  | "freezer_reuse";

/** 菜谱所需电器 */
export type RecipeAppliance = "oven" | "stove" | "microwave" | "rice_cooker";

/** 规范化过敏原 ID */
export type AllergenId =
  | "peanut"
  | "tree_nut"
  | "milk"
  | "egg"
  | "soy"
  | "wheat"
  | "gluten"
  | "fish"
  | "shellfish"
  | "sesame";

/** 菜谱（数据库存储版） */
export interface RecipeRecord {
  id: string;
  name: string;

  /** 旧兼容字段，新代码优先使用 modes */
  mode: string;
  /** 结构化烹饪模式 */
  mealTypes: RecipeMealType[];
  /** 结构化烹饪模式列表 */
  modes: RecipeMode[];
  /** 适合的饮食目标 */
  suitableGoals: string[];

  /** 必须食材 */
  ingredients: string[];
  /** 可选食材 */
  optionalIngredients: string[];
  /** 必须和可选食材归一化后的稳定 ID */
  ingredientIds: string[];
  /** 从全部食材推导出的结构化过敏原标签 */
  allergenTags: AllergenId[];

  /** 主要蛋白质来源 */
  primaryProtein?: string;
  /** 包含的蔬菜 */
  vegetables: string[];
  /** 包含的主食 */
  staples: string[];

  /** 所需厨具 */
  cookware: string[];
  /** 所需电器 */
  appliances: RecipeAppliance[];

  /** 主动操作时间（分钟） */
  activeMinutes: number;
  /** 总耗时（分钟） */
  totalMinutes: number;
  /** 难度 1-5 */
  difficulty: number;
  /** 碗碟数 1-5 */
  dishCount: number;

  /** 口味标签 */
  tasteTags: string[];
  /** 偏好标签 */
  preferenceTags: string[];
  /** 季节标签 */
  seasonTags?: string[];

  /** 详细步骤 */
  steps: string[];
  /** 分钟级时间线 */
  timeline?: string[];

  /** 低能量替换方案 */
  lowEnergySwap?: string;
  /** 周末备菜建议 */
  weekendPrep?: string;
  /** 冷冻复用建议 */
  freezerReuse?: string;

  /** 估算热量 kcal */
  nutrition?: NutritionEstimate;
  /** @deprecated Legacy untraceable value; never display or include in matching. */
  estimatedCalories?: number;
  /** 蛋白质水平 */
  proteinLevel?: "low" | "medium" | "high";

  /**
   * 用户导入时明确关闭的过敏原警告（原文出现该别名、用户判定与菜无关）。
   * 责任在用户且只对本人生效；为家庭多人模式预留——家人查看/共享菜谱时
   * 可凭此重新提示确认，而不是无声丢失这条过敏原线索。
   */
  dismissedAllergenWarnings?: DismissedAllergenWarning[];

  updatedAt: string;
}

/** 被用户关闭的过敏原警告（见 RecipeRecord.dismissedAllergenWarnings）。 */
export interface DismissedAllergenWarning {
  /** 原文中的别名写法。 */
  ingredient: string;
  definitionId: string;
  allergens: AllergenId[];
  possibleAllergens: AllergenId[];
  /**
   * 已确认"与菜无关"的成员（含最初关闭人；"self"=主账号）。确认只对本人负责：
   * 警告命中的过敏原若涉及未确认的用餐成员，推荐场景按 needs_verification
   * 拦截、查看场景重新提示，直到该成员也被确认。
   */
  confirmedByMemberIds: string[];
  dismissedAt: string;
}

/** 一周计划中单日的条目 */
export interface WeeklyDayPlan {
  /** 星期几：1=周一, 2=周二, ..., 7=周日 */
  dayOfWeek: number;
  /** 日期字符串 YYYY-MM-DD */
  date: string;
  /** 主菜菜谱摘要 */
  mainRecipe: {
    id: string;
    name: string;
    activeMinutes: number;
    totalMinutes: number;
    nutrition?: NutritionEstimate;
    /** @deprecated Legacy untraceable value; never display. */
    estimatedCalories?: number;
  };
  /** 配菜菜谱摘要（可选） */
  sideRecipe?: {
    id: string;
    name: string;
    activeMinutes: number;
    totalMinutes: number;
  };
  /** 主食建议 */
  staplesSuggestion: string;
  /** 推荐理由 */
  reasons: string[];
  /** Required ingredients absent from owned inventory, including items already on the shopping list. */
  missingIngredients: string[];
  /** Required ingredient state: owned, already on the shopping list, or still to add. */
  ingredientReadiness?: IngredientReadiness[];
  /** 还没做的日子里要买的主料（读取时计算；前几天会用掉的库存已扣除）。 */
  toBuy?: string[];
  /** Explicit user action for this exact main recipe. */
  completed: boolean;
  /** Informational only: an active dinner log exists for this date. */
  hasDinnerLog?: boolean;
  completedAt?: string;
  /** Revalidated against the current profile and kitchen each time a plan is read. */
  executionBlockedReason?: string;
}

/** 一周菜单计划 */
export interface WeeklyPlan {
  userId: string;
  /** 本周开始日期 (YYYY-MM-DD, Monday) */
  weekStartDate: string;
  /** 7 天计划条目 */
  days: WeeklyDayPlan[];
  /** 计划状态 */
  status: "active" | "archived";
  /** 生成时的用餐成员 ID（"self"+物理；缺省=仅"我"，与单人时代一致）。重校验按它重放并集。 */
  diningMembers?: string[];
  /** 剩下几天合起来要买的主料，以及要确认家里有的调料（读取时计算）。 */
  shopping?: WeekShopping;
  createdAt: string;
  updatedAt: string;
}

export interface WeekShopping {
  toBuy: Array<{ name: string; meals: number }>;
  checkPantry: string[];
}

export interface IngredientReadiness {
  ingredient: string;
  status: "owned" | "already_on_list" | "to_add_to_list";
  /** Inventory quantities are free text, so presence never verifies the recipe quantity. */
  quantityVerified?: false;
}

/** A single planned meal, backed by a recipe or a conservative fallback template. */
export interface PlannedMeal {
  mealType: Exclude<MealType, "unknown">;
  source: "recipe" | "template" | "unavailable";
  executionBlockedReason?: string;
  appliances?: RecipeAppliance[];
  cookware?: string[];
  name: string;
  recipeId?: string;
  ingredients: string[];
  activeMinutes?: number;
  totalMinutes?: number;
  missingIngredients: string[];
  reasons: string[];
  nutrition?: NutritionEstimate;
}

export interface MealPlanDay {
  date: string;
  meals: PlannedMeal[];
}

export interface MealPlanConstraints {
  temporaryAvoidFoods: string[];
  timeLimitMinutes: number;
  energyLevel: EnergyLevel;
  preferredStyles: string[];
}

/** Persisted one-to-seven-day meal plan. */
export interface MealPlan {
  userId: string;
  startDate: string;
  days: MealPlanDay[];
  target?: string;
  goal?: UserGoal;
  constraints?: MealPlanConstraints;
  /** 生成时的用餐成员 ID（"self"+物理；缺省=仅"我"，与单人时代一致）。重校验按它重放并集。 */
  diningMembers?: string[];
  createdAt: string;
  updatedAt: string;
}
