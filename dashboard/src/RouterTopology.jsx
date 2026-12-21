import React, { useMemo } from 'react';
import { BrainCircuit, HeartPulse, Radio, ArrowUpRight, ArrowDownLeft, Clock3, AlertCircle } from 'lucide-react';
import { summarizeTopology } from '../../src/topology-flow.js';
import './router-topology.css';

// Router + 5 agent live topology (design as supplied in
// router-agent-topology-ui-updated.zip). Demo mode removed: every
// wire, pulse, count and list row comes from real Marigold log
// events polled from /api/logs. Blue = router -> agent/outgoing,
// green = agent/repo -> router incoming, red = error/blocked.
const TONES = { scout: '#c79b42', triager: '#55a98e', fixer: '#6e98c9', verifier: '#9984c5', reporter: '#c77f78' };
const POSITIONS = ['n1', 'n2', 'n3', 'n4', 'n5'];
const WIRES = [[160, 130], [250, 500], [500, 520], [750, 500], [840, 130]];
const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const title = (s) => String(s || 'waiting').replaceAll('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const clock = (t) => t ? new Date(t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';

function FlowList({ heading, icon, flows, empty }) {
  const rows = flows.slice(-4).reverse();
  return <div className="topology-flowlist">
    <h4>{icon}{heading}<span>{fmt(flows.length)}</span></h4>
    {rows.map((f, i) => <div className={'topology-flowrow' + (f.error ? ' is-error' : '')} key={f.timestamp + f.event + i}
      title={f.summary}>
      <b>{f.agentId ? title(f.agentId) : 'Router'} · {title(f.event)}{f.command ? ` · ${f.command}` : ''}</b>
      <span>{f.summary || title(f.status || f.event)}</span><em>{clock(f.timestamp)}</em>
    </div>)}
    {!rows.length && <div className="topology-flowrow is-empty"><span>{empty}</span></div>}
  </div>;
}

export default function RouterTopology({ d, control }) {
  const topo = useMemo(() => summarizeTopology(d.events), [d.events]);
  const queueCount = d.state?.queue?.length ?? d.counts.remaining ?? 0;
  const currentTask = d.state?.currentTask
    ? `Solving: ${d.state.currentTask}`
    : topo.last?.summary || 'Router ready · awaiting task';
  const live = Boolean(control?.running);
  const stateLabel = live ? 'LIVE BACKEND' : d.events.length ? 'LAST RUN LOG' : 'WAITING FOR RUN';

  return <section className="panel topology-panel" aria-label="Marigold router and agent topology">
    <header className="topology-head">
      <div><div className="topology-eyebrow">LIVE CONTROL PLANE</div><h3>Live topology</h3>
        <p>One Marigold router · five agents · incoming tasks and outgoing handoffs, PR and report</p></div>
      <div className="topology-head-right">
        <div className="topology-legend">
          <span><i className="blue-dot" />Router → Agent</span>
          <span><i className="green-dot" />Agent → Router</span>
          <span><i className="red-dot" />Error / blocked</span>
        </div>
        <div className="topology-connection"><i className={live ? 'online' : 'offline'} />{stateLabel}</div>
      </div>
    </header>
    <div className="network-stage">
      <svg className="wires" viewBox="0 0 1000 600" preserveAspectRatio="none" aria-hidden="true">
        {WIRES.map(([x, y], i) => {
          const agent = d.agents[i];
          const f = topo.perAgent[agent.id];
          const out = `M500 300 Q ${x} 300 ${x} ${y}`;
          const back = `M${x} ${y} Q ${x} 365 500 300`;
          const flowingOut = Boolean(f?.active && f.direction === 'out');
          const flowingIn = Boolean(f?.active && f.direction === 'in');
          return <g key={agent.id}>
            <path className="wire-base" d={out} /><path className="wire-base return-base" d={back} />
            <path className={`wire-out ${flowingOut ? 'flowing' : ''} ${f?.error ? 'flow-error' : ''}`} d={out} />
            <path className={`wire-in ${flowingIn ? 'flowing' : ''} ${f?.error ? 'flow-error' : ''}`} d={back} />
            {(flowingOut || flowingIn) && <circle
              className={`traveller ${flowingOut ? 'traveller-blue' : 'traveller-in'} ${f.error ? 'traveller-red' : ''}`} r="5">
              <animateMotion key={f.timestamp + f.event} dur="1.6s" fill="freeze" path={flowingOut ? out : back} />
            </circle>}
          </g>;
        })}
      </svg>
      {d.agents.map((agent, i) => {
        const f = topo.perAgent[agent.id];
        const sending = Boolean(f?.active && f.direction === 'out');
        const returning = Boolean(f?.active && f.direction === 'in');
        return <article key={agent.id} title={agent.summary}
          className={`topology-agent ${POSITIONS[i]} ${sending ? 'agent-sending' : ''} ${returning ? 'agent-returning' : ''} ${f?.error ? 'agent-error' : ''}`}
          style={{ '--agent': TONES[agent.id] }}>
          <div className="topology-agent-top"><span>0{i + 1} / AGENT</span><em>{agent.status}</em></div>
          <div className="topology-agent-icon"><BrainCircuit size={20} /></div>
          <b>{agent.name}</b><small>{agent.role}</small>
          <div className="topology-agent-foot">
            <span className={'signal-bars' + (sending || returning || agent.status === 'Running' ? ' is-live' : '')}><i /><i /><i /><i /><i /></span>
            <span>{agent.events ? `${fmt(agent.events)} EVENTS` : 'WAITING'}</span>
          </div>
        </article>;
      })}
      <div className="router-wrap">
        <div className="router-pulse pulse-a" /><div className="router-pulse pulse-b" />
        <div className="router-card">
          <div className="router-card-top">
            <span><i className={'router-live' + (live ? '' : ' is-idle')} /> MARIGOLD ROUTER</span>
            <span className="queue-count"><Clock3 size={12} /> QUEUE <b>{fmt(queueCount)}</b></span>
          </div>
          <div className={'router-heart' + (live ? '' : ' is-idle')}><HeartPulse size={34} /></div>
          <h4>Main Router</h4><p title={currentTask}>{currentTask}</p>
          <div className="router-stats">
            <span><b>{fmt(topo.checked)}</b> checked</span>
            <span className="stat-error"><b>{fmt(topo.errors)}</b> errors</span>
            <span><b>{fmt(d.heartbeats)}</b> heartbeats</span>
          </div>
          <div className="queue-track">
            {queueCount > 0
              ? <><span className="queue-progress" /><em>{d.state?.currentTask ? `Solving ${d.state.currentTask} · FIFO` : 'Waiting in FIFO queue'}</em></>
              : <em>{live ? 'Queue clear · watching repo' : 'Queue clear · ready for next task'}</em>}
          </div>
        </div>
        <div className="router-caption"><Radio size={12} /> HEARTBEAT {d.lastHeartbeat ? `· LAST ${clock(d.lastHeartbeat)}` : '· NO HEARTBEAT YET'}</div>
      </div>
      <div className="direction-tag tag-out"><ArrowUpRight size={12} /> DISPATCH · BLUE</div>
      <div className="direction-tag tag-in"><ArrowDownLeft size={12} /> RESPONSE · GREEN</div>
      <div className="direction-tag tag-error"><AlertCircle size={11} /> ERROR · RED</div>
    </div>
    <div className="topology-flows">
      <FlowList heading="Incoming to Router" icon={<ArrowDownLeft size={13} />} flows={topo.incoming}
        empty="No incoming log yet. Waiting for first run." />
      <FlowList heading="Outgoing from Router" icon={<ArrowUpRight size={13} />} flows={topo.outgoing}
        empty="No outgoing log yet. Waiting for first run." />
    </div>
    <footer className="topology-foot">
      <span><i className="foot-green" /> Five agent channels {d.events.length ? 'connected' : 'waiting'}</span>
      <span><HeartPulse size={13} /> AI {title(d.aiStatus)} · {d.ai?.model || 'Ollama qwen2.5:3b'}</span>
      <span><Clock3 size={13} /> FIFO queue · {fmt(queueCount)} pending</span>
      <span className="last-event">Last event · {topo.last ? `${title(topo.last.event)} ${clock(topo.last.timestamp)}` : 'none yet'}</span>
    </footer>
  </section>;
}
