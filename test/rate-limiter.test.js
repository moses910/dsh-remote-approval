import test from 'node:test';
import assert from 'node:assert/strict';
import { DecisionRateLimiter } from '../src/rate-limiter.js';

test('allows up to maxPerMinute decisions', () => {
  const limiter = new DecisionRateLimiter({ maxPerMinute: 3 });
  const deviceId = 'device-1';

  for (let i = 0; i < 3; i++) {
    assert.equal(limiter.check(deviceId), true, `check ${i + 1} should allow`);
    limiter.record(deviceId);
  }
});

test('blocks (maxPerMinute + 1)th decision', () => {
  const limiter = new DecisionRateLimiter({ maxPerMinute: 2 });
  const deviceId = 'device-1';

  limiter.record(deviceId);
  limiter.record(deviceId);

  assert.equal(limiter.check(deviceId), false, '3rd check should be blocked');
  assert.equal(limiter.check(deviceId), false, 'subsequent checks also blocked');
});

test('window slides: old decisions expire after 60s', () => {
  const limiter = new DecisionRateLimiter({ maxPerMinute: 1 });
  const deviceId = 'device-1';

  // Record a decision at time 0
  const originalNow = Date.now;
  let currentTime = 1000;
  global.Date.now = () => currentTime;

  limiter.record(deviceId);
  assert.equal(limiter.check(deviceId), false, 'immediate re-check should be blocked');

  // Advance time by 61 seconds
  currentTime += 61_000;

  assert.equal(limiter.check(deviceId), true, 'after 61s, should be allowed again');

  global.Date.now = originalNow;
});

test('different deviceIds have independent limits', () => {
  const limiter = new DecisionRateLimiter({ maxPerMinute: 1 });
  const deviceA = 'device-a';
  const deviceB = 'device-b';

  limiter.record(deviceA);
  limiter.record(deviceA); // 2nd for deviceA

  assert.equal(limiter.check(deviceA), false, 'deviceA should be blocked at 2nd');
  assert.equal(limiter.check(deviceB), true, 'deviceB should still be allowed');

  limiter.record(deviceB);
  assert.equal(limiter.check(deviceB), false, 'deviceB blocked after its 1st');
});

test('zero maxPerMinute = unlimited', () => {
  const limiter = new DecisionRateLimiter({ maxPerMinute: 0 });
  const deviceId = 'device-1';

  for (let i = 0; i < 100; i++) {
    assert.equal(limiter.check(deviceId), true, `check ${i + 1} should allow with maxPerMinute=0`);
    limiter.record(deviceId);
  }
});

test('negative maxPerMinute = unlimited', () => {
  const limiter = new DecisionRateLimiter({ maxPerMinute: -5 });
  const deviceId = 'device-1';

  for (let i = 0; i < 100; i++) {
    assert.equal(limiter.check(deviceId), true, `check ${i + 1} should allow with maxPerMinute=-5`);
    limiter.record(deviceId);
  }
});

test('check does not record', () => {
  const limiter = new DecisionRateLimiter({ maxPerMinute: 1 });
  const deviceId = 'device-1';

  assert.equal(limiter.check(deviceId), true);
  assert.equal(limiter.check(deviceId), true, 'check called twice without record should both allow');
  limiter.record(deviceId);
  assert.equal(limiter.check(deviceId), false, 'after record, check should block');
});

test('record cleans old entries', () => {
  const limiter = new DecisionRateLimiter({ maxPerMinute: 2 });
  const deviceId = 'device-1';

  const originalNow = Date.now;
  let currentTime = 1000;
  global.Date.now = () => currentTime;

  limiter.record(deviceId); // at t=1000
  currentTime += 30_000;
  limiter.record(deviceId); // at t=31000
  currentTime += 30_000;
  limiter.record(deviceId); // at t=61000 (first entry should be pruned)

  // At t=61000, the first entry (1000) is older than 60s (cutoff=1000)
  // So bucket should have entries at 31000 and 61000
  assert.equal(limiter.check(deviceId), false, 'should be blocked at limit');

  global.Date.now = originalNow;
});

test('default maxPerMinute is 10', () => {
  const limiter = new DecisionRateLimiter();
  const deviceId = 'device-1';

  for (let i = 0; i < 10; i++) {
    assert.equal(limiter.check(deviceId), true, `check ${i + 1} should allow`);
    limiter.record(deviceId);
  }
  assert.equal(limiter.check(deviceId), false, '11th check should be blocked');
});