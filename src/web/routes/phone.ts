import QRCode from "qrcode";
import type { RouteContext } from "../context.js";
import { readJson, sendJson } from "../helpers/http.js";
import { serveStaticFile } from "../helpers/staticFiles.js";
import type { PhoneAccess } from "../phoneAccess.js";

/** 没配对也能取的文件：配对页本身，里面没有任何用户数据。 */
const PAIRING_FILES = new Set(["/pair.js", "/styles.css"]);

/** 电脑上管理手机访问。只挂在本机入口，手机入口在此之前就拒绝了。 */
export async function handlePhoneRoutes(ctx: RouteContext): Promise<boolean> {
  const { request, response, url, phone } = ctx;
  if (!url.pathname.startsWith("/api/phone")) return false;
  if (!phone || phone.unavailable) {
    sendJson(response, 200, { enabled: false, ...(phone ? { reason: phone.unavailable } : {}) });
    return true;
  }
  const state = async () => {
    const { url: pairUrl, ...pairing } = phone.current();
    return { enabled: true, address: phone.baseUrl, ...pairing, qr: await QRCode.toDataURL(pairUrl, { width: 240, margin: 2 }), devices: phone.devices() };
  };
  if (url.pathname === "/api/phone" && request.method === "GET") {
    sendJson(response, 200, await state());
    return true;
  }
  if (url.pathname === "/api/phone/renew" && request.method === "POST") {
    phone.renew();
    sendJson(response, 200, await state());
    return true;
  }
  const device = /^\/api\/phone\/devices\/([^/]+)$/.exec(url.pathname);
  if (device && request.method === "DELETE") {
    phone.remove(decodeURIComponent(device[1]!));
    sendJson(response, 200, await state());
    return true;
  }
  return false;
}

/** 手机入口的门禁。返回 true 表示已经答复，不再往下走。 */
export async function guardPhoneRequest(ctx: Omit<RouteContext, "phone"> & { phone: PhoneAccess }): Promise<boolean> {
  const { request, response, url, phone, publicDir } = ctx;
  if (url.pathname === "/api/pair" && request.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readJson(request, 1024);
    } catch {
      sendJson(response, 400, { error: "请求格式无效。" });
      return true;
    }
    const result = phone.pair(body, request.headers["user-agent"]);
    if (result.status === "paired") {
      response.setHeader("Set-Cookie", result.cookie);
      sendJson(response, 200, { ok: true });
    } else if (result.status === "locked") {
      sendJson(response, 429, { error: "输错次数太多，请 10 分钟后再试，或改用扫码。" });
    } else {
      sendJson(response, 403, { error: "配对码不对或已过期，请看电脑上最新的配对码。" });
    }
    return true;
  }
  if (!phone.isPaired(request.headers.cookie)) {
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) return serveStaticFile(publicDir, "/pair.html", response);
    if (request.method === "GET" && PAIRING_FILES.has(url.pathname)) return serveStaticFile(publicDir, url.pathname, response);
    sendJson(response, 401, { code: "pair_required", error: "这台设备还没有配对，请重新打开页面完成配对。" });
    return true;
  }
  if (url.pathname.startsWith("/api/phone")) {
    sendJson(response, 403, { error: "手机访问只能在电脑上管理。" });
    return true;
  }
  return false;
}
