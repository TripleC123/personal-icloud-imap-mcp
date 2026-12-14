import { DurableObject } from "cloudflare:workers";
import type { Outcome, Stage } from "./smtp";

/** How long a send record is kept before it is trimmed. */
export const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SendRecord {
  requestId: string;
  createdAt: number;
  updatedAt: number;
  stage: Stage;
  outcome: Outcome | null;
  smtpCode: number | null;
  detail: string | null;
  rcptCount: number;
}

export interface Caps {
  messages: number;
  recipients: number;
  verifies: number;
}

export type BeginResult =
  | { ok: true }
  | { ok: false; reason: "duplicate"; record: SendRecord }
  | { ok: false; reason: "cap"; detail: string };

/** Keep addresses out of the stored log. */
function scrub(detail: string): string {
  return detail.replace(/[^\s<>,;:"()]+@[^\s<>,;:"()]+/g, "<address>").slice(0, 200);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * One instance ("global") keeps the send log and the daily counters.
 * Stores no message content and no addresses: only ids, stages, outcomes,
 * SMTP reply codes and a recipient count. Records older than 7 days are
 * deleted on every write and by a daily alarm.
 */
export class SendLog extends DurableObject {
  private ready = false;

  private init(): void {
    if (this.ready) return;
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS sends (
      request_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      stage TEXT NOT NULL,
      outcome TEXT,
      smtp_code INTEGER,
      detail TEXT,
      rcpt_count INTEGER NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS daily (
      day TEXT PRIMARY KEY,
      messages INTEGER NOT NULL DEFAULT 0,
      recipients INTEGER NOT NULL DEFAULT 0,
      verifies INTEGER NOT NULL DEFAULT 0
    )`);
    this.ready = true;
  }

  private async trim(): Promise<void> {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM sends WHERE created_at < ?", now - KEEP_MS);
    const oldDay = new Date(now - 8 * DAY_MS).toISOString().slice(0, 10);
    sql.exec("DELETE FROM daily WHERE day < ?", oldDay);
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(now + DAY_MS);
    }
  }

  async alarm(): Promise<void> {
    this.init();
    await this.trim();
    await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
  }

  private counters(): { messages: number; recipients: number; verifies: number } {
    const row = this.ctx.storage.sql
      .exec<{ messages: number; recipients: number; verifies: number }>(
        "SELECT messages, recipients, verifies FROM daily WHERE day = ?",
        today(),
      )
      .toArray()[0];
    return row ?? { messages: 0, recipients: 0, verifies: 0 };
  }

  async begin(requestId: string, rcptCount: number, caps: Caps): Promise<BeginResult> {
    this.init();
    const existing = this.get(requestId);
    if (existing) return { ok: false, reason: "duplicate", record: existing };
    const c = this.counters();
    if (c.messages + 1 > caps.messages) {
      return { ok: false, reason: "cap", detail: `daily limit of ${caps.messages} messages reached` };
    }
    if (c.recipients + rcptCount > caps.recipients) {
      return {
        ok: false,
        reason: "cap",
        detail: `daily limit of ${caps.recipients} recipients would be passed`,
      };
    }
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    sql.exec(
      `INSERT INTO sends (request_id, created_at, updated_at, stage, rcpt_count)
       VALUES (?, ?, ?, 'received', ?)`,
      requestId,
      now,
      now,
      rcptCount,
    );
    sql.exec(
      `INSERT INTO daily (day, messages, recipients) VALUES (?, 1, ?)
       ON CONFLICT(day) DO UPDATE SET messages = messages + 1, recipients = recipients + excluded.recipients`,
      today(),
      rcptCount,
    );
    await this.trim();
    return { ok: true };
  }

  async countVerify(caps: Caps): Promise<boolean> {
    this.init();
    if (this.counters().verifies + 1 > caps.verifies) return false;
    this.ctx.storage.sql.exec(
      `INSERT INTO daily (day, verifies) VALUES (?, 1)
       ON CONFLICT(day) DO UPDATE SET verifies = verifies + 1`,
      today(),
    );
    await this.trim();
    return true;
  }

  async stage(requestId: string, stage: Stage): Promise<void> {
    this.init();
    this.ctx.storage.sql.exec(
      "UPDATE sends SET stage = ?, updated_at = ? WHERE request_id = ?",
      stage,
      Date.now(),
      requestId,
    );
  }

  async finish(
    requestId: string,
    outcome: Outcome,
    stage: Stage,
    smtpCode: number | null,
    detail: string,
  ): Promise<void> {
    this.init();
    this.ctx.storage.sql.exec(
      `UPDATE sends SET outcome = ?, stage = ?, smtp_code = ?, detail = ?, updated_at = ?
       WHERE request_id = ?`,
      outcome,
      stage,
      smtpCode,
      scrub(detail),
      Date.now(),
      requestId,
    );
  }

  /**
   * Read a record; if there is none, write a not_sent tombstone so a send
   * with this id that arrives later is refused as a duplicate. This makes
   * "not found" a final answer the app can act on.
   */
  async seal(requestId: string): Promise<SendRecord> {
    this.init();
    const existing = this.get(requestId);
    if (existing) return existing;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO sends (request_id, created_at, updated_at, stage, outcome, detail, rcpt_count)
       VALUES (?, ?, ?, 'received', 'not_sent', 'the relay never started this send', 0)`,
      requestId,
      now,
      now,
    );
    await this.trim();
    return this.get(requestId)!;
  }

  get(requestId: string): SendRecord | null {
    this.init();
    const r = this.ctx.storage.sql
      .exec<{
        request_id: string;
        created_at: number;
        updated_at: number;
        stage: string;
        outcome: string | null;
        smtp_code: number | null;
        detail: string | null;
        rcpt_count: number;
      }>("SELECT * FROM sends WHERE request_id = ?", requestId)
      .toArray()[0];
    if (!r) return null;
    return {
      requestId: r.request_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      stage: r.stage as Stage,
      outcome: r.outcome as Outcome | null,
      smtpCode: r.smtp_code,
      detail: r.detail,
      rcptCount: r.rcpt_count,
    };
  }
}
