import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveModelCandidates, resolveModelRequests } from "../agent/modelAdapter.js";
import type { ModelCheckResult } from "../agent/configDoctor.js";
import { dietAgentTools } from "../agent/createDietAgent.js";
import * as store from "../store/index.js";
import { todayDate } from "../store/shared.js";
import { listDiningMembers } from "../services/household.js";
import { createChatOperationHandler } from "./chatStream.js";
import type { RouteContext, RouteHandler, WebContext } from "./context.js";
import { sendJson } from "./helpers/http.js";
import { serveStaticFile } from "./helpers/staticFiles.js";
import { LOOPBACK_HOSTS, verifyRequestUser, verifySecurity } from "./middleware/security.js";
import { PhoneAccess } from "./phoneAccess.js";
import { handleChatRoutes } from "./routes/chat.js";
import { handleDashboardRoutes } from "./routes/dashboard.js";
import { handleInventoryRoutes } from "./routes/inventory.js";
import { handleShoppingRoutes } from "./routes/shopping.js";
import { listShoppingTasks } from "../shopping/shoppingService.js";
import { getShoppingProviders } from "../shopping/providers.js";
import { listCartExperiments } from "../shopping/cartExperiment.js";
import { handleMealRoutes } from "./routes/meals.js";
import { handleHouseholdRoutes } from "./routes/household.js";
import { handleProfileRoutes } from "./routes/profile.js";
import { handleRecipeImportRoutes } from "./routes/recipes.js";
import { getTasteSummary } from "../services/dishFeedback.js";
import { handleFeedbackRoutes } from "./routes/feedback.js";
import { handleCookedRoutes } from "./routes/cooked.js";
import { guardPhoneRequest, handlePhoneRoutes } from "./routes/phone.js";
import { AlarmSound } from "./alarmSound.js";
import { KitchenTimers } from "./kitchenTimers.js";
import { handleTimerRoutes } from "./routes/timers.js";
import { reviewPlan } from "../services/planReview.js";
import { handlePlanReviewRoutes } from "./routes/planReview.js";
import { handleTonightRoutes } from "./routes/tonight.js";
import { addDays, mondayOf } from "../utils/date.js";
import { handleWeeklyPlanRoutes } from "./routes/weeklyPlan.js";
import { executeWebWriteOnce as persistWebWriteOnce } from "./writeOnce.js";

export interface CreateWebServerOptions {
  userId: string;
  port: number;
  host: string;
  publicDir?: string;
  /** 局域网地址；给出时另建一个需要配对的手机入口，和本机入口同一个端口。 */
  phoneHost?: string;
  alarm?: AlarmSound;
}

export interface WebServers {
  server: Server;
  phoneServer?: Server;
  phone?: PhoneAccess;
}

export function createWebServer(options: CreateWebServerOptions): Server {
  return createWebServers(options).server;
}

export function createWebServers(options: CreateWebServerOptions): WebServers {
  const { userId, port, host, phoneHost } = options;
  const phone = phoneHost ? new PhoneAccess(userId, `http://${phoneHost}:${port}`) : undefined;
  const urlHost = host.includes(":") ? `[${host}]` : host;
  const publicDir = options.publicDir ?? join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "public");

  const alarm = options.alarm ?? new AlarmSound();
  const timers = new KitchenTimers((label, first) => {
    // \x07 让终端也响一声，系统放不出声音时还有个提示
    if (first) console.log(`\x07⏰ 时间到：${label}`);
    void alarm.play();
  });

  let latestModelCheck: ModelCheckResult | null = null;
  const streamChatOperation = createChatOperationHandler(userId);

  function getDashboardData() {
    const date = todayDate();
    const profile = store.getUserProfile(userId);
    const kitchen = store.getKitchenProfile(userId);
    const inventory = store.getIngredientInventory(userId);
    const today = store.getTodaySummary(userId, date);
    const weeklyPlan = store.getWeeklyPlan(userId);
    const householdMembers = listDiningMembers(userId);
    const candidates = resolveModelCandidates();
    const configured = resolveModelRequests().length > 0;
    const modelStatus = !configured
      ? "unconfigured"
      : !latestModelCheck || latestModelCheck.code === "remote_check_unavailable"
        ? "configured_unverified"
        : latestModelCheck.ok && latestModelCheck.severity === "ok"
          ? "verified"
          : "failed";
    return {
      userId,
      date,
      profile,
      kitchen,
      householdMembers,
      inventory,
      shopping: { tasks: listShoppingTasks(userId), providers: getShoppingProviders(userId), cartExperiments:listCartExperiments(userId) },
      today,
      weeklyPlan,
      nextWeekPlan: store.getWeeklyPlan(userId, addDays(mondayOf(date), 7)),
      taste: getTasteSummary(userId),
      review: reviewPlan(userId),
      agent: {
        model: candidates[0]?.label ?? "未配置",
        status: modelStatus,
        modelCheck: latestModelCheck,
        tools: dietAgentTools.map((tool) => ({ name: tool.name, label: tool.label, description: tool.description })),
        dataFile: basename(store.getDatabasePath()),
      },
    };
  }

  function executeWebWriteOnce<T>(route: string, payload: Record<string, unknown>, action: () => T): T {
    return persistWebWriteOnce(store.getDatabase(), userId, route, payload, action);
  }

  const webContext: WebContext = {
    userId,
    port,
    urlHost,
    publicDir,
    ...(phone ? { phone } : {}),
    timers,
    alarm,
    getDashboardData,
    getLatestModelCheck: () => latestModelCheck,
    setLatestModelCheck: (result) => {
      latestModelCheck = result;
    },
    executeWebWriteOnce,
    streamChatOperation,
  };

  const routes: RouteHandler[] = [
    handleDashboardRoutes,
    handlePhoneRoutes,
    handleTimerRoutes,
    handleTonightRoutes,
    handlePlanReviewRoutes,
    handleCookedRoutes,
    handleFeedbackRoutes,
    // 用户菜谱路由先于 weeklyPlan 注册：/api/recipes/mine 等需在其 /api/recipes/:id 兜底前认领
    handleRecipeImportRoutes,
    handleWeeklyPlanRoutes,
    handleMealRoutes,
    handleHouseholdRoutes,
    handleProfileRoutes,
    handleInventoryRoutes,
    handleShoppingRoutes,
    handleChatRoutes,
  ];

  /** viaPhone 由请求进来的监听入口决定，不看请求自称的来源。 */
  async function handleRequest(entry: Server, viaPhone: boolean, request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const address = entry.address();
      const boundPort = address && typeof address === "object" ? address.port : port;
      const url = new URL(request.url ?? "/", `http://${urlHost}:${boundPort}`);

      if (!verifySecurity(request, response, boundPort, url, viaPhone ? new Set([phoneHost!]) : LOOPBACK_HOSTS)) {
        return;
      }
      // Validate every segment before any route decodes parameters, including unknown routes.
      try {
        for (const segment of url.pathname.split("/")) decodeURIComponent(segment);
      } catch {
        sendJson(response, 400, { error: "路径编码无效。" });
        return;
      }
      if (viaPhone && await guardPhoneRequest({ ...webContext, phone: phone!, request, response, url })) return;
      if (url.pathname.startsWith("/api/") && ["POST", "PATCH", "DELETE"].includes(request.method ?? "")
        && !verifyRequestUser(request, response, userId)) return;

      const routeCtx: RouteContext = {
        ...webContext,
        request,
        response,
        url,
      };

      for (const route of routes) {
        if (await route(routeCtx)) return;
      }

      if (request.method === "GET" && (await serveStaticFile(publicDir, url.pathname, response))) {
        return;
      }

      sendJson(response, 404, { error: "未找到页面。" });
    } catch (error) {
      console.error("[WEB request]", error instanceof Error ? error.name : typeof error);
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) response.end();
      else sendJson(response, 500, { error: "请求处理失败，请核对记录后重试。" });
    }
  }

  const listen = (viaPhone: boolean): Server => {
    const entry: Server = createServer((request, response) => void handleRequest(entry, viaPhone, request, response));
    return entry;
  };
  const server = listen(false);
  server.once("close", () => timers.stop());
  return { server, ...(phone ? { phoneServer: listen(true), phone } : {}) };
}
