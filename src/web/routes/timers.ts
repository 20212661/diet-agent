import type { RouteContext } from "../context.js";
import { readJson, sendJson, sendWriteError } from "../helpers/http.js";

/** 做菜计时：手机和电脑页面登记、查看、关掉；到点由电脑上的程序响铃。 */
export async function handleTimerRoutes(ctx: RouteContext): Promise<boolean> {
  const { request, response, url, timers, alarm } = ctx;
  const state = () => ({ ...timers.list(), sound: alarm.working ?? null });
  if (url.pathname === "/api/timers" && request.method === "GET") {
    sendJson(response, 200, state());
    return true;
  }
  if (url.pathname === "/api/timers" && request.method === "POST") {
    try {
      timers.start(await readJson(request, 1024));
      sendJson(response, 200, state());
    } catch (error) {
      sendWriteError(response, error, "计时没有登记成功。");
    }
    return true;
  }
  if (url.pathname === "/api/timers/test" && request.method === "POST") {
    sendJson(response, 200, { sound: await alarm.play() });
    return true;
  }
  const timer = /^\/api\/timers\/([^/]+)$/.exec(url.pathname);
  if (timer && request.method === "DELETE") {
    timers.clear(decodeURIComponent(timer[1]!));
    sendJson(response, 200, state());
    return true;
  }
  return false;
}
