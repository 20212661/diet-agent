/** 导入菜谱的文字里残留的图片链接和 Markdown 标记不展示。 */
export function plainText(value: string): string {
  return value
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .trim();
}

/** 购物用的短名："老豆腐（推荐北豆腐）" → "老豆腐"。 */
export function shortName(ingredient: string): string {
  const text = plainText(ingredient);
  return text.replace(/[（(].*$/, "").split(/或者?/)[0]!.replace(/(一个|\s*\d+\s*[个只根块克g]+)$/, "").trim() || text;
}
