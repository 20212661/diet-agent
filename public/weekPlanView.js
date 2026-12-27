import { planRows, weekday, weekdayName } from "./planAgentViews.js";
import { esc, list, pageIntro, panel } from "./viewFormatters.js";

function addDays(date, days) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** 每周计划页：一键生成、哪天不做、哪天省事、一次加进采购清单。不需要模型 API Key。 */
export function createWeekPlanController({ root, getData, refreshData, getPendingWrite, renderPage, toast }) {
  let boundUser = null;
  /** null 表示还没选过，按今天是周几决定默认看哪一周。 */
  let chosenWeek = null;
  let skip = new Set();
  let tired = new Set();
  let busy = false;

  function view(data) {
    if (boundUser !== data.userId) { boundUser = data.userId; chosenWeek = null; skip = new Set(); tired = new Set(); }
    const monday = addDays(data.date, 1 - weekday(data.date));
    // 周日再排"本周"只剩一顿，没有本周计划时直接看下周
    const week = chosenWeek ?? (weekday(data.date) === 7 && !data.weeklyPlan ? "next" : "this");
    const plan = week === "next" ? data.nextWeekPlan : data.weeklyPlan;
    const weekStartDate = week === "next" ? addDays(monday, 7) : monday;
    const settled = new Set(list(plan?.days).filter((day) => day.completed || day.hasDinnerLog).map((day) => day.date));
    const open = Array.from({ length: 7 }, (_, index) => addDays(weekStartDate, index))
      .filter((date) => date >= data.date && !settled.has(date));
    return { week, plan, weekStartDate, open };
  }

  const dayLabel = (date, today) => `${date === today ? "今天" : weekdayName(date)} ${date.slice(5)}`;
  const chips = (dates, today, name, chosen) => dates.map((date) =>
    `<button type="button" class="tonight-chip" data-week-${name}="${esc(date)}" aria-pressed="${chosen.has(date)}">${esc(dayLabel(date, today))}</button>`).join("");

  function pickerMarkup(data, { plan, open }) {
    if (!open.length) return `<p class="tonight-empty">这一周的晚饭都已经做完或记录过了。</p>`;
    const cooking = open.filter((date) => !skip.has(date));
    const replaced = list(plan?.days).filter((day) => open.includes(day.date)).length;
    const hint = !cooking.length ? "至少留一天做饭" : replaced ? `会替换还没做的 ${replaced} 天，做过的保留` : `会安排 ${cooking.length} 顿晚饭`;
    return `<div class="tonight-row"><span class="tonight-label">哪天不做</span><div class="tonight-chips">${chips(open, data.date, "skip", skip)}</div></div>
      ${cooking.length ? `<div class="tonight-row"><span class="tonight-label">哪天会累</span><div class="tonight-chips">${chips(cooking, data.date, "tired", tired)}</div></div>` : ""}
      <div class="tonight-go"><button type="button" class="primary-button" data-week-generate ${busy || !cooking.length ? "disabled" : ""}>${replaced ? "换一份菜单" : "生成菜单"}</button><span>${esc(hint)}</span></div>`;
  }

  function shoppingMarkup(plan) {
    const toBuy = list(plan?.shopping?.toBuy);
    const pantry = list(plan?.shopping?.checkPantry);
    const items = toBuy.length
      ? `<div class="week-buy">${toBuy.map((item) => `<span class="week-buy-item">${esc(item.name)}${item.meals > 1 ? `（${Number(item.meals)} 顿）` : ""}</span>`).join("")}</div><div class="tonight-actions"><button type="button" class="primary-button" data-week-shop ${busy ? "disabled" : ""}>全部加入采购清单</button></div>`
      : `<p>没有要再加的主料，缺的都已在采购清单上。</p>`;
    return `<div class="support-copy">${items}${pantry.length ? `<p>调料看看家里有没有：${esc(pantry.join("、"))}</p>` : ""}<p>前几天会用掉的库存已经扣除，用量是估计的，买之前再核对一下。</p></div>`;
  }

  function render(data, description) {
    const current = view(data);
    const { week, plan } = current;
    const days = list(plan?.days);
    const upcoming = days.filter((day) => day.toBuy);
    const done = days.filter((day) => day.completed).length;
    const names = upcoming.map((day) => day.mainRecipe?.name);
    const repeated = new Set(names).size < names.length;
    const tabs = `<div class="week-tabs" role="group" aria-label="选择哪一周">${[["this", "本周"], ["next", "下周"]].map(([value, label]) => `<button type="button" class="tonight-chip" data-week-choose="${value}" aria-pressed="${week === value}">${label}</button>`).join("")}</div>`;
    const list7 = days.length ? planRows(plan) : `<p class="tonight-empty">还没有${week === "next" ? "下周" : "本周"}的菜单，点上面的按钮就能生成。</p>`;
    return `${pageIntro("WEEKLY MENU", "每周计划", description, `<button class="secondary-button" data-chat-prompt="按我的饮食资料和现有库存，帮我调整${week === "next" ? "下周" : "这周"}的菜单。">让助手帮忙调整</button>`)}
      <section class="tonight-panel">${tabs}${pickerMarkup(data, current)}</section>
      <div class="grid section-grid"><div>${panel(week === "next" ? "下周晚餐" : "本周晚餐", list7, days.length ? `从 ${plan.weekStartDate} 开始 · ${done}/${days.length} 天已完成 · 点某一天可以看做法或换菜` : "")}${repeated ? `<p class="support-copy">按现在的过敏忌口、设备和时间上限，能做的菜不够排满，所以有重复。</p>` : ""}</div><div>${upcoming.length ? panel("要买什么", shoppingMarkup(plan)) : ""}</div></div>`;
  }

  async function write(url, payload) {
    const pending = getPendingWrite(url, payload);
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-Diet-User-Id": encodeURIComponent(pending.userId) }, body: JSON.stringify({ ...pending.payload, operationId: pending.operationId }) });
    const result = await response.json();
    localStorage.removeItem(pending.key);
    if (!response.ok) {
      if (response.status === 409) await refreshData();
      throw new Error(result.error || "操作失败，请重试。");
    }
    return result;
  }

  async function run(action) {
    if (busy) return;
    busy = true;
    renderPage();
    try { await action(); } catch (error) { toast(error instanceof Error ? error.message : "操作失败，请重试。"); }
    finally { busy = false; renderPage(); }
  }

  async function generate() {
    const { plan, weekStartDate, open } = view(getData());
    const skipDates = open.filter((date) => skip.has(date));
    const result = await write("/api/weekly-plan/generate", {
      weekStartDate, updatedAt: plan?.updatedAt ?? null, skipDates,
      tiredDates: open.filter((date) => tired.has(date) && !skip.has(date)),
    });
    await refreshData();
    const empty = list(result.emptyDates);
    toast(empty.length ? `有 ${empty.length} 天没找到合适的菜，先空着了。` : "菜单排好了，点某一天可以换菜。");
  }

  async function shop() {
    const { plan, weekStartDate } = view(getData());
    const items = list(plan?.shopping?.toBuy).map((item) => item.name);
    await write("/api/shopping-list/add-from-week", { weekStartDate, updatedAt: plan.updatedAt, items });
    await refreshData();
    toast(`已把 ${items.length} 样加入采购清单。`);
  }

  root.addEventListener("click", (event) => {
    const button = event.target.closest("[data-week-choose],[data-week-skip],[data-week-tired],[data-week-generate],[data-week-shop]");
    if (!button || busy) return;
    const { weekChoose, weekSkip, weekTired } = button.dataset;
    if (weekChoose) chosenWeek = weekChoose;
    else if (weekSkip) { if (!skip.delete(weekSkip)) skip.add(weekSkip); }
    else if (weekTired) { if (!tired.delete(weekTired)) tired.add(weekTired); }
    else { run(button.matches("[data-week-shop]") ? shop : generate); return; }
    renderPage();
    const attribute = weekChoose ? "choose" : weekSkip ? "skip" : "tired";
    root.querySelector(`[data-week-${attribute}="${weekChoose ?? weekSkip ?? weekTired}"]`)?.focus();
  });

  return { render };
}
