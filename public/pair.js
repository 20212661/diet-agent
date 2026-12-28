const status = document.querySelector("#pair-status");
const form = document.querySelector("#pair-form");

async function pair(body) {
  try {
    const response = await fetch("/api/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (response.ok) { location.replace("/"); return; }
    status.textContent = (await response.json()).error;
  } catch {
    status.textContent = "连不上电脑。请确认手机和电脑在同一个 Wi-Fi，且程序还开着。";
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  pair({ code: new FormData(form).get("code") });
});

const token = new URLSearchParams(location.hash.slice(1)).get("pair");
if (token) {
  // 口令只能用一次，先从地址栏拿掉，免得留在历史记录里
  history.replaceState(null, "", "/");
  status.textContent = "正在配对…";
  pair({ token });
}
