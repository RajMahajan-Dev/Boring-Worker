// Raw activity series for the dashboard line graph. Every point is
// counted from real log-event timestamps; empty buckets stay zero so
// idle time is shown truthfully, never smoothed or invented.

const BUCKETS = [
  [60_000, '1 min'], [5 * 60_000, '5 min'], [15 * 60_000, '15 min'],
  [30 * 60_000, '30 min'], [3_600_000, '1 hour'], [3 * 3_600_000, '3 hours'],
  [6 * 3_600_000, '6 hours'], [12 * 3_600_000, '12 hours'], [86_400_000, '1 day']
];
const MAX_BUCKETS = 64;

export function buildActivitySeries(events) {
  const timed = [];
  for (const event of events || []) {
    const t = new Date(event?.timestamp).getTime();
    if (Number.isFinite(t)) timed.push({ t, event: event.event });
  }
  if (!timed.length) return { bucketMs: 60_000, bucketLabel: '1 min', points: [] };
  timed.sort((a, b) => a.t - b.t);
  const first = timed[0].t;
  const last = timed[timed.length - 1].t;
  const [bucketMs, bucketLabel] =
    BUCKETS.find(([ms]) => Math.floor(last / ms) - Math.floor(first / ms) + 1 <= MAX_BUCKETS) ||
    BUCKETS[BUCKETS.length - 1];
  const startBucket = Math.floor(first / bucketMs);
  const count = Math.floor(last / bucketMs) - startBucket + 1;
  const points = Array.from({ length: count }, (_, i) => ({
    t: new Date((startBucket + i) * bucketMs).toISOString(),
    events: 0, agentCompleted: 0, heartbeats: 0, aiThoughts: 0,
    solved: 0, proposed: 0, blocked: 0,
    cumEvents: 0, cumSolved: 0, cumProposed: 0, cumBlocked: 0
  }));
  for (const { t, event } of timed) {
    const p = points[Math.floor(t / bucketMs) - startBucket];
    p.events++;
    if (event === 'agent_completed') p.agentCompleted++;
    else if (event === 'heartbeat') p.heartbeats++;
    else if (event === 'ai_thought') p.aiThoughts++;
    else if (event === 'task_completed') p.solved++;
    else if (event === 'task_proposed') p.proposed++;
    else if (event === 'task_blocked') p.blocked++;
  }
  let cumEvents = 0, cumSolved = 0, cumProposed = 0, cumBlocked = 0;
  for (const p of points) {
    cumEvents += p.events; cumSolved += p.solved;
    cumProposed += p.proposed; cumBlocked += p.blocked;
    p.cumEvents = cumEvents; p.cumSolved = cumSolved;
    p.cumProposed = cumProposed; p.cumBlocked = cumBlocked;
  }
  return { bucketMs, bucketLabel, points };
}
