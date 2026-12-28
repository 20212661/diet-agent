import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { sendJson } from "../helpers/http.js";

export const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

const WRITE_METHODS = ["POST", "PATCH", "DELETE"];

export function normalizeHostName(value: string): string {
  return value.toLowerCase().replace(/^\[|\]$/g, "");
}

export function isLoopbackHost(value: string): boolean {
  const normalized = normalizeHostName(value);
  return LOOPBACK_HOSTS.has(normalized) && (normalized === "localhost" || isIP(normalized) > 0);
}

export function hasAllowedOrigin(request: IncomingMessage, port: number, hosts: ReadonlySet<string> = LOOPBACK_HOSTS): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  if (origin === "null") return false;

  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" || Number(parsed.port || 80) !== port || parsed.username || parsed.password) return false;
    return hosts.has(normalizeHostName(parsed.hostname));
  } catch {
    return false;
  }
}

export function hasAllowedHostHeader(request: IncomingMessage, port: number, hosts: ReadonlySet<string> = LOOPBACK_HOSTS): boolean {
  const hostHeader = request.headers.host;
  if (!hostHeader) return false;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return hosts.has(normalizeHostName(parsed.hostname)) && Number(parsed.port || 80) === port;
  } catch {
    return false;
  }
}

/** 所有 /api/ 下的写方法。按方法判定而不是列举路径——新增路由漏登记时不会静默跳过校验。 */
export function isApiWriteRoute(method: string, path: string): boolean {
  return WRITE_METHODS.includes(method) && path.startsWith("/api/");
}

export function verifySecurity(
  request: IncomingMessage,
  response: ServerResponse,
  port: number,
  url: URL,
  hosts: ReadonlySet<string> = LOOPBACK_HOSTS,
): boolean {
  if (!hasAllowedHostHeader(request, port, hosts)) {
    sendJson(response, 421, { error: "请求的地址不是本服务的地址。" });
    return false;
  }

  if (isApiWriteRoute(request.method ?? "", url.pathname)) {
    if (!hasAllowedOrigin(request, port, hosts)) {
      sendJson(response, 403, { error: "跨站请求已拒绝。" });
      return false;
    }
    // 无请求体的 DELETE（幂等 ID 走 query）没有内容类型可校验
    const bodylessDelete = request.method === "DELETE"
      && !Number(request.headers["content-length"] ?? 0) && !request.headers["transfer-encoding"];
    if (!bodylessDelete
      && request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
      sendJson(response, 415, { error: "请求必须使用 application/json。" });
      return false;
    }
  }

  return true;
}

/** Bind browser writes to the identity loaded with their dashboard. This is not login authentication. */
export function verifyRequestUser(request: IncomingMessage, response: ServerResponse, userId: string): boolean {
  let requestedUser: string | undefined;
  try {
    const header = request.headers["x-diet-user-id"];
    if (typeof header === "string") requestedUser = decodeURIComponent(header);
  } catch {
    // A malformed identity is rejected in the same way as a stale or missing one.
  }
  if (requestedUser !== userId) {
    sendJson(response, 409, { code: "user_changed", error: "当前服务用户已变化或请求缺少用户标识，请刷新页面后核对。" });
    return false;
  }
  return true;
}
