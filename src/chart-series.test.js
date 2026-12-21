import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildActivitySeries } from './chart-series.js';

const ev = (timestamp, event) => ({ timestamp, event });

test('empty and invalid timestamps give no points, no dummy data', () => {
  assert.deepEqual(buildActivitySeries([]).points, []);
  assert.deepEqual(buildActivitySeries([ev('nope', 'heartbeat'), {}]).points, []);
});

test('buckets raw events with truthful zero gaps and cumulative counts', () => {
  const { bucketLabel, points } = buildActivitySeries([
    ev('2026-12-20T10:00:10Z', 'agent_completed'),
    ev('2026-12-20T10:00:40Z', 'task_completed'),
    ev('2026-12-20T10:03:05Z', 'heartbeat'),
    ev('2026-12-20T10:03:20Z', 'task_proposed')
  ]);
  assert.equal(bucketLabel, '1 min');
  assert.equal(points.length, 4);
  assert.deepEqual(points.map((p) => p.events), [2, 0, 0, 2]);
  assert.deepEqual(points.map((p) => p.cumEvents), [2, 2, 2, 4]);
  assert.equal(points[0].solved, 1);
  assert.equal(points[3].cumProposed, 1);
  assert.equal(points[3].heartbeats, 1);
});

test('long spans pick a bigger bucket and stay capped', () => {
  const events = Array.from({ length: 50 }, (_, i) =>
    ev(new Date(Date.UTC(2026, 11, 20) + i * 3_600_000).toISOString(), 'heartbeat'));
  const { bucketLabel, points } = buildActivitySeries(events);
  assert.ok(points.length <= 64);
  assert.notEqual(bucketLabel, '1 min');
  assert.equal(points.at(-1).cumEvents, 50);
});
