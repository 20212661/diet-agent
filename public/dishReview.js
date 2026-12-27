import { esc, list } from "./viewFormatters.js";

const OPTIONS = [["good", "好吃，还想做"], ["tiring", "太累了"], ["dishes", "洗碗太多"], ["never", "不想再做"]];

/** 上一顿怎么样 + 学到了什么。数据来自 dashboard 的 taste。 */
export function createDishReview({ root, getTaste, getUserId, write, refreshData, run, toast }) {
  let chosen = new Set();
  let chosenFor = null;

  const skipKey = () => `diet-agent:user:${getUserId()}:review-skipped`;
  function skipped(useId) {
    try { return localStorage.getItem(skipKey()) === useId; } catch { return false; }
  }

  function pendingMarkup() {
    const pending = getTaste()?.pending;
    if (!pending || skipped(pending.useId)) return "";
    if (chosenFor !== pending.useId) { chosenFor = pending.useId; chosen = new Set(); }
    return `<div class="dish-review"><p><strong>${esc(pending.name)}</strong>怎么样？</p><div class="tonight-chips">${OPTIONS.map(([value, label]) => `<button type="button" class="tonight-chip" data-review-choice="${value}" aria-pressed="${chosen.has(value)}">${label}</button>`).join("")}</div><div class="tonight-actions"><button type="button" class="primary-button" data-review-save${chosen.size ? "" : " disabled"}>记下评价</button><button type="button" class="secondary-button" data-review-skip>跳过</button></div></div>`;
  }

  function learnedMarkup() {
    const taste = getTaste();
    const reviews = list(taste?.reviews);
    if (!reviews.length) return "";
    const facts = list(taste.facts);
    return `<details class="dish-learned"><summary>${facts.length ? `根据你的评价调整了排序（${facts.length} 条）` : `你评价过 ${reviews.length} 道菜`}</summary>${facts.length ? `<ul>${facts.map((fact) => `<li>${esc(fact)}</li>`).join("")}</ul>` : `<p>同类评价满两道菜，才会影响相似的菜。</p>`}<p>删掉评价，影响就会消失：</p>${reviews.map((review) => `<div class="dish-learned-row"><span>${esc(review.name)}：${esc(list(review.labels).join("、"))}${review.hidden ? "（今晚推荐不再出现）" : ""}</span><button type="button" class="text-button" data-review-forget="${esc(review.recipeId)}" aria-label="删除对${esc(review.name)}的评价">删除</button></div>`).join("")}</details>`;
  }

  function rerender() {
    const area = root.querySelector("[data-dish-review]");
    if (area) area.innerHTML = pendingMarkup();
  }

  async function save() {
    const pending = getTaste().pending;
    await write("/api/feedback", {
      recipeId: pending.recipeId,
      again: chosen.has("good") ? true : chosen.has("never") ? false : null,
      tooTiring: chosen.has("tiring"), tooManyDishes: chosen.has("dishes"),
    });
    toast(chosen.has("never") ? `记下了，以后不再推荐${pending.name}。` : "记下了，之后的推荐会参考。");
    await refreshData();
  }

  async function forget(recipeId) {
    await write("/api/feedback/forget", { recipeId });
    toast("已删除这道菜的评价。");
    await refreshData();
  }

  root.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const { reviewChoice, reviewForget } = button.dataset;
    if (reviewChoice) {
      if (chosen.has(reviewChoice)) chosen.delete(reviewChoice);
      else {
        chosen.add(reviewChoice);
        if (reviewChoice === "good") chosen.delete("never");
        if (reviewChoice === "never") chosen.delete("good");
      }
      rerender();
      root.querySelector(`[data-review-choice="${reviewChoice}"]`)?.focus();
    } else if (button.matches("[data-review-save]") && chosen.size) run(save, button);
    else if (button.matches("[data-review-skip]")) {
      try { localStorage.setItem(skipKey(), getTaste().pending.useId); } catch {}
      button.closest(".dish-review").remove();
    } else if (reviewForget) run(() => forget(reviewForget), button);
  });

  return { renderPending: () => `<div data-dish-review>${pendingMarkup()}</div>`, renderLearned: learnedMarkup };
}
