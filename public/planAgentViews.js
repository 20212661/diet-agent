import { esc, list, emptyState, panel, detailRows, pageIntro, goalLabel } from "./viewFormatters.js";
import { inventoryTags } from "./inventoryView.js";
import { mealRows } from "./diaryView.js";

export function modelStatusLabel(agent) {
  return ({ unconfigured: "未配置", configured_unverified: "已配置，尚未验证连接", verified: "连接验证通过", failed: "连接失败" })[agent?.status] ?? "未配置";
}

export function modelStatusHelp(agent) {
  const check = agent?.modelCheck;
  if (agent?.status === "unconfigured") return "请在 .env 中设置模型供应商和对应 API Key，保存后重启服务。";
  if (agent?.status === "configured_unverified" && check?.code === "remote_check_unavailable") return check.nextStep || "该供应商暂不支持远程认证检测；可发起一次助手请求验证。";
  if (agent?.status === "configured_unverified") return "检测到 API Key 配置。点击“验证连接”后才会检查模型服务。";
  if (agent?.status === "verified") return check?.message || "模型服务连接验证通过。";
  return check?.nextStep || check?.message || "检查 API Key、模型 ID 和网络，再重新验证；也可运行 npm run doctor。";
}

export function modelCheckButton() {
  return `<button class="secondary-button" type="button" data-check-model>验证连接</button>`;
}

/** 第一次用：过敏忌口必须先问清楚，库存可以边用边补。 */
export function onboardingMarkup(profile, available, userId) {
  const ackKey = `diet-agent:onboarding:no-restrictions:${userId}`;
  let acknowledged = false;
  try { acknowledged = localStorage.getItem(ackKey) === "true"; } catch {}
  const healthDone = list(profile?.allergies).length + list(profile?.avoidFoods).length > 0 || acknowledged;
  if (healthDone && available.length > 0) return "";
  return `<section class="first-steps"><h2>先告诉我两件事</h2>
    <div>${healthDone ? '<span class="done">过敏和忌口：已记下</span>' : `<span>有没有过敏或忌口？</span><button class="text-button" data-page="profile">有，去填写</button><button class="text-button" data-onboarding-ack="${esc(ackKey)}">我没有过敏或忌口</button>`}</div>
    <div>${available.length ? `<span class="done">家里的食材：${available.length} 样</span>` : `<span>家里现在有什么？</span><button class="text-button" data-page="inventory">去添加食材</button><span class="done">也可以先跳过，在下面点选</span>`}</div></section>`;
}

/** 1=周一 … 7=周日，按日历算，不受时区影响。 */
export function weekday(date) {
  return new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
}
export function weekdayName(date) {
  return `周${"一二三四五六日"[weekday(date) - 1]}`;
}

export function planRows(plan, limit = 7) {
  const days = list(plan?.days).slice(0, limit);
  if (!days.length) return emptyState("还没有本周菜单", "按你的库存、忌口和口味，一次排好几天的晚饭。", `<button class="text-button" data-page="plan">去生成菜单</button>`);
  return `<div class="plan-list">${days.map((day) => {
    const readiness = list(day.ingredientReadiness);
    const statusText = Array.isArray(day.toBuy) ? (day.toBuy.length ? `要买：${day.toBuy.join("、")}` : readiness.some((item) => item.status === "already_on_list") ? "要买的已在采购清单" : "主料家里都有") : readiness.length
      ? readiness.map((item) => `${item.ingredient}：${item.status === "owned" ? "库存有（数量未核验）" : item.status === "already_on_list" ? "已列待购" : "待加入采购清单"}`).join(" · ")
      : day.missingIngredients?.length ? `缺少 ${day.missingIngredients.join("、")}` : "食材已备齐";
    return `<div class="plan-day${day.executionBlockedReason ? " plan-day-blocked" : ""}" role="button" tabindex="0" data-plan-day="${esc(day.date)}"><span class="plan-date">${esc(day.date ? `${weekdayName(day.date)}\n${day.date.slice(5)}` : "")}</span><div><div class="plan-name">${day.executionBlockedReason ? "需重新安排（条件已变化）" : `${esc(day.mainRecipe?.name ?? "待安排")}${day.sideRecipe?.name ? ` + ${esc(day.sideRecipe.name)}` : ""}`}</div><div class="plan-meta">${day.executionBlockedReason ? esc(day.executionBlockedReason) : `${esc(day.staplesSuggestion ?? "")}${statusText ? ` · ${esc(statusText)}` : ""}`}${day.hasDinnerLog ? " · 当天有晚餐记录" : ""}</div></div><span class="plan-state">${day.executionBlockedReason ? "不可执行" : day.completed ? "已完成" : `${Number(day.mainRecipe?.totalMinutes) || "—"} 分`}</span></div>`;
  }).join("")}</div>`;
}

/** 本周七天的晚饭，今天突出显示。没有任何计划时只留一句话。 */
export function weekStrip(data) {
  const plan = list(data.weeklyPlan?.days).length ? data.weeklyPlan : list(data.nextWeekPlan?.days).length ? data.nextWeekPlan : null;
  if (!plan) return `<section class="week-strip"><div class="week-strip-rim"></div><p class="week-strip-empty">这周的晚饭还没排。<button class="text-button" data-page="plan">一次排好一周</button></p></section>`;
  const byDate = new Map(plan.days.map((day) => [day.date, day]));
  const start = new Date(`${plan.weekStartDate}T00:00:00Z`);
  const cells = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(start.getTime() + index * 86_400_000).toISOString().slice(0, 10);
    const day = byDate.get(date);
    const isToday = date === data.date;
    const state = `${isToday ? " today" : date < data.date ? " past" : ""}${day?.executionBlockedReason ? " blocked" : ""}`;
    const label = `<span class="week-strip-date">${isToday ? "今晚" : `${weekdayName(date)} ${Number(date.slice(8))}日`}</span>`;
    if (!day) return `<li><div class="week-strip-day${state}">${label}<span class="week-strip-note">没排</span></div></li>`;
    const note = day.executionBlockedReason ? "" : day.completed ? "做完了" : date < data.date ? "没记录" : list(day.toBuy).length ? `要买 ${day.toBuy.length} 样` : `${Number(day.mainRecipe?.totalMinutes) || "—"} 分钟`;
    return `<li><button type="button" class="week-strip-day${state}" data-plan-day="${esc(date)}">${label}<span class="week-strip-dish">${day.executionBlockedReason ? "要重新选" : esc(day.mainRecipe?.name ?? "")}</span><span class="week-strip-note">${esc(note)}</span></button></li>`;
  });
  return `<section class="week-strip" aria-label="一周晚饭"><div class="week-strip-rim"></div><ol class="week-strip-days">${cells.join("")}</ol></section>`;
}

export function renderOverviewPage(data, tonight = "", review = "") {
  const { profile, inventory, today } = data;
  const meals = list(today?.meals);
  const available = list(inventory?.availableIngredients).filter((item) => item.isAvailable === true);
  const expiring = available.filter((item) => item.expiresSoon).length;
  return `${weekStrip(data)}${onboardingMarkup(profile, available, data.userId)}${review}${tonight}
    <div class="grid section-grid">${panel("家里有的", inventoryTags(inventory, "availableIngredients"), expiring ? `${expiring} 样快到期` : "", `<button class="panel-link" data-page="inventory">管理库存</button>`)}${panel("今天吃了", mealRows(meals), "", `<button class="panel-link" data-page="diary">饮食记录</button>`)}</div>`;
}

export function renderAgentPage(data, description) {
  const { profile, kitchen, inventory, today, weeklyPlan, agent } = data;
  const meals = list(today?.meals);
  const available = list(inventory?.availableIngredients).filter((item) => item.isAvailable === true);
  const allInventoryItems = [...list(inventory?.availableIngredients), ...list(inventory?.shoppingList)];
  const shopping = allInventoryItems.filter((item) => item.status === "planned");
  const completeDays = list(weeklyPlan?.days).filter((day) => day.completed).length;

  const contextRows = [["用户资料", profile ? `目标 ${goalLabel(profile.goal)} · ${list(profile.avoidFoods).length} 项忌口 · ${list(profile.allergies).length} 项过敏` : "尚未设置"], ["厨房条件", `${kitchen?.burners ?? 0} 个灶眼 · 主动操作 ${kitchen?.maxActiveMinutes ?? "—"} 分钟`], ["可用库存", `${available.length} 项食材 · ${shopping.length} 项待采购`], ["今日记录", `${meals.length} 餐${today?.estimatedTotalCalories !== undefined ? ` · ${Math.round(today.estimatedTotalCalories)} kcal` : ""}`], ["每周计划", weeklyPlan ? `${weeklyPlan.days.length} 天 · ${completeDays} 天已完成` : "尚未生成"]];
  const intro = pageIntro("智能体信息", description);
  const body = `<div class="grid section-grid"><div>${panel("运行状态", detailRows([["智能体框架", "Pi AgentSession"], ["当前模型", esc(agent.model)], ["连接状态", esc(modelStatusLabel(agent))], ["用户空间", esc(data.userId)], ["本地数据", esc(agent.dataFile)], ["对话上下文", "用户画像 + 厨房 + 库存 + 今日记录"]]), modelStatusHelp(agent), modelCheckButton())}${panel("本次对话可用的资料", detailRows(contextRows.map(([label, value]) => [label, esc(value), true])))}</div><div>${panel("智能体工具", `<div class="agent-tool-list">${list(agent.tools).map((tool) => `<div class="agent-tool"><strong>${esc(tool.label)}</strong><small>${esc(tool.description)}</small></div>`).join("")}</div>`, `${agent.tools.length} 个饮食管理工具`)}${panel("快捷键", detailRows([["搜索页面", "Ctrl K"], ["打开左侧第 1 到 8 页", "Ctrl 1 – 8"], ["光标跳到聊天框", "Ctrl J"]]))}</div></div>`;
  return `${intro}${body}`;
}
