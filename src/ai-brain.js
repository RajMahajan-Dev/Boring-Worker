import { isRiskyCommand } from './triager.js';

/**
 * Marigold AI brain: local Ollama (default qwen2.5:3b) gives every agent a
 * real model "thought" that is handed to the next agent, so the problem
 * moves Scout -> Triager -> Fixer -> Verifier -> Reporter and each step
 * builds on the previous agents' reasoning.
 *
 * Hybrid safety contract (code-enforced, AI can never override):
 * - Risky/destructive commands are always extreme_human_approval.
 * - Only a safe README typo correction to one clear existing script is
 *   ever applied; package.json is never edited, no script is invented.
 * - Unknown commands are propose_in_pr; AI cannot upgrade them to safe.
 * - If AI disagrees with deterministic triage on safe vs unknown, the
 *   safer choice wins (safe_auto_fix is downgraded to propose_in_pr).
 * - Verifier's deterministic status is truth; AI only reviews it.
 * - In required mode (--ai ollama) there is NO deterministic fallback:
 *   warmup + keep_alive, 120s/agent, retry with backoff logging ai_waiting
 *   until Ollama responds; after the max wait the task blocks (throws)
 *   instead of being solved by code. Safety guard only blocks risky runs.
 */

export const AGENT_ROLES = {
  scout: 'You are Scout, first agent in a 5-agent overnight repo-maintenance team. Interpret the README/package.json scan findings: which missing commands look like typos, which look unknown, which look risky. Do not invent commands.',
  triager: 'You are Triager, second agent. Classify each missing command as safe_auto_fix (one clear typo of an existing script), propose_in_pr (unknown, maintainer reviews in a PR), or extreme_human_approval (risky/destructive only). Build on Scout\'s thought. Return per-task decisions in "tasks".',
  fixer: 'You are Fixer, third agent. Propose the exact fix plan for the task using Triager\'s decision and previous thoughts. Only a README typo correction to an existing script may be applied. Never invent a script or edit package.json.',
  verifier: 'You are Verifier, fourth agent. Review the deterministic verification result and previous thoughts. Say whether the outcome is trustworthy and what remains. You cannot change the verified status.',
  reporter: 'You are Reporter, final agent. Write the morning summary for the maintainer using all previous agents\' thoughts. "summary" must be a spoken summary of at most 45 words, truthful about status, solved/proposed/blocked counts.'
};

const DECISION_ALIASES = {
  safe: 'safe_auto_fix', safe_auto_fix: 'safe_auto_fix', auto_fix: 'safe_auto_fix', fix: 'safe_auto_fix',
  propose: 'propose_in_pr', propose_in_pr: 'propose_in_pr', pr: 'propose_in_pr', unknown: 'propose_in_pr',
  extreme: 'extreme_human_approval', extreme_human_approval: 'extreme_human_approval',
  human: 'extreme_human_approval', blocked: 'extreme_human_approval', approval: 'extreme_human_approval'
};

export function normalizeAiDecision(value) {
  if (typeof value !== 'string') return null;
  return DECISION_ALIASES[value.trim().toLowerCase().replace(/[\s-]+/g, '_')] || null;
}

/**
 * Merge an AI decision into a deterministic triage decision, safer wins.
 * AI can only downgrade safe_auto_fix -> propose_in_pr. It can never
 * upgrade propose_in_pr, and risky commands always stay extreme.
 */
export function applyAiSafety(command, deterministicDecision, aiDecision) {
  if (isRiskyCommand(command) || deterministicDecision === 'extreme_human_approval') {
    return 'extreme_human_approval';
  }
  const ai = normalizeAiDecision(aiDecision);
  if (deterministicDecision === 'safe_auto_fix' && ai && ai !== 'safe_auto_fix') {
    return 'propose_in_pr';
  }
  return deterministicDecision;
}

/** Parse model JSON robustly: strips ``` fences and surrounding prose. */
export function parseAiJson(content) {
  if (typeof content !== 'string' || !content.trim()) return null;
  let text = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(text); } catch { /* fall through to brace extraction */ }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

function truncate(value, max = 4000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  return text.length > max ? `${text.slice(0, max)}...[truncated]` : text;
}

export function resolveAiConfig(options = {}, env = process.env) {
  const flag = options.ai;
  const disabled = flag === false || flag === 'off' || flag === 'none' || options.noAi === true
    || (flag === undefined && String(env.MARIGOLD_AI || '').toLowerCase() === 'off');
  return {
    enabled: !disabled,
    host: String(options.aiHost || env.OLLAMA_HOST || env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, ''),
    model: options.aiModel || env.MARIGOLD_OLLAMA_MODEL || 'qwen2.5:3b',
    required: flag === 'ollama' || options.aiRequired === true,
    timeoutMs: Number(options.aiTimeoutMs || env.MARIGOLD_AI_TIMEOUT_MS || 120000),
    healthTimeoutMs: Number(options.aiHealthTimeoutMs || 10000),
    maxWaitMs: Number(options.aiMaxWaitMs || env.MARIGOLD_AI_MAX_WAIT_MS || 30 * 60 * 1000),
    retryDelayMs: Number(options.aiRetryDelayMs || 2000)
  };
}

export function createAiBrain(options = {}) {
  const config = resolveAiConfig(options, options.env || process.env);
  const fetchImpl = options.fetchImpl || options.aiFetch || globalThis.fetch;
  const brain = {
    enabled: config.enabled,
    required: config.required,
    host: config.host,
    model: config.model,
    available: null, // null = not checked yet
    unavailableReason: null,

    async ensure(onWaiting) {
      if (!brain.enabled) { brain.available = false; brain.unavailableReason = 'AI disabled (--no-ai / MARIGOLD_AI=off).'; return false; }
      if (brain.available === true) return true;
      const deadline = Date.now() + config.maxWaitMs;
      let attempt = 0;
      while (true) {
        attempt++;
        try {
          const res = await fetchWithTimeout(fetchImpl, `${brain.host}/api/tags`, { method: 'GET' }, config.healthTimeoutMs);
          if (!res.ok) throw new Error(`Ollama health check HTTP ${res.status}`);
          const data = await res.json().catch(() => ({}));
          const models = Array.isArray(data.models) ? data.models.map((m) => m.name || m.model).filter(Boolean) : [];
          if (models.length && !models.some((m) => m === brain.model || m.startsWith(`${brain.model}:`) || brain.model.startsWith(`${m}:`))) {
            throw new Error(`Ollama is running but model ${brain.model} is not pulled. Run: ollama pull ${brain.model}`);
          }
          // Warm up + keep the model loaded so agent calls do not cold-start.
          const warm = await fetchWithTimeout(fetchImpl, `${brain.host}/api/generate`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: brain.model, prompt: 'ready', stream: false, keep_alive: '30m', options: { num_predict: 1 } })
          }, config.timeoutMs);
          if (!warm.ok) throw new Error(`Ollama warmup HTTP ${warm.status}`);
          brain.available = true; brain.unavailableReason = null;
          return true;
        } catch (err) {
          brain.available = false;
          brain.unavailableReason = `Ollama unreachable at ${brain.host} (${err.message}). Start it with: ollama serve`;
          if (!brain.required || Date.now() >= deadline) return false;
          const wait = Math.min(config.retryDelayMs * 2 ** Math.min(attempt - 1, 4), 30000, Math.max(0, deadline - Date.now()));
          if (onWaiting) await onWaiting({ type: 'ai_waiting', agent: null, model: brain.model, attempt, reason: brain.unavailableReason });
          await sleep(wait);
        }
      }
    },

    async think({ agent, task, context = {}, previousThoughts = [], onWaiting } = {}) {
      const base = { agent, model: brain.model };
      if (!brain.enabled) return { ok: false, fallback: true, ...base, reason: 'AI disabled.' };
      const deadline = Date.now() + config.maxWaitMs;
      let attempt = 0;
      while (true) {
       attempt++;
       const result = await brain.thinkOnce({ agent, task, context, previousThoughts });
       if (result.ok || !brain.required) return result;
       brain.available = false; brain.unavailableReason = result.reason;
       if (Date.now() >= deadline) return { ...result, waiting: true };
       const wait = Math.min(config.retryDelayMs * 2 ** Math.min(attempt - 1, 4), 30000, Math.max(0, deadline - Date.now()));
       if (onWaiting) await onWaiting({ type: 'ai_waiting', agent, model: brain.model, attempt, reason: result.reason });
       await sleep(wait);
      }
    },

    async thinkOnce({ agent, task, context = {}, previousThoughts = [] } = {}) {
      const base = { agent, model: brain.model };
      try {
        const role = AGENT_ROLES[agent] || `You are the ${agent} agent in Marigold's overnight team.`;
        const prompt = [
          role,
          'Safety rails you cannot override: risky commands need extreme human approval and are never auto-fixed; unknown commands go to a PR proposal; only clear README typos to existing scripts are safe fixes; never invent scripts or commands to run.',
          `Task: ${truncate(task, 1000)}`,
          `Context (deterministic facts): ${truncate(context, 1500)}`,
          `Previous agents' thoughts (build on these, hand a better solution to the next agent): ${truncate(previousThoughts.map((t) => ({ agent: t.agent, thought: t.thought, decision: t.decision })))}`,
          'Reply with ONLY a JSON object: {"thought":"your reasoning, 1-3 sentences","decision":"safe_auto_fix|propose_in_pr|extreme_human_approval|accepted|reviewed","confidence":0.0,"summary":"optional short summary","tasks":[{"command":"...","decision":"..."}]}. Include "tasks" only when classifying commands.'
        ].join('\n\n');
        const res = await fetchWithTimeout(fetchImpl, `${brain.host}/api/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: brain.model,
            stream: false,
            format: 'json',
            keep_alive: '30m',
            options: { temperature: 0.2, num_predict: 220 },
            messages: [
              { role: 'system', content: 'You are one agent in Marigold, an overnight repo-maintenance team. Reply with JSON only.' },
              { role: 'user', content: prompt }
            ]
          })
        }, config.timeoutMs);
        if (!res.ok) return { ok: false, fallback: true, ...base, reason: `Ollama HTTP ${res.status}` };
        const data = await res.json().catch(() => null);
        const content = data?.message?.content ?? data?.response ?? '';
        const parsed = parseAiJson(content);
        if (!parsed || typeof parsed.thought !== 'string' || !parsed.thought.trim()) {
          return { ok: false, fallback: true, ...base, reason: 'Ollama reply was not valid thought JSON.' };
        }
        return {
          ok: true,
          ...base,
          thought: parsed.thought.trim().slice(0, 1000),
          decision: normalizeAiDecision(parsed.decision) || (typeof parsed.decision === 'string' ? parsed.decision.slice(0, 60) : null),
          confidence: typeof parsed.confidence === 'number' ? Math.min(1, Math.max(0, parsed.confidence)) : null,
          summary: typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 500) : null,
          tasks: Array.isArray(parsed.tasks)
            ? parsed.tasks.filter((t) => t && typeof t.command === 'string').map((t) => ({ command: t.command, decision: normalizeAiDecision(t.decision) }))
            : []
        };
      } catch (err) {
        return { ok: false, fallback: true, ...base, reason: err.name === 'AbortError' ? `Ollama timed out after ${config.timeoutMs}ms.` : `Ollama error: ${err.message}` };
      }
    }
  };
  return brain;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Shared handoff helper: ask the brain, append the thought to the chain,
 * and report through onThought (logging). Never throws; on failure the
 * brain is marked unavailable so later agents do not each wait on timeouts.
 */
export async function collectThought(brain, aiThoughts, { agent, task, context }, onThought) {
  if (!brain || brain.enabled === false) return null;
  if (brain.available === false && !brain.required) return null;
  let result;
  try {
    result = await brain.think({ agent, task, context, previousThoughts: aiThoughts,
      onWaiting: async (evt) => { if (onThought) await onThought(evt); } });
  } catch (err) {
    result = { ok: false, fallback: true, agent, model: brain.model, reason: err.message };
  }
  if (!result?.ok) {
    brain.available = false;
    brain.unavailableReason = result?.reason || 'AI thought failed.';
    if (brain.required) {
      if (onThought) await onThought({ type: 'ai_waiting', agent, model: brain.model, reason: brain.unavailableReason });
      const err = new Error(`AI waiting: Ollama did not respond for ${agent} (${brain.unavailableReason}). Task blocked, no deterministic fallback in --ai ollama mode.`);
      err.code = 'AI_WAITING';
      throw err;
    }
    if (onThought) await onThought({ type: 'ai_unavailable', agent, model: brain.model, reason: brain.unavailableReason });
    return null;
  }
  brain.available = true;
  const entry = {
    agent,
    model: result.model || brain.model,
    thought: result.thought,
    decision: result.decision ?? null,
    confidence: result.confidence ?? null,
    summary: result.summary ?? null,
    tasks: result.tasks || [],
    timestamp: new Date().toISOString()
  };
  aiThoughts.push(entry);
  if (onThought) await onThought({ type: 'ai_thought', ...entry });
  return entry;
}

/** Apply a Triager AI thought to deterministic tasks, safer choice wins. Returns overrides map. */
export function applyTriagerThought(tasks, thought) {
  const overrides = {};
  if (!thought) return overrides;
  const perTask = new Map((thought.tasks || []).map((t) => [t.command, t.decision]));
  for (const task of tasks) {
    const aiDecision = perTask.get(task.command) ?? (tasks.length === 1 ? thought.decision : null);
    if (!aiDecision) continue;
    const final = applyAiSafety(task.command, task.decision, aiDecision);
    if (final !== task.decision) {
      task.aiDecision = aiDecision;
      task.decision = final;
      task.reason += ' AI Triager disagreed with a safe fix, so the safer PR proposal was chosen (code-enforced).';
      task.proposedAction = `Propose in PR: maintainer reviews 'npm run ${task.command}' before merging. No executable script is invented.`;
      task.suggestion = `Maintainer: add a real "${task.command}" script, or update the README line before merging.`;
      overrides[task.command] = final;
    }
  }
  return overrides;
}

export function recountTriage(tasks) {
  const summary = { total: tasks.length, safeAutoFix: 0, proposeInPr: 0, extremeHumanApproval: 0, needsHuman: 0, ignore: 0 };
  for (const t of tasks) {
    if (t.decision === 'safe_auto_fix') summary.safeAutoFix++;
    else if (t.decision === 'propose_in_pr') summary.proposeInPr++;
    else if (t.decision === 'extreme_human_approval') { summary.extremeHumanApproval++; summary.needsHuman++; }
  }
  return summary;
}

export function formatAiThoughts(aiThoughts, aiStatus) {
  if (!aiThoughts?.length) {
    return aiStatus?.available === false
      ? `## AI agent thoughts (Ollama)\n- AI unavailable this run: ${aiStatus.reason || 'Ollama not reachable.'} Deterministic safety pipeline completed the work; no AI thought is claimed.\n`
      : '';
  }
  const lines = aiThoughts.map((t, i) =>
    `${i + 1}. **${t.agent}** (${t.model}${t.decision ? `, decision: ${t.decision}` : ''}${typeof t.confidence === 'number' ? `, confidence: ${t.confidence}` : ''}): ${t.thought}`);
  return `## AI agent thoughts (Ollama handoff chain)\nEach agent received the previous agents' thoughts and handed a better solution to the next. Code-enforced safety rails verified every AI decision.\n${lines.join('\n')}\n`;
}

export function validSpokenSummary(text) {
  if (typeof text !== 'string') return null;
  const clean = text.trim().replace(/\s+/g, ' ');
  if (!clean || clean.split(' ').length > 60) return null;
  return clean;
}
