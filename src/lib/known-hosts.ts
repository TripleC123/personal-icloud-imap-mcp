/**
 * The only servers a saved password may be sent to. This app connects to
 * iCloud alone, so a changed or mistyped server can never receive a password.
 * No server-only imports: the account forms use these too.
 */

export const ICLOUD = {
  imapHost: "imap.mail.me.com",
  imapPort: 993,
  imapSecure: true,
  smtpHost: "smtp.mail.me.com",
  smtpPort: 587,
  smtpSecure: false, // STARTTLS, which is required
  caldavUrl: "https://caldav.icloud.com",
} as const;

export type HostKind = "imap" | "smtp" | "caldav";

export function normalizeHost(host: string): string {
  return host.trim().toLowerCase();
}

export function isKnownHost(kind: HostKind, host: string): boolean {
  const h = normalizeHost(host);
  if (kind === "imap") return h === ICLOUD.imapHost;
  if (kind === "smtp") return h === ICLOUD.smtpHost;
  // iCloud hands a calendar account on to a numbered server, p01-caldav and so on.
  return h === "caldav.icloud.com" || /^p\d{1,3}-caldav\.icloud\.com$/.test(h);
}

export function unknownHostMessage(kind: HostKind, host: string): string {
  const expected =
    kind === "imap" ? ICLOUD.imapHost : kind === "smtp" ? ICLOUD.smtpHost : "caldav.icloud.com";
  return `"${host}" is not an allowed ${kind.toUpperCase()} server. This app only connects to iCloud: use ${expected}.`;
}

export function assertKnownHost(kind: HostKind, host: string): void {
  if (!isKnownHost(kind, host)) throw new Error(unknownHostMessage(kind, host));
}

/** Parse a CalDAV address, refusing anything but https to an iCloud calendar server. */
export function parseCaldavUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("the calendar server address is not a valid URL");
  }
  if (url.protocol !== "https:") throw new Error("the calendar server address must start with https://");
  if (url.username || url.password) {
    throw new Error("the calendar server address must not contain a user name or password");
  }
  assertKnownHost("caldav", url.hostname);
  return url;
}
