/**
 * Away mode: the owner has stepped away from this computer and will answer
 * sandbox escalations on the paired phone instead.
 *
 * `AwayState` is a deep, dependency-free little module: it owns the derived
 * on/until pair, the expiry timer and change notification, and nothing else.
 * The plugin seeds it from its (volatile) Config and persists changes back
 * through the DSH settings service, so the session log, the Open tabs and the
 * phone all agree on one value.
 *
 * Time is injected (`now`, `schedule`, `cancel`) so the expiry path is tested
 * deterministically without waiting on a real clock.
 */

/** Default away window when the owner steps away without naming a duration. */
export const DEFAULT_AWAY_MS = 60 * 60 * 1000;

/** Largest accepted duration, so a typo cannot arm away mode for a decade. */
export const MAX_AWAY_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Largest delay `setTimeout` honours. Node silently clamps anything above
 * `2^31 - 1` ms to 1 ms, which would close a 25–30 day window immediately; a
 * longer deadline is scheduled in ceiling-sized hops instead.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const UNIT_MS = Object.freeze({ s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 });

const INDEFINITE = new Set([
  'forever',
  'indefinite',
  'indefinitely',
  'always',
  'no-deadline',
  'no deadline',
  'until-i-am-back',
  "until i'm back",
  'until i am back',
]);

/**
 * Turn the command input into an epoch-millisecond deadline.
 *
 * Accepted forms (case-insensitive, an optional leading `for` or `until` is
 * ignored): `30m`, `45s`, `2h`, `1d`, `90` (minutes), `18:00`, `6pm`, and a
 * word meaning "no deadline" (`forever`, `indefinite`, `until I'm back`).
 * An empty input uses the default window.
 *
 * @param {string} raw The owner's input, without the leading `/away`.
 * @param {number} [nowMs] Current epoch milliseconds.
 * @returns {number} Epoch milliseconds; `0` means no deadline.
 * @throws {RangeError} For input that is not a duration, a clock time, or "indefinite".
 */
export function parseAwayUntil(raw, nowMs = Date.now()) {
  const input = String(raw ?? '')
    .trim()
    .toLowerCase();

  if (input === '') return nowMs + DEFAULT_AWAY_MS;
  if (INDEFINITE.has(input)) return 0;

  const withoutPrefix = input.replace(/^(?:for|until)\s+/, '');
  if (withoutPrefix === '') return nowMs + DEFAULT_AWAY_MS;
  if (INDEFINITE.has(withoutPrefix)) return 0;

  const duration = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/.exec(withoutPrefix);
  if (duration) return checkSpan(Number(duration[1]) * UNIT_MS[duration[2]], nowMs);

  // A bare number is minutes, matching the common "/away 30" reading.
  const bare = /^(\d+)$/.exec(withoutPrefix);
  if (bare) return checkSpan(Number(bare[1]) * UNIT_MS.m, nowMs);

  const clock = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(withoutPrefix);
  if (clock) {
    const deadline = clockDeadline(clock, nowMs);
    if (deadline - nowMs > MAX_AWAY_MS) throw new RangeError('The away window is longer than 30 days');
    return deadline;
  }

  throw new RangeError(
    'Expected a duration (30m, 2h, 1d), a clock time (18:00, 6pm), or "forever"',
  );
}

function checkSpan(ms, nowMs) {
  if (!Number.isFinite(ms) || ms <= 0) throw new RangeError('The away window must be longer than zero');
  if (ms > MAX_AWAY_MS) throw new RangeError('The away window is longer than 30 days');
  return nowMs + ms;
}

/**
 * Resolve a clock time to the next time that clock reads, in local time.
 * `18:00` at 09:00 is today; `09:00` at 18:00 is tomorrow.
 */
function clockDeadline(match, nowMs) {
  const hour = Number(match[1]);
  const minute = match[2] === undefined ? 0 : Number(match[2]);
  const meridiem = match[3];
  if (minute > 59) throw new RangeError('Minutes must be between 00 and 59');

  let hours = hour;
  if (meridiem === 'pm' && hours < 12) hours += 12;
  if (meridiem === 'am' && hours === 12) hours = 0;
  if (hours > 23) throw new RangeError('Hours must be between 0 and 23');

  const now = new Date(nowMs);
  const deadline = new Date(now);
  deadline.setHours(hours, minute, 0, 0);
  if (deadline.getTime() <= now.getTime()) deadline.setDate(deadline.getDate() + 1);
  return deadline.getTime();
}

/**
 * Render a deadline for a person: `18:00` today, `2026-11-29 09:00` otherwise,
 * and `with no deadline` for an open-ended away window.
 *
 * @param {number} until Epoch milliseconds; `0` means no deadline.
 * @param {number} [nowMs] Current epoch milliseconds (for the same-day check).
 * @returns {string}
 */
export function formatAwayUntil(until, nowMs = Date.now()) {
  if (!until) return 'with no deadline';
  const deadline = new Date(until);
  const now = new Date(nowMs);
  const time = `${String(deadline.getHours()).padStart(2, '0')}:${String(deadline.getMinutes()).padStart(2, '0')}`;
  const sameDay =
    deadline.getFullYear() === now.getFullYear() &&
    deadline.getMonth() === now.getMonth() &&
    deadline.getDate() === now.getDate();
  if (sameDay) return time;
  const date = `${deadline.getFullYear()}-${String(deadline.getMonth() + 1).padStart(2, '0')}-${String(deadline.getDate()).padStart(2, '0')}`;
  return `${date} ${time}`;
}

/**
 * The away switch for one plugin instance.
 *
 * The state is *derived*: `on` is true only while a deadline has not passed, so
 * a stale `away: true` left from a previous run never routes a request. Expiry
 * is announced with `expired: true` so the owner can persist the closed state.
 */
export class AwayState {
  #on = false;
  #until = 0;
  #timer = null;
  #hop = false;
  #listeners = new Set();
  #now;
  #schedule;
  #cancel;

  /**
   * @param {{
   *   now?: () => number,
   *   schedule?: (callback: () => void, delayMs: number) => unknown,
   *   cancel?: (handle: unknown) => void,
   * }} [options]
   */
  constructor({
    now = Date.now,
    schedule = (callback, delayMs) => setTimeout(callback, delayMs),
    cancel = (handle) => clearTimeout(/** @type {ReturnType<typeof setTimeout>} */ (handle)),
  } = {}) {
    this.#now = now;
    this.#schedule = schedule;
    this.#cancel = cancel;
  }

  /** @returns {boolean} Whether an escalation should route to the phone now. */
  get on() {
    return this.#on;
  }

  /** @returns {number} Epoch milliseconds; `0` for no deadline. */
  get until() {
    return this.#until;
  }

  /**
   * Adopt values read from Config (or anywhere else) and reconcile the deadline.
   * An already-passed deadline closes the window and reports `expired`.
   *
   * @param {unknown} rawOn
   * @param {unknown} rawUntil
   * @returns {{ changed: boolean, expired: boolean }}
   */
  sync(rawOn, rawUntil) {
    const requested = Boolean(rawOn);
    const until = Number.isFinite(rawUntil) && Number(rawUntil) > 0 ? Math.trunc(Number(rawUntil)) : 0;
    const expired = requested && until !== 0 && until <= this.#now();
    const nextOn = requested && !expired;
    const nextUntil = nextOn ? until : 0;
    const changed = nextOn !== this.#on || nextUntil !== this.#until;

    this.#on = nextOn;
    this.#until = nextUntil;
    this.#reschedule();
    if (changed) this.#emit(expired);
    return { changed, expired };
  }

  /**
   * Turn away mode on until `untilMs` (epoch milliseconds; `0` for no deadline).
   * @param {number} [untilMs]
   * @returns {{ on: boolean, until: number }}
   */
  arm(untilMs = 0) {
    if (untilMs !== 0) {
      if (!Number.isFinite(untilMs)) throw new TypeError('away.arm(untilMs): untilMs must be a number');
      if (untilMs <= this.#now()) throw new RangeError('away.arm(untilMs): untilMs must be in the future');
    }
    this.#on = true;
    this.#until = untilMs;
    this.#reschedule();
    this.#emit(false);
    return { on: this.#on, until: this.#until };
  }

  /**
   * Turn away mode off.
   * @returns {{ on: boolean, until: number }}
   */
  disarm() {
    const changed = this.#on || this.#until !== 0;
    this.#on = false;
    this.#until = 0;
    this.#reschedule();
    if (changed) this.#emit(false);
    return { on: false, until: 0 };
  }

  /**
   * Subscribe to every change, including expiry.
   * @param {(state: { on: boolean, until: number, expired: boolean }) => void} listener
   * @returns {() => void}
   */
  onChange(listener) {
    if (typeof listener !== 'function') throw new TypeError('away.onChange(listener): listener must be a function');
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Turn the state off, cancel the expiry timer and drop every listener. */
  dispose() {
    this.#on = false;
    this.#until = 0;
    this.#reschedule();
    this.#listeners.clear();
  }

  #reschedule() {
    if (this.#timer !== null) {
      this.#cancel(this.#timer);
      this.#timer = null;
    }
    if (!this.#on || this.#until === 0) return;
    const remaining = Math.max(0, this.#until - this.#now());
    this.#hop = remaining > MAX_TIMER_DELAY_MS;
    this.#timer = this.#schedule(() => this.#expire(), Math.min(remaining, MAX_TIMER_DELAY_MS));
  }

  #expire() {
    this.#timer = null;
    if (!this.#on) return;
    // A deadline beyond the timer ceiling was scheduled in hops; keep waiting
    // until the real deadline instead of closing the window early.
    if (this.#hop && this.#until !== 0 && this.#until > this.#now()) {
      this.#reschedule();
      return;
    }
    this.#on = false;
    this.#until = 0;
    this.#emit(true);
  }

  #emit(expired) {
    const state = { on: this.#on, until: this.#until, expired };
    for (const listener of [...this.#listeners]) listener(state);
  }
}
