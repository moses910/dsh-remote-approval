import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AwayState,
  DEFAULT_AWAY_MS,
  formatAwayUntil,
  parseAwayUntil,
} from '../src/away.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A local-time instant, so clock-time parsing is deterministic in any zone. */
function local(year, month, day, hours, minutes = 0) {
  return new Date(year, month - 1, day, hours, minutes, 0, 0).getTime();
}

/** A state whose timer never touches the real clock, so the runner exits. */
function quiet(now) {
  return new AwayState({ now: () => now, schedule: () => 0, cancel: () => {} });
}

// ---------------------------------------------------------------------------
// Durations: the common way to step away is "for an hour".
// ---------------------------------------------------------------------------
test('an empty input arms the default one-hour window', () => {
  const now = local(2026, 11, 28, 9, 0);
  assert.equal(parseAwayUntil('', now), now + DEFAULT_AWAY_MS);
  assert.equal(parseAwayUntil('   ', now), now + DEFAULT_AWAY_MS);
});

test('suffix durations resolve to a deadline from now', () => {
  const now = local(2026, 11, 28, 9, 0);
  assert.equal(parseAwayUntil('30m', now), now + 30 * MINUTE);
  assert.equal(parseAwayUntil('45s', now), now + 45_000);
  assert.equal(parseAwayUntil('2h', now), now + 2 * HOUR);
  assert.equal(parseAwayUntil('1d', now), now + 24 * HOUR);
  assert.equal(parseAwayUntil('for 15m', now), now + 15 * MINUTE);
  assert.equal(parseAwayUntil('UNTIL 2H', now), now + 2 * HOUR);
});

test('a bare number means minutes', () => {
  const now = local(2026, 11, 28, 9, 0);
  assert.equal(parseAwayUntil('90', now), now + 90 * MINUTE);
});

test('a clock time resolves to the next time that clock reads', () => {
  // 09:00 -> 18:00 is today.
  assert.equal(parseAwayUntil('18:00', local(2026, 11, 28, 9, 0)), local(2026, 11, 28, 18, 0));
  assert.equal(parseAwayUntil('6pm', local(2026, 11, 28, 9, 0)), local(2026, 11, 28, 18, 0));
  // 19:00 -> 18:00 has already passed, so the next 18:00 is tomorrow.
  assert.equal(parseAwayUntil('18:00', local(2026, 11, 28, 19, 0)), local(2026, 11, 29, 18, 0));
  // Midnight is a real clock time, not an empty window.
  assert.equal(parseAwayUntil('12am', local(2026, 11, 28, 9, 0)), local(2026, 11, 29, 0, 0));
});

test('words for an open-ended away window resolve to no deadline', () => {
  const now = local(2026, 11, 28, 9, 0);
  for (const word of ['forever', 'indefinite', 'always', "until I'm back", 'until i am back']) {
    assert.equal(parseAwayUntil(word, now), 0, word);
  }
});

test('nonsense and too-long windows are refused instead of guessed', () => {
  const now = local(2026, 11, 28, 9, 0);
  assert.throws(() => parseAwayUntil('soon', now), /Expected a duration/);
  assert.throws(() => parseAwayUntil('0m', now), /longer than zero/);
  assert.throws(() => parseAwayUntil('31d', now), /longer than 30 days/);
  assert.throws(() => parseAwayUntil('25:00', now), /Hours must be/);
  assert.throws(() => parseAwayUntil('10:75', now), /Minutes must be/);
});

// ---------------------------------------------------------------------------
// Formatting: the command and the row both state the deadline.
// ---------------------------------------------------------------------------
test('a deadline is rendered as a clock time today and a date otherwise', () => {
  const now = local(2026, 11, 28, 9, 0);
  assert.equal(formatAwayUntil(local(2026, 11, 28, 18, 5), now), '18:05');
  assert.equal(formatAwayUntil(local(2026, 11, 29, 9, 0), now), '2026-11-29 09:00');
  assert.equal(formatAwayUntil(0, now), 'with no deadline');
});

// ---------------------------------------------------------------------------
// State: derived on/until, expiry, and change notification.
// ---------------------------------------------------------------------------
test('sync adopts on/until and reports a change once', () => {
  const now = local(2026, 11, 28, 9, 0);
  const away = quiet(now);
  const events = [];
  away.onChange((state) => events.push(state));

  assert.deepEqual(away.sync(true, now + HOUR), { changed: true, expired: false });
  assert.equal(away.on, true);
  assert.equal(away.until, now + HOUR);
  assert.deepEqual(events, [{ on: true, until: now + HOUR, expired: false }]);

  // Re-syncing the same values is not a change and must not re-notify.
  assert.deepEqual(away.sync(true, now + HOUR), { changed: false, expired: false });
  assert.equal(events.length, 1);
});

test('a deadline that already passed closes the window as expired', () => {
  const now = local(2026, 11, 28, 9, 0);
  const away = quiet(now);
  const events = [];
  away.onChange((state) => events.push(state));

  assert.deepEqual(away.sync(true, now - MINUTE), { changed: false, expired: true });
  assert.equal(away.on, false, 'a stale away:true must not route requests');
  assert.equal(away.until, 0);
  // Nothing transitioned, so no listener runs; the returned `expired` is what
  // tells the plugin to persist the closed state once.
  assert.deepEqual(events, []);
});

test('arm and disarm drive the state and notify listeners', () => {
  const now = local(2026, 11, 28, 9, 0);
  const away = quiet(now);
  const events = [];
  away.onChange((state) => events.push(state));

  assert.deepEqual(away.arm(now + 2 * HOUR), { on: true, until: now + 2 * HOUR });
  assert.deepEqual(away.disarm(), { on: false, until: 0 });
  assert.equal(events.at(-1).on, false);

  // Indefinite is a real state, not "no until".
  assert.deepEqual(away.arm(0), { on: true, until: 0 });
  assert.equal(away.on, true);
  assert.throws(() => away.arm(now - 1), /must be in the future/);
  assert.throws(() => away.arm(Number.NaN), /must be a number/);
});

test('the expiry timer closes the window and announces it', () => {
  const now = local(2026, 11, 28, 9, 0);
  let scheduled = null;
  let scheduledDelay = null;
  const away = new AwayState({
    now: () => now,
    schedule: (callback, delayMs) => {
      scheduled = callback;
      scheduledDelay = delayMs;
      return { id: 1 };
    },
    cancel: () => {},
  });
  const events = [];
  away.onChange((state) => events.push(state));

  away.arm(now + 10 * MINUTE);
  assert.equal(scheduledDelay, 10 * MINUTE, 'the timer fires at the deadline, not on a poll');

  scheduled();
  assert.equal(away.on, false);
  assert.equal(away.until, 0);
  assert.deepEqual(events.at(-1), { on: false, until: 0, expired: true });
});

test('a window beyond the timer ceiling stays open and re-arms instead of expiring at once', () => {
  // The bug this guards: Node clamps delays above 2^31-1 ms to 1 ms, so a
  // 29-day window used to fire the expiry immediately and persist "back".
  const now = local(2026, 11, 28, 9, 0);
  const pending = [];
  const delays = [];
  const away = new AwayState({
    now: () => now,
    schedule: (callback, delayMs) => {
      delays.push(delayMs);
      pending.push(callback);
      return pending.length;
    },
    cancel: () => {},
  });
  const events = [];
  away.onChange((state) => events.push(state));

  away.arm(now + 29 * 24 * HOUR);
  assert.equal(delays[0], 2_147_483_647, 'the first hop is the timer ceiling');

  pending[0]();
  assert.equal(away.on, true, 'the window must not close before its deadline');
  assert.equal(delays.length, 2, 'it re-arms for the remaining time');
  assert.deepEqual(events, [{ on: true, until: now + 29 * 24 * HOUR, expired: false }]);
});

test('dispose cancels the timer and drops listeners', () => {
  const now = local(2026, 11, 28, 9, 0);
  let cancelled = 0;
  let fire = null;
  const away = new AwayState({
    now: () => now,
    schedule: (callback) => {
      fire = callback;
      return { id: 1 };
    },
    cancel: () => {
      cancelled += 1;
    },
  });
  let notifications = 0;
  away.onChange(() => {
    notifications += 1;
  });
  away.arm(now + HOUR);
  away.dispose();
  assert.equal(cancelled, 1);
  fire();
  assert.equal(notifications, 1, 'a disposed state must not announce a late expiry');
});
