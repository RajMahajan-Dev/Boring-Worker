import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { AgentRelay } from './components/AgentRelay'
import { SignalOrb } from './components/SignalOrb'
import { AgentGate } from './components/AgentGate'
import { AnimatedList } from './components/AnimatedList'
import { StatusMark } from './components/StatusMark'
import { ThoughtLine } from './components/ThoughtLine'
import { SpotlightCard } from './components/SpotlightCard'

const AGENTS = [
  { id: 'scout', name: 'Scout', color: '#58a6ff', initials: 'SC', task: 'waiting' },
  { id: 'triager', name: 'Triager', color: '#a371f7', initials: 'TR', task: 'waiting' },
  { id: 'fixer', name: 'Fixer', color: '#3fb950', initials: 'FX', task: 'waiting' },
  { id: 'verifier', name: 'Verifier', color: '#d29922', initials: 'VF', task: 'waiting' },
  { id: 'reporter', name: 'Reporter', color: '#f85149', initials: 'RP', task: 'waiting' }
]

const REPOSITORIES = [
  { value: 'examples/sample-service', label: 'examples/sample-service (demo missing → blocked)' },
  { value: 'examples/typo-service', label: 'examples/typo-service (tests → test typo → fix_pending)' }
]

const TASK_STATES = {
  scout: ['waiting', 'scanning', 'completed'],
  triager: ['waiting', 'deciding', 'completed'],
  fixer: ['waiting', 'planning', 'completed'],
  verifier: ['waiting', 'verifying', 'completed'],
  reporter: ['waiting', 'reporting', 'completed']
}

const DECISION_COLORS = {
  accepted: '#3fb950',
  rerouted: '#d29922',
  rejected: '#f85149'
}

const connectorIds = [
  { from: 'scout', to: 'triager', key: 'scout-triager' },
  { from: 'triager', to: 'fixer', key: 'triager-fixer' },
  { from: 'triager', to: 'human', key: 'triager-human' },
  { from: 'fixer', to: 'verifier', key: 'fixer-verifier' },
  { from: 'verifier', to: 'reporter', key: 'verifier-reporter' }
]

function App() {
  const [repositoryPath, setRepositoryPath] = useState('examples/sample-service')
  const [isRunning, setIsRunning] = useState(false)
  const [pipelineResult, setPipelineResult] = useState(null)
  const [liveEvents, setLiveEvents] = useState([])
  const [activeAgentIndex, setActiveAgentIndex] = useState(-1)
  const [signalOrbState, setSignalOrbState] = useState('idle')
  const [filter, setFilter] = useState('all')
  const [runHistory, setRunHistory] = useState([])
  const [decisionPanel, setDecisionPanel] = useState(null)
  const [audioPlaying, setAudioPlaying] = useState(false)
  const eventSourceRef = useRef(null)
  const speechRef = useRef(null)
  const agentTasksRef = useRef({ ...AGENTS.reduce((acc, a) => ({ ...acc, [a.id]: 'waiting' }), {}) })

  const fetchRunHistory = useCallback(async () => {
    try {
      const res = await fetch('/api/logs')
      if (res.ok) {
        const data = await res.json()
        const realRuns = (data.runs || []).filter(r => 
          r.repositoryPath && 
          !r.repositoryPath.includes('Temp') && 
          !r.repositoryPath.includes('temp') &&
          !r.repositoryPath.includes('pipeline-test')
        )
        setRunHistory(realRuns)
        if (realRuns.length > 0 && !pipelineResult) {
          loadLatestRun(realRuns[0].runId)
        }
      }
    } catch (err) {
      console.error('Failed to fetch run history:', err)
    }
  }, [pipelineResult])

  const loadLatestRun = async (runId) => {
    try {
      const res = await fetch('/api/logs')
      if (res.ok) {
        const data = await res.json()
        const runEvents = (data.events || []).filter(e => e.runId === runId)
        if (runEvents.length > 0) {
          setLiveEvents(runEvents)
        }
      }
    } catch (err) {
      console.error('Failed to load latest run:', err)
    }
  }

  useEffect(() => {
    fetchRunHistory()
  }, [fetchRunHistory])

  const runPipeline = async () => {
    if (isRunning) return

    setIsRunning(true)
    setPipelineResult(null)
    setLiveEvents([])
    setActiveAgentIndex(0)
    setSignalOrbState('thinking')
    setDecisionPanel(null)
    agentTasksRef.current = { ...AGENTS.reduce((acc, a) => ({ ...acc, [a.id]: 'waiting' }), {}) }

    try {
      const res = await fetch('/api/run-stream?repositoryPath=' + encodeURIComponent(repositoryPath))
      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Pipeline failed')
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''

        for (let i = 0; i < lines.length; i++) {
          if (lines[i].startsWith('event: ')) {
            const eventType = lines[i].slice(7).trim()
            if (i + 1 < lines.length && lines[i + 1].startsWith('data: ')) {
              const eventData = JSON.parse(lines[i + 1].slice(6))
              handleSSEEvent(eventType, eventData)
              i++
            }
          }
        }
      }

      if (buffer) {
        const lines = buffer.split('\n')
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].startsWith('event: ')) {
            const eventType = lines[i].slice(7).trim()
            if (i + 1 < lines.length && lines[i + 1].startsWith('data: ')) {
              const eventData = JSON.parse(lines[i + 1].slice(6))
              handleSSEEvent(eventType, eventData)
              i++
            }
          }
        }
      }
    } catch (err) {
      console.error('Pipeline error:', err)
      setPipelineResult({ status: 'failed', error: err.message })
      setSignalOrbState('idle')
    } finally {
      setIsRunning(false)
      fetchRunHistory()
    }
  }

  const handleSSEEvent = (eventType, eventData) => {
    if (eventType === 'pipeline') {
      setLiveEvents(prev => [...prev, eventData])
      updateActiveAgent(eventData.agent)
      if (eventData.agent) {
        agentTasksRef.current[eventData.agent] = 'scanning'
        setActiveAgentIndex(AGENTS.findIndex(a => a.id === eventData.agent))
      }
      
      if (eventData.event === 'agent_completed') {
        agentTasksRef.current[eventData.agent] = 'completed'
        if (eventData.decision) {
          setPipelineResult(prev => prev ? { ...prev, decisionLabels: { ...prev.decisionLabels, [`${eventData.fromAgent}-${eventData.toAgent}`]: eventData.decision } } : null)
        }
      }
    } else if (eventType === 'result') {
      setPipelineResult(eventData)
      setSignalOrbState('idle')
      if (eventData.status === 'blocked') {
        setDecisionPanel({
          command: eventData.summary?.missingCommands?.[0] || 'demo',
          runId: eventData.runId
        })
      }
    } else if (eventType === 'error') {
      setPipelineResult({ status: 'failed', error: eventData.error })
      setSignalOrbState('idle')
    }
  }

  const updateActiveAgent = (agent) => {
    const index = AGENTS.findIndex(a => a.id === agent)
    if (index !== -1) {
      setActiveAgentIndex(index)
    }
  }

  const playAudio = () => {
    if (!pipelineResult?.spokenSummary) return

    if (speechRef.current) {
      speechRef.current.cancel()
    }

    const utterance = new SpeechSynthesisUtterance(pipelineResult.spokenSummary)
    utterance.rate = 0.9
    utterance.pitch = 1
    utterance.volume = 1

    utterance.onstart = () => {
      setAudioPlaying(true)
      setSignalOrbState('speaking')
    }
    utterance.onend = () => {
      setAudioPlaying(false)
      setSignalOrbState('idle')
    }
    utterance.onerror = () => {
      setAudioPlaying(false)
      setSignalOrbState('idle')
    }

    speechRef.current = utterance
    window.speechSynthesis.speak(utterance)
  }

  const stopAudio = () => {
    if (speechRef.current) {
      window.speechSynthesis.cancel()
      setAudioPlaying(false)
      setSignalOrbState('idle')
    }
  }

  const handleDecision = async (decision) => {
    if (!decisionPanel) return

    try {
      const res = await fetch('/api/decision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runId: decisionPanel.runId,
          command: decisionPanel.command,
          decision
        })
      })

      if (res.ok) {
        const result = await res.json()
        fetchRunHistory()
        setDecisionPanel(null)
      }
    } catch (err) {
      console.error('Decision error:', err)
    }
  }

  const getStatusBadge = (status) => {
    const badges = {
      idle: 'Idle',
      running: 'Running',
      passed: 'Passed',
      blocked: 'Blocked',
      fix_pending: 'Fix pending',
      failed: 'Failed'
    }
    return <span className={`status-badge ${status}`}>{badges[status] || status}</span>
  }

  const getCurrentStatus = () => {
    if (isRunning) return 'running'
    if (!pipelineResult) return 'idle'
    return pipelineResult.status
  }

  const filteredEvents = useMemo(() => 
    liveEvents.filter(event => {
      if (filter === 'all') return true
      return event.decision === filter
    }), [liveEvents, filter])

  const renderLogItem = (event) => (
    <div className={`log-item ${event.decision || ''}`}>
      <div className="log-icon" style={{ background: `rgba(88, 166, 255, 0.15)` }}>
        {event.agent ? event.agent.charAt(0).toUpperCase() : '⚡'}
      </div>
      <div className="log-content">
        <div className="log-header">
          <span className="log-time">{new Date(event.timestamp).toLocaleTimeString()}</span>
          <span className="log-event">{event.event?.replace(/_/g, ' ')}</span>
          {event.fromAgent && event.toAgent && (
            <span className="log-path">{event.fromAgent} → {event.toAgent}</span>
          )}
        </div>
        <div className="log-message">{event.summary || event.message || ''}</div>
        {event.decision && (
          <span className={`log-decision ${event.decision}`}>{event.decision}</span>
        )}
      </div>
    </div>
  )

  const renderHistoryItem = (run) => (
    <div className="history-item">
      <div className="history-info">
        <span className="history-id">{run.runId}</span>
        <div className="history-meta">
          <span>{new Date(run.startedAt).toLocaleString()}</span>
          <span>{run.repositoryPath}</span>
          <span>{run.mode}</span>
        </div>
      </div>
      <span className={`history-status ${run.finalStatus}`}>{run.finalStatus}</span>
    </div>
  )

  const agentTasks = agentTasksRef.current

  return (
    <div className="app">
      <header className="header">
        <div className="header-left">
          <h1>Night Shift</h1>
          <span className="subtitle">Overnight repository maintenance agent team</span>
        </div>
        <div className="header-right">
          <div className="controls">
            <div className="select-wrapper">
              <select value={repositoryPath} onChange={e => setRepositoryPath(e.target.value)} disabled={isRunning}>
                {REPOSITORIES.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
              </select>
            </div>
            <button className="btn btn-primary" onClick={runPipeline} disabled={isRunning}>
              {isRunning ? 'Running...' : 'Run Night Shift'}
            </button>
            <span className="dry-run-badge">Dry-run only</span>
            {getStatusBadge(getCurrentStatus())}
            <SignalOrb
              state={signalOrbState}
              size={48}
              color={signalOrbState === 'speaking' ? '#f85149' : signalOrbState === 'thinking' ? '#58a6ff' : '#8b949e'}
              ariaLabel={`Status: ${signalOrbState}`}
            />
          </div>
        </div>
      </header>

      <main className="main-content">
        {/* Live Communication Map */}
        <section className="panel" style={{ gridColumn: '1 / -1' }}>
          <div className="panel-header">
            <h2>Live Communication Map</h2>
          </div>
          <div className="panel-content communication-map">
            <div className="agent-relay-wrapper">
              <AgentRelay
                agents={AGENTS.map(a => ({ 
                  ...a, 
                  task: agentTasks[a.id] || 'waiting',
                  icon: <span className="agent-initials" style={{ background: a.color }}>{a.initials}</span>
                }))}
                value={activeAgentIndex}
                width="100%"
                spacing={12}
                duration={600}
                showTasks
                colored
              />
            </div>
            <div className="sequential-path">
              <div className="path-row">
                {connectorIds.map((conn, idx) => (
                  <React.Fragment key={conn.key}>
                    <div className="path-node">
                      <div className={`node-circle ${idx === activeAgentIndex && isRunning ? 'running' : ''}`}
                           style={{ background: AGENTS[idx]?.color || '#8b949e' }}>
                        <span className="agent-initials">{AGENTS[idx]?.initials || ''}</span>
                      </div>
                      <span className="node-label">{AGENTS[idx]?.name || ''}</span>
                      <span className="node-task">{agentTasks[AGENTS[idx]?.id] || 'waiting'}</span>
                    </div>
                    {idx < connectorIds.length - 1 && (
                      <div className={`path-connector ${pipelineResult?.decisionLabels?.[conn.key] || ''}`}
                           style={{ width: '60px', margin: '0 0.5rem' }}>
                        {pipelineResult?.decisionLabels?.[conn.key] && (
                          <span className={`connector-label ${pipelineResult.decisionLabels[conn.key]}`}>
                            {pipelineResult.decisionLabels[conn.key].charAt(0).toUpperCase() + pipelineResult.decisionLabels[conn.key].slice(1)}
                          </span>
                        )}
                      </div>
                    )}
                  </React.Fragment>
                ))}
              </div>
              {pipelineResult?.results?.triager?.tasks?.some(t => t.decision === 'needs_human') && (
                <div className="human-gate-node">
                  <div className="node-circle" style={{ background: 'transparent', border: '2px dashed var(--accent-amber)' }}>
                    <span className="agent-initials" style={{ background: 'transparent', color: 'var(--accent-amber)' }}>HG</span>
                  </div>
                  <span className="node-label">Human Gate</span>
                  <span className="node-task">Awaiting decision</span>
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Live Activity Trace & Decision Panel */}
        <section className="panel">
          <div className="panel-header">
            <h2>Live Activity Trace</h2>
          </div>
          <div className="panel-content">
            <ThoughtLine
              label="Night Shift Pipeline"
              doneLabel="Pipeline complete"
              steps={liveEvents.map((e, i) => (
                `${e.agent || 'Router'}: ${e.summary || e.message || e.event}`
              ))}
              working={isRunning}
              elapsed={isRunning ? Date.now() - new Date(pipelineResult?.startedAt || Date.now()).getTime() : pipelineResult?.durationMs}
              showTimer
            />
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <h2>Decision Panel</h2>
          </div>
          <div className="panel-content">
            {decisionPanel ? (
              <div className="decision-panel">
                <h3>Human Decision Required</h3>
                <p>Command <strong>{decisionPanel.command}</strong> needs a human decision.</p>
                <p>Recording a decision does not edit the repository yet.</p>
                <AgentGate
                  title="Human decision required"
                  description={`Demo is missing. Allow Night Shift to record approval for a future fix, or deny it.`}
                  decision={null}
                  showScope
                  reversible
                  onDecision={handleDecision}
                  width={400}
                />
              </div>
            ) : (
              <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: '2rem' }}>
                No human decision required.
              </div>
            )}
          </div>
        </section>

        {/* Agent Status Cards */}
        <section className="panel panel-full">
          <div className="panel-header">
            <h2>Agent Status</h2>
          </div>
          <div className="panel-content">
            <div className="agent-cards">
              {AGENTS.map((agent, idx) => (
                <SpotlightCard key={agent.id} theme="dark" spotlightColor={agent.color} intensity={0.08}>
                  <div className={`agent-card ${idx === activeAgentIndex && isRunning ? 'running' : ''}`}>
                    <div className="agent-card-header">
                      <div className="agent-name">
                        <div className="agent-icon" style={{ background: agent.color }}>
                          {agent.initials}
                        </div>
                        {agent.name}
                      </div>
                      <StatusMark
                        status={idx < activeAgentIndex ? 'done' : idx === activeAgentIndex && isRunning ? 'running' : 'pending'}
                        label={idx < activeAgentIndex ? 'Done' : idx === activeAgentIndex && isRunning ? 'Running' : 'Waiting'}
                        size={20}
                      />
                    </div>
                    <div className="agent-details">
                      <div className="detail-row">
                        <span className="detail-label">Current Action</span>
                        <span className="detail-value">{agentTasks[agent.id] || 'waiting'}</span>
                      </div>
                      {pipelineResult && pipelineResult.results[agent.id] && (
                        <>
                          <div className="detail-row">
                            <span className="detail-label">Status</span>
                            <span className="detail-value">
                              <span className={`decision-badge ${pipelineResult.results[agent.id].status === 'completed' ? 'accepted' : pipelineResult.results[agent.id].status}`}>
                                {pipelineResult.results[agent.id].status}
                              </span>
                            </span>
                          </div>
                          <div className="detail-row">
                            <span className="detail-label">Duration</span>
                            <span className="detail-value">{pipelineResult.timeline?.[idx]?.durationMs}ms</span>
                          </div>
                          <div className="detail-row">
                            <span className="detail-label">Summary</span>
                            <span className="detail-value" style={{ color: 'var(--text-secondary)', fontWeight: 400 }}>
                              {pipelineResult.timeline?.[idx]?.summary}
                            </span>
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                </SpotlightCard>
              ))}
            </div>
          </div>
        </section>

        {/* Live Logs & Run History */}
        <section className="panel panel-full">
          <div className="panel-header">
            <h2>Live Logs</h2>
            <div className="filter-buttons">
              {['all', 'accepted', 'rerouted', 'rejected', 'failed'].map(f => (
                <button
                  key={f}
                  className={`filter-btn ${filter === f ? 'active' : ''}`}
                  onClick={() => setFilter(f)}
                >
                  {f.charAt(0).toUpperCase() + f.slice(1)}
                </button>
              ))}
            </div>
          </div>
          <div className="panel-content animated-list">
            {filteredEvents.length === 0 && !isRunning && runHistory.length === 0 ? (
              <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: '2rem' }}>
                Run the pipeline to see live events
              </div>
            ) : (
              filteredEvents.slice().reverse().map((event, idx) => (
                <div key={`${event.runId}-${event.timestamp}-${idx}`}>
                  {renderLogItem(event)}
                </div>
              ))
            )}

            {runHistory.length > 0 && (
              <div className="run-history">
                <h3>Run History</h3>
                {runHistory.slice(0, 10).map(run => renderHistoryItem(run))}
              </div>
            )}
          </div>
        </section>

        {/* Report & Audio Panel */}
        <section className="panel panel-full">
          <div className="panel-header">
            <h2>Report & Audio Summary</h2>
          </div>
          <div className="panel-content">
            {pipelineResult ? (
              <div>
                <div style={{ display: 'flex', gap: '1rem', marginBottom: '1rem', flexWrap: 'wrap' }}>
                  <span><strong>Run ID:</strong> {pipelineResult.runId}</span>
                  <span><strong>Log:</strong> {pipelineResult.logPath}</span>
                  <span><strong>Mode:</strong> {pipelineResult.mode}</span>
                  <span><strong>Planned:</strong> {pipelineResult.summary.plannedChanges}</span>
                  <span><strong>Applied:</strong> {pipelineResult.summary.appliedChanges}</span>
                </div>
                <div className="spoken-summary">
                  <strong>Spoken Summary:</strong> {pipelineResult.spokenSummary}
                </div>
                <div className="audio-controls">
                  <button className="btn btn-primary" onClick={playAudio} disabled={audioPlaying || !pipelineResult.spokenSummary}>
                    {audioPlaying ? 'Playing...' : 'Play Audio'}
                  </button>
                  <button className="btn btn-secondary" onClick={stopAudio} disabled={!audioPlaying}>
                    Stop Audio
                  </button>
                  {!('speechSynthesis' in window) && (
                    <span style={{ color: 'var(--text-secondary)', fontSize: '0.875rem', alignSelf: 'center' }}>
                      Audio is not supported in this browser
                    </span>
                  )}
                </div>
                <div className="report-panel">
                  <pre className="report-content">{pipelineResult.markdown}</pre>
                </div>
              </div>
            ) : (
              <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: '2rem' }}>
                Run the pipeline to generate a report
              </div>
            )}
          </div>
        </section>
      </main>

      <footer className="footer">
        <span>Night Shift Dashboard — Built with React Bits components</span>
        <a href="https://reactbits.dev" target="_blank" rel="noopener noreferrer">reactbits.dev</a>
      </footer>
    </div>
  )
}

export default App