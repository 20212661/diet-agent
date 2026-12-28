import { esc, list, pageIntro, panel } from "./viewFormatters.js";

const dateTime = (value) => new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(value));

/** 电脑上的「手机访问」页：配对二维码和已配对的手机。手机上打不开这一页。 */
export function createPhoneController({ root, getData, isActive, toast }) {
  let state = null;
  let message = "";
  let shown = "";

  function deviceRows() {
    const devices = list(state.devices);
    if (!devices.length) return `<p class="support-copy">还没有配对的手机。</p>`;
    return devices.map((device) => `<div class="phone-device"><span><strong>${esc(device.label)}</strong><small>${esc(dateTime(device.createdAt))} 配对 · ${esc(dateTime(device.lastSeenAt))} 用过</small></span><button type="button" class="secondary-button" data-phone-remove="${esc(device.id)}">移除</button></div>`).join("");
  }

  const soundPanel = () => panel("做菜计时的铃声", `<p class="phone-copy">在手机或电脑上开的计时，到点时这台电脑会响，手机可以锁屏。请保持程序运行、电脑不休眠、音量打开。</p><button type="button" class="secondary-button" data-alarm-test>试一下铃声</button>`);

  function render() {
    const intro = pageIntro("PHONE ACCESS", "手机访问", "做饭时用手机看步骤、记库存，和电脑用同一份数据。");
    if (message) return `${intro}<p class="support-copy">${esc(message)}</p>`;
    if (!state) return `${intro}<div class="skeleton"></div>`;
    if (!state.enabled) {
      return `${intro}${panel("还没有开启", `${state.reason ? `<p class="phone-copy">${esc(state.reason)}</p>` : ""}<p class="phone-copy">默认只有这台电脑能打开工作台。要用手机访问，请先关掉正在运行的程序，再在项目目录里运行：</p><pre class="phone-command">npm run phone</pre><p class="phone-copy">启动后回到这一页扫码。Windows 第一次运行时会问是否允许访问网络，请只勾选「专用网络」。</p>`)}${soundPanel()}`;
    }
    return `${intro}<div class="grid section-grid"><div>${panel("扫码配对", `<div class="phone-pair"><img src="${esc(state.qr)}" width="240" height="240" alt="配对二维码"><div><p class="phone-copy">手机连同一个 Wi-Fi，用系统相机扫码，在手机浏览器里打开。</p><p class="phone-copy">扫不了就打开 <strong>${esc(state.address)}</strong> ，输入：</p><p class="phone-code">${state.codeLocked ? "输错太多次，暂时只能扫码" : esc(`${state.code.slice(0, 3)} ${state.code.slice(3)}`)}</p><p class="phone-copy">${esc(dateTime(state.expiresAt))} 前有效，只能用一次。</p><button type="button" class="secondary-button" data-phone-renew>换一个</button></div></div>`)}</div><div>${panel("已配对的手机", deviceRows(), "移除后立即不能再访问")}${panel("请注意", `<p class="phone-copy">连接没有加密。只在自己家的网络里用，不要在公共 Wi-Fi 下开启。</p><p class="phone-copy">配对过的手机能查看和修改全部饮食数据，也能使用对话。</p>`)}${soundPanel()}</div></div>`;
  }

  function show() {
    if (!isActive()) return;
    const markup = render();
    // 内容没变就不重画，免得打断正在扫的二维码
    if (markup !== shown || !root.querySelector(".phone-pair, .phone-command")) root.innerHTML = markup;
    shown = markup;
  }

  async function call(url, method = "GET") {
    const response = await fetch(url, { method, cache: "no-store", ...(method === "GET" ? {} : { headers: { "Content-Type": "application/json", "X-Diet-User-Id": encodeURIComponent(getData()?.userId ?? "") } }), ...(method === "POST" ? { body: "{}" } : {}) });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || "操作失败。");
    return body;
  }

  async function load(url, method) {
    try {
      state = await call(url, method);
      message = "";
    } catch (error) {
      if (method) { toast(error.message); return; }
      message = error instanceof Error ? error.message : "读取失败。";
    }
    show();
  }

  root.addEventListener("click", (event) => {
    if (event.target.closest("[data-phone-renew]")) load("/api/phone/renew", "POST");
    if (event.target.closest("[data-alarm-test]")) {
      call("/api/timers/test", "POST")
        .then(({ sound }) => toast(sound ? "已经响过了。没听到的话，检查电脑音量和输出设备。" : "这台电脑放不出铃声，到点时只会在屏幕上提示。"))
        .catch((error) => toast(error.message));
    }
    const remove = event.target.closest("[data-phone-remove]");
    if (remove) load(`/api/phone/devices/${encodeURIComponent(remove.dataset.phoneRemove)}`, "DELETE");
  });
  // 手机扫完码后，电脑上自动出现新设备
  setInterval(() => { if (isActive() && state?.enabled && !document.hidden) load("/api/phone"); }, 4000);

  return { render, load: () => load("/api/phone") };
}
