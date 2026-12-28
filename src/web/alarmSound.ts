import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RATE = 22_050;
const PLAY_TIMEOUT_MS = 10_000;

/** 四声短促的"滴"，16 位单声道 WAV，约 2 秒。 */
export function alarmWav(): Buffer {
  const beat = Math.round(RATE * 0.45);
  const tone = Math.round(RATE * 0.25);
  const samples = beat * 4;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index++) {
    const at = index % beat;
    // 头尾 5 毫秒渐变，免得有爆音
    const fade = Math.min(1, at / (RATE * 0.005), Math.max(0, tone - at) / (RATE * 0.005));
    wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 880 * at) / RATE) * 24_000 * fade), 44 + index * 2);
  }
  return wav;
}

/** 按顺序尝试的播放命令。命令是写死的，文件路径走环境变量或单独参数，不拼进命令行。 */
export function playerCommands(platform: NodeJS.Platform, file: string): [string, string[]][] {
  if (platform === "win32") {
    return [["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; (New-Object System.Media.SoundPlayer $env:DIET_ALARM_FILE).PlaySync()"]]];
  }
  if (platform === "darwin") return [["afplay", [file]]];
  return [["paplay", [file]], ["pw-play", [file]], ["aplay", ["-q", file]]];
}

function run(command: string, args: string[], file: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "ignore", windowsHide: true, timeout: PLAY_TIMEOUT_MS, env: { ...process.env, DIET_ALARM_FILE: file } });
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
}

/** 用系统自带的播放器响铃，不需要打开网页。 */
export class AlarmSound {
  /** 最近一次能不能放出来；还没试过时为 undefined。 */
  working: boolean | undefined;
  private file?: string;
  private playing?: Promise<boolean>;

  constructor(private readonly enabled = process.env.TIMER_SOUND?.trim().toLowerCase() !== "off", private readonly platform = process.platform, private readonly runner = run) {
    if (!enabled) this.working = false;
  }

  /** 上一声还没放完时不叠加。 */
  play(): Promise<boolean> {
    if (!this.enabled) return Promise.resolve(false);
    this.playing ??= this.playOnce().catch(() => false).then((ok) => {
      this.working = ok;
      this.playing = undefined;
      return ok;
    });
    return this.playing;
  }

  private async playOnce(): Promise<boolean> {
    if (!this.file) {
      const file = join(mkdtempSync(join(tmpdir(), "diet-agent-alarm-")), "alarm.wav");
      writeFileSync(file, alarmWav());
      this.file = file;
    }
    for (const [command, args] of playerCommands(this.platform, this.file)) {
      if (await this.runner(command, args, this.file)) return true;
    }
    return false;
  }
}
