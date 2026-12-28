import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

process.env.DIET_AGENT_DB_PATH = ":memory:";
const { KitchenTimers } = await import("../web/kitchenTimers.js");
const { AlarmSound, alarmWav, playerCommands } = await import("../web/alarmSound.js");
const { createWebServer } = await import("../web/server.js");
const store = await import("../store/index.js");

function setup() {
  let now = Date.parse("2030-04-08T18:00:00Z");
  const rings: [string, boolean][] = [];
  const timers = new KitchenTimers((label, first) => rings.push([label, first]), () => now);
  const pass = (seconds: number) => { for (let left = seconds * 2; left > 0; left--) { now += 500; timers.tick(); } };
  return { timers, rings, pass, jump: (seconds: number) => { now += seconds * 1000; } };
}
const id = "timer-0001";

afterEach(() => vi.useRealTimers());

describe("做菜计时", () => {
  it("到点响，一分钟内每 6 秒重复，之后停下但仍显示", () => {
    const { timers, rings, pass } = setup();
    timers.start({ id, label: "炖排骨 第 3 步 · 30 分钟", seconds: 1800 });
    pass(1799);
    expect(rings).toEqual([]);
    pass(1);
    expect(rings).toEqual([["炖排骨 第 3 步 · 30 分钟", true]]);
    pass(300);
    expect(rings.length).toBeGreaterThanOrEqual(9);
    expect(rings.length).toBeLessThanOrEqual(11);
    expect(rings.filter(([, first]) => first)).toHaveLength(1);
    expect(timers.list().timers).toMatchObject([{ id, rang: true }]);
    pass(3600);
    expect(timers.list().timers).toEqual([]);
    timers.stop();
  });

  it("关掉后立即不响，别的设备也不能把它登记回来", () => {
    const { timers, rings, pass } = setup();
    timers.start({ id, label: "蒸鱼", seconds: 10 });
    pass(11);
    timers.clear(id);
    const before = rings.length;
    timers.start({ id, label: "蒸鱼", seconds: 10 });
    pass(60);
    expect(rings).toHaveLength(before);
    expect(timers.list()).toEqual({ timers: [], cleared: [id] });
    timers.clear("timer-0002");
    timers.start({ id: "timer-0002", label: "先取消后送达", seconds: 10 });
    expect(timers.list().timers).toEqual([]);
    timers.stop();
  });

  it("重复登记不会重置时间；电脑睡过头，醒来补响", () => {
    const { timers, rings, pass, jump } = setup();
    timers.start({ id, label: "煮蛋", seconds: 600 });
    pass(300);
    timers.start({ id, label: "煮蛋", seconds: 600 });
    expect(timers.list().timers[0]!.remainingMs).toBe(300_000);
    jump(7200);
    pass(30);
    expect(rings.length).toBeGreaterThan(3);
    timers.stop();
  });

  it("拒绝无效内容，名称去掉控制字符，数量有上限", () => {
    const { timers } = setup();
    for (const bad of [{ id: "x", label: "a", seconds: 5 }, { id, label: "", seconds: 5 }, { id, label: "a", seconds: 0 }, { id, label: "a", seconds: "5" }, { id, label: "a", seconds: Number.NaN }, { id, label: "a", seconds: 50_000 }]) {
      expect(() => timers.start(bad)).toThrow();
    }
    timers.start({ id, label: "\x1b[2J蛋\n羹", seconds: 5 });
    expect(timers.list().timers[0]!.label).toBe("[2J蛋 羹");
    for (let index = 0; index < 19; index++) timers.start({ id: `timer-x-${index}`, label: "a", seconds: 5 });
    expect(() => timers.start({ id: "timer-too-many", label: "a", seconds: 5 })).toThrow("最多");
    timers.stop();
  });
});

describe("铃声", () => {
  it("依次尝试系统播放器，都不行就如实说放不出来；同时只放一次", async () => {
    const tried: string[] = [];
    const sound = new AlarmSound(true, "linux", async (command) => { tried.push(command); return command === "aplay"; });
    expect(await Promise.all([sound.play(), sound.play()])).toEqual([true, true]);
    expect(tried).toEqual(["paplay", "pw-play", "aplay"]);
    expect(sound.working).toBe(true);
    const silent = new AlarmSound(true, "darwin", async () => false);
    expect(await silent.play()).toBe(false);
    expect(silent.working).toBe(false);
    const off = new AlarmSound(false, "darwin", async () => { throw new Error("不该播放"); });
    expect([off.working, await off.play()]).toEqual([false, false]);
  });

  it("生成的是有声音的 WAV", () => {
    const wav = alarmWav();
    expect(wav.toString("latin1", 0, 4) + wav.toString("latin1", 8, 12)).toBe("RIFFWAVE");
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
    let peak = 0;
    for (let at = 44; at < wav.length; at += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(at)));
    expect(peak).toBeGreaterThan(20_000);
  });

  // 没有声卡的机器也能验证：命令能跑、文件能读、格式被系统认可
  it.runIf(process.platform === "win32")("Windows 的播放命令能执行，坏文件会报失败", () => {
    const folder = mkdtempSync(join(tmpdir(), "铃声 测试-"));
    const play = (name: string, content: Buffer) => {
      const file = join(folder, name);
      writeFileSync(file, content);
      const [command, args] = playerCommands("win32", file)[0]!;
      return spawnSync(command, args, { env: { ...process.env, DIET_ALARM_FILE: file }, windowsHide: true, timeout: 40_000 }).status;
    };
    expect(play("alarm.wav", alarmWav())).toBe(0);
    expect(play("bad.wav", Buffer.from("not a wav"))).not.toBe(0);
    rmSync(folder, { recursive: true, force: true });
  }, 90_000);
});

it("网页接口：登记后到点由电脑响铃，关掉后消失；写入要核对身份", async () => {
  store.closeDatabase();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  let played = 0;
  const server = createWebServer({ userId: "u1", host: "127.0.0.1", port: 0, alarm: new AlarmSound(true, "darwin", async () => { played += 1; return true; }) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/timers`;
  const headers = { "Content-Type": "application/json", "X-Diet-User-Id": "u1" };
  const body = JSON.stringify({ id, label: "蒸蛋", seconds: 0.4 });
  expect((await fetch(base, { method: "POST", headers: { "Content-Type": "application/json" }, body })).status).not.toBe(200);
  expect((await fetch(base, { method: "POST", headers, body: "{}" })).status).toBe(400);
  expect(await (await fetch(base, { method: "POST", headers, body })).json()).toMatchObject({ timers: [{ id, label: "蒸蛋", rang: false }], sound: null });
  await vi.waitFor(() => expect(played).toBe(1), 3000);
  expect(log.mock.calls.flat().join()).toContain("时间到：蒸蛋");
  expect(await (await fetch(base)).json()).toMatchObject({ timers: [{ id, rang: true }], sound: true });
  expect(await (await fetch(`${base}/${id}`, { method: "DELETE", headers })).json()).toMatchObject({ timers: [], cleared: [id] });
  await new Promise((resolve) => server.close(resolve));
  log.mockRestore();
  store.closeDatabase();
});
