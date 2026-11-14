/**
 * Visible prose characters of an article body: whitespace, fenced code, link addresses, bare URLs,
 * heading and list markers and any trailing 참고 자료 list are not counted.
 */
export function bodyLength(markdown: string): number {
  const body = markdown.split(/^#{1,6}[ \t]*참고 자료[ \t]*$/m)[0] ?? "";
  const prose = body
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+\.)[ \t]+/gm, "")
    .replace(/\s+/g, "");
  return Array.from(prose).length;
}
