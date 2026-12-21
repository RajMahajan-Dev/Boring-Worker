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
 * - In --ai ollama mode the solution decision comes from the real Ollama
 *   Triager response per task; code only executes an AI-chosen safe fix
 *   after a safety-eligibility check (clear typo to existing script,
 *   never risky). Missing AI decision = AI FAILED, task blocked.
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
  safe_fix: 'safe_auto_fix', typo: 'safe_auto_fix', typo_fix: 'safe_auto_fix', fix_readme: 'safe_auto_fix',
  propose: 'propose_in_pr', propose_in_pr: 'propose_in_pr', propose_pr: 'propose_in_pr', pr: 'propose_in_pr',
  pr_proposal: 'propose_in_pr', unknown: 'propose_in_pr', propose_in_a_pr: 'propose_in_pr',
  extreme: 'extreme_human_approval', extreme_human_approval: 'extreme_human_approval',
  extreme_approval: 'extreme_human_approval', human_approval: 'extreme_human_approval',
  needs_human: 'extreme_human_approval', human: 'extreme_human_approval',
  blocked: 'extreme_human_approval', approval: 'extreme_human_approval'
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

/** Parse model JSON robustly: fences, prose, arrays, trailing commas. */
export function parseAiJson(content) {
  if (content && typeof content === 'object') return content;
  if (typeof content !== 'string' || !content.trim()) return null;
  const text = content.trim();
  const candidates = [];
  for (let at = text.indexOf('```'); at !== -1;) {
    const bodyStart = text.indexOf('\n', at);
    const end = bodyStart === -1 ? -1 : text.indexOf('```', bodyStart + 1);
    if (end === -1) break;
    candidates.push(text.slice(bodyStart + 1, end).trim());
    at = text.indexOf('```', end + 3);
  }
  candidates.push(text);
  // Balanced {...} / [...] substrings, so prose around the JSON is ignored.
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{' && text[i] !== '[') continue;
    const open = text[i]; const close = open === '{' ? '}' : ']';
    let depth = 0; let inStr = false; let esc = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === open) depth++;
      else if (ch === close && --depth === 0) { candidates.push(text.slice(i, j + 1)); break; }
    }
  }
  for (const c of candidates) {
    for (const variant of [c, c.replace(/,\s*([}\]])/g, '$1')]) {
      try { const v = JSON.parse(variant); if (v && typeof v === 'object') return v; } catch { /* next */ }
    }
  }
  return null;
}

const pick = (obj, keys) => {
  if (!obj || typeof obj !== 'object') return undefined;
  const lower = {};
  for (const [k, v] of Object.entries(obj)) lower[k.toLowerCase().replace(/[\s_-]+/g, '')] = v;
  for (const k of keys) { const v = lower[k.toLowerCase().replace(/[\s_-]+/g, '')]; if (v !== undefined && v !== '') return v; }
  return undefined;
};

/** Normalize one model task entry: alternate keys/casing/synonyms tolerated,
 * command filled from request context when the model omits it. */
export function normalizeAiTask(raw, fallbackCommand = null) {
  if (!raw || typeof raw !== 'object') return null;
  const command = pick(raw, ['command', 'cmd', 'name', 'script', 'missingCommand', 'missing']) || fallbackCommand;
  const decision = normalizeAiDecision(pick(raw, ['decision', 'action', 'classification', 'verdict', 'result']));
  const targetRaw = pick(raw, ['targetScript', 'target', 'fixedCommand', 'replacement', 'correctScript', 'suggestedScript', 'fixTo']);
  const reason = pick(raw, ['reason', 'why', 'explanation']);
  const thought = pick(raw, ['thought', 'reasoning', 'thinking']);
  return {
    command: typeof command === 'string' ? command.trim().replace(/^npm run\s+/, '') : command,
    decision,
    targetScript: typeof targetRaw === 'string' && targetRaw.trim() && targetRaw.trim().toLowerCase() !== 'null'
      ? targetRaw.trim().replace(/^npm run\s+/, '') : null,
    reason: typeof reason === 'string' ? reason.trim().slice(0, 500) : null,
    thought: typeof thought === 'string' ? thought.trim().slice(0, 1000) : null
  };
}

/** Extract + validate the Triager decision for ONE command from a model
 * result (single object, tasks[], or array). Returns {error} naming the
 * exact missing/invalid field so the retry prompt can correct only that. */
export function extractTriagerDecision(result, command, scriptKeys = []) {
  const candidates = [];
  const rawTasks = Array.isArray(result) ? result : (result?.tasks || result?.decisions || []);
  for (const t of Array.isArray(rawTasks) ? rawTasks : []) candidates.push(normalizeAiTask(t));
  if (result && !Array.isArray(result) && (result.decision || result.action || result.command)) {
    candidates.push(normalizeAiTask(result, command));
  }
  const usable = candidates.filter(Boolean);
  const entry = usable.find((t) => t.command === command)
    || (usable.length === 1 ? usable[0] : null)
    || (result?.decision ? normalizeAiTask(result, command) : null);
  if (!entry || !entry.decision) {
    return { error: `Ollama response gave no decision for '${command}' (missing field: decision)` };
  }
  entry.command = command;
  entry.thought = entry.thought || (typeof result?.thought === 'string' ? result.thought.trim().slice(0, 1000) : null) || entry.reason;
  entry.reason = entry.reason || entry.thought;
  if (!entry.thought) return { error: `Ollama response for '${command}' is missing field: thought` };
  if (entry.decision === 'safe_auto_fix' && !isRiskyCommand(command)) {
    if (!entry.targetScript) return { error: `Ollama chose safe_auto_fix for '${command}' but gave no targetScript (missing field: targetScript)` };
    if (scriptKeys.length && !scriptKeys.includes(entry.targetScript)) {
      return { error: `Ollama targetScript '${entry.targetScript}' for '${command}' is not an existing script (invalid field: targetScript; existing scripts: ${scriptKeys.join(', ')})` };
    }
  }
  return entry;
}

const TRIAGE_SCHEMA = {
  type: 'object',
  properties: {
    command: { type: 'string' },
    decision: { type: 'string', enum: ['safe_auto_fix', 'propose_in_pr', 'extreme_human_approval'] },
    targetScript: { type: ['string', 'null'] },
    reason: { type: 'string' },
    thought: { type: 'string' }
  },
  required: ['command', 'decision', 'targetScript', 'reason', 'thought']
};
const THOUGHT_SCHEMA = {
  type: 'object',
  properties: {
    thought: { type: 'string' },
    decision: { type: 'string' },
    confidence: { type: 'number' },
    summary: { type: 'string' }
  },
  required: ['thought']
};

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


const AGENTS = ['scout', 'triager', 'fixer', 'verifier', 'reporter'];
export function noteAi(brain, agent, kind, error = null) {
  if (!brain) return;
  brain.aiStats ||= {};
  const key = agent || 'router';
  brain.aiStats[key] ||= { success: 0, fail: 0, waiting: 0 };
  if (kind === 'success') { brain.aiStats[key].success++; brain.aiState = 'working'; brain.lastAiError = null; brain.lastAiSuccessAt = new Date().toISOString(); }
  if (kind === 'waiting') { brain.aiStats[key].waiting++; if (brain.aiState !== 'failed') brain.aiState = 'waiting'; if (error) brain.lastAiError = error; }
  if (kind === 'failed') { brain.aiStats[key].fail++; brain.aiState = 'failed'; if (error) brain.lastAiError = error; }
}
/** Truthful AI status: working | waiting | failed. Never dummy success. */
export function aiStatusSnapshot(brain, aiThoughts = []) {
  const perAgent = {};
  for (const a of AGENTS) perAgent[a] = { success: 0, fail: 0, waiting: 0, ...(brain?.aiStats?.[a] || {}) };
  for (const [a, s] of Object.entries(brain?.aiStats || {})) if (!perAgent[a]) perAgent[a] = { success: 0, fail: 0, waiting: 0, ...s };
  // Stub/injected brains may not track stats: derive success from real thoughts only.
  if (!brain?.aiStats) for (const th of aiThoughts || []) if (perAgent[th.agent]) perAgent[th.agent].success++;
  const totals = Object.values(perAgent).reduce((acc, s) => ({ success: acc.success + s.success, fail: acc.fail + s.fail, waiting: acc.waiting + s.waiting }), { success: 0, fail: 0, waiting: 0 });
  const enabled = brain?.enabled !== false;
  let status = brain?.aiState || null;
  if (!enabled) status = 'failed';
  else if (!status) status = brain?.available === true || totals.success > 0 ? 'working' : brain?.available === false ? 'failed' : 'waiting';
  const lastError = brain?.lastAiError || brain?.unavailableReason || null;
  return { ai_status: status, status, enabled, required: Boolean(brain?.required), available: status === 'working',
    model: brain?.model || null, host: brain?.host || null, lastError, reason: lastError,
    lastSuccessAt: brain?.lastAiSuccessAt || null, perAgent, totals };
}
export function aiFailedError(agent, reason) {
  const err = new Error(`AI FAILED - task blocked, not solved. Ollama did not give a usable response for ${agent}: ${reason}. No deterministic fallback in --ai ollama mode.`);
  err.code = 'AI_FAILED'; return err;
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
    aiState: config.enabled ? 'waiting' : 'failed', aiStats: {}, lastAiError: null, lastAiSuccessAt: null,

    async ensure(onWaiting) {
      if (!brain.enabled) { brain.available = false; brain.unavailableReason = 'AI disabled (--no-ai / MARIGOLD_AI=off).'; noteAi(brain, null, 'failed', brain.unavailableReason); return false; }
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
          brain.available = true; brain.unavailableReason = null; noteAi(brain, null, 'success');
          return true;
        } catch (err) {
          brain.available = false;
          brain.unavailableReason = `Ollama unreachable at ${brain.host} (${err.message}). Start it with: ollama serve`;
          if (!brain.required || Date.now() >= deadline) { noteAi(brain, null, 'failed', brain.unavailableReason); return false; }
          noteAi(brain, null, 'waiting', brain.unavailableReason);
          const wait = Math.min(config.retryDelayMs * 2 ** Math.min(attempt - 1, 4), 30000, Math.max(0, deadline - Date.now()));
          if (onWaiting) await onWaiting({ type: 'ai_waiting', agent: null, model: brain.model, attempt, reason: brain.unavailableReason });
          await sleep(wait);
        }
      }
    },

    async think({ agent, task, context = {}, previousThoughts = [], onWaiting, validate = null, maxAttempts = 8 } = {}) {
      const base = { agent, model: brain.model };
      if (!brain.enabled) return { ok: false, fallback: true, ...base, reason: 'AI disabled.' };
      const deadline = Date.now() + config.maxWaitMs;
      let attempt = 0;
      let correction = null;
      while (true) {
       attempt++;
       let result = await brain.thinkOnce({ agent, task, context, previousThoughts, correction });
       // Structured validation (e.g. one Triager decision): an unusable
       // shape is retried for THIS command only, with a corrective prompt
       // naming the exact missing/invalid field. Never a silent fallback.
       if (result.ok && validate) {
         const verdict = validate(result);
         if (verdict?.error) result = { ok: false, fallback: true, kind: 'invalid', ...base, reason: verdict.error };
         else if (verdict) result = { ...result, validated: verdict };
       }
       if (result.ok) { noteAi(brain, agent, 'success'); return result; }
       if (!brain.required) { noteAi(brain, agent, 'failed', result.reason); return result; }
       brain.available = false; brain.unavailableReason = result.reason;
       const invalidExhausted = result.kind === 'invalid' && attempt >= maxAttempts;
       if (invalidExhausted || Date.now() >= deadline) { noteAi(brain, agent, 'failed', result.reason); return { ...result, waiting: true, attempts: attempt }; }
       correction = result.kind === 'invalid' ? result.reason : null;
       noteAi(brain, agent, 'waiting', result.reason);
       const wait = result.kind === 'invalid'
         ? Math.min(config.retryDelayMs, 2000)
         : Math.min(config.retryDelayMs * 2 ** Math.min(attempt - 1, 4), 30000, Math.max(0, deadline - Date.now()));
       if (onWaiting) await onWaiting({ type: 'ai_waiting', agent, model: brain.model, attempt, reason: result.reason });
       await sleep(wait);
      }
    },

    async thinkOnce({ agent, task, context = {}, previousThoughts = [], correction = null } = {}) {
      const base = { agent, model: brain.model };
      try {
        const triageCommand = agent === 'triager' ? (context.command || context.triageCommand || null) : null;
        const scriptKeys = context.scriptKeys || [];
        let prompt; let format; let numPredict;
        if (triageCommand) {
          // ONE command per call, short prompt, exact fields, tiny examples:
          // a 3B model reliably fills this; batch classification truncated.
          format = TRIAGE_SCHEMA; numPredict = 160;
          prompt = [
            `You are Triager. Classify ONLY this one missing README command: "${triageCommand}".`,
            `Existing package.json scripts: ${scriptKeys.join(', ') || 'none'}.`,
            'Rules: safe_auto_fix only if it is a clear typo of ONE existing script (targetScript = that script). Unknown command = propose_in_pr, targetScript null. Risky/destructive (deploy, publish, delete, migrate...) = extreme_human_approval, targetScript null.',
            'Examples: {"command":"tests","decision":"safe_auto_fix","targetScript":"test","reason":"typo of test","thought":"tests is the plural of existing test"}',
            '{"command":"demo","decision":"propose_in_pr","targetScript":null,"reason":"unknown, no such script","thought":"demo is not a typo of any script"}',
            '{"command":"deploy","decision":"extreme_human_approval","targetScript":null,"reason":"risky production command","thought":"deploy must never be auto-fixed"}',
            previousThoughts.length ? `Scout thought: ${truncate(previousThoughts[previousThoughts.length - 1]?.thought, 300)}` : '',
            correction ? `CORRECTION: your last reply was unusable: ${correction}. Fix exactly that field and reply again.` : '',
            `Reply with ONLY one JSON object for "${triageCommand}": {"command":"${triageCommand}","decision":"safe_auto_fix|propose_in_pr|extreme_human_approval","targetScript":"existing script or null","reason":"short","thought":"1 sentence"}`
          ].filter(Boolean).join('\n');
        } else {
          const role = AGENT_ROLES[agent] || `You are the ${agent} agent in Marigold's overnight team.`;
          format = THOUGHT_SCHEMA; numPredict = 220;
          prompt = [
            role,
            'Safety rails you cannot override: risky commands need extreme human approval and are never auto-fixed; unknown commands go to a PR proposal; only clear README typos to existing scripts are safe fixes; never invent scripts or commands to run.',
            `Task: ${truncate(task, 1000)}`,
            `Context (deterministic facts): ${truncate(context, 1500)}`,
            `Previous agents' thoughts (build on these, hand a better solution to the next agent): ${truncate(previousThoughts.map((t) => ({ agent: t.agent, thought: t.thought, decision: t.decision })))}`,
            correction ? `CORRECTION: your last reply was unusable: ${correction}. Reply again with valid JSON including a "thought" field.` : '',
            'Reply with ONLY a JSON object: {"thought":"your reasoning, 1-3 sentences","decision":"accepted|reviewed","confidence":0.0,"summary":"optional short summary"}'
          ].filter(Boolean).join('\n\n');
        }
        const res = await fetchWithTimeout(fetchImpl, `${brain.host}/api/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: brain.model,
            stream: false,
            format,
            keep_alive: '30m',
            options: { temperature: 0, num_predict: numPredict },
            messages: [
              { role: 'system', content: 'You are one agent in Marigold, an overnight repo-maintenance team. Reply with JSON only.' },
              { role: 'user', content: prompt }
            ]
          })
        }, config.timeoutMs);
        if (!res.ok) return { ok: false, fallback: true, kind: 'unavailable', ...base, reason: `Ollama HTTP ${res.status}` };
        const data = await res.json().catch(() => null);
        const content = data?.message?.content ?? data?.response ?? '';
        const parsed = parseAiJson(content);
        if (!parsed) {
          return { ok: false, fallback: true, kind: 'invalid', ...base, reason: 'Ollama reply was not valid thought JSON (missing field: thought).' };
        }
        const root = Array.isArray(parsed) ? { tasks: parsed } : parsed;
        const thoughtRaw = pick(root, ['thought', 'reasoning', 'thinking']) || pick(root, ['reason', 'why']);
        const single = normalizeAiTask(root, triageCommand);
        const rawTasks = root.tasks || root.decisions || (Array.isArray(parsed) ? parsed : []);
        const tasks = (Array.isArray(rawTasks) ? rawTasks : [])
          .map((t) => normalizeAiTask(t, triageCommand)).filter((t) => t && t.command);
        if (triageCommand && single?.decision && !tasks.some((t) => t.command === triageCommand)) tasks.push(single);
        const thought = typeof thoughtRaw === 'string' && thoughtRaw.trim() ? thoughtRaw.trim().slice(0, 1000)
          : (tasks.find((t) => t.thought)?.thought || null);
        if (!thought) {
          return { ok: false, fallback: true, kind: 'invalid', ...base, reason: 'Ollama reply was not valid thought JSON (missing field: thought).' };
        }
        return {
          ok: true,
          ...base,
          thought,
          command: single?.command || triageCommand,
          targetScript: single?.targetScript ?? null,
          reason: single?.reason ?? null,
          decision: single?.decision || normalizeAiDecision(pick(root, ['decision', 'action']))
            || (typeof root.decision === 'string' ? root.decision.slice(0, 60) : null),
          confidence: typeof root.confidence === 'number' ? Math.min(1, Math.max(0, root.confidence)) : null,
          summary: typeof root.summary === 'string' ? root.summary.trim().slice(0, 500) : null,
          tasks
        };
      } catch (err) {
        return { ok: false, fallback: true, kind: 'unavailable', ...base, reason: err.name === 'AbortError' ? `Ollama timed out after ${config.timeoutMs}ms.` : `Ollama error: ${err.message}` };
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
export async function collectThought(brain, aiThoughts, { agent, task, context, validate = null, maxAttempts = 8 }, onThought) {
  if (!brain || brain.enabled === false) return null;
  if (brain.available === false && !brain.required) return null;
  const statsBefore = JSON.stringify(brain.aiStats?.[agent] || null);
  let result;
  try {
    result = await brain.think({ agent, task, context, previousThoughts: aiThoughts, validate, maxAttempts,
      onWaiting: async (evt) => { if (onThought) await onThought(evt); } });
  } catch (err) {
    result = { ok: false, fallback: true, agent, model: brain.model, reason: err.message };
  }
  if (result?.ok && validate && !result.validated) {
    const verdict = validate(result);
    if (verdict?.error) result = { ok: false, fallback: true, agent, model: brain.model, reason: verdict.error };
    else if (verdict) result = { ...result, validated: verdict };
  }
  if (!result?.ok) {
    brain.available = false;
    brain.unavailableReason = result?.reason || 'AI thought failed.';
    // brain.think already counted this; only note for stub brains that don't.
    if (JSON.stringify(brain.aiStats?.[agent] || null) === statsBefore) noteAi(brain, agent, 'failed', brain.unavailableReason);
    if (brain.required) {
      if (onThought) await onThought({ type: 'ai_failed', agent, model: brain.model, reason: brain.unavailableReason });
      throw aiFailedError(agent, brain.unavailableReason);
    }
    if (onThought) await onThought({ type: 'ai_unavailable', agent, model: brain.model, reason: brain.unavailableReason });
    return null;
  }
  brain.available = true;
  if (JSON.stringify(brain.aiStats?.[agent] || null) === statsBefore) noteAi(brain, agent, 'success');
  const entry = {
    agent,
    model: result.model || brain.model,
    thought: result.thought,
    decision: result.decision ?? null,
    confidence: result.confidence ?? null,
    summary: result.summary ?? null,
    command: result.command ?? null,
    targetScript: result.targetScript ?? null,
    reason: result.reason ?? null,
    validated: result.validated ?? null,
    tasks: result.tasks || [],
    timestamp: new Date().toISOString()
  };
  aiThoughts.push(entry);
  if (onThought) await onThought({ type: 'ai_thought', ...entry });
  return entry;
}

/**
 * Triager decisions ONE command at a time (tests, then reports, then
 * dashboards): each call is short/structured and validated; only the
 * failing command is re-asked with a correction naming the exact field.
 * Returns one aggregated thought for applyTriagerThought, or null when AI
 * is not required and unavailable (deterministic path, truthfully logged).
 */
export async function collectTriagerThoughts(brain, aiThoughts, { tasks = [], scriptKeys = [] } = {}, onThought) {
  if (!brain || brain.enabled === false || !tasks.length) return null;
  if (brain.available === false && !brain.required) return null;
  const entries = [];
  const decided = [];
  for (const task of tasks) {
    const entry = await collectThought(brain, aiThoughts, {
      agent: 'triager',
      task: `Classify ONLY the missing command '${task.command}'.`,
      context: { command: task.command, scriptKeys, risky: isRiskyCommand(task.command) },
      validate: (result) => extractTriagerDecision(result, task.command, scriptKeys),
      maxAttempts: 8
    }, onThought);
    if (!entry) break; // not required + unavailable: deterministic fallback
    const verdict = entry.validated || extractTriagerDecision(entry, task.command, scriptKeys);
    const decisionEntry = { command: task.command, decision: verdict.decision, targetScript: verdict.targetScript ?? null, reason: verdict.reason ?? null, thought: verdict.thought || entry.thought };
    entry.tasks = [decisionEntry];
    entry.decision = verdict.decision;
    entry.command = task.command;
    entry.targetScript = decisionEntry.targetScript;
    entries.push(entry);
    decided.push(decisionEntry);
  }
  if (!entries.length) return null;
  return {
    agent: 'triager',
    model: brain.model,
    thought: entries.map((e) => `${e.command}: ${e.thought}`).join(' '),
    decision: decided[0]?.decision ?? null,
    tasks: decided,
    timestamp: new Date().toISOString()
  };
}

/** AI-decided triage: in required (--ai ollama) mode each task decision
 * must come from the real Ollama Triager response. Code only safety-blocks:
 * risky -> extreme; AI-chosen safe fix executes only if deterministically
 * eligible (clear typo to one existing script), else downgraded to PR. */
export function applyTriagerThought(tasks, thought, options = {}) {
  const required = options.required === true;
  const overrides = {};
  if (!thought) {
    if (required && tasks.length) { noteAi(options.brain, 'triager', 'failed', 'no AI thought was returned'); throw aiFailedError('triager', 'no AI thought was returned'); }
    return overrides;
  }
  const scriptKeys = options.scriptKeys || [];
  const perTask = new Map((thought.tasks || []).map((t) => { const n = normalizeAiTask(t); return [n?.command, n]; }));
  for (const task of tasks) {
    const entry = perTask.get(task.command) ?? (tasks.length === 1 ? normalizeAiTask(thought, task.command) : null);
    const aiDecision = entry?.decision ?? null;
    if (!aiDecision) {
      if (required) { noteAi(options.brain, 'triager', 'failed', `Ollama response gave no decision for '${task.command}'`); throw aiFailedError('triager', `Ollama response gave no decision for '${task.command}'`); }
      continue;
    }
    const eligible = task.decision; // deterministic safety eligibility only, not the decision
    let final = aiDecision;
    let safetyBlocked = false;
    if (isRiskyCommand(task.command)) { final = 'extreme_human_approval'; safetyBlocked = aiDecision !== final; }
    else if (aiDecision === 'safe_auto_fix' && eligible !== 'safe_auto_fix') { final = 'propose_in_pr'; safetyBlocked = true; }
    else if (aiDecision === 'safe_auto_fix' && scriptKeys.length && entry.targetScript && !scriptKeys.includes(entry.targetScript)) { final = 'propose_in_pr'; safetyBlocked = true; }
    task.aiDecision = aiDecision;
    task.aiTargetScript = entry.targetScript ?? null;
    task.decisionSource = 'ollama';
    task.safetyBlocked = safetyBlocked;
    if (final !== task.decision) overrides[task.command] = final;
    task.decision = final;
    task.requiresHumanApproval = final === 'extreme_human_approval';
    task.reason = `Ollama Triager chose ${aiDecision} for '${task.command}'${safetyBlocked ? `; safety block changed execution to ${final}` : ''}. ${task.reason}`;
    if (final === 'propose_in_pr') {
      task.proposedAction = `Propose in PR: maintainer reviews 'npm run ${task.command}' before merging. No executable script is invented.`;
      task.suggestion = `Maintainer: add a real "${task.command}" script, or update the README line before merging.`;
    } else if (final === 'extreme_human_approval') {
      task.proposedAction = 'Extreme human approval required. Never invent, auto-fix, or run this command.';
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
  const s = aiStatus || { ai_status: aiThoughts?.length ? 'working' : 'failed', model: null, lastError: null, perAgent: {}, totals: null };
  const status = s.ai_status || s.status || 'failed';
  const lines = [`## AI status (Ollama)`, `- ai_status: **${status}**`, `- Model: ${s.model || 'unknown'}`];
  if (s.lastError) lines.push(`- Last AI error: ${s.lastError}`);
  if (status === 'failed') lines.push(`- **AI FAILED - task blocked, not solved by AI.** No fake thought or canned success is claimed.`);
  if (status === 'waiting') lines.push(`- AI waiting for Ollama to respond; task is not solved until it does.`);
  const per = Object.entries(s.perAgent || {}).map(([a, c]) => `${a} success ${c.success} / fail ${c.fail} / waiting ${c.waiting}`).join('; ');
  if (per) lines.push(`- Per-agent AI thoughts: ${per}`);
  lines.push('', '## AI agent thoughts (exact Ollama response summaries)');
  if (!aiThoughts?.length) lines.push('- none. No AI response was received, so no AI thought is claimed.');
  else aiThoughts.forEach((th, i) => lines.push(`${i + 1}. **${th.agent}** (${th.model}${th.decision ? `, decision: ${th.decision}` : ''}${typeof th.confidence === 'number' ? `, confidence: ${th.confidence}` : ''}): ${th.summary || th.thought}`));
  return lines.join('\n') + '\n';
}

export function validSpokenSummary(text) {
  if (typeof text !== 'string') return null;
  const clean = text.trim().replace(/\s+/g, ' ');
  if (!clean || clean.split(' ').length > 60) return null;
  return clean;
}
