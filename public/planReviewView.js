import { esc, list } from "./viewFormatters.js";

/** 首页"先看这几件事"：程序检查出的问题和改法，点一下就改，可以撤销。 */
export function createPlanReviewController({ root, getData, refreshData, getPendingWrite, pickTonight, openPlanDay, navigate, toast }) {
  let boundUser = null;
  /** 刚执行的一条：{ summary, undo }。 */
  let done = null;
  let busy = false;

  function itemMarkup(item) {
    const main = item.link ? "data-review-open" : "data-review-apply";
    return `<li class="review-item${item.urgent ? " urgent" : ""}"><div><strong>${esc(item.finding)}</strong><span>${esc(item.suggestion)}</span></div>
      <div class="review-actions"><button type="button" class="${item.urgent ? "primary-button" : "secondary-button"}" ${main}="${esc(item.id)}">${esc(item.button)}</button><button type="button" class="text-button" data-chat-prompt="${esc(`${item.finding}。你建议“${item.suggestion}”，还有别的办法吗？`)}">问助手</button><button type="button" class="text-button" data-review-dismiss="${esc(item.id)}">不用管</button></div></li>`;
  }

  function render(data) {
    if (boundUser !== data.userId) { boundUser = data.userId; done = null; }
    const items = list(data.review);
    const result = done ? `<div class="review-done" role="status"><span>${esc(done.summary)}</span>${done.undo ? '<button type="button" class="text-button" data-review-undo>撤销</button>' : ""}</div>` : "";
    if (!items.length && !result) return "";
    return `<section class="review" aria-label="先看这几件事">${items.length ? "<h2>先看这几件事</h2>" : ""}${result}${items.length ? `<ul>${items.map(itemMarkup).join("")}</ul>` : ""}</section>`;
  }

  async function write(endpoint, payload) {
    const pending = getPendingWrite(endpoint, payload);
    const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", "X-Diet-User-Id": encodeURIComponent(pending.userId) }, body: JSON.stringify({ ...pending.payload, operationId: pending.operationId }) });
    const body = await response.json();
    localStorage.removeItem(pending.key);
    if (!response.ok) {
      await refreshData();
      throw new Error(body.error || "没有改成，请重试。");
    }
    return body;
  }

  async function undo(change) {
    const data = getData();
    const plan = [data.weeklyPlan, data.nextWeekPlan].find((item) => item?.weekStartDate === change.weekStartDate);
    if (!plan) throw new Error("这周的计划已经不在了，没有撤销。");
    const base = `/api/weekly-plan/${encodeURIComponent(change.weekStartDate)}`;
    if (change.type === "swap") await write(`${base}/swap`, { dates: change.dates, updatedAt: plan.updatedAt });
    else await write(`${base}/day/${encodeURIComponent(change.date)}/replace`, { weekStartDate: change.weekStartDate, date: change.date, recipeId: change.recipeId, updatedAt: plan.updatedAt });
    done = null;
    toast("已撤销，计划改回去了。");
  }

  root.addEventListener("click", async (event) => {
    const button = event.target.closest("button");
    if (!button || busy) return;
    const { reviewApply, reviewDismiss, reviewOpen } = button.dataset;
    if (reviewOpen !== undefined) {
      const link = list(getData()?.review).find((item) => item.id === reviewOpen)?.link;
      if (link?.type === "plan_day") openPlanDay(link.date);
      else if (link?.type === "tonight") pickTonight(link.have);
      else if (link) navigate("plan");
      return;
    }
    const undoing = button.matches("[data-review-undo]") && done?.undo;
    if (reviewApply === undefined && reviewDismiss === undefined && !undoing) return;
    busy = true;
    button.disabled = true;
    try {
      if (undoing) await undo(done.undo);
      else if (reviewApply !== undefined) {
        const { summary, undo: change } = await write(`/api/review/${reviewApply}/apply`, {});
        done = { summary, undo: change };
      } else {
        await write(`/api/review/${reviewDismiss}/dismiss`, {});
        toast("好，这件事不再提醒。");
      }
      await refreshData();
    } catch (error) {
      toast(error instanceof Error ? error.message : "没有改成，请重试。");
    } finally {
      busy = false;
      if (button.isConnected) button.disabled = false;
    }
  });

  return { render };
}
