import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { request as httpRequest } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

process.env.DIET_AGENT_DB_PATH = ":memory:";
const store = await import("../store/index.js");
const { createWebServers } = await import("../web/server.js");
const { PhoneAccess, findLanAddress, isPrivateAddress } = await import("../web/phoneAccess.js");
// @ts-expect-error 浏览器模块没有类型声明
const { stepTimers } = await import("../../public/cookMode.js");

const userId = "手机用户";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)";
let servers: ReturnType<typeof createWebServers>;
let local: number;
let phone: number;

const listen = (server: Server) => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
interface Reply { status: number; text: string; json: any; cookie?: string }
/** fetch 不让改 Host，这里直接用 http。 */
function send(port: number, path: string, options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const request = httpRequest({ host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: {
      ...(body ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) } : {}), "User-Agent": IPHONE, ...options.headers,
    } }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => {
        let json: unknown;
        try { json = JSON.parse(text); } catch { /* 不是 JSON */ }
        resolve({ status: response.statusCode!, text, json, cookie: response.headers["set-cookie"]?.[0] });
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}
const pairByCode = (code = servers.phone!.current().code) => send(phone, "/api/pair", { method: "POST", body: { code } });
const wrongCode = () => String((Number(servers.phone!.current().code) + 1) % 1_000_000).padStart(6, "0");
const cookieOf = (reply: Reply) => reply.cookie!.split(";")[0]!;

beforeEach(async () => {
  store.closeDatabase();
  servers = createWebServers({ userId, port: 0, host: "127.0.0.1", phoneHost: "127.0.0.1" });
  [local, phone] = await Promise.all([listen(servers.server), listen(servers.phoneServer!)]);
});
afterEach(async () => {
  await Promise.all([servers.server, servers.phoneServer!].map((server) => new Promise((resolve) => server.close(resolve))));
  store.closeDatabase();
});

describe("手机入口", () => {
  it("没配对时只有配对页，拿不到页面代码和任何数据，也不能写入", async () => {
    const home = await send(phone, "/");
    expect(home.text).toContain("配对这台手机");
    expect(home.text).not.toContain("/app.js");
    expect((await send(phone, "/pair.js")).status).toBe(200);
    for (const path of ["/app.js", "/api/dashboard", "/api/tonight", "/api/phone", "/api/recipes/mine", "/api/不存在", "/%2e%2e/.env"].map(encodeURI)) {
      const reply = await send(phone, path);
      expect([path, reply.status]).toEqual([path, 401]);
      expect(reply.text).not.toContain(userId);
    }
    const write = await send(phone, "/api/profile", { method: "POST", body: { goal: "fat_loss" }, headers: { "X-Diet-User-Id": encodeURIComponent(userId) } });
    expect(write.status).toBe(401);
    expect(store.getUserProfile(userId)?.goal).toBeUndefined();
  });

  it("用配对码配对后可以读写；配对码只能用一次", async () => {
    const { code } = servers.phone!.current();
    const paired = await pairByCode(`${code.slice(0, 3)} ${code.slice(3)}`);
    expect(paired.status).toBe(200);
    expect(paired.cookie).toMatch(/HttpOnly; SameSite=Strict; Path=\//);
    const headers = { Cookie: cookieOf(paired) };
    expect((await send(phone, "/", { headers })).text).toContain("/app.js");
    expect((await send(phone, "/api/dashboard", { headers })).json.userId).toBe(userId);
    const written = await send(phone, "/api/profile", { method: "POST", body: { goal: "fat_loss", activityLevel: "low", allergies: [], avoidFoods: [], preferences: [], medicalNotes: [], updatedAt: "", operationId: "phone-write-1" }, headers: { ...headers, "X-Diet-User-Id": encodeURIComponent(userId) } });
    expect([written.status, written.json.error]).toEqual([200, undefined]);
    expect((await pairByCode(code)).status).toBe(403);
  });

  it("扫码口令能配对，用过、换新或过期后失效", async () => {
    const token = () => servers.phone!.current().url.split("#pair=")[1]!;
    const pair = (value: string) => send(phone, "/api/pair", { method: "POST", body: { token: value } });
    const first = token();
    expect((await pair(first)).status).toBe(200);
    expect((await pair(first)).status).toBe(403);
    const second = token();
    await send(local, "/api/phone/renew", { method: "POST", body: {}, headers: { "X-Diet-User-Id": encodeURIComponent(userId) } });
    expect((await pair(second)).status).toBe(403);
  });

  it("配对码连错 5 次锁定，换码也绕不过；扫码不受影响", async () => {
    for (let index = 0; index < 3; index++) expect((await pairByCode(wrongCode())).status).toBe(403);
    servers.phone!.renew();
    expect((await pairByCode(wrongCode())).status).toBe(403);
    expect((await pairByCode(wrongCode())).status).toBe(429);
    expect((await pairByCode()).status).toBe(429);
    const token = servers.phone!.current().url.split("#pair=")[1];
    expect((await send(phone, "/api/pair", { method: "POST", body: { token } })).status).toBe(200);
  });

  it("手机不能管理配对；电脑上移除后立即失效", async () => {
    const headers = { Cookie: cookieOf(await pairByCode()) };
    const identity = { "X-Diet-User-Id": encodeURIComponent(userId) };
    expect((await send(phone, "/api/phone", { headers })).status).toBe(403);
    const state = (await send(local, "/api/phone")).json;
    expect(state).toMatchObject({ enabled: true, codeLocked: false, devices: [{ label: "iPhone" }] });
    expect(state.qr).toMatch(/^data:image\/png/);
    const path = `/api/phone/devices/${state.devices[0].id}`;
    expect((await send(phone, path, { method: "DELETE", headers: { ...headers, ...identity } })).status).toBe(403);
    expect((await send(phone, "/api/dashboard", { headers })).status).toBe(200);
    expect((await send(local, path, { method: "DELETE", headers: identity })).json.devices).toEqual([]);
    expect((await send(phone, "/api/dashboard", { headers })).status).toBe(401);
  });

  it("伪造凭证、别的网址和跨站写入都拒绝", async () => {
    const cookie = cookieOf(await pairByCode());
    for (const forged of [`${cookie}x`, cookie.replace(/\..*/, ".x"), "diet_phone=.", "diet_phone="]) {
      expect((await send(phone, "/api/dashboard", { headers: { Cookie: forged } })).status).toBe(401);
    }
    expect((await send(phone, "/", { headers: { Cookie: cookie, Host: `evil.example:${phone}` } })).status).toBe(421);
    expect((await send(phone, "/", { headers: { Cookie: cookie, Host: `localhost:${phone}` } })).status).toBe(421);
    const crossSite = { Cookie: cookie, Origin: "http://evil.example", "X-Diet-User-Id": encodeURIComponent(userId) };
    expect((await send(phone, "/api/profile", { method: "POST", body: { goal: "fat_loss" }, headers: crossSite })).status).toBe(403);
    expect((await send(phone, "/api/pair", { method: "POST", body: { code: servers.phone!.current().code }, headers: { Origin: "http://evil.example" } })).status).toBe(403);
  });

  it("数据库里没有凭证原文；删除用户数据后手机失效", async () => {
    const cookie = cookieOf(await pairByCode());
    const rows = JSON.stringify(store.getDatabase().prepare("SELECT * FROM phone_devices").all());
    expect(rows).not.toContain(cookie.split(".")[1]);
    store.clearUserData(userId);
    expect((await send(phone, "/api/dashboard", { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it("没开启时本机入口照常，状态为未开启", async () => {
    const plain = createWebServers({ userId, port: 0, host: "127.0.0.1" });
    expect(plain.phoneServer).toBeUndefined();
    const port = await listen(plain.server);
    expect((await send(port, "/api/phone")).json).toEqual({ enabled: false });
    expect((await send(port, "/")).text).toContain("/app.js");
    await new Promise((resolve) => plain.server.close(resolve));
  });
});

it("局域网地址用不了时，电脑页面不再给出连不上的二维码", async () => {
  servers.phone!.unavailable = "无法使用 192.168.1.20";
  expect((await send(local, "/api/phone")).json).toEqual({ enabled: false, reason: "无法使用 192.168.1.20" });
});

describe("有效期", () => {
  it("配对码 10 分钟、锁定 10 分钟、设备 90 天不用后失效", () => {
    let now = Date.parse("2030-04-08T18:00:00Z");
    const access = new PhoneAccess(userId, "http://192.168.1.20:4173", () => now);
    const { code } = access.current();
    now += 10 * 60_000;
    expect(access.pair({ code }).status).toBe("wrong");
    for (let index = 0; index < 4; index++) access.pair({ code: "x" });
    expect(access.current().codeLocked).toBe(true);
    now += 10 * 60_000;
    const paired = access.pair({ code: access.current().code });
    if (paired.status !== "paired") throw new Error(paired.status);
    now += 89 * 86_400_000;
    expect(access.isPaired(paired.cookie)).toBe(true);
    now += 89 * 86_400_000;
    expect(access.isPaired(paired.cookie)).toBe(true);
    now += 91 * 86_400_000;
    expect(access.isPaired(paired.cookie)).toBe(false);
    expect(access.devices()).toEqual([]);
  });
});

describe("局域网地址", () => {
  const entry = (address: string, internal = false) => [{ address, internal, family: "IPv4" }] as never;
  it("跳过虚拟网卡、本机和公网地址，优先 192.168", () => {
    expect(findLanAddress({ lo: entry("127.0.0.1", true), docker0: entry("172.17.0.1"), "vEthernet (WSL)": entry("172.20.0.1"), 以太网: entry("10.0.0.5"), WLAN: entry("192.168.1.20") })).toBe("192.168.1.20");
    expect(findLanAddress({ eth0: entry("8.8.8.8"), docker0: entry("172.17.0.1") })).toBeUndefined();
    expect(["10.1.2.3", "172.16.0.1", "172.31.0.1", "192.168.0.1"].every(isPrivateAddress)).toBe(true);
    expect(["0.0.0.0", "127.0.0.1", "172.32.0.1", "8.8.8.8", "192.168.1", "abc", "192.168.1.999"].some(isPrivateAddress)).toBe(false);
  });
});

describe("步骤计时", () => {
  it.each([
    ["中火煮 5 分钟", [300]], ["小火炖 30-40 分钟", [1800]], ["焖 1 个半小时", [5400]], ["腌半小时", [1800]],
    ["炒两分钟，再焖十五分钟", [120, 900]], ["大火蒸8~10分钟", [480]], ["煎约 90 秒", [90]], ["静置 1.5 小时", [5400]],
    ["盖上锅盖**15——20分钟**", [900]], ["炖到 20 分钟时加蛋", [1200]], ["700W：1 分 30 秒", [90]],
    ["切成 3 厘米的段，加 2 勺盐", []], ["翻炒几分钟", []],
  ])("%s", (step, seconds) => {
    expect(stepTimers(step).map((timer: { seconds: number }) => timer.seconds)).toEqual(seconds);
  });
});
