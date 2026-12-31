/**
 * The rule for editing where a saved password is sent: a changed server or
 * port must be an iCloud one, and the password must be typed again. Pure, so
 * the route handlers can decide before writing anything.
 */
import { isKnownHost, normalizeHost, parseCaldavUrl, unknownHostMessage, type HostKind } from "./known-hosts";

export type Refusal = { error: string; field: string };
export type Plan = { refusal: Refusal } | { refusal?: undefined; patch: Record<string, string | number> };

type MailDestination = { imapHost: string; imapPort: number; smtpHost: string; smtpPort: number };
type MailInput = Partial<MailDestination> & { imapPassword?: string; smtpPassword?: string };

export function unknownMailHost(input: { imapHost: string; smtpHost: string }): Refusal | null {
  for (const kind of ["imap", "smtp"] as const) {
    const host = input[`${kind}Host`];
    if (!isKnownHost(kind, host)) return { error: unknownHostMessage(kind, host), field: `${kind}Host` };
  }
  return null;
}

export function unknownCaldavUrl(url: string): Refusal | null {
  try {
    parseCaldavUrl(url);
    return null;
  } catch (e) {
    return { error: (e as Error).message, field: "caldavUrl" };
  }
}

/**
 * The host and port columns to write. An unchanged server is left out, so a
 * stale form can never put an old server back next to a newer password.
 */
export function planMailUpdate(existing: MailDestination, input: MailInput): Plan {
  const patch: Record<string, string | number> = {};
  for (const kind of ["imap", "smtp"] satisfies HostKind[]) {
    const host = input[`${kind}Host`] ?? existing[`${kind}Host`];
    const port = input[`${kind}Port`] ?? existing[`${kind}Port`];
    const saved = existing[`${kind}Host`];
    if (normalizeHost(host) === normalizeHost(saved) && port === existing[`${kind}Port`]) {
      // Same server: only tidy a host that was saved with spaces or capitals.
      if (saved !== normalizeHost(saved) && isKnownHost(kind, saved)) patch[`${kind}Host`] = normalizeHost(saved);
      continue;
    }
    if (!isKnownHost(kind, host)) {
      return { refusal: { error: unknownHostMessage(kind, host), field: `${kind}Host` } };
    }
    if (!input[`${kind}Password`]) {
      return {
        refusal: {
          error: `The ${kind.toUpperCase()} server or port changed: type the ${kind.toUpperCase()} password again.`,
          field: `${kind}Password`,
        },
      };
    }
    patch[`${kind}Host`] = normalizeHost(host);
    patch[`${kind}Port`] = port;
  }
  return { patch };
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function planCalendarUpdate(
  existing: { caldavUrl: string },
  input: { caldavUrl?: string; password?: string },
): Plan {
  const url = input.caldavUrl;
  if (url === undefined || url === existing.caldavUrl) return { patch: {} };
  const refusal = unknownCaldavUrl(url);
  if (refusal) return { refusal };
  if (originOf(url) !== originOf(existing.caldavUrl) && !input.password) {
    return {
      refusal: { error: "The calendar server changed: type the password again.", field: "password" },
    };
  }
  return { patch: { caldavUrl: url } };
}
