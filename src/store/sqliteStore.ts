/**
 * Backward-compatible storage facade.
 *
 * Database lifecycle, migrations and domain repositories live in separate modules;
 * existing callers can continue importing the original sqliteStore entry point.
 */
export { closeDatabase, getDatabase, getDatabasePath } from "./database.js";
export { getUserProfile, upsertUserProfile } from "./repositories/userProfileRepository.js";
export { getKitchenProfile, upsertKitchenProfile } from "./repositories/kitchenProfileRepository.js";
export {
  addIngredientInventoryItem,
  getIngredientInventory,
  receivedItem,
  replaceIngredientInventoryIfCurrent,
  updateIngredientInventoryItem,
  updateIngredientStatus,
  upsertIngredientInventory,
} from "./repositories/inventoryRepository.js";
export {
  addMealLog,
  getDeletedMealLogsByDate,
  getMealLogDates,
  updateMealLog,
  undoMealLog,
  restoreMealLog,
  getAllMealLogs,
  getMealLogsByDate,
  getTodaySummary,
} from "./repositories/mealRepository.js";
export { addCookingFeedback, deleteCookingFeedback, getCookingFeedback } from "./repositories/feedbackRepository.js";
export { getRecipeBook, getRecipeById, upsertRecipe } from "./repositories/recipeRepository.js";
export {
  confirmDismissedAllergenWarning,
  deleteUserRecipe,
  getAllUserRecipes,
  getRecipeBookForUser,
  getUserRecipeById,
  getUserRecipes,
  upsertUserRecipe,
} from "./repositories/userRecipeRepository.js";
export {
  clearWeeklyPlan,
  getStoredWeeklyPlan,
  getWeeklyPlan,
  replaceWeeklyPlanDayMainRecipe,
  setWeeklyPlanDayCompleted,
  upsertWeeklyPlan,
} from "./repositories/weeklyPlanRepository.js";
export { getMealPlan, getMealPlanByStartDate, upsertMealPlan } from "./repositories/mealPlanRepository.js";
export {
  HOUSEHOLD_MEMBER_LIMIT,
  SELF_MEMBER_ID,
  getHouseholdMember,
  listHouseholdMembers,
  removeHouseholdMember,
  upsertHouseholdMember,
} from "./repositories/householdMemberRepository.js";
export { dismissReviewTopic, getDismissedReviewTopics } from "./repositories/planReviewRepository.js";
export { clearUserData } from "./repositories/userDataRepository.js";
export {
  getTaskState,
  insertTaskState,
  listActiveTaskStates,
  listTaskStates,
  updateTaskState,
} from "./repositories/taskStateRepository.js";
