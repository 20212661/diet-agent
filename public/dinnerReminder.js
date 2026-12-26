import { esc, list } from "./viewFormatters.js";

const TICK_MS = 15_000;
/** 错过太久（例如网页关了一阵）就不再弹提醒，只在面板里标成已过。 */
const LATE_LIMIT_MS = 10 * 60_000;
const KEEP_AFTER_DINNER_MS = 2 * 60 * 60_000;

export function clock(iso) {
  const date = new Date(iso);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** 一道菜今晚要做的事，按时间排好：下单 → 提前准备 → 开火 → 开饭。 */
export function dinnerEvents(dish) {
  const { schedule } = dish;
  const missing = list(dish.missing).map((item) => item.name).join("、");
  return [
    schedule.orderBy && { at: schedule.orderBy, label: `最晚下单：${missing}`, alert: `该下单买菜了：${missing}` },
    schedule.prepAt && { at: schedule.prepAt, label: `提前准备：${dish.advancePrep.step}`, alert: `该提前准备了：${dish.advancePrep.step}` },
    { at: schedule.cookAt, label: "开火", alert: `该开火做${dish.name}了` },
    { at: schedule.eatAt, label: "开饭", alert: "" },
  ].filter(Boolean);
}

/** 定好今晚的菜以后到点提醒。只保存在本机浏览器，网页开着才会响。 */
export function createDinnerReminder({ root, toast, now = () => Date.now() }) {
  let storageKey = null;
  let plan = null;
  let timer = null;

  function save() {
    try {
      if (plan) localStorage.setItem(storageKey, JSON.stringify(plan));
      else localStorage.removeItem(storageKey);
    } catch {}
  }

  function bind(userId) {
    storageKey = `diet-agent:user:${userId}:dinner-plan`;
    plan = null;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
      if (typeof saved?.name === "string" && Array.isArray(saved.events) && saved.events.length) plan = saved;
    } catch {}
    tick();
  }

  function notify(message) {
    toast(message);
    try {
      if (typeof Notification !== "undefined" && Notification.permission === "granted") new Notification("晚饭提醒", { body: message });
    } catch {}
  }

  function tick() {
    clearTimeout(timer);
    if (!plan) return;
    const current = now();
    if (current > Date.parse(plan.events.at(-1).at) + KEEP_AFTER_DINNER_MS) { cancel(); return; }
    for (const event of plan.events) {
      const late = current - Date.parse(event.at);
      if (event.fired || late < 0) continue;
      event.fired = true;
      if (event.alert && late <= LATE_LIMIT_MS) notify(event.alert);
    }
    save();
    rerender();
    timer = setTimeout(tick, TICK_MS);
  }

  async function set(dish) {
    plan = { name: dish.name, events: dinnerEvents(dish).map((event) => ({ ...event, fired: false })) };
    tick();
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      try { await Notification.requestPermission(); } catch {}
      rerender();
    }
  }

  function cancel() {
    clearTimeout(timer);
    plan = null;
    save();
    rerender();
  }

  function countdown(at) {
    const minutes = Math.ceil((Date.parse(at) - now()) / 60_000);
    return minutes >= 60 ? `还有 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟` : `还有 ${minutes} 分钟`;
  }

  function markup() {
    if (!plan) return "";
    const next = plan.events.find((event) => !event.fired);
    const popup = typeof Notification !== "undefined" && Notification.permission === "granted";
    return `<div class="tonight-plan"><h3>今晚定了：${esc(plan.name)}</h3><ol>${plan.events.map((event) => `<li class="${event.fired ? "past" : event === next ? "next" : ""}"><time>${esc(clock(event.at))}</time><span>${esc(event.label)}${event === next ? `<strong>${esc(countdown(event.at))}</strong>` : ""}</span></li>`).join("")}</ol><p>${popup ? "到点会弹出系统通知，请保持这个网页开着。" : "到点只会在这个网页里提醒，请保持网页开着。"}</p><button type="button" class="secondary-button" data-dinner-cancel>取消提醒</button></div>`;
  }

  function rerender() {
    const area = root.querySelector("[data-dinner-plan]");
    if (area) area.innerHTML = markup();
  }

  root.addEventListener("click", (event) => { if (event.target.closest("[data-dinner-cancel]")) cancel(); });

  return { bind, set, cancel, render: () => `<div data-dinner-plan>${markup()}</div>` };
}
