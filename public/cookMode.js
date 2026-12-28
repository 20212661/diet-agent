import { esc, list } from "./viewFormatters.js";

const STORAGE_KEY = "diet-agent:cooking";
/** 超过这么久没动过的进度不再接着用。 */
const RESUME_MS = 4 * 60 * 60 * 1000;
const RING_MS = 60_000;
const SYNC_MS = 4_000;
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
export function createCookMode({ getUserId = () => null } = {}) {
  let dialog = null;
  let session = null;
  /** 计时不跟着页面走：退出做菜页、换一道菜或刷新后仍然会响。synced 表示电脑上的程序也在计。 */
  let timers = [];
  /** 刚在这里关掉的，免得还在路上的旧答复又把它带回来。 */
  const dismissed = new Set();
  /** 电脑能不能放出铃声：true / false / null（还没试过）。 */
  let computerSound = null;
  let syncing = null;
  let dock = null;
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
      timers = list(saved.timers).filter((timer) => Number.isFinite(timer?.endsAt)).map((timer) => ({ id: String(timer.id), text: String(timer.text ?? "计时"), endsAt: timer.endsAt, rang: Boolean(timer.rang), synced: Boolean(timer.synced) }));
    } catch {}
  }

  const onComputer = () => ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);

  function beep() {
    // 电脑上的程序已经在响，同一台电脑的网页就不再叠一层
    if (onComputer() && computerSound && ringing().every((timer) => timer.synced)) return;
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

  /** 说清楚到点时谁会响，别让人以为电脑也在计。 */
  function soundNote(timer) {
    if (timer.rang) return "";
    if (!timer.synced) return onComputer() ? "" : "没连上电脑，只在这台手机上响";
    if (computerSound === false) return "电脑放不出声音，只会在屏幕上提示";
    return onComputer() ? "" : computerSound ? "电脑也会响，可以锁屏" : "电脑也在计时，可以锁屏";
  }

  const timerMarkup = () => timers.map((timer) => `<div class="cook-timer${timer.rang ? " rang" : ""}" role="${timer.rang ? "alert" : "timer"}"><span>${esc(timer.text)}${soundNote(timer) ? `<small>${soundNote(timer)}</small>` : ""}</span><strong data-cook-left="${esc(timer.id)}">${timer.rang ? "时间到" : countdown(timer.endsAt - Date.now())}</strong><button type="button" class="secondary-button" data-cook-clear="${esc(timer.id)}">${timer.rang ? "知道了" : "取消"}</button></div>`).join("");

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
      const node = timer.rang ? null : (dialog?.open ? dialog : dock)?.querySelector(`[data-cook-left="${CSS.escape(timer.id)}"]`);
      if (node) node.textContent = countdown(timer.endsAt - Date.now());
    }
    if (due.length) { save(); renderTimers(); }
    if (due.length || (ringing().length && Date.now() - lastBeep > 5000)) {
      lastBeep = Date.now();
      beep();
    }
    if (!dialog?.open && !timers.some((timer) => !timer.rang) && !ringing().length) { clearInterval(ticker); ticker = null; }
  }

  function startTicking() {
    ticker ??= setInterval(tick, 500);
  }

  /** 做菜页里显示在顶部；不在做菜页时浮在页面底部，电脑上也能看到手机开的计时。 */
  function renderTimers() {
    if (dialog?.open) dialog.querySelector("[data-cook-timers]").innerHTML = timerMarkup();
    if (!dock) {
      if (!timers.length) return;
      dock = document.createElement("div");
      dock.className = "timer-dock";
      dock.setAttribute("aria-label", "做菜计时");
      dock.addEventListener("click", onClick);
      document.body.append(dock);
    }
    dock.hidden = Boolean(dialog?.open) || !timers.length;
    dock.innerHTML = dock.hidden ? "" : timerMarkup();
  }

  async function call(path, method = "GET", body) {
    const response = await fetch(`/api/timers${path}`, { method, cache: "no-store",
      ...(method === "GET" ? {} : { headers: { "Content-Type": "application/json", "X-Diet-User-Id": encodeURIComponent(getUserId() ?? "") } }),
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  }

  /** 和电脑上的程序对一遍：补登记、收下别处开的、去掉别处关的。 */
  async function syncOnce() {
    const before = JSON.stringify([timers, computerSound]);
    try {
      let state = await call("");
      const known = new Set([...state.timers.map((timer) => timer.id), ...state.cleared]);
      for (const id of dismissed) if (state.timers.some((timer) => timer.id === id)) state = await call(`/${encodeURIComponent(id)}`, "DELETE");
      for (const timer of timers.filter((item) => !item.rang && !known.has(item.id))) {
        const seconds = (timer.endsAt - Date.now()) / 1000;
        if (seconds > 0) state = await call("", "POST", { id: timer.id, label: timer.text, seconds });
      }
      const cleared = new Set(state.cleared);
      timers = timers.filter((timer) => !cleared.has(timer.id));
      for (const remote of state.timers) {
        if (dismissed.has(remote.id)) continue;
        const endsAt = Date.now() + remote.remainingMs;
        const local = timers.find((timer) => timer.id === remote.id);
        if (!local) timers.push({ id: remote.id, text: remote.label, endsAt, rang: remote.rang, synced: true });
        else {
          local.synced = true;
          if (Math.abs(local.endsAt - endsAt) > 1500) local.endsAt = endsAt;
        }
      }
      computerSound = state.sound;
    } catch {
      for (const timer of timers) timer.synced = false;
    }
    if (JSON.stringify([timers, computerSound]) === before) return;
    save();
    renderTimers();
    if (timers.length) startTicking();
  }

  function sync() {
    if (!getUserId()) return;
    // 正在对的时候又有改动：对完再对一遍
    if (syncing) { syncing.again = true; return; }
    const run = { again: false };
    syncing = run;
    syncOnce().finally(() => {
      syncing = null;
      if (run.again) sync();
    });
  }

  /** 局域网 http 下多数手机不支持防熄屏，拿不到就算了。 */
  async function keepAwake() {
    try { wakeLock = await navigator.wakeLock?.request("screen"); } catch {}
  }

  function dismiss(ids) {
    for (const id of ids) {
      dismissed.add(id);
      // 没连上也没关系，下次对的时候会再关一次
      call(`/${encodeURIComponent(id)}`, "DELETE").catch(() => {});
    }
    timers = timers.filter((timer) => !dismissed.has(timer.id));
    save();
    renderTimers();
  }

  function stop() {
    session = null;
    renderTimers();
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
      timers.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 10).padEnd(8, "0")}`, text: `${session.title} 第 ${session.step} 步 · ${start.dataset.cookLabel}`, endsAt: Date.now() + seconds * 1000, rang: false, synced: false });
      save();
      startTicking();
      sync();
    } else if (clear) {
      dismiss([clear.dataset.cookClear]);
    } else if (event.target.closest("[data-cook-finish]")) {
      const { onFinish } = session;
      progress = null;
      save();
      dismiss(timers.filter((timer) => timer.rang).map((timer) => timer.id));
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
    renderTimers();
    startTicking();
    tick();
    keepAwake();
  }

  restore();
  if (timers.some((timer) => !timer.rang) || ringing().length) startTicking();
  renderTimers();
  setInterval(() => { if (!document.hidden) sync(); }, SYNC_MS);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) sync(); });
  return { open };
}
