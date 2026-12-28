/**
 * 核对用户有没有同意改计划。和用量核对一样，只看对话原文，不信模型自己的说法。
 * 纯函数，不读数据库，也不调用大模型。
 */
export interface SpokenMessage { role: "user" | "assistant"; text: string }

/** 只认最近几条里提过的菜，太早以前的不算。 */
const RECENT_MESSAGES = 6;
const REFUSED = /不(?:用|要|换|改|想|行|好|必|需要|同意|对调|可以)|别(?:换|改|动|挪|调|管|加|标)|算了|取消|先别|先不|等等|等一下|再说|再想想/;
const DELEGATED = /你(?:来|就|帮我)?(?:定|决定|安排|看着)|随便|都(?:行|可以|听你)|直接(?:换|改|调|弄)/;
const ASKED_TO_CHANGE = /换|改|挪|提前|提到|推迟|对调|调到|调换|放到|移到|排到|加进|加到|加入|标成|扔/;
const AGREED = /好|行|可以|嗯|对|要|成|同意|没问题|没意见|就这么|就这样|按你说的|ok|yes/i;
const ONLY_ASKING = /为什么|为啥|怎样|怎么样|会不会|有没有必要/;
const QUESTION = /[吗呢么？?]\s*$/;

export const hasRefused = (text: string): boolean => REFUSED.test(text);

/** subject 是这次改动里最关键的菜名或食材名。 */
export function hasConsent(messages: readonly SpokenMessage[], subject: string): boolean {
  let last = -1;
  messages.forEach((message, index) => { if (message.role === "user") last = index; });
  if (last < 0) return false;
  const answer = messages[last]!.text.trim();
  // "不要黄瓜汤了，换成番茄炒蛋"：拒绝的是另一道，所以按小句看
  const requested = answer.split(/[，。,；;、！!？?\n]+/).some((clause) => clause.includes(subject)
    && ASKED_TO_CHANGE.test(clause) && !hasRefused(clause) && !ONLY_ASKING.test(clause));
  if (requested) return true;
  if (hasRefused(answer)) return false;
  if (DELEGATED.test(answer)) return true;
  if (QUESTION.test(answer) || !(AGREED.test(answer) || ASKED_TO_CHANGE.test(answer))) return false;
  return messages.slice(Math.max(0, last - RECENT_MESSAGES), last).some((message) => message.role === "assistant" && message.text.includes(subject));
}
