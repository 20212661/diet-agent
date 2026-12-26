import { esc, list } from "./viewFormatters.js";

const STOCK_MODES = [["all", "用完了"], ["left", "还剩一些"], ["none", "没用到"]];
const PLANNED_MODES = [["all", "买来用完了"], ["left", "买了，还剩一些"], ["none", "没买"]];

function rowMarkup(item) {
  const label = `<span><strong>${esc(item.name)}</strong>${item.planned ? "（在采购清单上）" : item.amount ? `（有 ${esc(item.amount)}）` : ""}</span>`;
  const control = item.used !== undefined
    ? `<span class="stock-use-amount">用了 <input type="number" min="0" max="${Number(item.total)}" step="any" value="${Number(item.used)}" data-stock-used aria-label="${esc(item.name)}用了多少"> ${esc(item.unit)}</span>`
    : `<select data-stock-mode aria-label="${esc(item.name)}用了多少">${(item.planned ? PLANNED_MODES : STOCK_MODES).map(([value, text]) => `<option value="${value}"${item.mode === value ? " selected" : ""}>${text}</option>`).join("")}</select>`;
  return `<div class="stock-use-row" data-stock-id="${esc(item.id)}">${label}${control}</div>`;
}

/** 做完菜后的库存确认表。预填的是估计值，用户改完再提交。 */
export function stockUseForm(preview, submitLabel) {
  return `<form class="stock-use" data-stock-use><h4>顺便更新库存</h4><p>用量是估计的，不对就改一下。调料不会扣。</p>${list(preview.items).map(rowMarkup).join("")}<div class="tonight-actions"><button type="submit" class="primary-button">${esc(submitLabel)}</button><button type="button" class="secondary-button" data-stock-cancel>取消</button></div></form>`;
}

export function readStockUse(form) {
  return [...form.querySelectorAll("[data-stock-id]")].map((row) => {
    const used = row.querySelector("[data-stock-used]");
    return used
      ? { id: row.dataset.stockId, used: Number(used.value || 0) }
      : { id: row.dataset.stockId, mode: row.querySelector("[data-stock-mode]").value };
  });
}

export async function fetchStockUse(recipeIds, date) {
  const query = new URLSearchParams({ date });
  for (const id of recipeIds) query.append("recipe", id);
  const response = await fetch(`/api/cooked/preview?${query}`, { cache: "no-store" });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "读取库存失败，请重试。");
  return body;
}
