import "dotenv/config";
import { basename } from "node:path";
import { disposeAllAgentSessions } from "../agent/createDietAgent.js";
import * as store from "../store/index.js";
import { maintainAgentTraces } from "../store/repositories/traceRepository.js";
import { isLoopbackHost, normalizeHostName } from "./middleware/security.js";
import QRCode from "qrcode";
import { findLanAddress, isPrivateAddress } from "./phoneAccess.js";
import { reviewPlan } from "../services/planReview.js";
import { createWebServer, createWebServers } from "./server.js";

const args = process.argv.slice(2);
const phoneRequested = args.includes("--phone");
const userId = args.find((arg) => !arg.startsWith("--")) ?? process.env.USER_ID ?? "tui_user";
const port = Number(process.env.WEB_PORT ?? "4173");
const host = normalizeHostName(process.env.WEB_HOST ?? "127.0.0.1");
const urlHost = host.includes(":") ? `[${host}]` : host;

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("WEB_PORT must be an integer from 1 to 65535.");
}

if (!isLoopbackHost(host)) {
  console.error("[WEB] Refusing non-loopback WEB_HOST. Bind only to localhost, 127.0.0.1, or ::1. To use it from a phone, run `npm run phone`.");
  process.exit(1);
}

const lanOverride = process.env.PHONE_HOST?.trim();
if (phoneRequested && lanOverride && !isPrivateAddress(lanOverride)) {
  console.error("[WEB] PHONE_HOST 必须是局域网私有地址，例如 192.168.1.20。");
  process.exit(1);
}
const phoneHost = phoneRequested ? lanOverride || findLanAddress() : undefined;
const { server, phoneServer, phone } = createWebServers({ userId, port, host, phoneHost });

// 上次进程退出前未完成的 trace 记为 interrupted（崩溃率本身是稳定性指标），
// 同时按保留策略清理过期 trace。
const traceMaintenance = maintainAgentTraces(store.getDatabase());
if (traceMaintenance.interrupted > 0) {
  console.log(`📦 ${traceMaintenance.interrupted} 条上次运行遗留的 trace 已标记为 interrupted`);
}

server.listen(port, host, () => {
  console.log(`🍳 饮食工作台已启动: http://${urlHost}:${port}`);
  console.log(`当前用户: ${userId} · 数据文件: ${basename(store.getDatabasePath())}`);
});

if (phoneRequested && !phoneServer) {
  console.log("📱 没有找到局域网地址，手机访问没有开启。请先连上家里的 Wi-Fi；如果已经连上，在 .env 里用 PHONE_HOST 填电脑的局域网 IP。");
}
if (phoneServer && phone) {
  phoneServer.once("error", (error: NodeJS.ErrnoException) => {
    phone.unavailable = `无法使用 ${phone.baseUrl}（${error.code ?? error.name}）。电脑的局域网地址可能变了，或端口被占用；重新运行 npm run phone 再试。`;
    console.log(`📱 手机访问没有开启：${phone.unavailable}电脑上仍可正常使用。`);
  });
  phoneServer.listen(port, phoneHost, () => {
    const { url, code } = phone.current();
    void QRCode.toString(url, { type: "terminal", small: true }).then((qr) => {
      console.log(`\n📱 手机访问已开启。手机连同一个 Wi-Fi，扫码配对：\n${qr}\n或在手机浏览器打开 ${phone.baseUrl} ，输入配对码 ${code}`);
      console.log("配对码 10 分钟内有效、只能用一次；新的配对码在电脑页面右上角的「手机访问」里。");
      console.log("连接没有加密，请只在自己家的网络里使用，不要在公共 Wi-Fi 下开启。\n");
    });
  });
}

/** 没人打开网页时也会检查：有新的事就在终端说一声。 */
const REVIEW_EVERY_MS = 30 * 60_000;
const printed = new Set<string>();
function printReview(): void {
  try {
    const fresh = reviewPlan(userId).filter((item) => !printed.has(item.id));
    if (fresh.length === 0) return;
    for (const item of fresh) printed.add(item.id);
    console.log(["\n今天要处理的事：", ...fresh.map((item) => `- ${item.finding}。${item.suggestion}`), "可以在网页上直接改。\n"].join("\n"));
  } catch (error) {
    console.error("[REVIEW]", error instanceof Error ? error.name : typeof error);
  }
}
server.once("listening", printReview);
setInterval(printReview, REVIEW_EVERY_MS).unref();

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  phoneServer?.close();
  server.close(() => {
    disposeAllAgentSessions();
    store.closeDatabase();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2_000).unref();
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

export { server, createWebServer };
