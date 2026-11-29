import test from 'node:test';
import assert from 'node:assert/strict';

import { AWAY_INPUT_HINT, createAwayCommands } from '../src/commands.js';
import { AwayState, DEFAULT_AWAY_MS, formatAwayUntil } from '../src/away.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DEVICE = 'phone-32e35653';

/** A local-time instant, so clock rendering is deterministic in any zone. */
function local(year, month, day, hours, minutes = 0) {
  return new Date(year, month - 1, day, hours, minutes, 0, 0).getTime();
}

/** A state whose timer never touches the real clock, so the runner exits. */
function quiet(now) {
  return new AwayState({ now: () => now, schedule: () => 0, cancel: () => {} });
}

/**
 * Build both commands over a deterministic state and record every persist call.
 *
 * @param {{ now?: number, paired?: string[], persisted?: boolean, timeoutMs?: number }} [opts]
 */
function harness({
  now = local(2026, 11, 28, 9, 0),
  paired = [DEVICE],
  persisted = true,
  timeoutMs = 60_000,
} = {}) {
  const away = quiet(now);
  const persistCalls = [];
  const [awayCommand, backCommand] = createAwayCommands({
    away,
    persist: async (next) => {
      persistCalls.push(next);
      return persisted;
    },
    describeTarget: () => (paired.length > 0 ? paired[0] : 'no paired phone'),
    pairedDevices: () => paired,
    timeoutMs,
    now: () => now,
  });
  return { now, away, awayCommand, backCommand, persistCalls };
}

// ---------------------------------------------------------------------------
// Definitions: reachable from the DSH command palette and documented.
// ---------------------------------------------------------------------------
test('the definitions are named away and back and describe their effect', () => {
  const { awayCommand, backCommand } = harness();

  assert.equal(awayCommand.name, 'away');
  assert.equal(backCommand.name, 'back');
  assert.equal(typeof awayCommand.handler, 'function');
  assert.equal(typeof backCommand.handler, 'function');
  assert.match(awayCommand.description, /sandbox escalations/);
  assert.match(awayCommand.description, /paired phone/);
  assert.match(backCommand.description, /sandbox escalations/);
  assert.equal(awayCommand.input.hint, AWAY_INPUT_HINT);
  assert.equal(backCommand.input, undefined, 'back takes no argument');
});

// ---------------------------------------------------------------------------
// Arming: explicit window, default window, indefinitely.
// ---------------------------------------------------------------------------
test('away with an explicit window arms until that deadline and persists it', async () => {
  const { now, away, awayCommand, persistCalls } = harness();

  const result = await awayCommand.handler({ rawInput: '2h' });

  assert.equal(result.kind, 'success');
  assert.equal(away.on, true);
  assert.equal(away.until, now + 2 * HOUR);
  assert.deepEqual(persistCalls, [{ on: true, until: now + 2 * HOUR }]);
  const deadline = formatAwayUntil(now + 2 * HOUR, now);
  assert.ok(result.text.includes(`until ${deadline}`), result.text);
  assert.ok(result.text.includes(DEVICE), result.text);
  assert.ok(result.text.includes('60 s'), result.text);
});

test('away defaults to the default window on empty input', async () => {
  const { now, away, awayCommand } = harness();

  for (const rawInput of [undefined, '', '   ']) {
    away.disarm();
    const result = await awayCommand.handler({ rawInput });

    assert.equal(result.kind, 'success', String(rawInput));
    assert.equal(away.on, true);
    assert.equal(away.until, now + DEFAULT_AWAY_MS);
    assert.ok(result.text.includes(`until ${formatAwayUntil(now + DEFAULT_AWAY_MS, now)}`), result.text);
  }
});

test('away with "forever" arms with no deadline and writes until 0', async () => {
  const { away, awayCommand, persistCalls } = harness();

  const result = await awayCommand.handler({ rawInput: 'forever' });

  assert.equal(result.kind, 'success');
  assert.equal(away.on, true);
  assert.equal(away.until, 0);
  assert.deepEqual(persistCalls, [{ on: true, until: 0 }]);
  assert.match(result.text, /no deadline/);
  assert.ok(result.text.includes(DEVICE), result.text);
  assert.ok(result.text.includes('60 s'), result.text);
});

// ---------------------------------------------------------------------------
// Refusals: a typo must not half-arm anything.
// ---------------------------------------------------------------------------
test('bad input returns an error with the hint and leaves away mode off', async () => {
  const { away, awayCommand, persistCalls } = harness();

  const result = await awayCommand.handler({ rawInput: 'soon' });

  assert.equal(result.kind, 'error');
  assert.match(result.text, /Expected a duration/);
  assert.ok(result.text.includes(AWAY_INPUT_HINT), result.text);
  assert.equal(away.on, false);
  assert.equal(away.until, 0);
  assert.deepEqual(persistCalls, [], 'a refused command must not persist');

  // A rejected span (longer than the 30-day cap) fails the same way.
  const tooLong = await awayCommand.handler({ rawInput: '31d' });
  assert.equal(tooLong.kind, 'error');
  assert.match(tooLong.text, /longer than 30 days/);
  assert.equal(away.on, false);
  assert.deepEqual(persistCalls, []);
});

// ---------------------------------------------------------------------------
// Persistence: the runtime keeps working when the setting cannot be stored.
// ---------------------------------------------------------------------------
test('a persist that resolves false stays armed but calls the setting runtime-only', async () => {
  const { now, away, awayCommand, persistCalls } = harness({ persisted: false });

  const result = await awayCommand.handler({ rawInput: '30m' });

  assert.equal(result.kind, 'success');
  assert.equal(away.on, true);
  assert.equal(away.until, now + 30 * MINUTE);
  assert.equal(persistCalls.length, 1);
  assert.match(result.text, /runtime-only/);
  assert.match(result.text, /resets on restart/);
});

// ---------------------------------------------------------------------------
// Pairing: arming is allowed, but the owner is told it will deny everything.
// ---------------------------------------------------------------------------
test('arming with no paired phone succeeds but warns every escalation will be denied', async () => {
  const { away, awayCommand, persistCalls } = harness({ paired: [] });

  const result = await awayCommand.handler({ rawInput: '1h' });

  assert.equal(result.kind, 'success');
  assert.equal(away.on, true);
  assert.equal(persistCalls.length, 1);
  assert.match(result.text, /no phone is paired/);
  assert.match(result.text, /every escalation will be denied until a phone is paired/);
});

// ---------------------------------------------------------------------------
// Text: the device and the fail-closed window are always named.
// ---------------------------------------------------------------------------
test('the success text carries the target and the rounded fail-closed window', async () => {
  const { awayCommand } = harness({ timeoutMs: 5_500 });

  const result = await awayCommand.handler({ rawInput: '15m' });
  assert.equal(result.kind, 'success');
  assert.ok(result.text.includes(DEVICE), result.text);
  assert.ok(result.text.includes('6 s'), result.text); // Math.round(5500 / 1000)

  const defaults = await harness().awayCommand.handler({ rawInput: '15m' });
  assert.ok(defaults.text.includes('60 s'), defaults.text);
});

// ---------------------------------------------------------------------------
// Back: disarm and persist the closed state.
// ---------------------------------------------------------------------------
test('back disarms, persists the closed state and promises local prompts again', async () => {
  const { away, awayCommand, backCommand, persistCalls } = harness();
  await awayCommand.handler({ rawInput: '30m' });
  assert.equal(away.on, true);

  const result = await backCommand.handler({ rawInput: undefined });

  assert.equal(result.kind, 'success');
  assert.equal(away.on, false);
  assert.equal(away.until, 0);
  assert.deepEqual(persistCalls.at(-1), { on: false, until: 0 });
  assert.match(result.text, /prompt locally again/);
});

test('back is safe when away mode is already off', async () => {
  const { away, backCommand, persistCalls } = harness();

  const result = await backCommand.handler();

  assert.equal(result.kind, 'success');
  assert.equal(away.on, false);
  assert.deepEqual(persistCalls, [{ on: false, until: 0 }]);
});

// ---------------------------------------------------------------------------
// Optional dependency: without pairedDevices there is no registry to consult.
// ---------------------------------------------------------------------------
test('a missing pairedDevices dependency still arms without the warning', async () => {
  const now = local(2026, 11, 28, 9, 0);
  const away = quiet(now);
  const [awayCommand] = createAwayCommands({
    away,
    persist: async () => true,
    describeTarget: () => DEVICE,
    timeoutMs: 60_000,
    now: () => now,
  });

  const result = await awayCommand.handler({ rawInput: '30m' });

  assert.equal(result.kind, 'success');
  assert.equal(away.on, true);
  assert.doesNotMatch(result.text, /will be denied/);
});
