/**
 * 做菜计时。放在电脑上的程序里走，手机锁屏、网页关掉都不影响；
 * 手机和电脑页面看到的是同一份。只在内存里，程序重启后由还开着的页面重新登记。
 */
export interface KitchenTimer { id: string; label: string; remainingMs: number; rang: boolean }
interface Entry { id: string; label: string; endsAt: number; rang: boolean; lastRingAt: number }

const TICK_MS = 500;
const RING_EVERY_MS = 6_000;
const RING_FOR_MS = 60_000;
/** 响过但一直没人按"知道了"的，保留一小时。 */
const KEEP_RANG_MS = 60 * 60_000;
/** 记住关掉过的计时，免得另一台设备又把它登记回来。 */
const KEEP_CLEARED_MS = 24 * 60 * 60_000;
const MAX_TIMERS = 20;
const MAX_SECONDS = 12 * 60 * 60;

export class KitchenTimers {
  private readonly entries = new Map<string, Entry>();
  private readonly cleared = new Map<string, number>();
  private ticker?: NodeJS.Timeout;

  /** first 只在刚到点那一次为 true，之后是重复响铃。 */
  constructor(private readonly onRing: (label: string, first: boolean) => void, private readonly now = () => Date.now()) {}

  start(input: { id?: unknown; label?: unknown; seconds?: unknown }): void {
    const { id, seconds } = input;
    if (typeof id !== "string" || !/^[\w-]{8,64}$/.test(id)) throw new Error("计时编号无效。");
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_SECONDS) throw new Error("计时时长无效。");
    // 名字会打印到终端，去掉控制字符
    const label = typeof input.label === "string" ? input.label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim().slice(0, 80) : "";
    if (!label) throw new Error("计时缺少名称。");
    this.sweep();
    if (this.entries.has(id) || this.cleared.has(id)) return;
    if (this.entries.size >= MAX_TIMERS) throw new Error(`最多同时开 ${MAX_TIMERS} 个计时。`);
    this.entries.set(id, { id, label, endsAt: this.now() + seconds * 1000, rang: false, lastRingAt: 0 });
    this.ticker ??= setInterval(() => this.tick(), TICK_MS).unref();
  }

  clear(id: string): void {
    this.entries.delete(id);
    if (/^[\w-]{8,64}$/.test(id)) this.cleared.set(id, this.now());
    // 只有登记过的设备能写，这里仍限一下条数
    while (this.cleared.size > 500) this.cleared.delete(this.cleared.keys().next().value!);
  }

  list(): { timers: KitchenTimer[]; cleared: string[] } {
    this.sweep();
    const now = this.now();
    // 给剩余时间而不是钟点：手机和电脑的时钟可能差几分钟
    const timers = [...this.entries.values()].map(({ id, label, endsAt, rang }) => ({ id, label, rang, remainingMs: Math.round(endsAt - now) }));
    return { timers, cleared: [...this.cleared.keys()] };
  }

  /** 按墙上时钟比较，电脑睡过去再醒来会立刻补响。 */
  tick(): void {
    const now = this.now();
    for (const entry of this.entries.values()) {
      if (entry.endsAt > now) continue;
      const first = !entry.rang;
      if (first) entry.endsAt = Math.max(entry.endsAt, now - TICK_MS * 2);
      if (!first && (now - entry.endsAt > RING_FOR_MS || now - entry.lastRingAt < RING_EVERY_MS)) continue;
      entry.rang = true;
      entry.lastRingAt = now;
      this.onRing(entry.label, first);
    }
    this.sweep();
    if (![...this.entries.values()].some((entry) => !entry.rang || now - entry.endsAt <= RING_FOR_MS)) this.stop();
  }

  stop(): void {
    clearInterval(this.ticker);
    this.ticker = undefined;
  }

  private sweep(): void {
    const now = this.now();
    for (const entry of this.entries.values()) if (entry.rang && now - entry.endsAt > KEEP_RANG_MS) this.entries.delete(entry.id);
    for (const [id, at] of this.cleared) if (now - at > KEEP_CLEARED_MS) this.cleared.delete(id);
  }
}
