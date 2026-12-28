import { clock, createDinnerReminder, dinnerEvents } from "./dinnerReminder.js";
import { createDishReview } from "./dishReview.js";
import { fetchStockUse, readStockUse, stockUseForm } from "./stockUse.js";
import { esc, list } from "./viewFormatters.js";

const COMMON_INGREDIENTS = [
  ["肉和水产", ["鸡腿", "鸡胸肉", "鸡翅", "猪肉", "排骨", "牛肉", "虾", "鱼"]],
  ["蔬菜", ["番茄", "土豆", "青椒", "茄子", "白菜", "西兰花", "黄瓜", "青菜"]],
  ["其他", ["鸡蛋", "豆腐", "面条", "米饭"]],
];
const SHOPPING_OPTIONS = [["30", "30 分钟"], ["45", "45 分钟"], ["60", "1 小时"], ["none", "今晚不买菜"]];
const PRESET = new Set(COMMON_INGREDIENTS.flatMap(([, names]) => names));

/** 首页"今晚吃什么"：点选主料 → 1 个首选 + 2 个备选，全程不需要模型 API Key。 */
export function createTonightController({ cookMode, root, getData, refreshData, getPendingWrite, toast }) {
  let boundUser = null;
  let selected = new Set();
  let tired = false;
  let eatAt = "";
  let shopping = "45";
  let result = null;
  let seen = [];
  let openId = null;
  /** 正在确认库存的菜：{ dishId, preview }。 */
  let settling = null;
  /** 刚记下的一顿，留着给撤销用。 */
  let cooked = null;
  let busy = false;
  let requestVersion = 0;
  const reminder = createDinnerReminder({ root, toast });
  const review = createDishReview({ root, getTaste: () => getData()?.taste, getUserId: () => getData()?.userId, write, refreshData, run, toast });

  function reset(userId) {
    boundUser = userId;
    selected = new Set();
    tired = false;
    eatAt = "";
    shopping = "45";
    result = null;
    seen = [];
    openId = null;
    settling = null;
    cooked = null;
    requestVersion += 1;
    reminder.bind(userId);
  }

  const chip = (name) => `<button type="button" class="tonight-chip" data-tonight-have="${esc(name)}" aria-pressed="${selected.has(name)}">${esc(name)}</button>`;

  function pickerMarkup(data) {
    const stocked = list(data.inventory?.availableIngredients).filter((item) => item.isAvailable === true).length;
    const extra = [...selected].filter((name) => !PRESET.has(name));
    const groups = [...COMMON_INGREDIENTS, ...(extra.length ? [["自己填的", extra]] : [])];
    return `${groups.map(([label, names]) => `<div class="tonight-row"><span class="tonight-label">${esc(label)}</span><div class="tonight-chips">${names.map(chip).join("")}</div></div>`).join("")}
      <form class="tonight-row" data-tonight-add><label class="tonight-label" for="tonight-extra">还有别的</label><div class="tonight-chips"><input id="tonight-extra" name="extra" maxlength="40" placeholder="例如：蘑菇" autocomplete="off"><button type="submit" class="secondary-button">添加</button></div></form>
      <div class="tonight-row"><span class="tonight-label">今天累吗</span><div class="tonight-chips"><button type="button" class="tonight-chip" data-tonight-tired="0" aria-pressed="${!tired}">还行</button><button type="button" class="tonight-chip" data-tonight-tired="1" aria-pressed="${tired}">很累，越省事越好</button></div></div>
      <div class="tonight-row"><label class="tonight-label" for="tonight-eat-at">几点开饭</label><div class="tonight-chips"><input id="tonight-eat-at" type="time" value="${esc(eatAt)}" data-tonight-eat-at><span class="tonight-hint">不填就从现在开始算</span></div></div>
      <div class="tonight-row"><span class="tonight-label">缺菜多久到</span><div class="tonight-chips">${SHOPPING_OPTIONS.map(([value, label]) => `<button type="button" class="tonight-chip" data-tonight-shopping="${value}" aria-pressed="${shopping === value}">${label}</button>`).join("")}</div></div>
      <div class="tonight-go"><button type="button" class="primary-button" data-tonight-go>今晚吃什么</button><span>${stocked ? `库存里的 ${stocked} 样食材会自动算上` : "不选也可以，会直接给几道参考"}</span></div>`;
  }

  function dishMarkup(dish, index) {
    const toBuy = dish.missing.filter((item) => !item.alreadyListed);
    const listed = dish.missing.filter((item) => item.alreadyListed);
    const facts = [
      dish.uses.length ? `用到你的：${dish.uses.join("、")}` : "",
      list(dish.why).length ? `推荐理由：${dish.why.join("；")}` : "",
      dish.missing.length ? "" : "主料齐了",
      toBuy.length ? `还差：${toBuy.map((item) => item.name).join("、")}` : "",
      listed.length ? `已在采购清单：${listed.map((item) => item.name).join("、")}` : "",
      dish.checkPantry.length ? `确认家里有：${dish.checkPantry.join("、")}` : "",
    ].filter(Boolean);
    const open = openId === dish.id;
    return `<article class="tonight-dish${index === 0 ? " first" : ""}">
      <div class="tonight-rank">${index === 0 ? "就吃这个" : "或者"}</div>
      <h3>${esc(dish.name)}</h3>
      <p class="tonight-time">动手 ${Number(dish.activeMinutes)} 分钟，共 ${Number(dish.totalMinutes)} 分钟${dish.advancePrep ? `，另需提前准备 ${Number(dish.advancePrep.minutes)} 分钟` : ""}</p>
      <ol class="tonight-schedule">${dinnerEvents(dish).map((event) => `<li><time>${esc(clock(event.at))}</time><span>${esc(event.label)}</span></li>`).join("")}</ol>
      ${facts.map((fact) => `<p>${esc(fact)}</p>`).join("")}
      <div class="tonight-actions"><button type="button" class="${index === 0 ? "primary-button" : "secondary-button"}" data-tonight-plan="${esc(dish.id)}">定这道，到点提醒我</button><button type="button" class="secondary-button" data-tonight-open="${esc(dish.id)}" aria-expanded="${open}">${open ? "收起做法" : "看做法"}</button>${toBuy.length ? `<button type="button" class="secondary-button" data-tonight-buy="${esc(dish.id)}">缺的加入采购清单</button>` : listed.length ? `<button type="button" class="secondary-button" data-page="inventory">去采购</button>` : ""}<button type="button" class="secondary-button" data-tonight-done="${esc(dish.id)}">做完了，记一笔</button></div>
      ${settling?.dishId === dish.id ? stockUseForm(settling.preview, "记录晚餐并更新库存") : ""}
      ${open ? `<div class="tonight-method"><button type="button" class="primary-button" data-tonight-cook="${esc(dish.id)}">一步步带我做</button><p>食材：${esc(dish.ingredients.join("、"))}</p><ol>${dish.steps.map((step) => `<li>${esc(step)}</li>`).join("")}</ol></div>` : ""}
    </article>`;
  }

  function cookedMarkup() {
    if (!cooked) return "";
    return `<div class="tonight-cooked"><p>已记录晚餐：${esc(cooked.name)}。接下来几天不会再推荐它。</p>${cooked.summary.length ? `<p>库存已更新：${esc(cooked.summary.join("；"))}</p>` : ""}<button type="button" class="secondary-button" data-tonight-undo>撤销这次记录</button></div>`;
  }

  function resultMarkup() {
    if (!result) return cookedMarkup();
    const safety = result.avoided.length
      ? `<p class="tonight-safety">已避开：${esc(result.avoided.join("、"))}。包装食品请再看一眼配料表。</p>`
      : `<p class="tonight-safety">还没有填写过敏或忌口，推荐不会避开任何食材。<button type="button" class="text-button" data-page="profile">去填写</button></p>`;
    if (!result.dishes.length) {
      return `<p class="tonight-empty">${esc(result.emptyReason)}</p>${seen.length ? '<button type="button" class="secondary-button" data-tonight-go>重新开始</button>' : ""}${safety}`;
    }
    return `<div class="tonight-dishes">${result.dishes.map(dishMarkup).join("")}</div><div class="tonight-actions"><button type="button" class="secondary-button" data-tonight-more>都不想吃，换一批</button></div>${safety}`;
  }

  function render(data) {
    if (boundUser !== data.userId) reset(data.userId);
    const planned = list(data.weeklyPlan?.days).find((day) => day.date === data.date && !day.completed && !day.hasDinnerLog && !day.executionBlockedReason);
    return `<section class="tonight-panel" aria-label="今晚吃什么"><h2>${planned ? "想换一道？" : "今晚吃什么"}</h2><p class="tonight-intro">${planned ? `今晚排的是${esc(planned.mainRecipe?.name ?? "")}。不想吃的话，点几样手边的主料另选。` : "点几样手边的主料，给你定一道。"}</p>${reminder.render()}${review.renderPending()}<div data-tonight-picker>${pickerMarkup(data)}</div><div data-tonight-result aria-live="polite">${resultMarkup()}</div>${review.renderLearned()}</section>`;
  }

  const rerenderPicker = () => { const area = root.querySelector("[data-tonight-picker]"); if (area) area.innerHTML = pickerMarkup(getData()); };
  const rerenderResult = () => { const area = root.querySelector("[data-tonight-result]"); if (area) area.innerHTML = resultMarkup(); };

  async function recommend(more) {
    const version = ++requestVersion;
    const userId = getData().userId;
    if (!more) seen = [];
    const query = new URLSearchParams();
    for (const name of selected) query.append("have", name);
    if (tired) query.set("tired", "1");
    if (eatAt) query.set("eatAt", eatAt);
    query.set("shopping", shopping);
    for (const id of seen) query.append("exclude", id);
    const response = await fetch(`/api/tonight?${query}`, { cache: "no-store" });
    const body = await response.json();
    // 等待期间又点了一次，或换了用户：旧结果作废
    if (version !== requestVersion || getData()?.userId !== userId) return;
    if (!response.ok) throw new Error(body.error || "推荐失败，请重试。");
    result = body;
    settling = null;
    cooked = null;
    openId = null;
    seen = [...seen, ...body.dishes.map((dish) => dish.id)];
    if (body.dishes.length) try { localStorage.setItem(`diet-agent:onboarding:first-dinner:${userId}`, "true"); } catch {}
    rerenderResult();
  }

  async function write(endpoint, payload) {
    const pending = getPendingWrite(endpoint, payload);
    const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", "X-Diet-User-Id": encodeURIComponent(pending.userId) }, body: JSON.stringify({ ...pending.payload, operationId: pending.operationId }) });
    const body = await response.json();
    localStorage.removeItem(pending.key);
    if (!response.ok) throw Object.assign(new Error(body.error || "保存失败，请重试。"), { status: response.status });
    return body;
  }

  async function addMissing(dish) {
    for (const item of dish.missing.filter((entry) => !entry.alreadyListed)) {
      await write("/api/inventory/items", { name: item.name, status: "planned" });
      // 同一样食材可能几道菜都缺，一起标成已列入
      for (const other of result.dishes) for (const entry of other.missing) if (entry.name === item.name) entry.alreadyListed = true;
    }
    toast("缺的主料已加入采购清单。");
    await refreshData();
  }

  /** 有用到的库存就先让用户核对，没有就直接记。 */
  async function finishDish(dish) {
    const userId = getData().userId;
    const preview = await fetchStockUse([dish.id], getData().date);
    if (getData()?.userId !== userId || !result?.dishes.includes(dish)) return;
    if (!preview.items.length) { await recordMeal(dish, preview, []); return; }
    settling = { dishId: dish.id, preview };
    rerenderResult();
    root.querySelector("[data-stock-use]")?.scrollIntoView({ block: "nearest" });
  }

  async function recordMeal(dish, preview, items) {
    try {
      const saved = await write("/api/cooked", { recipeId: dish.id, date: getData().date, inventoryUpdatedAt: preview.inventoryUpdatedAt, items });
      cooked = { id: saved.id, name: dish.name, summary: saved.summary };
    } catch (error) {
      // 库存在别处改过：换成最新的再让用户核对
      if (error.status === 409) { settling = null; await refreshData(); await finishDish(dish); }
      throw error;
    }
    result = null;
    settling = null;
    reminder.cancel();
    toast(`已记录晚餐：${dish.name}`);
    await refreshData();
  }

  async function undoCooked() {
    const { skipped } = await write(`/api/cooked/${encodeURIComponent(cooked.id)}/undo`, {});
    cooked = null;
    toast(skipped.length ? `已撤销。${skipped.join("、")}后来又改过，请到库存页核对。` : "已撤销，库存和晚餐记录都恢复了。");
    await refreshData();
    rerenderResult();
  }

  async function run(action, button) {
    if (busy) return;
    busy = true;
    if (button) button.disabled = true;
    try { await action(); } catch (error) { toast(error instanceof Error ? error.message : "操作失败，请重试。"); }
    finally { busy = false; if (button?.isConnected) button.disabled = false; }
  }

  root.addEventListener("submit", (event) => {
    if (event.target.matches("[data-stock-use]") && settling) {
      event.preventDefault();
      const { dishId, preview } = settling;
      const dish = result?.dishes.find((entry) => entry.id === dishId);
      const items = readStockUse(event.target);
      if (dish) run(() => recordMeal(dish, preview, items), event.target.querySelector("button[type=submit]"));
      return;
    }
    if (!event.target.matches("[data-tonight-add]")) return;
    event.preventDefault();
    const names = String(new FormData(event.target).get("extra") ?? "").split(/[,，、\s]+/).filter(Boolean);
    if (!names.length) return;
    for (const name of names) selected.add(name);
    rerenderPicker();
    root.querySelector("#tonight-extra")?.focus();
  });

  root.addEventListener("change", (event) => { if (event.target.matches("[data-tonight-eat-at]")) eatAt = event.target.value; });

  root.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const { tonightHave, tonightTired, tonightOpen, tonightBuy, tonightDone, tonightShopping, tonightPlan } = button.dataset;
    const dish = (id) => result?.dishes.find((entry) => entry.id === id);
    if (tonightHave !== undefined) {
      if (selected.has(tonightHave)) selected.delete(tonightHave); else selected.add(tonightHave);
      button.setAttribute("aria-pressed", String(selected.has(tonightHave)));
    } else if (tonightTired !== undefined) {
      tired = tonightTired === "1";
      root.querySelectorAll("[data-tonight-tired]").forEach((node) => node.setAttribute("aria-pressed", String((node.dataset.tonightTired === "1") === tired)));
    } else if (tonightShopping !== undefined) {
      shopping = tonightShopping;
      root.querySelectorAll("[data-tonight-shopping]").forEach((node) => node.setAttribute("aria-pressed", String(node.dataset.tonightShopping === shopping)));
    } else if (tonightPlan !== undefined && dish(tonightPlan)) {
      reminder.set(dish(tonightPlan));
      root.querySelector("[data-dinner-plan]")?.scrollIntoView({ block: "nearest" });
    } else if (button.matches("[data-tonight-go]")) run(() => recommend(false), button);
    else if (button.matches("[data-tonight-more]")) run(() => recommend(true), button);
    else if (tonightOpen !== undefined) {
      openId = openId === tonightOpen ? null : tonightOpen;
      rerenderResult();
      root.querySelector(`[data-tonight-open="${CSS.escape(tonightOpen)}"]`)?.focus();
    } else if (button.dataset.tonightCook !== undefined && dish(button.dataset.tonightCook)) {
      const { id, name, ingredients, steps } = dish(button.dataset.tonightCook);
      cookMode.open({ key: `tonight:${id}`, title: name, recipes: [{ name, ingredients, steps }], onFinish: () => root.querySelector(`[data-tonight-done="${CSS.escape(id)}"]`)?.click() });
    } else if (tonightBuy !== undefined && dish(tonightBuy)) run(() => addMissing(dish(tonightBuy)), button);
    else if (tonightDone !== undefined && dish(tonightDone)) run(() => finishDish(dish(tonightDone)), button);
    else if (button.matches("[data-stock-cancel]") && settling) { settling = null; rerenderResult(); }
    else if (button.matches("[data-tonight-undo]") && cooked) run(undoCooked, button);
  });

  /** 从别处带着一样主料过来，直接推荐。 */
  function pick(name) {
    selected.add(name);
    rerenderPicker();
    root.querySelector(".tonight-panel")?.scrollIntoView({ block: "start" });
    return run(() => recommend(false));
  }

  return { render, pick };
}
