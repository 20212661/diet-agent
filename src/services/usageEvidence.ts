/**
 * 核对"做完了一道菜"的用量是不是用户说的。
 *
 * 模型可能不问用户就自己填数字，提示词拦不住。这里只认两种依据：
 *  1. 用户原话里有这个用量；
 *  2. 上一次工具返回的用量，且用户在那之后回复过、没有否认。
 * 两样都没有就再问一次。纯函数，不读数据库，也不调用大模型。
 */
import { convertAmount, round } from "../recipes/stockEstimate.js";
import type { StockUseChoice, StockUseRow } from "./stockUse.js";

/** 会话里和用量有关的事件，按时间先后。 */
export type ConversationEvent =
  | { type: "user"; text: string }
  /** 工具把用量列出来、等用户确认。 */
  | { type: "offer"; recipeId: string; items: readonly StockUseRow[] }
  /** 已写入或已撤销：之前说过的用量不再作数。 */
  | { type: "settled" };

/** 只往回看这么多条用户消息，避免拿很早以前的数字当依据。 */
const RECENT_MESSAGES = 4;

const DIGITS: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 俩: 2, 三: 3, 仨: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const SCALES: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
const UNIT = "千克|公斤|kg|克|g|斤|两|毫升|ml|升|l|个|枚|只|颗|根|条|块|片|盒|袋|包|把|棵|朵|瓣|罐|瓶|份";
/** 时间、人数、次数里的数字不是用量。 */
const NOT_USAGE = /[\d零一二两三四五六七八九十]+\s*[:：点]\s*(?:[\d零一二三四五六七八九十]+分?|半|钟)?|[\d零一二两三四五六七八九十半]+\s*个?\s*(?:分钟|小时|人|口|道|天|号|月|日|顿|次)|一\s*(?:下|起|样|共|直|般|定)/g;
const QUANTITY = new RegExp(`(\\d+(?:\\.\\d+)?|两[百千][零一二三四五六七八九十百千]*|[零一二三四五六七八九十百千]+|[两俩仨]|半)(?!些)\\s*(${UNIT})?(半)?`, "gi");
const MEASURED = /^(千克|公斤|kg|克|g|斤|两|毫升|ml|升|l)$/i;

const ALL = /(?<!没|没有)用[完光]|用没|没剩|全用|都用|全部|没了|丁点(?:儿|都|也)*不剩/;
const LEFT = /(?<!没|没有|不)剩|还有|没用完|用了(?:一)?(?:点|些|部分)|用了半|用了一半|用了几/;
const NONE = /没用(?!完)|没有用|没放|没加|不放|没买|用不到|没用到/;
const DENIED = /不对|不是|错了|先别|别记|不要记|不用记|取消|算了|等等|等一下/;

function chineseNumber(text: string): number {
  if (/^\d/.test(text)) return Number(text);
  if (text === "半") return 0.5;
  let total = 0;
  let digit = 0;
  for (const char of text) {
    const scale = SCALES[char];
    if (scale) { total += (digit || 1) * scale; digit = 0; } else digit = DIGITS[char] ?? 0;
  }
  return total + digit;
}

function quantities(clause: string): { value: number; unit?: string }[] {
  return [...clause.matchAll(QUANTITY)].map((match) => ({
    value: chineseNumber(match[1]!) + (match[3] ? 0.5 : 0),
    ...(match[2] ? { unit: match[2] } : {}),
  }));
}

/** 去掉菜名和时间、人数之类的数字；"一点"先改写，免得被当成钟点。 */
function plain(message: string, dishNames: readonly string[] = []): string {
  return dishNames.filter(Boolean).reduce((rest, name) => rest.replaceAll(name, "，"), message)
    .replace(/一点(?=儿|都|也|不|没)/g, "丁点").replace(/(用了?)一点(?!半|钟|\d)/g, "$1些").replace(NOT_USAGE, "，");
}

function lastIndex<T>(items: readonly T[], test: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index--) if (test(items[index]!)) return index;
  return -1;
}

const same = (a: number, b: number) => Math.abs(a - b) < 0.011;

/** 这一小句能不能作为该食材用量的依据。 */
function clauseSupports(clause: string, row: StockUseRow, choice: StockUseChoice): boolean {
  if ("mode" in choice) {
    if (choice.mode === "all") return ALL.test(clause) || (row.total !== undefined && clauseSupports(clause, row, { id: row.id, used: row.total }));
    if (choice.mode === "none") return NONE.test(clause);
    return LEFT.test(clause);
  }
  const { used } = choice;
  const total = row.total!;
  if (used === 0 && NONE.test(clause)) return true;
  if (same(used, total) && ALL.test(clause)) return true;
  if (/一半/.test(clause) && same(used, total / 2)) return true;
  const remaining = /剩|还有/.test(clause);
  // "冰箱里有 10 个""买了 3 个"说的是库存，不是用量
  if (!remaining && /有|买|库存|冰箱|手边/.test(clause) && !/用|放|打|切|加/.test(clause)) return false;
  return quantities(clause).some(({ value, unit }) => {
    const converted = unit ? convertAmount(value, unit, row.unit!) : value;
    // "一颗番茄"和库存的"个"算同一回事；斤和个不能互换
    const amount = converted ?? (MEASURED.test(unit!) || MEASURED.test(row.unit!) ? undefined : value);
    return amount !== undefined && same(used, remaining ? total - amount : amount);
  });
}

function saidByUser(message: string, dishNames: readonly string[], rows: readonly StockUseRow[], row: StockUseRow, choice: StockUseChoice): boolean {
  let mentioned: string[] = [];
  return plain(message, dishNames).split(/[，。,；;、！!？?\n]+/).some((clause) => {
    const names = rows.filter((item) => clause.includes(item.name)).map((item) => item.id);
    // "鸡蛋和番茄，都用完了"：后半句没提食材时，承接前面提到的
    if (names.length > 0) mentioned = quantities(clause).length || ALL.test(clause) || LEFT.test(clause) || NONE.test(clause) ? names : [...mentioned, ...names];
    const about = names.length > 0 ? names : mentioned;
    return (about.length === 0 || about.includes(row.id)) && clauseSupports(clause, row, choice);
  });
}

function matchesOffer(offered: StockUseRow | undefined, choice: StockUseChoice): boolean {
  if (!offered) return false;
  const all = offered.used !== undefined && offered.total !== undefined && offered.used >= offered.total;
  if ("mode" in choice) return offered.used === undefined || offered.used === 0 ? offered.mode === choice.mode : all && choice.mode === "all";
  return offered.used !== undefined && same(offered.used, choice.used);
}

/** 返回没有依据、必须再问用户的食材名。 */
export function unconfirmedUsage(input: {
  events: readonly ConversationEvent[];
  recipeId: string;
  dishNames: readonly string[];
  rows: readonly StockUseRow[];
  choices: readonly StockUseChoice[];
}): string[] {
  const { rows } = input;
  // 同一句话可能交代两道菜，所以从写入前的那条用户消息算起
  const settledAt = lastIndex(input.events, (event) => event.type === "settled");
  const start = settledAt < 0 ? 0 : Math.max(0, lastIndex(input.events.slice(0, settledAt), (event) => event.type === "user"));
  const events = input.events.slice(start);
  const messages = events.flatMap((event) => event.type === "user" ? [event.text] : []).slice(-RECENT_MESSAGES);

  const lastUserAt = lastIndex(events, (event) => event.type === "user");
  const offer = events.slice(0, Math.max(0, lastUserAt)).filter((event) => event.type === "offer" && event.recipeId === input.recipeId).at(-1);
  const answer = messages.at(-1) ?? "";
  const refused = DENIED.test(answer) && quantities(plain(answer)).length === 0;

  return input.choices.flatMap((choice) => {
    const row = rows.find((item) => item.id === choice.id)!;
    if (messages.some((message) => saidByUser(message, input.dishNames, rows, row, choice))) return [];
    if (offer?.type === "offer" && !refused && matchesOffer(offer.items.find((item) => item.id === row.id), choice)) return [];
    return [row.name];
  });
}

/** 把模型填的用量并进待确认的清单，用户回一句"对"就能通过，不会反复追问。 */
export function withProposed(rows: readonly StockUseRow[], choices: readonly StockUseChoice[]): StockUseRow[] {
  return rows.map((row) => {
    const choice = choices.find((item) => item.id === row.id);
    if (!choice) return row;
    if ("used" in choice) return { ...row, used: round(choice.used), mode: choice.used === 0 ? "none" : choice.used >= row.total! ? "all" : "left" };
    const { used: _used, ...rest } = row;
    return { ...rest, ...(choice.mode === "all" && row.total !== undefined ? { used: row.total } : choice.mode === "none" && row.total !== undefined ? { used: 0 } : {}), mode: choice.mode };
  });
}
