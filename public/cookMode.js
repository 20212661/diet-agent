import { esc, list } from "./viewFormatters.js";

const STORAGE_KEY = "diet-agent:cooking";
/** 超过这么久没动过的进度不再接着用。 */
const RESUME_MS = 4 * 60 * 60 * 1000;
const RING_MS = 60_000;
const NUMBERS = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十五: 15, 二十: 20, 三十: 30, 四十: 40 };
const SECONDS = { 秒: 1, 分钟: 60, 小时: 3600 };

/** 步骤里写到的时长。"3-5 分钟"按 3 分钟计，先看一眼总比煮过头好。 */
export function stepTimers(step) {
  const text = String(step).replaceAll("*", "").replace(/(\d+)\s*分\s*(\d+)\s*秒/g, (_, minutes, seconds) => `${Number(minutes) * 60 + Number(seconds)} 秒`);
  const pattern = /(?:(\d+(?:\.\d+)?|四十|三十|二十|十五|[一两二三四五六七八九十])\s*(个半|半)?|(半))\s*(?:[-~～–—到至]+\s*(?:\d+(?:\.\d+)?|[一两二三四五六七八九十]+)\s*)?个?\s*(秒|分钟|小时)/g;
  const found = new Map();
  for (const [, number, half, onlyHalf, unit] of text.matchAll(pattern)) {
    const amount = (number ? NUMBERS[number] ?? Number(number) : 0) + (half || onlyHalf ? 0.5 : 0);
    const seconds = Math.round(amount * SECONDS[unit]);
    if (seconds >= 10 && seconds <= 12 * 3600) found.set(seconds, { seconds, label: durationLabel(seconds) });
  }
  return [...found.values()];
}

function durationLabel(seconds) {
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = seconds / 60;
  if (minutes < 60 || minutes % 30) return `${Number(minutes.toFixed(1))} 分钟`;
  return `${minutes / 60} 小时`;
}

function countdown(milliseconds) {
  const total = Math.max(0, Math.ceil(milliseconds / 1000));
  const parts = [Math.floor(total / 60) % 60, total % 60].map((part) => String(part).padStart(2, "0"));
  return total >= 3600 ? `${Math.floor(total / 3600)}:${parts.join(":")}` : parts.join(":");
}

/** 全屏分步做菜：一屏一步、大字大按钮、可同时开几个计时，刷新后接着做。 */
export function createCookMode({ toast = () => {} } = {}) {
  let dialog = null;
  let session = null;
  /** 计时不跟着页面走：退出做菜页、换一道菜或刷新后仍然会响。 */
  let timers = [];
  /** 做到哪道菜的第几步。 */
  let progress = null;
  let ticker = null;
  let lastBeep = 0;
  let audio = null;
  let wakeLock = null;

  function save() {
    try {
      if (progress || timers.length) localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...progress, timers, savedAt: Date.now() }));
      else localStorage.removeItem(STORAGE_KEY);
    } catch {}
  }

  function restore() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
      if (!saved || Date.now() - saved.savedAt > RESUME_MS) return;
      if (typeof saved.key === "string") progress = { key: saved.key, step: Number(saved.step) || 0 };
      timers = list(saved.timers).filter((timer) => Number.isFinite(timer?.endsAt)).map((timer) => ({ ...timer, id: String(timer.id), step: Number(timer.step) }));
    } catch {}
  }

  function beep() {
    try {
      for (let index = 0; index < 4; index++) {
        const sound = audio.createOscillator();
        const volume = audio.createGain();
        sound.frequency.value = 880;
        volume.gain.value = 0.25;
        sound.connect(volume).connect(audio.destination);
        sound.start(audio.currentTime + index * 0.45);
        sound.stop(audio.currentTime + index * 0.45 + 0.22);
      }
    } catch {}
    try { navigator.vibrate?.([300, 150, 300]); } catch {}
  }

  const timerMarkup = () => timers.map((timer) => `<div class="cook-timer${timer.rang ? " rang" : ""}" role="${timer.rang ? "alert" : "timer"}"><span>${esc(timer.title)}第 ${timer.step} 步 · ${esc(timer.label)}</span><strong data-cook-left="${esc(timer.id)}">${timer.rang ? "时间到" : countdown(timer.endsAt - Date.now())}</strong><button type="button" class="secondary-button" data-cook-clear="${esc(timer.id)}">${timer.rang ? "知道了" : "取消"}</button></div>`).join("");

  function stepMarkup() {
    const { step, steps, ingredients } = session;
    if (step === 0) return `<p class="cook-kicker">先把食材备齐</p><ul class="cook-ingredients">${ingredients.map((name) => `<li>${esc(name)}</li>`).join("")}</ul>`;
    const current = steps[step - 1];
    const timers = stepTimers(current.text);
    return `<p class="cook-kicker">${current.dish ? `${esc(current.dish)} · ` : ""}第 ${step} 步，共 ${steps.length} 步</p><p class="cook-text">${esc(current.text)}</p>${timers.length ? `<div class="cook-start">${timers.map((timer) => `<button type="button" class="secondary-button" data-cook-timer="${timer.seconds}" data-cook-label="${esc(timer.label)}">计时 ${esc(timer.label)}</button>`).join("")}</div>` : ""}`;
  }

  function render() {
    const last = session.step === session.steps.length;
    dialog.innerHTML = `<header class="cook-head"><strong>${esc(session.title)}</strong><button type="button" class="secondary-button" data-cook-close>退出</button></header>
      <progress class="cook-progress" max="${session.steps.length}" value="${session.step}" aria-label="进度"></progress>
      <div class="cook-timers" data-cook-timers>${timerMarkup()}</div>
      <div class="cook-body" aria-live="polite">${stepMarkup()}</div>
      <footer class="cook-foot"><button type="button" class="secondary-button" data-cook-move="-1" ${session.step === 0 ? "disabled" : ""}>上一步</button>${last ? `<button type="button" class="primary-button" data-cook-finish>${session.onFinish ? "做完了，记一笔" : "做完了"}</button>` : `<button type="button" class="primary-button" data-cook-move="1">${session.step === 0 ? "开始做" : "下一步"}</button>`}</footer>`;
  }

  /** 刚到点、还没人按"知道了"的，一分钟内反复提醒。 */
  const ringing = () => timers.filter((timer) => timer.rang && Date.now() - timer.endsAt < RING_MS);

  function tick() {
    const due = timers.filter((timer) => !timer.rang && timer.endsAt <= Date.now());
    for (const timer of due) timer.rang = true;
    for (const timer of timers) {
      const node = timer.rang ? null : dialog?.querySelector(`[data-cook-left="${CSS.escape(timer.id)}"]`);
      if (node) node.textContent = countdown(timer.endsAt - Date.now());
    }
    if (due.length) { save(); renderTimers(); }
    if (due.length || (ringing().length && Date.now() - lastBeep > 5000)) {
      lastBeep = Date.now();
      beep();
      const timer = due[0] ?? ringing()[0];
      if (!dialog?.open) toast(`时间到：${timer.title}第 ${timer.step} 步，${timer.label}`);
    }
    if (!dialog?.open && !timers.some((timer) => !timer.rang) && !ringing().length) { clearInterval(ticker); ticker = null; }
  }

  function startTicking() {
    ticker ??= setInterval(tick, 500);
  }

  const renderTimers = () => { if (dialog?.open) dialog.querySelector("[data-cook-timers]").innerHTML = timerMarkup(); };

  /** 局域网 http 下多数手机不支持防熄屏，拿不到就算了。 */
  async function keepAwake() {
    try { wakeLock = await navigator.wakeLock?.request("screen"); } catch {}
  }

  function stop() {
    session = null;
    try { wakeLock?.release(); } catch {}
    wakeLock = null;
  }

  function onClick(event) {
    const move = event.target.closest("[data-cook-move]");
    const start = event.target.closest("[data-cook-timer]");
    const clear = event.target.closest("[data-cook-clear]");
    if (move) {
      session.step = Math.min(session.steps.length, Math.max(0, session.step + Number(move.dataset.cookMove)));
      progress = { key: session.key, step: session.step };
      save();
      render();
      dialog.querySelector(".cook-foot .primary-button")?.focus();
    } else if (start) {
      // 手机浏览器只允许在点击时开启声音
      try { audio ??= new (window.AudioContext ?? window.webkitAudioContext)(); audio.resume(); } catch {}
      const seconds = Number(start.dataset.cookTimer);
      timers.push({ id: String(Date.now()), title: `${session.title} `, step: session.step, label: start.dataset.cookLabel, endsAt: Date.now() + seconds * 1000, rang: false });
      save();
      renderTimers();
    } else if (clear) {
      timers = timers.filter((timer) => timer.id !== clear.dataset.cookClear);
      save();
      renderTimers();
    } else if (event.target.closest("[data-cook-finish]")) {
      const { onFinish } = session;
      progress = null;
      timers = timers.filter((timer) => !timer.rang);
      save();
      dialog.close();
      onFinish?.();
    } else if (event.target.closest("[data-cook-close]")) dialog.close();
  }

  function open({ key, title, recipes, onFinish }) {
    if (!dialog) {
      dialog = document.createElement("dialog");
      dialog.className = "cook-mode";
      dialog.setAttribute("aria-label", "分步做菜");
      dialog.addEventListener("click", onClick);
      dialog.addEventListener("close", stop);
      document.body.append(dialog);
    }
    const several = recipes.length > 1;
    const steps = recipes.flatMap((recipe) => list(recipe.steps).map((text) => ({ text, dish: several ? recipe.name : "" })));
    session = { key, title, steps, onFinish, ingredients: [...new Set(recipes.flatMap((recipe) => list(recipe.ingredients)))], step: progress?.key === key ? Math.min(progress.step, steps.length) : 0 };
    render();
    if (!dialog.open) dialog.showModal();
    startTicking();
    tick();
    keepAwake();
  }

  restore();
  if (timers.some((timer) => !timer.rang) || ringing().length) startTicking();
  return { open };
}
