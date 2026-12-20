import React, { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense, memo } from 'react'
import { AgentRelay } from './components/AgentRelay'
import { SignalOrb } from './components/SignalOrb'
import AnimatedList from './components/AnimatedList'
import { StatusMark } from './components/StatusMark'
import { ThoughtLine } from './components/ThoughtLine'
import { SpotlightCard } from './components/SpotlightCard'
import TiltedCard, { TiltedCardLayer } from './components/TiltedCard'
import AnimatedThemeToggler from './components/AnimatedThemeToggler'
import RubberSegment from './components/RubberSegment'
import ActivityRibbon from './components/ActivityRibbon'
const LiquidChrome = lazy(() => import('./components/LiquidChrome'))
const AnimatedContent = lazy(() => import('./components/AnimatedContent'))
import { DEFAULT_REPOSITORY, deriveAgentStates, decisionLabelsFromEvents, latestRunSummary, filterLogs, deriveRepoStatus, deriveFlowState, deriveInsights } from './runState.js'

const AGENTS = [
  { id: 'scout', name: 'Scout', color: '#7cc7ff', initials: 'SC', about: 'Sniffs README commands. Missing one? I flag it, fast.' },
  { id: 'triager', name: 'Triager', color: '#c4a7ff', initials: 'TR', about: 'Typo? Fix it. Unknown? PR it. Risky? Stop!' },
  { id: 'fixer', name: 'Fixer', color: '#7fe0a8', initials: 'FX', about: 'Tiny README typos only. No invented scripts, ever.' },
  { id: 'verifier', name: 'Verifier', color: '#ffd97a', initials: 'VF', about: 'Rechecks everything. Clean, PR-ready, or extreme only.' },
  { id: 'reporter', name: 'Reporter', color: '#ffb3ab', initials: 'RP', about: 'Writes the story: report, logs, spoken summary.' }
]
const CONNECTORS = [
  { key: 'scout-triager' }, { key: 'triager-fixer' },
  { key: 'fixer-verifier' }, { key: 'verifier-reporter' }
]
const STATUS_LABELS = { idle: 'Idle', running: 'Running', passed: 'Passed', blocked: 'Blocked', fix_pending: 'Fix pending', pr_ready: 'PR ready', failed: 'Failed', interrupted: 'Interrupted' }
// Old runs (pre PR policy) labelled unknown commands "blocked / human must decide".
// Under current policy those are PR-ready; only extreme risky commands block.
function normalizeLegacyResult(result) {
  if (!result || result.status !== 'blocked') return result
  const extreme = result.summary?.extremeHumanApproval ?? result.counts?.blocked ?? 0
  if (extreme > 0) return result
  const missing = result.summary?.missingCommands || []
  const what = missing.length ? ` Missing command${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}.` : ''
  return { ...result, status: 'pr_ready', legacyRun: true,
    spokenSummary: `Marigold finished: PR ready.${what} No approval needed. The maintainer reviews the pull request before merging. Run again for a fresh result.` }
}


function MarigoldMark() {
  const petals = [0, 45, 90, 135, 180, 225, 270, 315]
  return (
    <svg className="marigold-mark" viewBox="0 0 48 48" width="34" height="34" aria-hidden="true">
      {petals.map((a) => (
        <ellipse key={a} cx="24" cy="13" rx="6.5" ry="10" fill="#ffb703" opacity="0.85" transform={`rotate(${a} 24 24)`} />
      ))}
      {petals.map((a) => (
        <ellipse key={`i${a}`} cx="24" cy="17" rx="4.5" ry="7" fill="#fb8500" opacity="0.9" transform={`rotate(${a + 22.5} 24 24)`} />
      ))}
      <circle cx="24" cy="24" r="5.5" fill="#ffe08a" stroke="#fb8500" strokeWidth="1.5" />
    </svg>
  )
}

const Panel = memo(function Panel({ title, children, full = false, action = null, spotlight = '#58a6ff', theme = 'dark', detailsHref = null }) {
  const inner = (
    <SpotlightCard theme={theme} spotlightColor={spotlight} intensity={0.06} className="panel-spotlight">
      <div className="panel-header"><h2>{title}</h2><span className="panel-actions">{action}{detailsHref && <a className="view-details" href={detailsHref}>View details</a>}</span></div>
      <div className="panel-content">{children}</div>
    </SpotlightCard>
  )
  return (
    <Suspense fallback={<section className={`panel${full ? ' panel-full' : ''}`}>{inner}</section>}>
      <AnimatedContent className={`panel${full ? ' panel-full' : ''}`} distance={60} duration={0.8} ease="power3.out" blur={6} threshold={0.1} trigger="mount" once>
        {inner}
      </AnimatedContent>
    </Suspense>
  )
})


function MapHeartbeat({ flow }) {
  return (
    <div className="map-heartbeat" aria-label="Heartbeat pulse into Marigold router">
      <span className="map-heartbeat-node">
        <span className="map-heartbeat-ring" aria-hidden="true" />
        <strong>Heartbeat</strong>
        <span>{flow.lastHeartbeat ? new Date(flow.lastHeartbeat).toLocaleTimeString() : 'waiting'}</span>
      </span>
      <span className="map-heartbeat-wire" aria-hidden="true">
        {flow.lastHeartbeat && <span key={flow.lastHeartbeat} className="map-heartbeat-pulse" />}
      </span>
      <span className="map-router-node"><strong>Marigold Router</strong><span>dispatches agents</span></span>
    </div>
  )
}

function InsightsChart({ insights }) {
  const pts = insights.points
  const W = 640; const H = 180; const PAD = 28
  const maxY = Math.max(1, ...pts.map((p) => Math.max(p.solved, p.heartbeats, p.queue)))
  const minT = pts.length ? pts[0].t : 0
  const maxT = pts.length ? Math.max(pts[pts.length - 1].t, minT + 1) : 1
  const xy = (p, key) => [PAD + ((p.t - minT) / (maxT - minT)) * (W - PAD * 2), H - PAD - (p[key] / maxY) * (H - PAD * 2)]
  const line = (key) => pts.map((p) => xy(p, key).join(',')).join(' ')
  const fmtUptime = (ms) => ms == null ? '—' : ms < 60000 ? `${Math.round(ms / 1000)}s` : ms < 3600000 ? `${Math.round(ms / 60000)}m` : `${(ms / 3600000).toFixed(1)}h`
  return (
    <div className="insights">
      {insights.severityPoints?.length ? (
        <div className="insights-ribbons">
          <ActivityRibbon data={insights.severityPoints.map((p) => ({ label: `${p.x}`, value: p.y }))} label="Severity" unit="" color="#e879f9" width="100%" height={150} />
          <div className="severity-bars" aria-label="Severity bars">
            <div className="segmented-bar" aria-hidden="true">{[['#4ade80', insights.severityCounts.simple], ['#fbbf24', insights.severityCounts.complex], ['#fb7185', insights.severityCounts.extreme]].map(([c, n], i) => <i key={i} style={{ background: c, flexGrow: Math.max(n, 0.15) }} />)}</div>
            {[['Simple', insights.severityCounts.simple, '#4ade80'], ['Complex', insights.severityCounts.complex, '#fbbf24'], ['Extreme', insights.severityCounts.extreme, '#fb7185']].map(([label, n, color]) => (
              <div key={label} className="severity-bar"><span>{label}</span><div className="severity-track"><i style={{ width: `${Math.min(100, n * 20)}%`, background: color }} /></div><strong>{n}</strong></div>
            ))}
            <p className="empty-state">X: Number of tasks · Y: Severity</p>
          </div>
        </div>
      ) : <p className="empty-state">X: Number of tasks · Y: Severity. Graph appears from real task events once Continuous Mode runs.</p>}
      <div className="insight-stats">
        <div><span>Last sync</span><strong>{insights.lastSync ? new Date(insights.lastSync).toLocaleTimeString() : '—'}</strong></div>
        <div><span>Commits pulled</span><strong>{insights.commitsPulled}</strong></div>
        <div><span>Tasks solved</span><strong>{insights.tasksSolved}</strong></div>
        <div><span>AI status</span><strong>{insights.aiStatus ? `${insights.aiStatus.ai_status} · ${insights.aiStatus.model || ''}` : 'waiting'}</strong></div>
        <div><span>AI thoughts</span><strong>{insights.aiThoughts}{insights.aiStatus?.totals ? ` (ok ${insights.aiStatus.totals.success} / fail ${insights.aiStatus.totals.fail})` : ''}</strong></div>
        {insights.aiStatus?.lastError && <div><span>Last AI error</span><strong>{insights.aiStatus.lastError}</strong></div>}
        <div><span>PR status</span><strong>{insights.prStatus}</strong></div>
        <div><span>SonarQube issues</span><strong>{insights.sonarIssues ?? '—'}</strong></div>
        <div><span>Broken links</span><strong>{insights.brokenLinks ?? '—'}</strong></div>
        <div><span>Uptime</span><strong>{fmtUptime(insights.uptimeMs)}</strong></div>
      </div>
    </div>
  )
}


const AGENT_DOT = { scout: '#7cc7ff', triager: '#c4a7ff', fixer: '#7fe0a8', verifier: '#ffd97a', reporter: '#ffb3ab', router: '#ffd23f', human: '#fb7185' }
function humanLine(e) {
  const cmd = e.command ? ` ${e.command}` : ''
  switch (e.event) {
    case 'heartbeat': return { who: 'router', text: /Paused/.test(e.summary || '') ? 'Router: paused, heartbeat alive' : 'Router: no new commits, repo clean' }
    case 'remote_update': return { who: 'router', text: 'Router: new commit detected, dispatching agents' }
    case 'sync_blocked': return { who: 'router', text: 'Router: sync blocked, your changes are safe' }
    case 'file_changed': return { who: 'router', text: 'Router: file changed, solving now' }
    case 'ai_available': return { who: 'router', text: 'Router: Ollama AI brain ready' }
    case 'ai_unavailable': return { who: 'router', text: 'Router: AI FAILED, safety pipeline continues (not AI-solved)' }
    case 'ai_failed': return { who: 'router', text: 'Router: AI FAILED - task blocked, not solved' }
    case 'ai_waiting': return { who: 'router', text: 'Router: AI waiting for Ollama' }
    case 'ai_thought': return { who: e.agent || 'router', text: `${cap(e.agent)} is thinking with AI and handing over` }
    case 'agent_started': return { who: e.agent, text: e.agent === 'scout' ? 'Scout is scanning README' : `${cap(e.agent)} started` }
    case 'agent_completed': return { who: e.agent, text: `${cap(e.agent)} finished: ${short(e.summary)}` }
    case 'queue_created': return { who: 'router', text: e.queue?.length ? `Router queued: ${e.queue.join(' → ')}` : 'Router: queue empty, watching' }
    case 'task_started': return { who: 'fixer', text: `Fixer is solving${cmd}` }
    case 'task_completed': return { who: 'fixer', text: `Fixer solved${cmd}` }
    case 'task_proposed': return { who: 'reporter', text: `Reporter proposed${cmd} in a PR` }
    case 'task_blocked': return { who: 'triager', text: `Triager stopped risky${cmd}, needs you` }
    case 'pull_request': return { who: 'reporter', text: e.status === 'pr_updated' ? 'Reporter updated the PR' : e.status === 'pr_created' ? 'Reporter created the PR' : 'Reporter prepared the PR branch' }
    case 'sonar_skipped': return { who: 'scout', text: 'Scout: SonarQube skipped, no token set' }
    case 'sonar_issues': return { who: 'scout', text: `Scout: ${short(e.summary)}` }
    case 'link_check': return { who: 'scout', text: `Scout: ${short(e.summary)}` }
    case 'paused': return { who: 'router', text: 'Router: paused from dashboard' }
    case 'resumed': return { who: 'router', text: 'Router: resumed' }
    case 'run_started': return { who: 'router', text: 'Marigold started the night shift' }
    case 'run_completed': return { who: 'reporter', text: 'Reporter: run finished, morning report ready' }
    case 'run_stopped': return { who: 'router', text: 'Marigold stopped, checkpoint saved' }
    case 'watch_started': return { who: 'router', text: 'Router: watching for new commits' }
    default: return { who: e.agent || 'router', text: short(e.summary) || String(e.event || '').replace(/_/g, ' ') }
  }
}
function cap(v) { return v ? v.charAt(0).toUpperCase() + v.slice(1) : 'Router' }
function short(v) { const t = String(v || ''); return t.length > 90 ? `${t.slice(0, 90)}…` : t }

function LiveActivity({ events, theme }) {
  const items = events.slice(-6).reverse().map((e, i) => {
    const line = humanLine(e)
    const desc = line.text.includes(': ') ? line.text.split(': ').slice(1).join(': ') : line.text
    return { id: `${e.timestamp}-${i}`, title: cap(line.who), description: desc.length > 52 ? `${desc.slice(0, 52)}…` : desc, meta: new Date(e.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }
  })
  if (!items.length) return <p className="live-text">Quiet for now. Start Continuous Mode and Marigold will narrate here, simply.</p>
  return (
    <div>
      <AnimatedList items={items} animation="pop" theme={theme} accentColor={theme === 'dark' ? '#c084fc' : '#d97706'} radius={12} gap={6} width="100%" maxHeight={300} />
      <a className="live-more" href="#/logs">View details ↗</a>
    </div>
  )
}

export default function App() {
  const [repositoryPath, setRepositoryPath] = useState(DEFAULT_REPOSITORY)
  const [logTab, setLogTab] = useState('logs')
  const [expanded, setExpanded] = useState(null)
  const [route, setRoute] = useState(() => (window.location.hash.replace('#/', '') || 'overview'))
  useEffect(() => {
    const onHash = () => setRoute(window.location.hash.replace('#/', '') || 'overview')
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const [isRunning, setIsRunning] = useState(false)
  const [pipelineResult, setPipelineResult] = useState(null)
  const [liveEvents, setLiveEvents] = useState([])
  const [runHistory, setRunHistory] = useState([])
  const [continuousState, setContinuousState] = useState(null)
  const [filter, setFilter] = useState('all')
  const [decisionPanel, setDecisionPanel] = useState(null)
  const [audioPlaying, setAudioPlaying] = useState(false)
  const [lastRefresh, setLastRefresh] = useState(null)
  const [selectedAgent, setSelectedAgent] = useState(null)
  const [control, setControl] = useState(null)
  const [hours, setHours] = useState(6)
  const [prToggle, setPrToggle] = useState(true)
  const [controlMsg, setControlMsg] = useState('')
  const [logoBurst, setLogoBurst] = useState(0)
  const [iconBurst, setIconBurst] = useState(null)
  const [theme, setTheme] = useState(() => {
    try {
      const storedTheme = localStorage.getItem('boring-worker-theme')
      if (storedTheme === 'dark' || storedTheme === 'light') return storedTheme
      return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
    } catch { return 'dark' }
  })
  useEffect(() => {
    const safeTheme = theme === 'light' ? 'light' : 'dark'
    document.documentElement.dataset.theme = safeTheme
    try { localStorage.setItem('boring-worker-theme', safeTheme) } catch { /* private mode */ }
  }, [theme])
  const runningRef = useRef(false)

  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/logs')
      if (!res.ok) return
      const data = await res.json()
      const runs = (data.runs || []).filter((r) => r.repositoryPath && !/temp|pipeline-test/i.test(r.repositoryPath))
      setRunHistory(runs)
      setContinuousState(data.continuousState || null)
      fetch('/api/control/status').then((r) => r.ok ? r.json() : null).then((c) => c && setControl(c)).catch(() => {})
      setLastRefresh(new Date())
      if (!runningRef.current) {
        if (data.latestResult) { const normalized = normalizeLegacyResult(data.latestResult); setPipelineResult((prev) => (prev?.runId === normalized.runId && prev?.status === normalized.status ? prev : normalized)) }
        const events = data.events || []
        const latestId = data.continuousState?.runId || data.latestResult?.runId || runs[0]?.runId
        const latestEvents = latestId ? events.filter((e) => e.runId === latestId) : events.slice(-30)
        if (latestEvents.length) setLiveEvents(latestEvents)
        if (data.latestResult?.status === 'blocked' && data.latestResult.summary?.extremeHumanApproval > 0) {
          const cmd = data.latestResult.results?.triager?.tasks?.find((t) => t.decision === 'extreme_human_approval')?.command || data.latestResult.summary.missingCommands?.[0]
          setDecisionPanel((prev) => (prev?.runId === data.latestResult.runId ? prev : { command: cmd, runId: data.latestResult.runId }))
        } else if (data.latestResult) setDecisionPanel(null)
      }
    } catch { /* next refresh retries */ }
  }, [])

  useEffect(() => {
    refresh()
    const id = setInterval(() => { if (document.visibilityState === 'visible') refresh() }, 3000)
    const onVisible = () => { if (document.visibilityState === 'visible') refresh() }
    document.addEventListener('visibilitychange', onVisible)
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVisible) }
  }, [refresh])

  const runPipeline = async () => {
    if (isRunning) return
    setIsRunning(true); runningRef.current = true
    setPipelineResult(null); setLiveEvents([]); setDecisionPanel(null)
    try {
      const res = await fetch('/api/run-stream?repositoryPath=' + encodeURIComponent(repositoryPath))
      if (!res.ok) throw new Error((await res.json()).error || 'Pipeline failed')
      const reader = res.body.getReader(); const decoder = new TextDecoder(); let buffer = ''
      const handle = (type, data) => {
        if (type === 'pipeline') setLiveEvents((prev) => [...prev, data])
        else if (type === 'result') { data = normalizeLegacyResult(data); setPipelineResult(data); if (data.status === 'blocked' && data.summary?.extremeHumanApproval > 0) setDecisionPanel({ command: data.results?.triager?.tasks?.find((t) => t.decision === 'extreme_human_approval')?.command || data.summary?.missingCommands?.[0], runId: data.runId }) }
        else if (type === 'error') setPipelineResult({ status: 'failed', error: data.error, summary: {}, markdown: '', spokenSummary: '' })
      }
      while (true) {
        const { done, value } = await reader.read(); if (done) break
        buffer += decoder.decode(value, { stream: true })
        const blocks = buffer.split('\n\n'); buffer = blocks.pop() || ''
        for (const block of blocks) {
          const lines = block.split('\n')
          const type = lines.find((l) => l.startsWith('event: '))?.slice(7).trim()
          const dataLine = lines.find((l) => l.startsWith('data: '))
          if (type && dataLine) handle(type, JSON.parse(dataLine.slice(6)))
        }
      }
    } catch (err) {
      setPipelineResult({ status: 'failed', error: err.message, summary: {}, markdown: '', spokenSummary: '' })
    } finally { setIsRunning(false); runningRef.current = false; refresh() }
  }

  const sendControl = async (action) => {
    if (action === 'scan_now' && !control?.running) { runPipeline(); return }
    try {
      const res = await fetch('/api/control', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, hours: Number(hours), createPr: prToggle, repositoryPath })
      })
      const data = await res.json().catch(() => ({}))
      setControlMsg(data.message || data.error || `${action} sent.`)
    } catch (err) { setControlMsg(`Control failed: ${err.message}`) }
    setTimeout(refresh, 700)
  }

  const playAudio = () => {
    if (!pipelineResult?.spokenSummary || !('speechSynthesis' in window)) return
    window.speechSynthesis.cancel()
    const utterance = new SpeechSynthesisUtterance(pipelineResult.spokenSummary)
    utterance.rate = 0.92
    utterance.onstart = () => setAudioPlaying(true)
    utterance.onend = () => setAudioPlaying(false)
    utterance.onerror = () => setAudioPlaying(false)
    window.speechSynthesis.speak(utterance)
  }
  const stopAudio = () => { window.speechSynthesis?.cancel(); setAudioPlaying(false) }
  const handleDecision = async (decision) => {
    if (!decisionPanel) return
    const res = await fetch('/api/decision', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runId: decisionPanel.runId, command: decisionPanel.command, decision }) })
    if (res.ok) { setDecisionPanel(null); refresh() }
  }

  const agentStates = useMemo(() => deriveAgentStates(liveEvents, pipelineResult), [liveEvents, pipelineResult])
  const decisionLabels = useMemo(() => decisionLabelsFromEvents(liveEvents), [liveEvents])
  const latest = useMemo(() => latestRunSummary(liveEvents, runHistory, pipelineResult, continuousState), [liveEvents, runHistory, pipelineResult, continuousState])
  const rawStatus = isRunning ? 'running' : latest.status
  const status = rawStatus === 'blocked' && !decisionPanel ? 'pr_ready' : rawStatus
  const statusLabel = status === 'blocked' ? 'Extreme approval needed' : (STATUS_LABELS[status] || status)
  const activeAgent = AGENTS.find((a) => agentStates[a.id].status === 'running')?.id || (status === 'idle' ? 'scout' : 'reporter')
  const signalOrbState = audioPlaying ? 'speaking' : isRunning || continuousState?.status === 'running' ? 'thinking' : 'idle'
  const filteredEvents = useMemo(() => filterLogs(liveEvents, filter), [liveEvents, filter])
  const thoughtSteps = useMemo(() => liveEvents.length ? liveEvents.slice(-8).map((e) => `${e.agent || 'router'}: ${e.summary || e.event}`) : (pipelineResult?.timeline || []).map((t) => `${t.agent}: ${t.summary}`), [liveEvents, pipelineResult])
  const logItems = useMemo(() => filteredEvents.slice(-50).reverse().map((event, i) => ({ id: `${event.runId}-${event.timestamp}-${i}`, event })), [filteredEvents])
  const historyItems = useMemo(() => runHistory.slice(0, 50).map((run) => ({ id: run.runId + run.startedAt, run })), [runHistory])
  const repoStatus = useMemo(() => deriveRepoStatus(liveEvents, continuousState, pipelineResult), [liveEvents, continuousState, pipelineResult])
  const flow = useMemo(() => deriveFlowState(liveEvents, continuousState), [liveEvents, continuousState])
  const insights = useMemo(() => deriveInsights(liveEvents, continuousState, pipelineResult), [liveEvents, continuousState, pipelineResult])

  return (
    <div className="app">
      <div className="liquid-chrome-bg" aria-hidden="true">
        <Suspense fallback={null}>
          <LiquidChrome color={theme === 'light' ? '#fff6cf' : '#c084fc'} speed={0.14} amplitude={0.24} detail={5} thickness={0.55} interactive rippleStrength={0.7} rippleSize={0.55} exposure={theme === 'light' ? 1.15 : 1.45} lightMode={theme === 'light'} maxDevicePixelRatio={1} />
        </Suspense>
        <div className="liquid-chrome-overlay" />
      </div>
      <div className="app-content">
        <aside className="sidebar">
        <header className="header">
          <div className="header-left">
            <p className="eyebrow">WeMakeDevs Night Shift</p>
            <h1 className="brand"><button type="button" className={`logo-btn ${logoBurst ? 'burst' : ''}`} key={logoBurst} onClick={() => setLogoBurst((n) => n + 1)} aria-label="Marigold logo"><MarigoldMark /></button><span className="wordmark">Marigold</span></h1>
            <span className="subtitle">Marigold fixes your repo at night. Wake up to a PR.</span>
          </div>
          <div className="controls">
            <label className="repo-label" htmlFor="repo-path">Repository</label>
            <input id="repo-path" className="repo-input" value={repositoryPath === '.' ? '' : repositoryPath} onChange={(e) => setRepositoryPath(e.target.value || '.')} disabled={isRunning} placeholder="Boring-Worker (current repo)" title="Current repository root. Type a relative path inside the project to target another folder." aria-label="Repository: current repo root, or a relative path inside the project" />
            <AnimatedThemeToggler theme={theme} onToggle={setTheme} />
            <span className="orb-wrap" tabIndex={0} role="img" aria-label="Marigold: AI agents watch your repo overnight, solve docs/code issues, and open a PR by morning.">
              <SignalOrb state={signalOrbState} size={36} color={signalOrbState === 'speaking' ? '#f85149' : signalOrbState === 'thinking' ? '#58a6ff' : '#8b949e'} ariaLabel={`Status: ${signalOrbState}`} />
              <span className="orb-tooltip">Marigold: AI agents watch your repo overnight, solve docs/code issues, and open a PR by morning.</span>
            </span>
          </div>
        </header>
        <nav className="page-nav" aria-label="Dashboard pages">
          <RubberSegment
            items={[{ value: 'overview', label: 'Overview' }, { value: 'agents', label: 'Agents' }, { value: 'logs', label: 'Logs' }, { value: 'history', label: 'History' }, { value: 'report', label: 'Report' }, { value: 'decisions', label: 'PR' }]}
            value={['overview', 'agents', 'logs', 'history', 'report', 'decisions'].includes(route) ? route : 'overview'}
            onChange={(next) => { window.location.hash = `#/${next}` }}
            size="md" equalSlots draggable stretch={100} squash={3}
            trackColor={theme === 'light' ? 'rgba(255,248,205,.55)' : 'rgba(76,29,149,.55)'} thumbColor={theme === 'light' ? '#fffdf0' : '#e9d5ff'} textColor={theme === 'light' ? '#5c501e' : '#e9d5ff'} activeTextColor={theme === 'light' ? '#3d3410' : '#2a1454'}
            aria-label="Dashboard pages" />
        </nav>
        </aside>
        <div className="content-col">
        <div className="run-controls" aria-label="Continuous Mode controls">
          <label>Hours
            <select value={hours} onChange={(e) => setHours(e.target.value)} disabled={control?.running} aria-label="Continuous run hours">
              {[1, 3, 6, 12].map((h) => <option key={h} value={h}>{h}h</option>)}
            </select>
          </label>
          <label className="pr-toggle"><input type="checkbox" checked={prToggle} onChange={(e) => setPrToggle(e.target.checked)} disabled={control?.running} /> PR mode</label>
          <button className="btn btn-primary" onClick={() => sendControl('start')} disabled={Boolean(control?.running)}>Start Continuous</button>
          <button className="btn btn-secondary" onClick={() => sendControl('pause')} disabled={!control?.running || control?.paused}>Pause</button>
          <button className="btn btn-secondary" onClick={() => sendControl('resume')} disabled={!control?.running || !control?.paused}>Resume</button>
          <button className="btn btn-secondary" onClick={() => sendControl('stop')} disabled={!control?.running}>Stop</button>
          <button className="btn btn-secondary" onClick={() => sendControl('sync_now')} disabled={!control?.running}>Sync Now</button>
          <button className="btn btn-secondary" onClick={() => sendControl('scan_now')} disabled={isRunning}>{isRunning ? 'Scanning...' : 'Scan Now'}</button>
          <button className="btn btn-secondary" onClick={() => sendControl('create_pr')} disabled={!control?.running}>Create PR Now</button>
          <span className="control-state">{controlMsg || (control?.running ? `${control.paused ? 'Paused' : 'Running'}${control.pid ? ` · pid ${control.pid}` : ''}${control.currentTask ? ` · solving ${control.currentTask}` : ''}` : 'Continuous Mode not running')}</span>
        </div>

        <div key={route} className="page-transition">
        {route === 'overview' ? (<>
        <section className="metric-row" aria-label="Key metrics">
          <div className="metric-card"><span>Tasks solved</span><strong>{insights.tasksSolved}</strong><em className="delta good">simple {insights.severityCounts.simple}</em></div>
          <div className="metric-card"><span>PR</span><strong>{insights.prStatus}</strong><em className="delta">complex {insights.severityCounts.complex}</em></div>
          <div className="metric-card"><span>Heartbeats</span><strong>{insights.heartbeats}</strong><em className="delta good">live</em></div>
          <div className="metric-card"><span>AI status</span><strong>{insights.aiStatus?.ai_status || 'waiting'}</strong><em className={`delta ${insights.aiStatus?.ai_status === 'failed' ? 'bad' : 'good'}`}>ok {insights.aiStatus?.totals?.success ?? 0} / fail {insights.aiStatus?.totals?.fail ?? 0}</em></div>
          <div className="metric-card"><span>Repo</span><strong>{repoStatus.label}</strong><em className="delta">extreme {insights.severityCounts.extreme}</em></div>
        </section>
        <section className={`repo-status ${repoStatus.kind}`} aria-label="Repository status">
          <div>
            <span className="repo-status-label">Repository status</span>
            <strong>{repoStatus.label}</strong>
            <p>{repoStatus.detail}</p>
          </div>
          <SignalOrb state={repoStatus.kind === 'solving' ? 'thinking' : 'idle'} size={52} color={repoStatus.kind === 'extreme' ? '#fb7185' : repoStatus.kind === 'solving' ? '#e879f9' : '#4ade80'} ariaLabel={repoStatus.label} />
        </section>

        <main className="main-content">
          <Panel theme={theme} title="Insights" full spotlight="#7fe0a8">
            <InsightsChart insights={insights} />
          </Panel>

          <Panel theme={theme} title="Live Communication Map" full spotlight="#d8c2ff" detailsHref="#/agents">
            <div className="communication-map">
              <MapHeartbeat flow={flow} />
              <AgentRelay agents={AGENTS.map((a) => ({ id: a.id, name: a.name, color: a.color, task: `${agentStates[a.id].label} — ${a.about}` }))} value={activeAgent} label="Marigold" width={1040} spacing={14} duration={720} showTasks colored onChange={setSelectedAgent} />
              <p className="relay-detail">{(() => { const a = AGENTS.find((x) => x.id === (selectedAgent || activeAgent)); return `${a.name}: ${a.about} Current: ${agentStates[a.id].action}` })()}</p>
              {Object.entries(decisionLabels).filter(([, v]) => v).length > 0 && (
                <div className="decision-chips" aria-label="Agent handoff decisions">
                  {Object.entries(decisionLabels).filter(([, v]) => v).map(([key, value]) => (
                    <span key={key} className={`decision-chip ${value}`}>{key.replace('-', ' → ')}: {value}</span>
                  ))}
                </div>
              )}
            </div>
          </Panel>

          <Panel theme={theme} title="Agent Status" full detailsHref="#/agents">
            <Suspense fallback={null}><AnimatedContent className="agent-cards" distance={60} duration={0.8} ease="power3.out" blur={6} stagger={0.08} threshold={0.1} trigger="mount" once>
              {AGENTS.map((agent, idx) => {
                const state = agentStates[agent.id]
                return (
                  <TiltedCard key={agent.id} captionText={agent.name}
                    containerWidth="100%" containerHeight="158px" imageWidth="100%" imageHeight="158px"
                    rotateAmplitude={10} scaleOnHover={1.02} glare={0.55} shadow={0.65}
                    showTooltip flipOnClick gyroscope={false} trackWindow={false} floating={false}
                    intro={false} radius={18} perspective={900} smoothness={0.65} parallax={0.7}
                    altText={`${agent.name} agent status.`}
                    backContent={(
                      <div className="tilt-face tilt-back">
                        <div className="agent-card-header"><strong>{agent.name}</strong></div>
                        <p>{agent.about}</p>
                        <p className="tilt-task">{state.label}</p>
                      </div>
                    )}>
                    <TiltedCardLayer depth={24}>
                      <div className="tilt-face">
                        <div className="agent-card-header">
                          <span className="agent-name"><button type="button" className={`agent-icon ${iconBurst === agent.id ? 'bounce' : ''}`} style={{ background: agent.color }} onClick={(e) => { e.stopPropagation(); setIconBurst(agent.id); setTimeout(() => setIconBurst(null), 650) }} aria-label={`${agent.name} icon`}>{agent.initials}</button>{agent.name}</span>
                          <StatusMark status={state.status} label={state.label} size={20} />
                        </div>
                        <p className="tilt-status">{state.label}</p>
                        <p className="tilt-action">{state.action}</p>
                      </div>
                    </TiltedCardLayer>
                  </TiltedCard>
                )
              })}
            </AnimatedContent></Suspense>
          </Panel>

          <Panel theme={theme} title="Live Activity">
            <LiveActivity events={liveEvents} theme={theme} />
          </Panel>

          <Panel theme={theme} title="Report & Audio" spotlight="#ffb3ab" detailsHref="#/report">
            {pipelineResult ? (
              <div className="report-compact">
                {pipelineResult.legacyRun && <p className="legacy-note">Legacy run from before PR policy — shown as PR ready. Run Night Shift again for a fresh result.</p>}
                {pipelineResult.spokenSummary && <div className="spoken-summary">{pipelineResult.spokenSummary}</div>}
                <div className="meta-chips" style={{ marginBottom: '.7rem' }}>
                  <span>PR {pipelineResult.pullRequest?.prUrl ? <a href={pipelineResult.pullRequest.prUrl} target="_blank" rel="noreferrer"><strong>open pull request</strong></a> : <strong>{pipelineResult.pullRequest?.status || '—'}</strong>}</span>
                  <span>Solved <strong>{pipelineResult.counts?.solved ?? pipelineResult.summary?.appliedChanges ?? 0}</strong></span>
                  <span>SonarQube <strong>{pipelineResult.scoutExtras?.counts?.sonarIssues ?? pipelineResult.summary?.sonarIssues ?? '—'}</strong></span>
                  <span>Broken links <strong>{pipelineResult.scoutExtras?.counts?.brokenLinks ?? pipelineResult.summary?.brokenLinks ?? '—'}</strong></span>
                </div>
                <div className="audio-controls">
                  <button className="btn btn-primary" onClick={playAudio} disabled={audioPlaying || !pipelineResult.spokenSummary}>{audioPlaying ? 'Playing...' : 'Play Audio'}</button>
                  <button className="btn btn-secondary" onClick={stopAudio} disabled={!audioPlaying}>Stop</button>
                  <button className="btn btn-secondary" onClick={() => setExpanded('report')}>Full report</button>
                </div>
              </div>
            ) : <p className="empty-state">Run Night Shift to generate a report.</p>}
          </Panel>
          {decisionPanel && (
            <div className="approval-banner" role="alert">
              <span><strong>Extreme approval needed:</strong> npm run {decisionPanel.command} is risky. Nothing runs without you.</span>
              <span className="approval-banner-actions">
                <button className="btn btn-secondary" onClick={() => handleDecision('deny')}>Reject</button>
                <button className="btn btn-primary" onClick={() => handleDecision('allow')}>Approve</button>
                <a className="view-details" href="#/decisions">Details</a>
              </span>
            </div>
          )}

        </main>
        </>) : (
          <section className="detail-page">
            <a className="back-link" href="#/overview">← Back to overview</a>
            {route === 'agents' && (<>
              <div className="detail-card"><h2>Agents</h2><p>Five Omega agents, one queue, solved one by one. Unknown commands go to a PR; only extreme risky commands need approval.</p></div>
              <div className="detail-grid">{AGENTS.map((agent) => (
                <div key={agent.id} className="detail-card">
                  <h2><button type="button" className={`agent-icon ${iconBurst === agent.id ? 'bounce' : ''}`} style={{ background: agent.color }} onClick={(e) => { e.stopPropagation(); setIconBurst(agent.id); setTimeout(() => setIconBurst(null), 650) }} aria-label={`${agent.name} icon`}>{agent.initials}</button> {agent.name}</h2>
                  <p>{agent.about}</p>
                  <p><strong>Status:</strong> {agentStates[agent.id].label}</p>
                  <p><strong>Current / last:</strong> {agentStates[agent.id].action}</p>
                </div>
              ))}</div>
            </>)}
            {route === 'logs' && (
              <div className="detail-card"><h2>Live Logs</h2>
                <div className="filter-buttons" style={{ marginBottom: '.7rem' }}>
                  {['all', 'accepted', 'rerouted', 'rejected'].map((f) => <button key={f} className={`filter-btn ${filter === f ? 'active' : ''}`} onClick={() => setFilter(f)}>{f}</button>)}
                </div>
                <div className="expand-list">{logItems.length ? logItems.map((item) => (
                  <div key={item.id} className="log-item"><div className="log-content">
                    <div className="log-header"><span className="log-time">{new Date(item.event.timestamp).toLocaleString()}</span>
                    <span className="log-event">{String(item.event.event || '').replace(/_/g, ' ')}</span>
                    {item.event.fromAgent && item.event.toAgent && <span className="log-path">{item.event.fromAgent} → {item.event.toAgent}</span>}
                    {item.event.decision && <span className={`log-decision ${item.event.decision}`}>{item.event.decision}</span>}</div>
                    <div className="log-message" style={{ whiteSpace: 'normal' }}>{item.event.summary || item.event.message || ''}</div>
                  </div></div>
                )) : <p>No live events yet.</p>}</div>
              </div>
            )}
            {route === 'history' && (
              <div className="detail-card"><h2>Run History</h2>
                <div className="expand-list">{historyItems.length ? historyItems.map((item) => (
                  <div key={item.id} className="history-item"><div className="history-info">
                    <span className="history-id">{item.run.runId}</span>
                    <div className="history-meta" style={{ whiteSpace: 'normal' }}><span>{new Date(item.run.startedAt).toLocaleString()}</span><span>{item.run.repositoryPath}</span><span>{item.run.mode}</span>
                    {item.run.counts && <span>solved {item.run.counts.solved} · planned {item.run.counts.planned} · PR {item.run.counts.proposed || 0} · extreme {item.run.counts.blocked} · remaining {item.run.counts.remaining}</span>}</div>
                  </div><span className={`history-status ${item.run.finalStatus || 'running'}`}>{STATUS_LABELS[item.run.finalStatus] || item.run.finalStatus || 'running'}</span></div>
                )) : <p>No runs recorded yet.</p>}</div>
              </div>
            )}
            {route === 'report' && (
              <div className="detail-card"><h2>Report &amp; Audio</h2>
                {pipelineResult ? (<>
                  {pipelineResult.spokenSummary && <div className="spoken-summary" style={{ WebkitLineClamp: 'unset', marginBottom: '.7rem' }}>{pipelineResult.spokenSummary}</div>}
                  <div className="audio-controls" style={{ marginBottom: '.7rem' }}>
                    <button className="btn btn-primary" onClick={playAudio} disabled={audioPlaying || !pipelineResult.spokenSummary}>{audioPlaying ? 'Playing...' : 'Play Audio'}</button>
                    <button className="btn btn-secondary" onClick={stopAudio} disabled={!audioPlaying}>Stop</button>
                  </div>
                  <pre className="report-content">{pipelineResult.markdown || pipelineResult.error || ''}</pre>
                </>) : <p>Run Night Shift to generate a report.</p>}
              </div>
            )}
            {route === 'decisions' && (
              <div className="detail-card"><h2>Decisions / PR</h2>
                <p style={{ marginBottom: '.7rem' }}>Approval is minimal: unknown commands are proposed in a pull request and the maintainer reviews before merging. Human approval is only for extreme risky commands. Agents never push to main and never merge.</p>
                {decisionPanel ? (
                  <div className="approval-card extreme">
                    <p className="approval-title">Extreme case</p>
                    <p><strong>npm run {decisionPanel.command}</strong> is risky. Nothing runs without you.</p>
                    <div className="approval-actions">
                      <button className="btn btn-secondary" onClick={() => handleDecision('deny')}>Deny</button>
                      <button className="btn btn-primary" onClick={() => handleDecision('allow')}>Allow</button>
                    </div>
                  </div>
                ) : <div className="approval-card"><p className="approval-title">No approval needed</p><p>PR review handles it.</p></div>}
                <div className="meta-chips" style={{ marginTop: '.8rem' }}>
                  <span>Latest status <strong>{STATUS_LABELS[status] || status}</strong></span>
                  <span>Proposed in PR <strong>{pipelineResult?.summary?.proposeInPr ?? latest.counts.proposed ?? 0}</strong></span>
                  <span>Extreme <strong>{pipelineResult?.summary?.extremeHumanApproval ?? latest.counts.blocked ?? 0}</strong></span>
                  <span>PR <strong>{pipelineResult?.pullRequest?.prUrl || pipelineResult?.pullRequest?.status || '—'}</strong></span>
                </div>
                {(pipelineResult?.results?.triager?.tasks || []).length > 0 && (
                  <div className="expand-list" style={{ marginTop: '.8rem' }}>
                    {pipelineResult.results.triager.tasks.map((t) => (
                      <div key={t.id} className="log-item"><div className="log-content">
                        <div className="log-header"><span className="log-event">npm run {t.command}</span><span className="log-decision accepted">{t.decision}</span></div>
                        <div className="log-message" style={{ whiteSpace: 'normal' }}>{t.proposedAction}</div>
                      </div></div>
                    ))}
                  </div>
                )}
              </div>
            )}
            {!['agents', 'logs', 'history', 'report', 'decisions'].includes(route) && (
              <div className="detail-card"><h2>Page not found</h2><p><a href="#/overview">Go to overview</a></p></div>
            )}
          </section>
        )}
        </div>
        {expanded && (
          <div className="expand-overlay" role="dialog" aria-modal="true" aria-label={`Expanded ${expanded}`}>
            <div className="expand-card">
              <div className="expand-head"><strong>{expanded === 'report' ? 'Full report' : expanded === 'logs' ? 'Live Logs' : 'Run History'}</strong>
                <button className="btn btn-secondary" onClick={() => setExpanded(null)}>Close</button></div>
              {expanded === 'report' ? (
                <pre className="report-content">{pipelineResult?.markdown || pipelineResult?.error || ''}</pre>
              ) : expanded === 'logs' ? (
                <div className="expand-list">{logItems.map((item) => (
                  <div key={item.id} className="log-item"><div className="log-content">
                    <div className="log-header"><span className="log-time">{new Date(item.event.timestamp).toLocaleTimeString()}</span>
                    <span className="log-event">{String(item.event.event || '').replace(/_/g, ' ')}</span>
                    {item.event.decision && <span className={`log-decision ${item.event.decision}`}>{item.event.decision}</span>}</div>
                    <div className="log-message">{item.event.summary || item.event.message || ''}</div>
                  </div></div>
                ))}</div>
              ) : (
                <div className="expand-list">{historyItems.map((item) => (
                  <div key={item.id} className="history-item"><div className="history-info">
                    <span className="history-id">{item.run.runId}</span>
                    <div className="history-meta"><span>{new Date(item.run.startedAt).toLocaleString()}</span><span>{item.run.repositoryPath}</span><span>{item.run.mode}</span></div>
                  </div><span className={`history-status ${item.run.finalStatus || 'running'}`}>{STATUS_LABELS[item.run.finalStatus] || item.run.finalStatus || 'running'}</span></div>
                ))}</div>
              )}
            </div>
          </div>
        )}
        <footer className="footer"><span>Built by Raj Mahajan</span><span className="footer-links"><a href="https://www.linkedin.com/in/rajmahajan2151" target="_blank" rel="noopener noreferrer">LinkedIn</a><a href="https://github.com/RajMahajan-Dev" target="_blank" rel="noopener noreferrer">GitHub</a><a href="https://github.com/RajMahajan-Dev/Boring-Worker" target="_blank" rel="noopener noreferrer">Repository</a></span></footer>
        </div>
      </div>
    </div>
  )
}
