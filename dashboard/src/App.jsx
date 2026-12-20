import React, { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense, memo } from 'react'
import { AgentRelay } from './components/AgentRelay'
import { SignalOrb } from './components/SignalOrb'
import { AgentGate } from './components/AgentGate'
import { AnimatedList } from './components/AnimatedList'
import { StatusMark } from './components/StatusMark'
import { ThoughtLine } from './components/ThoughtLine'
import { SpotlightCard } from './components/SpotlightCard'
import TiltedCard, { TiltedCardLayer } from './components/TiltedCard'
import AnimatedThemeToggler from './components/AnimatedThemeToggler'
const LiquidChrome = lazy(() => import('./components/LiquidChrome'))
const AnimatedContent = lazy(() => import('./components/AnimatedContent'))
import { REPOSITORIES, deriveAgentStates, decisionLabelsFromEvents, latestRunSummary, filterLogs } from './runState.js'

const AGENTS = [
  { id: 'scout', name: 'Scout', color: '#58a6ff', initials: 'SC', about: 'Reads README.md and package.json. Finds npm commands mentioned in README that do not exist as scripts. Read-only. Sends missing commands to Triager.' },
  { id: 'triager', name: 'Triager', color: '#a371f7', initials: 'TR', about: 'Decides each missing command: safe_auto_fix for one clear typo, needs_human for unknown or risky commands, no_action when clean. Sends safe tasks to Fixer and human tasks to Human Gate.' },
  { id: 'fixer', name: 'Fixer', color: '#3fb950', initials: 'FX', about: 'Solves safe tasks one by one. In apply-safe mode edits only the README.md typo to the existing script. Never edits package.json, never invents scripts, never fixes needs_human tasks.' },
  { id: 'verifier', name: 'Verifier', color: '#d29922', initials: 'VF', about: 'Rechecks the repo after Fixer. Confirms README commands now exist, safe fix applied or pending, human blockers remain, and final status is passed, blocked, fix_pending, or failed.' },
  { id: 'reporter', name: 'Reporter', color: '#f85149', initials: 'RP', about: 'Writes the final report, logs, next action and spoken summary. Tells the human what was solved, what is blocked, and what to do next.' }
]
const CONNECTORS = [
  { key: 'scout-triager' }, { key: 'triager-fixer' },
  { key: 'fixer-verifier' }, { key: 'verifier-reporter' }
]
const STATUS_LABELS = { idle: 'Idle', running: 'Running', passed: 'Passed', blocked: 'Blocked', fix_pending: 'Fix pending', failed: 'Failed', interrupted: 'Interrupted' }

const Panel = memo(function Panel({ title, children, full = false, action = null, spotlight = '#58a6ff', theme = 'dark' }) {
  const inner = (
    <SpotlightCard theme={theme} spotlightColor={spotlight} intensity={0.06} className="panel-spotlight">
      <div className="panel-header"><h2>{title}</h2>{action}</div>
      <div className="panel-content">{children}</div>
    </SpotlightCard>
  )
  return (
    <Suspense fallback={<section className={`panel${full ? ' panel-full' : ''}`}>{inner}</section>}>
      <AnimatedContent className={`panel${full ? ' panel-full' : ''}`} distance={60} duration={0.8} ease="power3.out" blur={6} threshold={0.1} once>
        {inner}
      </AnimatedContent>
    </Suspense>
  )
})

export default function App() {
  const [repositoryPath, setRepositoryPath] = useState('.')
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
  const [theme, setTheme] = useState(() => {
    try { return localStorage.getItem('boring-worker-theme') || (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') } catch { return 'dark' }
  })
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try { localStorage.setItem('boring-worker-theme', theme) } catch { /* private mode */ }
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
      setLastRefresh(new Date())
      if (!runningRef.current) {
        if (data.latestResult) setPipelineResult((prev) => (prev?.runId === data.latestResult.runId && prev?.status === data.latestResult.status ? prev : data.latestResult))
        const events = data.events || []
        const latestId = data.continuousState?.runId || data.latestResult?.runId || runs[0]?.runId
        const latestEvents = latestId ? events.filter((e) => e.runId === latestId) : events.slice(-30)
        if (latestEvents.length) setLiveEvents(latestEvents)
        if (data.latestResult?.status === 'blocked' && data.latestResult.summary?.needsHuman > 0) {
          setDecisionPanel((prev) => (prev?.runId === data.latestResult.runId ? prev : { command: data.latestResult.summary.missingCommands?.[0] || 'demo', runId: data.latestResult.runId }))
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
        else if (type === 'result') { setPipelineResult(data); if (data.status === 'blocked') setDecisionPanel({ command: data.summary?.missingCommands?.[0] || 'demo', runId: data.runId }) }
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
  const status = isRunning ? 'running' : latest.status
  const activeAgent = AGENTS.find((a) => agentStates[a.id].status === 'running')?.id || (status === 'idle' ? 'scout' : 'reporter')
  const signalOrbState = audioPlaying ? 'speaking' : isRunning || continuousState?.status === 'running' ? 'thinking' : 'idle'
  const filteredEvents = useMemo(() => filterLogs(liveEvents, filter), [liveEvents, filter])
  const thoughtSteps = useMemo(() => liveEvents.slice(-12).map((e) => `${e.agent || 'router'}: ${e.summary || e.event}`), [liveEvents])
  const logItems = useMemo(() => filteredEvents.slice(-50).reverse().map((event, i) => ({ id: `${event.runId}-${event.timestamp}-${i}`, event })), [filteredEvents])
  const historyItems = useMemo(() => runHistory.slice(0, 50).map((run) => ({ id: run.runId + run.startedAt, run })), [runHistory])

  return (
    <div className="app">
      <div className="liquid-chrome-bg" aria-hidden="true">
        <Suspense fallback={null}>
          <LiquidChrome color="#ffffff" speed={0.2} amplitude={0.3} detail={4} thickness={1} interactive exposure={theme === 'light' ? 1.15 : 1.45} lightMode={theme === 'light'} maxDevicePixelRatio={1.25} />
        </Suspense>
        <div className="liquid-chrome-overlay" />
      </div>
      <div className="app-content">
        <header className="header">
          <div className="header-left">
            <p className="eyebrow">WeMakeDevs Night Shift</p>
            <h1>Boring-Worker</h1>
            <span className="subtitle">Five Omega agents solving repository maintenance one task at a time</span>
          </div>
          <div className="controls">
            <label className="sr-only" htmlFor="repo-select">Repository</label>
            <select id="repo-select" value={repositoryPath} onChange={(e) => setRepositoryPath(e.target.value)} disabled={isRunning}>
              {REPOSITORIES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
            </select>
            <button className="btn btn-primary" onClick={runPipeline} disabled={isRunning}>{isRunning ? 'Running...' : 'Run Night Shift'}</button>
            <span className="dry-run-badge">Dry-run only</span>
            <span className={`status-badge ${status}`}>{STATUS_LABELS[status] || status}</span>
            <AnimatedThemeToggler theme={theme} onToggle={setTheme} />
            <SignalOrb state={signalOrbState} size={48} color={signalOrbState === 'speaking' ? '#f85149' : signalOrbState === 'thinking' ? '#58a6ff' : '#8b949e'} ariaLabel={`Status: ${signalOrbState}`} />
          </div>
        </header>

        <Suspense fallback={null}><AnimatedContent className="live-strip" distance={40} duration={0.8} ease="power3.out" blur={6} stagger={0.08} threshold={0.1} trigger="mount" once aria-label="Latest run summary">
          <div><span>Latest run</span><strong>{latest.runId || 'No run yet'}</strong></div>
          <div><span>Repository</span><strong>{latest.repositoryPath || '—'}</strong></div>
          <div><span>Current task</span><strong>{latest.currentTask || '—'}</strong></div>
          <div><span>Queue</span><strong>{latest.queue.length ? latest.queue.join(' → ') : 'empty'}</strong></div>
          <div><span>Solved / Planned / Blocked / Remaining</span><strong>{latest.counts.solved} / {latest.counts.planned} / {latest.counts.blocked} / {latest.counts.remaining}</strong></div>
          <div><span>Watch</span><strong>{latest.watchState || '—'}</strong></div>
          <div><span>Last event</span><strong>{latest.lastEvent ? `${latest.lastEvent.event} · ${new Date(latest.lastEvent.timestamp).toLocaleTimeString()}` : '—'}</strong></div>
          <div><span>Auto-refresh</span><strong>{lastRefresh ? lastRefresh.toLocaleTimeString() : 'connecting'}</strong></div>
        </AnimatedContent></Suspense>

        <main className="main-content">
          <Panel theme={theme} title="Live Communication Map" full spotlight="#a371f7">
            <div className="communication-map">
              <AgentRelay agents={AGENTS.map((a) => ({ id: a.id, name: a.name, color: a.color, task: agentStates[a.id].label }))} value={activeAgent} label="NightShift" width={720} spacing={12} duration={720} showTasks colored onChange={setSelectedAgent} />
              <p className="relay-detail">{(() => { const a = AGENTS.find((x) => x.id === (selectedAgent || activeAgent)); return `${a.name}: ${a.about} Current / last: ${agentStates[a.id].action}` })()}</p>
              <div className="path-row" aria-label="Agent handoffs">
                {AGENTS.map((agent, idx) => (
                  <React.Fragment key={agent.id}>
                    <div className="path-node">
                      <div className={`node-circle ${agentStates[agent.id].status === 'running' ? 'running' : ''}`} style={{ background: agent.color }}><span className="agent-initials">{agent.initials}</span></div>
                      <span className="node-label">{agent.name}</span>
                      <span className="node-task">{agentStates[agent.id].label}</span>
                    </div>
                    {idx < CONNECTORS.length && (
                      <div className={`path-connector ${decisionLabels[CONNECTORS[idx].key] || 'default'}`}>
                        {decisionLabels[CONNECTORS[idx].key] && <span className={`connector-label ${decisionLabels[CONNECTORS[idx].key]}`}>{decisionLabels[CONNECTORS[idx].key]}</span>}
                      </div>
                    )}
                  </React.Fragment>
                ))}
                {(decisionLabels['triager-human'] || decisionLabels['verifier-human']) && (
                  <div className="path-node"><div className="node-circle human-circle"><span className="agent-initials">HG</span></div><span className="node-label">Human Gate</span><span className="node-task">Decision required</span></div>
                )}
              </div>
            </div>
          </Panel>

          <Panel theme={theme} title="Live Activity Trace">
            {thoughtSteps.length ? (
              <ThoughtLine label="Agents working" doneLabel={status === 'passed' ? 'Repository clean' : 'Pipeline complete'} steps={thoughtSteps} working={isRunning || continuousState?.status === 'running'} elapsed={pipelineResult?.durationMs} showTimer />
            ) : <p className="empty-state">Ready. Run Night Shift or start Continuous Mode; real agent events will appear here.</p>}
          </Panel>

          <Panel theme={theme} title="Decision Panel" spotlight="#d29922">
            {decisionPanel ? (
              <div className="decision-panel">
                <p>Command <strong>npm run {decisionPanel.command}</strong> needs a human decision. Recording a decision does not edit the repository.</p>
                <AgentGate title="Human decision required" description={`npm run ${decisionPanel.command} is missing. Allow Night Shift to record approval for a future fix, or deny it.`} decision={null} showScope reversible onDecision={handleDecision} width={380} />
              </div>
            ) : <p className="empty-state">No human decision required.</p>}
          </Panel>

          <Panel theme={theme} title="Agent Status — click a card to see what the agent does" full>
            <Suspense fallback={null}><AnimatedContent className="agent-cards" distance={60} duration={0.8} ease="power3.out" blur={6} stagger={0.08} threshold={0.1} once>
              {AGENTS.map((agent, idx) => {
                const state = agentStates[agent.id]
                return (
                  <TiltedCard key={agent.id} captionText={`${agent.name}: click to flip`}
                    containerWidth="100%" containerHeight="210px" imageWidth="100%" imageHeight="210px"
                    rotateAmplitude={10} scaleOnHover={1.02} glare={0.55} shadow={0.65}
                    showTooltip flipOnClick gyroscope={false} trackWindow={false} floating={false}
                    intro introDelay={idx * 70} radius={18} perspective={900} smoothness={0.65} parallax={0.7}
                    altText={`${agent.name} agent status. Click to see what ${agent.name} does.`}
                    backContent={(
                      <div className="tilt-face tilt-back">
                        <div className="agent-card-header"><strong>{agent.name}</strong><span className="hint">Click to return</span></div>
                        <p>{agent.about}</p>
                        <p className="tilt-task">Current / last task: {state.action}</p>
                      </div>
                    )}>
                    <TiltedCardLayer depth={24}>
                      <div className="tilt-face">
                        <div className="agent-card-header">
                          <span className="agent-name"><span className="agent-icon" style={{ background: agent.color }}>{agent.initials}</span>{agent.name}</span>
                          <StatusMark status={state.status} label={state.label} size={20} />
                        </div>
                        <p className="tilt-status">{state.label}</p>
                        <p className="tilt-action">{state.action}</p>
                        <span className="hint">Click to see what I do</span>
                      </div>
                    </TiltedCardLayer>
                  </TiltedCard>
                )
              })}
            </AnimatedContent></Suspense>
          </Panel>

          <Panel theme={theme} title="Live Logs" full action={(
            <div className="filter-buttons">
              {['all', 'accepted', 'rerouted', 'rejected'].map((f) => <button key={f} className={`filter-btn ${filter === f ? 'active' : ''}`} onClick={() => setFilter(f)}>{f}</button>)}
            </div>
          )}>
            {logItems.length ? (
              <AnimatedList items={logItems} theme={theme} maxHeight="420px" renderItem={(item) => {
                const event = item.event
                return (
                  <div className={`log-item ${event.decision || ''}`}>
                    <div className="log-icon">{event.agent ? event.agent.charAt(0).toUpperCase() : 'NS'}</div>
                    <div className="log-content">
                      <div className="log-header">
                        <span className="log-time">{new Date(event.timestamp).toLocaleTimeString()}</span>
                        <span className="log-event">{String(event.event || '').replace(/_/g, ' ')}</span>
                        {event.fromAgent && event.toAgent && <span className="log-path">{event.fromAgent} → {event.toAgent}</span>}
                        {event.decision && <span className={`log-decision ${event.decision}`}>{event.decision}</span>}
                      </div>
                      <div className="log-message">{event.summary || event.message || ''}</div>
                    </div>
                  </div>
                )
              }} />
            ) : <p className="empty-state">No live events yet. The latest real run will appear here automatically.</p>}
            <h3 className="subheading">Run History</h3>
            {historyItems.length ? (
              <AnimatedList items={historyItems} theme={theme} maxHeight="260px" renderItem={(item) => (
                <div className="history-item">
                  <div className="history-info">
                    <span className="history-id">{item.run.runId}</span>
                    <div className="history-meta"><span>{new Date(item.run.startedAt).toLocaleString()}</span><span>{item.run.repositoryPath}</span><span>{item.run.mode}</span>{item.run.counts && <span>solved {item.run.counts.solved} · blocked {item.run.counts.blocked}</span>}</div>
                  </div>
                  <span className={`history-status ${item.run.finalStatus || 'running'}`}>{item.run.finalStatus || 'running'}</span>
                </div>
              )} />
            ) : <p className="empty-state">No runs recorded yet.</p>}
          </Panel>

          <Panel theme={theme} title="Report & Audio Summary" full spotlight="#f85149">
            {pipelineResult ? (
              <div>
                <div className="report-meta">
                  <span><strong>Run ID:</strong> {pipelineResult.runId || '—'}</span>
                  <span><strong>Mode:</strong> {pipelineResult.mode || 'dry-run'}</span>
                  <span><strong>Planned:</strong> {pipelineResult.summary?.plannedChanges ?? pipelineResult.counts?.planned ?? 0}</span>
                  <span><strong>Applied:</strong> {pipelineResult.summary?.appliedChanges ?? pipelineResult.counts?.solved ?? 0}</span>
                </div>
                {pipelineResult.spokenSummary && <div className="spoken-summary"><strong>Spoken summary:</strong> {pipelineResult.spokenSummary}</div>}
                <div className="audio-controls">
                  <button className="btn btn-primary" onClick={playAudio} disabled={audioPlaying || !pipelineResult.spokenSummary}>{audioPlaying ? 'Playing...' : 'Play Audio'}</button>
                  <button className="btn btn-secondary" onClick={stopAudio} disabled={!audioPlaying}>Stop Audio</button>
                </div>
                <div className="report-panel"><pre className="report-content">{pipelineResult.markdown || pipelineResult.error || ''}</pre></div>
              </div>
            ) : <p className="empty-state">Run the pipeline to generate a report. The latest completed report loads here automatically after refresh.</p>}
          </Panel>
        </main>
        <footer className="footer"><span>Boring-Worker Night Shift — Omega agents, Continuous Mode, React Bits UI</span><a href="https://reactbits.dev" target="_blank" rel="noopener noreferrer">reactbits.dev</a></footer>
      </div>
    </div>
  )
}
