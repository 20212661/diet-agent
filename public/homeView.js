import { esc, list, mealLabel } from "./viewFormatters.js";
import { onboardingMarkup, weekdayName } from "./planAgentViews.js";

const inStock = (data) => list(data?.inventory?.availableIngredients).filter((item) => item.isAvailable === true);
const planDays = (data) => [...list(data?.weeklyPlan?.days), ...list(data?.nextWeekPlan?.days)];
const dayName = (date, today) => date === today ? "今晚" : weekdayName(date);

function tonightLine(data) {
  const day = planDays(data).find((item) => item.date === data.date);
  if (!day) return { title: "今晚还没定吃什么。", day };
  const dish = day.mainRecipe?.name ?? "";
  if (day.executionBlockedReason) return { title: `今晚的${dish}不能做了，要重新选。`, day };
  if (day.completed || day.hasDinnerLog) return { title: "今晚的饭已经做完了。", day, done: true };
  const buy = list(day.toBuy);
  return { title: `今晚做${dish}，${Number(day.mainRecipe?.totalMinutes) || "—"} 分钟，${buy.length ? `还要买${buy.join("、")}` : "主料家里都有"}。`, day };
}

/** 助手的开场白：程序已经核对过的今晚安排和要商量的事。没连大模型也能用。 */
export function renderBrief(data, review = "") {
  const tonight = tonightLine(data);
  const stock = inStock(data);
  const count = list(data.review).length;
  const checked = count ? `我对了一遍库存和菜单，有 ${count} 件事想跟你商量：`
    : planDays(data).length ? "库存和菜单我对过了，没有要调整的。"
    : stock.length ? "这周的晚饭还没排。说说想怎么吃，或者直接一次排好。" : "我还不知道你家里有什么，先记几样，就能帮你定。";
  const actions = tonight.done ? "" : tonight.day
    ? `${tonight.day.executionBlockedReason ? "" : `<button type="button" class="secondary-button" data-plan-day="${esc(tonight.day.date)}">看今晚的做法</button>`}<button type="button" class="text-button" data-page="overview">换一道</button>`
    : `<button type="button" class="secondary-button" data-page="overview">点几样食材来选</button><button type="button" class="text-button" data-page="plan">一次排好一周</button>`;
  return `<h1>${esc(tonight.title)}</h1>${actions ? `<div class="brief-actions">${actions}</div>` : ""}<p>${checked}</p>${review}${onboardingMarkup(data.profile, stock, data.userId)}`;
}

/** 右侧：助手回答时用的资料。changed 是刚被改动的条目。 */
export function renderContextPanel(data, changed = new Set()) {
  const flag = (key) => changed.has(key) ? '<em class="just-changed">刚改</em>' : "";
  const days = planDays(data).filter((day) => day.date >= data.date).slice(0, 7);
  const stock = inStock(data);
  const shopping = [...list(data.inventory?.availableIngredients), ...list(data.inventory?.shoppingList)].filter((item) => item.status === "planned");
  const meals = list(data.today?.meals);
  const { profile } = data;
  const known = [
    [...new Set([...list(profile?.allergies), ...list(data.householdMembers).flatMap((member) => list(member.allergies))])].map((name) => `对${name}过敏`).join("，"),
    list(profile?.avoidFoods).length ? `不吃${profile.avoidFoods.join("、")}` : "",
    list(profile?.preferences).length ? `喜欢${profile.preferences.join("、")}` : "",
    ...list(data.taste?.facts).map((fact) => typeof fact === "string" ? fact : fact?.text ?? ""),
  ].filter(Boolean);
  const section = (title, page, body) => `<section class="context-block"><h2>${title}<button type="button" class="text-button" data-page="${page}">打开</button></h2>${body}</section>`;
  const none = (text) => `<p class="context-none">${text}</p>`;
  const tags = (items) => `<p class="context-items">${items.map((item) => `<span class="tag${item.expiresSoon ? " warn" : ""}">${esc(item.name)}${item.amount ? ` ${esc(item.amount)}` : ""}${flag(`stock:${item.name}`)}</span>`).join("")}</p>`;
  return `<p class="context-lead">助手会看这些来回答你，改了什么也会标在这里。</p>
    ${section("接下来的晚饭", "plan", days.length ? `<ol class="context-week">${days.map((day) => `<li${day.date === data.date ? ' class="today"' : ""}><button type="button" data-plan-day="${esc(day.date)}"><span>${dayName(day.date, data.date)}</span><strong>${day.executionBlockedReason ? "要重新选" : esc(day.mainRecipe?.name ?? "")}</strong>${flag(`plan:${day.date}`)}</button></li>`).join("")}</ol>` : none("还没排"))}
    ${section("家里有的", "inventory", stock.length ? tags(stock) : none("还没有录入"))}
    ${shopping.length ? section("要买的", "inventory", tags(shopping)) : ""}
    ${section("今天吃了", "diary", meals.length ? `<p class="context-items">${meals.map((meal) => `<span>${esc(mealLabel(meal.mealType))}：${esc(list(meal.foods).map((food) => food.name).join("、"))}</span>`).join("")}${flag("meals")}</p>` : none("还没有记录"))}
    ${section("记得你的", "profile", known.length ? `<ul class="context-known">${known.map((text) => `<li>${esc(text)}</li>`).join("")}${changed.has("profile") ? `<li>${flag("profile")}</li>` : ""}</ul>` : none("过敏、忌口和口味，说一次就会记住"))}`;
}

/** 对比前后两份数据，说清楚这一轮实际改了什么。只看数据，不看模型怎么说。 */
export function describeChanges(before, after) {
  const lines = [];
  const keys = new Set();
  if (!before?.date || !after?.date || before.userId !== after.userId) return { lines, keys };
  const old = new Map(planDays(before).map((day) => [day.date, day]));
  const next = planDays(after);
  const moved = next.filter((day) => old.get(day.date)?.mainRecipe?.id !== day.mainRecipe?.id);
  for (const day of moved) keys.add(`plan:${day.date}`);
  if (moved.length > 3) lines.push(`菜单：重新排了 ${moved.length} 天`);
  else for (const day of moved) lines.push(`${dayName(day.date, after.date)}：${old.has(day.date) ? `${old.get(day.date).mainRecipe?.name ?? ""} → ` : ""}${day.mainRecipe?.name ?? ""}`);
  for (const day of next) if (day.completed && old.has(day.date) && !old.get(day.date).completed) { keys.add(`plan:${day.date}`); lines.push(`${dayName(day.date, after.date)}：标成做完了`); }

  const all = (data) => new Map([...list(data.inventory?.availableIngredients), ...list(data.inventory?.shoppingList)].map((item) => [item.id ?? item.name, item]));
  const state = (item) => item.isAvailable === true ? item.amount || "有" : ({ planned: "要买", used: "用完了", expired: "过期", discarded: "扔了" })[item.status] ?? "没有了";
  const was = all(before);
  const stock = [...all(after)].flatMap(([id, item]) => {
    const previous = was.get(id);
    if (previous && state(previous) === state(item)) return [];
    keys.add(`stock:${item.name}`);
    return [`${item.name}：${previous ? `${state(previous)} → ` : ""}${state(item)}`];
  });
  lines.push(...stock.slice(0, 6), ...(stock.length > 6 ? [`另外还有 ${stock.length - 6} 样食材`] : []));

  const meals = list(after.today?.meals).length - list(before.today?.meals).length;
  if (meals !== 0) { keys.add("meals"); lines.push(meals > 0 ? `今天的饮食：多记了 ${meals} 餐` : `今天的饮食：少了 ${-meals} 餐`); }
  if ((before.profile?.updatedAt ?? "") !== (after.profile?.updatedAt ?? "")) { keys.add("profile"); lines.push("你的资料：更新了"); }
  return { lines, keys };
}
