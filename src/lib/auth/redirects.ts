// Only Claude's own https callbacks (claude.ai or claude.com).
export function isAllowedRedirect(u: string): boolean {
  try {
    const url = new URL(u);
    if (url.protocol !== "https:") return false;
    const h = url.hostname;
    return h === "claude.ai" || h === "claude.com" || h.endsWith(".claude.ai") || h.endsWith(".claude.com");
  } catch {
    return false;
  }
}
