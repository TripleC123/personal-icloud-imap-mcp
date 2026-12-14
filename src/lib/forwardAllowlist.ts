/**
 * Recipient allowlist for forward_message, read from FORWARD_ALLOWLIST.
 *
 * Comma- or whitespace-separated entries, case-insensitive:
 *   - `alice@example.com` → that exact address
 *   - `example.com` or `@example.com` → any address at that domain
 *     (exact domain only: `sub.example.com` must be listed separately)
 *
 * A single `*` entry allows every recipient.
 * An empty or unset variable denies every forward.
 */
function parseAllowlist(raw: string | undefined): {
  any: boolean;
  addresses: Set<string>;
  domains: Set<string>;
} {
  let any = false;
  const addresses = new Set<string>();
  const domains = new Set<string>();
  for (const entry of (raw ?? "").split(/[\s,;]+/)) {
    const e = entry.trim().toLowerCase();
    if (!e) continue;
    if (e === "*") {
      any = true;
      continue;
    }
    const at = e.lastIndexOf("@");
    if (at > 0) addresses.add(e);
    else if (at === 0) {
      if (e.length > 1) domains.add(e.slice(1));
    } else domains.add(e);
  }
  return { any, addresses, domains };
}

/** Returns the recipients that FORWARD_ALLOWLIST does not permit. */
export function disallowedForwardRecipients(recipients: string[]): string[] {
  const { any, addresses, domains } = parseAllowlist(process.env.FORWARD_ALLOWLIST);
  if (any) return [];
  return recipients.filter((r) => {
    const addr = r.trim().toLowerCase();
    if (addresses.has(addr)) return false;
    const at = addr.lastIndexOf("@");
    return at < 0 || !domains.has(addr.slice(at + 1));
  });
}
