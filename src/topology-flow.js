// Router topology data mapping: turns real Marigold log events into
// incoming (repo/agent -> Marigold router) and outgoing
// (router -> agent / PR / report) flows. No dummy traffic: an event
// only animates while it is recent, and empty logs stay waiting.

export const TOPOLOGY_AGENT_IDS = ['scout', 'triager', 'fixer', 'verifier', 'reporter'];

const OUT_TO_AGENT = new Set(['agent_started', 'task_started', 'ai_waiting']);
const IN_FROM_AGENT = new Set([
  'agent_completed', 'ai_thought', 'decision', 'task_completed',
  'task_proposed', 'task_blocked', 'agent_failed', 'ai_failed'
]);
const IN_TO_ROUTER = new Set([
  'heartbeat', 'watch_started', 'rescan', 'remote_update', 'file_changed',
  'sync_blocked', 'sync_unavailable', 'sonar_skipped', 'sonar_issues',
  'link_check', 'queue_created', 'run_started', 'run_resumed',
  'human_decision', 'control_received', 'ai_available', 'ai_unavailable'
]);
const OUT_FROM_ROUTER = new Set([
  'pull_request', 'pr_branch', 'pr_created', 'run_completed',
  'run_failed', 'run_stopped', 'run_interrupted', 'paused'
]);
const ERROR_EVENTS = new Set(['task_blocked', 'agent_failed', 'ai_failed', 'run_failed', 'sync_blocked']);

export function classifyTopologyEvent(event) {
  if (!event || typeof event !== 'object' || !event.event) return null;
  if (event.event === 'metrics_snapshot') return null;
  const agentId = TOPOLOGY_AGENT_IDS.includes(event.agent) ? event.agent : null;
  const error = ERROR_EVENTS.has(event.event) || event.status === 'failed' || event.status === 'blocked';
  let direction = null;
  let wireAgent = agentId;
  if (OUT_TO_AGENT.has(event.event)) direction = 'out';
  else if (IN_FROM_AGENT.has(event.event)) direction = 'in';
  else if (IN_TO_ROUTER.has(event.event)) direction = 'in';
  else if (OUT_FROM_ROUTER.has(event.event)) {
    direction = 'out';
    if (!wireAgent && ['pull_request', 'pr_branch', 'pr_created'].includes(event.event)) wireAgent = 'reporter';
  } else if (TOPOLOGY_AGENT_IDS.includes(event.fromAgent)) {
    direction = 'in';
    wireAgent = event.fromAgent;
  } else if (TOPOLOGY_AGENT_IDS.includes(event.toAgent)) {
    direction = 'out';
    wireAgent = event.toAgent;
  } else return null;
  if (event.event === 'heartbeat' && !wireAgent) wireAgent = 'scout';
  return {
    direction,
    agentId: wireAgent,
    error,
    event: event.event,
    summary: event.summary || event.message || '',
    command: event.command || '',
    timestamp: event.timestamp || null,
    status: event.status || ''
  };
}

export function summarizeTopology(events = [], now = Date.now(), recentMs = 20000) {
  const flows = [];
  for (const event of events) {
    const flow = classifyTopologyEvent(event);
    if (flow) flows.push(flow);
  }
  const incoming = flows.filter((f) => f.direction === 'in');
  const outgoing = flows.filter((f) => f.direction === 'out');
  const perAgent = {};
  for (const id of TOPOLOGY_AGENT_IDS) perAgent[id] = null;
  for (const flow of flows) {
    if (flow.agentId) perAgent[flow.agentId] = flow;
  }
  for (const id of TOPOLOGY_AGENT_IDS) {
    const flow = perAgent[id];
    if (!flow) continue;
    const age = flow.timestamp ? now - new Date(flow.timestamp).getTime() : Infinity;
    perAgent[id] = { ...flow, active: age >= 0 && age <= recentMs, ageMs: age };
  }
  const last = flows.length ? flows[flows.length - 1] : null;
  return {
    flows,
    incoming,
    outgoing,
    perAgent,
    last,
    checked: flows.filter((f) => ['agent_completed', 'decision', 'task_completed', 'task_proposed'].includes(f.event)).length,
    errors: flows.filter((f) => f.error).length
  };
}
