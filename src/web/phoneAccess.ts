/**
 * 手机访问：在局域网地址上另开一个入口，只放行配对过的手机。
 *
 * - 默认关闭，用 `npm run phone` 主动开启；本机入口不受影响，也不需要配对。
 * - 只绑定一个具体的私有地址，不绑定 0.0.0.0。
 * - 二维码里是一次性长口令；手动输入用 6 位码，连错 5 次锁 10 分钟。
 * - 数据库只存凭证的哈希。http 不加密，所以只适合自家网络。
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import { getDatabase } from "../store/database.js";
import { generateId } from "../store/shared.js";

const COOKIE = "diet_phone";
const PAIRING_TTL_MS = 10 * 60_000;
const LOCK_MS = 10 * 60_000;
const MAX_FAILURES = 5;
const DEVICE_TTL_MS = 90 * 24 * 60 * 60_000;
/** 最近使用时间只需要到分钟级，不必每个请求都写库。 */
const TOUCH_INTERVAL_MS = 10 * 60_000;
/** 虚拟网卡上的地址手机连不到。 */
const VIRTUAL = /docker|veth|virbr|^br-|vmnet|vmware|virtualbox|vboxnet|vethernet|wsl|hyper-v|tailscale|zerotier|^tun|^tap|^utun|^wg/i;

const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const equal = (a: string, b: string): boolean => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));

export function isPrivateAddress(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** 找一个手机能连到的局域网地址；192.168 优先，家用路由器大多是它。 */
export function findLanAddress(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string | undefined {
  return Object.entries(interfaces)
    .filter(([name]) => !VIRTUAL.test(name))
    .flatMap(([, entries]) => entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal && isPrivateAddress(entry.address))
    .map((entry) => entry.address)
    .sort((a, b) => Number(b.startsWith("192.168.")) - Number(a.startsWith("192.168.")))[0];
}

export interface PhoneDevice {
  id: string;
  label: string;
  createdAt: string;
  lastSeenAt: string;
}

export type PairResult = { status: "paired"; cookie: string } | { status: "wrong" } | { status: "locked" };

/** 只取系统名，不保存完整 User-Agent。 */
function deviceLabel(userAgent: string | undefined): string {
  const agent = userAgent ?? "";
  if (/iPad/.test(agent)) return "iPad";
  if (/iPhone/.test(agent)) return "iPhone";
  if (/HarmonyOS|OpenHarmony/i.test(agent)) return "鸿蒙设备";
  if (/Android/.test(agent)) return "安卓设备";
  return "其他设备";
}

export class PhoneAccess {
  /** 局域网入口没能监听成功时的原因。 */
  unavailable?: string;
  private pairing!: { token: string; code: string; expiresAt: number };
  private failures = 0;
  private lockedUntil = 0;

  constructor(private readonly userId: string, readonly baseUrl: string, private readonly now: () => number = Date.now) {
    this.renew();
  }

  /** 换一组配对码，旧的立即失效。错误次数不清零，否则反复换码就能绕过锁定。 */
  renew(): void {
    this.pairing = {
      token: randomBytes(24).toString("base64url"),
      code: String(randomInt(0, 1_000_000)).padStart(6, "0"),
      expiresAt: this.now() + PAIRING_TTL_MS,
    };
  }

  /** 给电脑端显示；过期自动换新。口令放在 # 后面，不会随请求发送，也不进日志。 */
  current(): { url: string; code: string; expiresAt: string; codeLocked: boolean } {
    if (this.pairing.expiresAt <= this.now()) this.renew();
    return {
      url: `${this.baseUrl}/#pair=${this.pairing.token}`,
      code: this.pairing.code,
      expiresAt: new Date(this.pairing.expiresAt).toISOString(),
      codeLocked: this.lockedUntil > this.now(),
    };
  }

  pair(input: { token?: unknown; code?: unknown }, userAgent?: string): PairResult {
    const valid = this.pairing.expiresAt > this.now();
    if (typeof input.token === "string") {
      // 长口令猜不出来，不计入锁定，免得别人乱试把扫码也锁死
      if (!valid || !equal(input.token, this.pairing.token)) return { status: "wrong" };
    } else {
      if (this.lockedUntil > this.now()) return { status: "locked" };
      if (!valid || typeof input.code !== "string" || !equal(input.code.replace(/\s/g, ""), this.pairing.code)) {
        this.failures += 1;
        if (this.failures < MAX_FAILURES) return { status: "wrong" };
        this.failures = 0;
        this.lockedUntil = this.now() + LOCK_MS;
        this.renew();
        return { status: "locked" };
      }
    }
    this.failures = 0;
    this.renew();

    const id = generateId("phone");
    const secret = randomBytes(32).toString("base64url");
    const at = new Date(this.now()).toISOString();
    getDatabase().prepare("INSERT INTO phone_devices (id, user_id, secret_hash, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, this.userId, hash(secret), deviceLabel(userAgent), at, at);
    return { status: "paired", cookie: `${COOKIE}=${id}.${secret}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${DEVICE_TTL_MS / 1000}` };
  }

  /** 请求是否来自配对过、没被移除、90 天内用过的手机。 */
  isPaired(cookieHeader: string | undefined): boolean {
    const value = cookieHeader?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    const dot = value?.indexOf(".") ?? -1;
    if (!value || dot <= 0) return false;
    const db = getDatabase();
    const row = db.prepare("SELECT id, secret_hash, last_seen_at FROM phone_devices WHERE id = ? AND user_id = ?")
      .get(value.slice(0, dot), this.userId) as { id: string; secret_hash: string; last_seen_at: string } | undefined;
    if (!row || !equal(hash(value.slice(dot + 1)), row.secret_hash)) return false;
    const idle = this.now() - Date.parse(row.last_seen_at);
    if (idle > DEVICE_TTL_MS) { this.remove(row.id); return false; }
    if (idle > TOUCH_INTERVAL_MS) db.prepare("UPDATE phone_devices SET last_seen_at = ? WHERE id = ?").run(new Date(this.now()).toISOString(), row.id);
    return true;
  }

  devices(): PhoneDevice[] {
    return getDatabase().prepare("SELECT id, label, created_at AS createdAt, last_seen_at AS lastSeenAt FROM phone_devices WHERE user_id = ? ORDER BY created_at DESC")
      .all(this.userId) as PhoneDevice[];
  }

  remove(id: string): boolean {
    return getDatabase().prepare("DELETE FROM phone_devices WHERE id = ? AND user_id = ?").run(id, this.userId).changes > 0;
  }
}
