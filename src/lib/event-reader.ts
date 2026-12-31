import { createHash } from "node:crypto";
import vm from "node:vm";

// Anyone who can put an event on a calendar chooses its repeat rule, timezone
// and duration, and ical.js can loop for ever on each of them, inside one call.
// No check on the input catches every way of doing it, and counting repeats
// does not help, as the count never goes up. So Node stops the call itself:
// the time limit of node:vm also ends code that was defined outside of it.

/** Longest that the server may be held up in one go. Ordinary events take a few ms. */
const STEP_MS = 500;
/** All steps of one event. */
const EVENT_MS = 3_000;
/** All events of one request. */
const REQUEST_MS = 45_000;
/** Left out next time, if there were too many events to finish. */
const SLOW_MS = 300;
/** How long a job should run before it lets the server do something else. */
const SLICE_MS = 20;
const REMEMBER_MS = 60 * 60_000;
const MAX_REMEMBERED = 5_000;

const context = vm.createContext({ job: null });
const script = new vm.Script("job()");

/** Runs `job`, which must be synchronous, and throws if it takes longer than `ms`. */
export function within<T>(ms: number, job: () => T): T {
  context.job = job;
  try {
    return script.runInContext(context, { timeout: ms });
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw new TooSlow();
    throw e;
  } finally {
    context.job = null;
  }
}

class TooSlow extends Error {
  constructor() {
    super("the event's repeat rule, timezone or duration takes too long to work out");
  }
}

/** Tells a job when it is time to `yield`. */
export function slices(): () => boolean {
  let until = performance.now() + SLICE_MS;
  return () => {
    if (performance.now() < until) return false;
    until = performance.now() + SLICE_MS;
    return true;
  };
}

// Events that took too long, so that asking again does not cost the time again.
const remembered = new Map<string, number>();

function remember(id: string) {
  remembered.delete(id);
  remembered.set(id, Date.now() + REMEMBER_MS);
  if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value!);
}

/** Reads the events of one request. One that cannot be read gives nothing, and a line in the log. */
export class EventReader {
  skipped = 0;
  /** Names of those left out for taking too long, not for being broken. */
  readonly tooSlow = new Set<string>();
  private spent = 0;
  private slow: string[] = [];

  /**
   * The result of `job`, or undefined if it failed or took too long. A long job
   * should `yield` whenever `slices` says so. `source` is what the outcome
   * depends on; `name` is for the log; null keeps a failure out of it.
   */
  async read<T>(source: string, name: string | null, job: () => Generator<void, T> | T): Promise<T | undefined> {
    const id = createHash("sha256").update(source).digest("base64");
    if ((remembered.get(id) ?? 0) > Date.now()) return this.skip(name, "it took too long before", true);
    let steps: Generator<void, T> | undefined;
    for (let spent = 0; ; ) {
      // Lets other requests go first.
      await new Promise(setImmediate);
      if (this.spent > REQUEST_MS) {
        this.slow.forEach(remember);
        throw new Error("the calendar has too many events that take long to read; the slowest are left out for the next hour, so try again");
      }
      const from = performance.now();
      const cpu = process.cpuUsage();
      let done: { value: T } | undefined;
      let failure: unknown;
      try {
        within(STEP_MS, () => {
          if (!steps) {
            const first = job();
            if (!isGenerator(first)) return void (done = { value: first });
            steps = first;
          }
          const step = steps.next();
          if (step.done) done = { value: step.value };
        });
      } catch (e) {
        failure = e;
      }
      const took = performance.now() - from;
      spent += took;
      this.spent += took;
      if (!failure && !done && spent > EVENT_MS) failure = new TooSlow();
      if (failure) {
        // Not if the machine hardly ran this at all: the event may be fine.
        const { user, system } = process.cpuUsage(cpu);
        if (failure instanceof TooSlow && (user + system) / 1000 > took / 10) remember(id);
        return this.skip(name, failure instanceof Error ? failure.message : String(failure), failure instanceof TooSlow);
      }
      if (done) {
        if (spent > SLOW_MS) this.slow.push(id);
        return done.value;
      }
    }
  }

  private skip(name: string | null, why: string, slow: boolean): undefined {
    if (name === null) return;
    this.skipped++;
    if (slow) this.tooSlow.add(name);
    // Quoted, as the event's author wrote parts of it.
    console.warn(`Calendar event not read: ${JSON.stringify(name.slice(0, 300))} (${JSON.stringify(why.slice(0, 200))})`);
  }
}

function isGenerator<T>(x: Generator<void, T> | T): x is Generator<void, T> {
  return typeof (x as Generator<void, T> | null)?.next === "function";
}
