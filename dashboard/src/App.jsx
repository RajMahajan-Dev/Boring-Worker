import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity, ArrowDownLeft, ArrowRight, ArrowUpRight, BarChart3, Boxes, CalendarDays,
  ChartNoAxesCombined, ChevronDown, CircleHelp, Download, Globe2, House, Layers3,
  Package, PanelLeftClose, Search, Settings, SlidersHorizontal, Undo2, X, Check,
  RefreshCw, Eye, FileText, TrendingUp, Play, Pause, Square, Volume2, GitPullRequest,
  Bot, ListChecks, Radio
} from 'lucide-react';
import RouterTopology from './RouterTopology.jsx';

// Skymetrics UI design as supplied; only names/data below are Marigold's real data.
const navigation = [
  ['Overview', House], ['Agents', Package], ['Tasks', Boxes], ['Queue', Layers3],
  ['Live Activity', Undo2], ['Severity', Globe2], ['Pull Request', ChartNoAxesCombined], ['Reports', BarChart3]
];
const AGENTS = [
  ['scout', 'Scout', 'Finds missing README commands'],
  ['triager', 'Triager', 'Decides severity with Ollama AI'],
  ['fixer', 'Fixer', 'Applies safe fixes on a branch'],
  ['verifier', 'Verifier', 'Checks the repo is corrected'],
  ['reporter', 'Reporter', 'Writes report and PR summary']
];
const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const title = (s) => String(s || 'waiting').replaceAll('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const time = (t) => t ? new Date(t).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
const dur = (ms) => ms == null ? '—' : ms < 1000 ? `${Math.round(ms)}ms` : ms < 60000 ? `${(ms/1000).toFixed(1)}s` : ms < 3600000 ? `${Math.floor(ms/60000)}m ${Math.floor(ms%60000/1000)}s` : `${Math.floor(ms/3600000)}h ${Math.floor(ms%3600000/60000)}m`;
const clock = (t) => t ? new Date(t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';

function derive(data) {
  const events = data?.events || [];
  const metrics = data?.metrics || {};
  const runs = data?.runs || [];
  const latest = data?.latestResult || null;
  const state = data?.continuousState || null;
  const report = data?.report || null; // single-run bundle: never mix runs
  const counts = report?.counts || state?.counts || latest?.counts || {
    solved: latest?.summary?.appliedChanges ?? 0,
    planned: latest?.summary?.plannedChanges ?? 0,
    proposed: latest?.summary?.proposeInPr ?? 0,
    blocked: latest?.summary?.extremeHumanApproval ?? 0,
    remaining: state?.queue?.length ?? 0
  };
  const ai = report?.aiStatus || state?.aiStatus || latest?.aiStatus || [...events].reverse().find((e) => e.aiStatus)?.aiStatus || null;
  const aiStatus = !ai ? 'waiting' : ai.enabled === false ? 'waiting' : (ai.ai_status || ai.status || 'waiting');
  const severityPoints = [];
  const severityCounts = { simple: 0, complex: 0, extreme: 0 };
  for (const e of events) {
    const sev = e.event === 'task_completed' ? [1, 'simple'] : e.event === 'task_proposed' ? [2, 'complex'] : e.event === 'task_blocked' ? [3, 'extreme'] : null;
    if (sev) { severityCounts[sev[1]]++; severityPoints.push({ x: severityPoints.length + 1, y: sev[0], severity: sev[1], command: e.command || '' }); }
  }
  if (!severityPoints.length) {
    severityCounts.simple = counts.solved || 0;
    severityCounts.complex = counts.proposed || 0;
    severityCounts.extreme = counts.blocked || 0;
  }
  const agentStates = {};
  for (const [id, name, role] of AGENTS) agentStates[id] = { id, name, role, status: 'Waiting', summary: 'No event yet', events: 0 };
  for (const e of events) {
    if (!agentStates[e.agent]) continue;
    agentStates[e.agent].events++;
    if (['agent_started', 'task_started'].includes(e.event)) agentStates[e.agent].status = 'Running';
    else if (['agent_completed', 'task_completed'].includes(e.event)) agentStates[e.agent].status = 'Completed';
    else if (e.event === 'task_proposed') agentStates[e.agent].status = 'PR ready';
    else if (e.event === 'task_blocked') agentStates[e.agent].status = 'Blocked';
    else if (['agent_failed', 'run_failed'].includes(e.event)) agentStates[e.agent].status = 'Failed';
    else if (['heartbeat', 'watch_started'].includes(e.event)) agentStates[e.agent].status = 'Watching';
    if (e.summary) agentStates[e.agent].summary = e.summary;
  }
  for (const entry of latest?.timeline || []) {
    if (!agentStates[entry.agent]) continue;
    agentStates[entry.agent].status = entry.status === 'failed' ? 'Failed' : 'Completed';
    agentStates[entry.agent].summary = entry.summary || agentStates[entry.agent].summary;
  }
  const taskSource = report || state;
  const tasks = [
    ...(taskSource?.completed || []).map((t) => ({ ...t, outcome: 'Solved', severity: 'Simple' })),
    ...(taskSource?.proposed || []).map((t) => ({ ...t, outcome: 'Proposed in PR', severity: 'Complex' })),
    ...(taskSource?.blocked || []).map((t) => ({ ...t, outcome: 'Extreme approval', severity: 'Extreme' })),
    ...(taskSource?.planned || []).map((t) => ({ ...t, outcome: 'Planned', severity: 'Simple' })),
    ...(taskSource?.queue || []).map((t) => ({ ...(typeof t === 'string' ? { command: t } : t), outcome: 'Queued', severity: 'Waiting' }))
  ];
  if (!tasks.length && latest?.results?.triager?.tasks) {
    for (const t of latest.results.triager.tasks) tasks.push({
      command: t.command, outcome: title(t.decision), severity: t.decision === 'extreme_human_approval' ? 'Extreme' : t.decision === 'propose_in_pr' ? 'Complex' : 'Simple'
    });
  }
  return {
    events, runs, latest, state, counts, ai, aiStatus, severityPoints, severityCounts,
    agents: Object.values(agentStates), tasks,
    severityPointsAll: metrics.severityPoints?.length ? metrics.severityPoints : severityPoints,
    metrics,
    series: metrics.series?.points ? metrics.series : { bucketLabel: '1 min', points: [] },
    heartbeats: metrics.heartbeatCount ?? events.filter((e) => e.event === 'heartbeat').length,
    lastHeartbeat: metrics.lastHeartbeatAt || [...events].reverse().find((e) => e.event === 'heartbeat')?.timestamp || null,
    commitsPulled: events.filter((e) => e.event === 'remote_update').length,
    aiThoughts: report?.aiThoughts?.length ?? state?.aiThoughts?.length ?? latest?.aiThoughts?.length ?? events.filter((e) => e.event === 'ai_thought').length,
    pullRequest: report?.pullRequest || state?.pullRequest || latest?.pullRequest || null,
    status: report?.status || state?.status || latest?.status || runs[0]?.finalStatus || 'idle',
    statusLabel: report?.statusLabel || title(report?.status || state?.status || latest?.status || 'idle'),
    runId: report?.runId || state?.runId || latest?.runId || runs[0]?.runId || null,
    spoken: report?.spokenSummary || '',
    markdown: report?.markdown || '',
    report,
    sonarIssues: report?.scoutExtras?.counts?.sonarIssues ?? state?.scoutExtras?.counts?.sonarIssues ?? latest?.summary?.sonarIssues ?? null,
    brokenLinks: report?.scoutExtras?.counts?.brokenLinks ?? state?.scoutExtras?.counts?.brokenLinks ?? latest?.summary?.brokenLinks ?? null
  };
}

function Change({ value, kind = 'up' }) {
  return <span className={'change ' + kind}>{kind === 'up' ? <ArrowUpRight size={10} /> : <ArrowDownLeft size={10} />} {value}</span>;
}
function Header({ title: heading, subtitle, period, setPeriod, brand, setBrand, onRefresh }) {
  const [open, setOpen] = useState('');
  return <header className="topbar"><div><h1>{heading}</h1>{subtitle && <p>{subtitle}</p>}</div>
    <div className="filters">
      <button className="icon-filter" title="Refresh data" onClick={onRefresh}><RefreshCw size={13} /></button>
      <div className="dropdown-wrap"><button className="filter" onClick={() => setOpen(open === 'period' ? '' : 'period')}><CalendarDays size={13} />{period}<ChevronDown size={12} /></button>
        {open === 'period' && <div className="menu">{['Live data', 'Latest run'].map((x) => <button key={x} onClick={() => { setPeriod(x); setOpen(''); }}>{x}</button>)}</div>}</div>
      <div className="dropdown-wrap"><button className="filter" onClick={() => setOpen(open === 'brand' ? '' : 'brand')}>{brand}<ChevronDown size={12} /></button>
        {open === 'brand' && <div className="menu">{['Boring-Worker'].map((x) => <button key={x} onClick={() => { setBrand(x); setOpen(''); }}>{x}</button>)}</div>}</div>
    </div></header>;
}
function MetricCard({ name, value, change, caption, kind = 'up' }) {
  return <article className="metric-card"><div className="metric-head"><span>{name}</span><Change value={change} kind={kind} /></div>
    <div className="metric-value">{value}</div><div className="metric-foot">{caption}</div></article>;
}
const niceMax = (n) => { if (n <= 4) return 4; const pow = 10 ** Math.floor(Math.log10(n)); return Math.ceil(n / pow) * pow; };
const chartTime = (t) => t ? new Date(t).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
// Main line graph: raw log events bucketed by time (backend series).
// Green = cumulative events, grey = events in each bucket. Same Y unit
// (events), zero buckets stay zero, hover shows exact raw counts.
function ActivityChart({ series }) {
  const points = series.points || [];
  const maxY = niceMax(Math.max(0, ...points.map((p) => Math.max(p.cumEvents, p.events))));
  const px = (i) => points.length < 2 ? 240 : 6 + (i / (points.length - 1)) * 468;
  const py = (v) => 140 - (v / maxY) * 128;
  const line = (key) => points.map((p, i) => `${px(i)},${py(p[key])}`).join(' ');
  const area = points.length > 1 ? `6,140 ${line('events')} 474,140` : '';
  return <svg className="line-chart" viewBox="0 0 480 150" preserveAspectRatio="none" role="img" aria-label="Agent activity over time graph">
    <g className="grid-lines">{[12, 54, 97, 140].map((y) => <line key={y} x1="0" x2="480" y1={y} y2={y} />)}</g>
    {points.length > 1 && <polygon points={area} className="line-area" />}
    {points.length > 1 && <polyline points={line('events')} className="line-muted-strong" />}
    {points.length > 1 && <polyline points={line('cumEvents')} className="line-main" />}
    {points.map((p, i) => <g key={i}>
      <circle cx={px(i)} cy={py(p.cumEvents)} r="7" className="dot-hover"><title>{`${chartTime(p.t)} · ${fmt(p.events)} events this ${series.bucketLabel} · ${fmt(p.cumEvents)} total · ${fmt(p.agentCompleted)} agent completions · ${fmt(p.heartbeats)} heartbeats · tasks solved ${fmt(p.cumSolved)}, proposed ${fmt(p.cumProposed)}, blocked ${fmt(p.cumBlocked)}`}</title></circle>
      {(i === points.length - 1 || p.events === Math.max(...points.map((q) => q.events))) &&
        <circle cx={px(i)} cy={py(p.cumEvents)} r="3.5" className="dot" />}
    </g>)}
    {!points.length && <text x="240" y="80" textAnchor="middle" className="chart-empty">Waiting for first run</text>}
  </svg>;
}
function SeverityChart({ points }) {
  const maxX = Math.max(1, points.length);
  const px = (p) => points.length < 2 ? 240 : ((p.x - 1) / Math.max(1, maxX - 1)) * 462 + 9;
  const py = (p, i) => 140 - p.y * 38 + ((i % 3) - 1) * 3; // slight jitter so same-severity dots stay visible
  // Step line: severity is per task, so hold each value until the next task.
  const step = points.map((p, i) => i === 0 ? `M ${px(p)} ${py(p, i)}` : `H ${px(p)} V ${py(p, i)}`).join(' ');
  return <svg className="line-chart" viewBox="0 0 480 150" preserveAspectRatio="none" role="img" aria-label="Tasks by severity graph">
    <g className="grid-lines">{[26, 64, 102, 140].map((y) => <line key={y} x1="0" x2="480" y1={y} y2={y} />)}</g>
    {points.length > 1 && <path d={step} className="line-main" />}
    {points.map((p, i) => <circle key={i} cx={px(p)} cy={py(p, i)} r="4" className={'dot dot-' + p.severity}><title>{`Task ${p.x}: ${title(p.severity)}${p.command ? ' — ' + p.command : ''}${p.timestamp ? ' · ' + chartTime(p.timestamp) : ''}`}</title></circle>)}
    {!points.length && <text x="240" y="80" textAnchor="middle" className="chart-empty">No tasks yet — waiting</text>}
  </svg>;
}
function Bars({ points }) {
  return <div className="bars">{points.length
    ? points.map((p, i) => <span key={i} title={`Task ${p.x}: ${p.severity}`} style={{ height: `${p.y * 30}%` }} className={p.y === 3 ? 'highlight' : ''} />)
    : null}</div>;
}
function Sidebar({ active, onSelect, collapsed, setCollapsed, onHelp, onSettings }) {
  return <aside className={'sidebar ' + (collapsed ? 'collapsed' : '')}>
    <div className="brand"><span className="brand-mark"><Activity size={15} /></span>{!collapsed && <b>Marigold</b>}
      <button className="collapse" title="Collapse sidebar" onClick={() => setCollapsed(!collapsed)}><PanelLeftClose size={14} /></button></div>
    <nav>{navigation.map(([label, Icon]) => <button key={label} title={collapsed ? label : undefined}
      className={'nav-item ' + (active === label ? 'selected' : '')} onClick={() => onSelect(label)}><Icon size={14} /><span>{label}</span></button>)}</nav>
    <div className="side-bottom">
      <button className="nav-item" onClick={onHelp}><CircleHelp size={14} /><span>Help &amp; Support</span></button>
      <button className="nav-item" onClick={onSettings}><Settings size={14} /><span>Settings</span></button>
    </div></aside>;
}
function statusClass(v) {
  const s = String(v).toLowerCase();
  if (['blocked', 'failed', 'extreme approval', 'rejected'].some((x) => s.includes(x))) return 'status out-of-stock';
  if (['waiting', 'queued', 'planned', 'pending', 'running', 'watching'].some((x) => s.includes(x))) return 'status pending';
  return 'status';
}
function DataTable({ title: heading, columns, rows, onView }) {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState('');
  const filtered = useMemo(() => {
    const result = rows.filter((r) => r.join(' ').toLowerCase().includes(query.toLowerCase()));
    if (sort) result.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    return sort === 'desc' ? [...result].reverse() : result;
  }, [rows, query, sort]);
  const exportRows = () => {
    const csv = [columns, ...filtered].map((row) => row.map((v) => '"' + String(v).replaceAll('"', '""') + '"').join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
    const a = document.createElement('a'); a.href = url; a.download = heading.toLowerCase().replaceAll(' ', '-') + '.csv'; a.click(); URL.revokeObjectURL(url);
  };
  return <section className="panel data-panel"><div className="data-toolbar">
    <div><h2>{heading}</h2><p>{filtered.length} records found</p></div>
    <div className="table-tools">
      <label className="searchbox"><Search size={14} /><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search..." /></label>
      <button className="soft-button" onClick={() => setSort(sort === 'asc' ? 'desc' : 'asc')}><SlidersHorizontal size={13} />{sort === 'desc' ? 'Newest' : 'Sort'}</button>
      <button className="soft-button" onClick={exportRows}><Download size={13} />Export</button>
    </div></div>
    <div className="table-scroll"><table className="records-table"><thead><tr>{columns.map((c) => <th key={c}>{c}</th>)}<th>Actions</th></tr></thead>
      <tbody>{filtered.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j}>{j === r.length - 1 ? <span className={statusClass(v)}>{v}</span> : v}</td>)}
        <td><div className="row-actions"><button title="View details" onClick={() => onView(heading, columns.map((c, j) => `${c}: ${r[j]}`).join('\n'))}><Eye size={14} /></button></div></td></tr>)}</tbody></table>
      {filtered.length === 0 && <div className="empty-state">No data yet. Waiting for a real run.</div>}</div></section>;
}

function Overview({ d, control, onControl, onSpeak, onSelect, onDecision }) {
  const total = (d.counts.solved || 0) + (d.counts.proposed || 0) + (d.counts.blocked || 0) + (d.counts.planned || 0);
  const pct = (n) => total ? `${Math.round((n / total) * 100)}%` : '0%';
  const mix = [['Solved', d.counts.solved || 0], ['Proposed in PR', d.counts.proposed || 0], ['Extreme blocked', d.counts.blocked || 0], ['Planned', d.counts.planned || 0]];
  const maxAgentEvents = Math.max(1, ...d.agents.map((a) => a.events));
  const blockedTask = d.tasks.find((t) => t.severity === 'Extreme');
  return <>
    <div className="metric-grid">
      <MetricCard name="Tasks Solved" value={fmt(d.counts.solved)} change="real" caption={`Run status: ${title(d.status)}`} />
      <MetricCard name="Proposed in PR" value={fmt(d.counts.proposed)} change="real" caption={d.pullRequest?.prUrl ? 'Pull request created' : 'Waiting for PR'} />
      <MetricCard name="Extreme Blocked" value={fmt(d.counts.blocked)} change="gate" kind={d.counts.blocked ? 'down' : 'up'} caption="Human approval only here" />
      <MetricCard name="Queue Remaining" value={fmt(d.counts.remaining ?? d.state?.queue?.length ?? 0)} change="live" caption={d.state?.currentTask ? `Solving: ${d.state.currentTask}` : 'No current task'} />
      <MetricCard name="AI (Ollama)" value={title(d.aiStatus)} change={d.ai?.model || 'qwen2.5:3b'} kind={d.aiStatus === 'failed' ? 'down' : 'up'}
        caption={d.aiStatus === 'failed' ? (d.ai?.lastError || 'AI failed — not solved by fallback') : d.aiStatus === 'working' ? 'AI agents are working' : 'AI waiting to start'} />
    </div>
    <RouterTopology d={d} control={control} />
    <div className="dashboard-grid">
      <section className="panel sales-panel"><div className="panel-head">
        <div><h3>Agent Activity</h3><p>Raw log events per {d.series.bucketLabel} · X: time · Y: events</p></div>
        <div className="big-stats"><div><small><i className="legend" />Total events</small><strong>{fmt(d.series.points.at(-1)?.cumEvents ?? d.metrics.totalEvents ?? 0)}</strong></div>
          <div><small><i className="legend grey" />Per {d.series.bucketLabel}</small><strong>{fmt(Math.max(0, ...d.series.points.map((p) => p.events)))}</strong></div></div></div>
        <div className="chart-labels">{[1, 2 / 3, 1 / 3, 0].map((f) => <span key={f}>{fmt(Math.round(niceMax(Math.max(0, ...d.series.points.map((p) => Math.max(p.cumEvents, p.events)))) * f))}</span>)}</div>
        <ActivityChart series={d.series} />
        <div className="axis-labels"><span>{d.series.points.length ? chartTime(d.series.points[0].t) : 'No events yet'}</span>
          <span>{d.series.points.length > 2 ? chartTime(d.series.points[Math.floor(d.series.points.length / 2)].t) : ''}</span>
          <span>{d.series.points.length ? chartTime(d.series.points.at(-1).t) : 'Waiting'}</span></div>
      </section>
      <section className="panel conversion-panel"><div className="panel-head">
        <div><h3>Agent Handoffs</h3><p>Scout → Triager → Fixer → Verifier → Reporter</p></div>
        <div className="conversion-stat"><small>AI thoughts</small><strong>{fmt(d.aiThoughts)}</strong></div></div>
        <div className="funnel"><div className="funnel-row">{d.agents.flatMap((a) => Array.from({ length: 6 }, (_, i) =>
          <span key={a.id + i} title={`${a.name}: ${a.status}`} style={{ height: `${a.events ? Math.max(8, (a.events / maxAgentEvents) * 100) : 2}%` }} className={a.status === 'Running' || a.status === 'Watching' ? 'highlight' : ''} />))}</div>
          <div className="funnel-pcts">{d.agents.map((a) => <b key={a.id}>{a.name}</b>)}</div></div>
      </section>
      <section className="panel sessions-panel"><h3>Repo Watching</h3>
        <div className="gauge"><svg viewBox="0 0 180 100"><path d="M 13 88 A 77 77 0 0 1 167 88" fill="none" stroke="#e9eceb" strokeWidth="7" strokeLinecap="round" />
          <path d="M 13 88 A 77 77 0 0 1 167 88" fill="none" stroke="#52c58b" strokeWidth="7" strokeLinecap="round" strokeDasharray={`${control?.running ? 215 : 0} 242`} /></svg>
          <strong>{fmt(d.heartbeats)}</strong><span>Heartbeats</span></div>
        <div className="session-foot"><span>{control?.running ? `Watching · run ${dur(d.metrics.runElapsedMs)}` : `Server uptime ${dur(d.metrics.serverUptimeMs)}`}</span><b>{d.lastHeartbeat ? clock(d.lastHeartbeat) : '—'}</b></div>
      </section>
      <section className="panel traffic-panel"><div className="panel-head"><div><h3>Task Mix</h3><p>Real outcomes this run</p></div><b>{fmt(total)}</b></div>
        <div className="traffic-bar">{mix.map(([name, n]) => <span key={name} style={{ flex: total ? Math.max(n, 0.01) : 0 }} />)}</div>
        {mix.map(([name, n]) => <div className="traffic-row" key={name}><span>{name}</span><b>{pct(n)}</b></div>)}
      </section>
      <section className="panel region-panel"><h3>Agent Status</h3>
        {d.agents.map((a) => <div className="region-row" key={a.id}><span>{a.name}</span><b>{a.status}</b></div>)}
      </section>
    </div>
    {blockedTask && <section className="panel" style={{ marginTop: 10 }}><div className="panel-head">
      <div><h3>Extreme approval needed</h3><p>Risky command blocked: {blockedTask.command}. Nothing runs without you.</p></div>
      <div className="table-tools"><button className="soft-button" onClick={() => onDecision(blockedTask.command, 'deny')}>Deny</button>
        <button className="primary-button" onClick={() => onDecision(blockedTask.command, 'allow')}>Allow</button></div></div></section>}
    <div className="country-charts" style={{ marginTop: 10 }}>
      <section className="panel country-chart"><div className="panel-head"><div><h3>Live Activity</h3><p>Latest real agent events</p></div>
        <button className="text-action" onClick={() => onSelect('Live Activity')}>View details <ArrowRight size={13} /></button></div>
        {d.events.slice(-6).reverse().map((e, i) => <div className="region-row" key={i}><span>{(e.agent === 'nightshift' ? 'Marigold' : title(e.agent))} · {e.summary || title(e.event)}</span><b>{clock(e.timestamp)}</b></div>)}
        {!d.events.length && <div className="empty-state">Waiting for first run.</div>}
      </section>
      <section className="panel country-chart"><div className="panel-head"><div><h3>Report &amp; Audio</h3><p>{d.spoken || 'No report yet. Waiting for a real run.'}</p></div></div>
        <div className="table-tools" style={{ marginTop: 16, flexWrap: 'wrap' }}>
          {control?.running
            ? <>{control.paused
              ? <button className="primary-button" onClick={() => onControl('resume')}><Play size={13} />Resume</button>
              : <button className="soft-button" onClick={() => onControl('pause')}><Pause size={13} />Pause</button>}
              <button className="soft-button" onClick={() => onControl('scan_now')}><Radio size={13} />Scan now</button>
              <button className="soft-button" onClick={() => onControl('stop')}><Square size={13} />Stop</button></>
            : <button className="primary-button" onClick={() => onControl('start')}><Play size={13} />Start 6h PR run</button>}
          <button className="soft-button" onClick={onSpeak} disabled={!d.spoken}><Volume2 size={13} />Play summary</button>
          <button className="soft-button" onClick={() => onSelect('Reports')}><FileText size={13} />Report</button>
        </div>
        <div className="session-foot" style={{ marginTop: 18 }}><span>Pull request</span>
          <b>{d.pullRequest?.prUrl ? <a href={d.pullRequest.prUrl} target="_blank" rel="noreferrer">Open PR</a> : title(d.pullRequest?.status || 'not created')}</b></div>
      </section>
    </div>
  </>;
}

function Agents({ d, onView }) {
  const done = d.agents.filter((a) => a.status === 'Completed' || a.status === 'PR ready').length;
  const running = d.agents.filter((a) => ['Running', 'Watching'].includes(a.status)).length;
  return <><div className="section-kpis">
    <MetricCard name="Total Agents" value="5" change="Omega" caption="Scout to Reporter" />
    <MetricCard name="Completed" value={fmt(done)} change="real" caption="From real events" />
    <MetricCard name="Running" value={fmt(running)} change="live" caption={`AI: ${title(d.aiStatus)}`} kind={d.aiStatus === 'failed' ? 'down' : 'up'} />
    <MetricCard name="AI Thoughts" value={fmt(d.aiThoughts)} change={d.ai?.model || 'Ollama'} caption="Agent-to-agent handoffs" />
  </div>
    <DataTable title="Agent Status" columns={['Agent', 'Role', 'Last action', 'Events', 'Duration', 'Status']} onView={onView}
      rows={d.agents.map((a) => [a.name, a.role, a.summary, String(a.events), dur(d.metrics.agentDurationsMs?.[a.id]), a.status])} /></>;
}
function Tasks({ d, onView }) {
  const cards = [['Solved', d.counts.solved || 0, 'Simple fixes applied'], ['Proposed in PR', d.counts.proposed || 0, 'Complex, maintainer reviews'],
    ['Extreme Blocked', d.counts.blocked || 0, 'Needs your approval'], ['Planned / Queued', (d.counts.planned || 0) + (d.counts.remaining || 0), 'Waiting to solve']];
  return <><div className="collection-grid">{cards.map(([name, n, sub], i) =>
    <article className="panel collection-card" key={name}><div className={'collection-art art' + i}><ListChecks size={28} /></div>
      <div className="collection-info"><div><h3>{name}</h3><span>{sub}</span></div><b>{fmt(n)}</b></div>
      <div className="collection-bottom"><span className={statusClass(name)}>{name}</span></div></article>)}</div>
    <DataTable title="All Tasks" columns={['Command', 'From', 'To', 'Severity', 'Status']} onView={onView}
      rows={d.tasks.map((t) => [t.command || '—', t.from || '—', t.to || '—', t.severity, t.outcome])} /></>;
}
function Queue({ d, control, onView }) {
  return <><div className="section-kpis">
    <MetricCard name="Queue Remaining" value={fmt(d.state?.queue?.length ?? d.counts.remaining ?? 0)} change="live" caption={d.state?.currentTask ? `Solving ${d.state.currentTask}` : 'No current task'} />
    <MetricCard name="Heartbeats" value={fmt(d.heartbeats)} change="1 min" caption={d.lastHeartbeat ? `Last ${clock(d.lastHeartbeat)}` : 'No heartbeat yet'} />
    <MetricCard name="Run Runtime" value={dur(d.metrics.runElapsedMs)} change="live" caption={`Server uptime ${dur(d.metrics.serverUptimeMs)} · ${fmt(d.commitsPulled)} commits pulled`} />
    <MetricCard name="Repo Status" value={control?.running ? 'Watching' : title(d.status)} change="real" caption={`Sonar issues: ${d.sonarIssues ?? 'skipped'} · Broken links: ${d.brokenLinks ?? '—'}`} />
  </div>
    <DataTable title="Queue & Repo" columns={['Item', 'Detail', 'Time', 'Status']} onView={onView} rows={[
      ...(d.state?.queue || []).map((t) => [typeof t === 'string' ? t : t.command, 'Queued task', '—', 'Queued']),
      ['Repository', 'Boring-Worker (.)', time(d.state?.startedAt || d.latest?.startedAt), control?.running ? 'Watching' : title(d.status)],
      ['Heartbeat', d.lastHeartbeat ? 'Repo checked' : 'No heartbeat yet', time(d.lastHeartbeat), d.lastHeartbeat ? 'Completed' : 'Waiting'],
      ['SonarQube Scout', d.sonarIssues === null ? 'Skipped (no SONAR_TOKEN)' : `${d.sonarIssues} issues`, '—', d.sonarIssues === null ? 'Waiting' : 'Completed'],
      ['Success rate (all runs)', d.metrics.overallSuccessRate == null ? 'No finished runs yet' : `${Math.round(d.metrics.overallSuccessRate*100)}% (${d.metrics.successfulRuns}/${d.metrics.finishedRuns} runs)`, time(d.metrics.runStartedAt), d.metrics.overallSuccessRate == null ? 'Waiting' : 'Completed'],
      ['Broken links', d.brokenLinks === null ? 'Not checked yet' : `${d.brokenLinks} broken`, '—', d.brokenLinks === null ? 'Waiting' : 'Completed'],
      ['Cloud DB (Supabase)', d.metrics.cloud ? `${title(d.metrics.cloud.state)} · pending ${fmt(d.metrics.cloud.pending)}` : 'Not configured', time(d.metrics.cloud?.lastSyncAt), d.metrics.cloud?.connected ? 'Completed' : 'Waiting']
    ]} /></>;
}
function LiveActivity({ d, onView }) {
  return <><div className="section-kpis">
    <MetricCard name="Events" value={fmt(d.events.length)} change="live" caption="Latest 100 real events" />
    <MetricCard name="Heartbeats" value={fmt(d.heartbeats)} change="real" caption="Repo checks" />
    <MetricCard name="AI Thoughts" value={fmt(d.aiThoughts)} change={title(d.aiStatus)} caption="Ollama handoffs" kind={d.aiStatus === 'failed' ? 'down' : 'up'} />
    <MetricCard name="Run Status" value={title(d.status)} change="real" caption={d.runId || 'No run yet'} />
  </div>
    <DataTable title="Live Activity" columns={['Time', 'Agent', 'Event', 'Summary', 'Status']} onView={onView}
      rows={[...d.events].reverse().map((e) => [clock(e.timestamp), (e.agent === 'nightshift' ? 'Marigold' : title(e.agent)), title(e.event), e.summary || '—', title(e.status || 'completed')])} /></>;
}
function Severity({ d, onOther }) {
  const all = d.metrics.severityCounts || d.severityCounts;
  const rows = [['Simple', all.simple, 'Safe auto-fix'], ['Complex', all.complex, 'Proposed in PR'], ['Extreme', all.extreme, 'Human approval only']];
  const total = rows.reduce((a, r) => a + r[1], 0);
  return <section className="panel market-overview">
    <div className="market-panel-head"><span>Tasks by Severity</span><small>X: number of tasks · Y: severity</small></div>
    <div className="revenue-row"><div><small>Total tasks recorded</small><strong>{fmt(total)}</strong></div>
      <div><small>Solved</small><strong>{fmt(d.counts.solved)}</strong></div></div>
    <div className="stacked">{rows.map(([name, n]) => <i key={name} style={{ flex: total ? Math.max(n, 0.01) : 0 }} />)}</div>
    <SeverityChart points={d.severityPointsAll} />
    <div className="axis-labels"><span>Task 1</span><span>Simple {fmt(all.simple)} · Complex {fmt(all.complex)} · Extreme {fmt(all.extreme)}</span><span>{d.severityPointsAll.length ? `Task ${d.severityPointsAll.length}` : 'No tasks yet'}</span></div>
    <div className="table-scroll"><table className="market-table"><thead><tr>{['Severity', 'Tasks', 'Share', 'Action'].map((t) => <th key={t}>{t}</th>)}</tr></thead>
      <tbody>{rows.map(([name, n, action]) => <tr key={name}><td>{name}</td><td>{fmt(n)}</td><td>{total ? `${Math.round((n / total) * 100)}%` : '0%'}</td><td>{action}</td></tr>)}</tbody></table></div>
    <button className="other-link" onClick={onOther}>View severity detail <ArrowRight size={13} /></button>
  </section>;
}
function SeverityDetail({ d }) {
  const [sel, setSel] = useState('Simple');
  const key = sel.toLowerCase();
  const points = d.severityPointsAll.filter((p) => p.severity === key);
  return <><div className="country-select">{['Simple', 'Complex', 'Extreme'].map((name) =>
    <button key={name} className={'country-pill ' + (sel === name ? 'active' : '')} onClick={() => setSel(name)}>{name}</button>)}</div>
    <div className="country-current"><b>{sel}</b><span>{sel === 'Simple' ? 'Safe auto-fix' : sel === 'Complex' ? 'Proposed in PR' : 'Human approval only'}</span></div>
    <div className="country-metrics">
      <MetricCard name="Tasks" value={fmt(d.severityCounts[key])} change="real" caption="From real task events" />
      <MetricCard name="Solved" value={fmt(d.counts.solved)} change="real" caption="All severities" />
      <MetricCard name="Proposed" value={fmt(d.counts.proposed)} change="PR" caption="Maintainer reviews" />
      <MetricCard name="Blocked" value={fmt(d.counts.blocked)} change="gate" caption="Extreme only" kind={d.counts.blocked ? 'down' : 'up'} />
    </div>
    <div className="country-charts">
      <section className="panel country-chart"><div className="panel-head"><div><h3>{sel} tasks</h3><p>Bar height = severity</p></div></div>
        <Bars points={points} /><div className="axis-labels"><span>First</span><span>Latest</span></div></section>
      <section className="panel country-chart"><div className="panel-head"><div><h3>All tasks by severity</h3><p>X: tasks · Y: severity</p></div></div>
        <SeverityChart points={d.severityPointsAll} /><div className="axis-labels"><span>Task 1</span><span>Latest</span></div></section>
    </div></>;
}
function PullRequest({ d, onView }) {
  const pr = d.pullRequest;
  const cards = [['A', 'PR Status', title(pr?.status || 'not created'), pr?.prUrl ? 'Open for maintainer review' : 'No PR in latest run'],
    ['B', 'Branch', pr?.branch || '—', 'Never pushes to main, never merges'],
    ['C', 'AI Status', title(d.aiStatus), d.ai?.model || 'Ollama qwen2.5:3b']];
  return <><div className="abc-summary">{cards.map(([letter, name, value, sub]) =>
    <article className="panel abc-card" key={letter}><span className={'abc-letter abc' + letter}>{letter}</span>
      <div><h3>{name}</h3><strong>{value}</strong><p>{sub}</p></div></article>)}</div>
    {pr?.prUrl && <p style={{ marginBottom: 10 }}><a href={pr.prUrl} target="_blank" rel="noreferrer"><GitPullRequest size={13} /> Open pull request</a></p>}
    <DataTable title="Pull Request & Runs" columns={['Run', 'Started', 'Mode', 'Solved / Proposed / Blocked', 'Status']} onView={onView}
      rows={d.runs.map((r) => [r.runId, time(r.startedAt), r.mode || '—',
        `${r.counts?.solved ?? '—'} / ${r.counts?.proposed ?? '—'} / ${r.counts?.blocked ?? '—'}`, title(r.finalStatus || 'running')])} /></>;
}
function Reports({ d, onSpeak, onView }) {
  const r = d.report;
  const download = (run) => {
    const md = run?.markdown || d.markdown || d.spoken || 'No report yet.';
    const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
    const a = document.createElement('a'); a.href = url;
    a.download = `marigold-report-${run?.runId || r?.runId || 'latest'}.md`; a.click(); URL.revokeObjectURL(url);
  };
  const success = r?.successRate ?? d.metrics.successRate;
  const runtime = r?.elapsedMs ?? d.metrics.runElapsedMs;
  const cards = [
    [TrendingUp, 'Morning report',
      r ? `${r.statusLabel} · Success rate ${success == null ? '—' : Math.round(success*100)+'%'} (${(d.counts.solved||0)+(d.counts.planned||0)}/${d.counts.totalProcessed ?? 0} solved) · runtime ${dur(runtime)} · updated ${time(r.updatedAt)}${r.finishedAt ? ' · finished ' + time(r.finishedAt) : ''}` : 'No report yet. Waiting for a real run.',
      fmt((d.counts.solved || 0) + (d.counts.proposed || 0)), () => onView('Morning report', d.markdown || 'No report yet. Waiting for a real run.')],
    [Volume2, 'Spoken summary', d.spoken || 'No spoken summary yet', r?.statusLabel || title(d.status), onSpeak],
    [GitPullRequest, 'Pull request', d.pullRequest?.branch || 'No PR branch yet', title(d.pullRequest?.status || 'not created'),
      () => d.pullRequest?.prUrl ? window.open(d.pullRequest.prUrl, '_blank') : onView('Pull request', d.markdown || 'No pull request created in the latest run.')],
    [Bot, 'AI handoffs', 'Ollama agent-to-agent thoughts', fmt(d.aiThoughts),
      () => onView('AI handoffs', (r?.aiThoughts || []).map((t) => `${title(t.agent)}: ${t.thought || t.summary || ''}`).join('\n') || `AI ${d.aiStatus}. No thoughts recorded.`)]
  ];
  return <><div className="report-grid">{cards.map(([Icon, name, sub, value, action]) =>
    <article className="panel report-card" key={name}><div className="report-icon"><Icon size={18} /></div>
      <h3>{name}</h3><p>{sub}</p><strong>{value}</strong>
      <button onClick={action}><FileText size={13} />Open <ArrowRight size={13} /></button></article>)}</div>
    <section className="panel recent-report"><h3>Recent runs</h3>
      {d.runs.map((run) => <div className="region-row" key={run.runId}><span>{run.runId}
        <small>{time(run.startedAt)} · {run.statusLabel || title(run.finalStatus || run.status || 'running')} · {run.summaryLine || ''} · {dur(run.durationMs)}{run.finishedAt ? ' · finished ' + time(run.finishedAt) : ''}</small></span>
        <button className="text-action" onClick={() => download(run)}><Download size={13} /> MD</button></div>)}
      {!d.runs.length && <div className="empty-state">No runs yet.</div>}</section></>;
}
function Modal({ title: heading, onClose, children }) {
  return <div className="modal-backdrop"><button type="button" className="modal-dismiss" aria-label="Close dialog" onClick={onClose} />
    <section className="modal" role="dialog" aria-modal="true" aria-label={heading}><div className="modal-head"><h2>{heading}</h2><button onClick={onClose}><X size={17} /></button></div>{children}</section></div>;
}

export default function App() {
  const [active, setActive] = useState('Overview');
  const [detail, setDetail] = useState(false);
  const [dark, setDark] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [period, setPeriod] = useState('Live data');
  const [brand, setBrand] = useState('Boring-Worker');
  const [repoLink, setRepoLink] = useState('');
  const [repositories, setRepositories] = useState([{ repositoryPath: '.', label: 'Boring-Worker (this repo)' }]);
  const [selectedRepo, setSelectedRepo] = useState(() => { try { return localStorage.getItem('marigold-selected-repo') || '.'; } catch { return '.'; } });
  const [repoStatus, setRepoStatus] = useState('');
  const [modal, setModal] = useState('');
  const [view, setView] = useState(null);
  const [toast, setToast] = useState('');
  const [data, setData] = useState(null);
  const [control, setControl] = useState(null);
  const [error, setError] = useState('');
  const d = useMemo(() => derive(data), [data]);

  const load = useCallback(async (quiet = false) => {
    try {
      const [logs, ctrl, repos] = await Promise.all([
        fetch('/api/logs').then((r) => { if (!r.ok) throw new Error('logs'); return r.json(); }),
        fetch('/api/control/status').then((r) => r.ok ? r.json() : null).catch(() => null),
        fetch('/api/repositories').then((r) => r.ok ? r.json() : null).catch(() => null)
      ]);
      setData(logs); setControl(ctrl); setError('');
      if (repos?.repositories?.length) {
        setRepositories(repos.repositories);
        if (repos.selected && repos.repositories.some((r) => r.repositoryPath === repos.selected)) setSelectedRepo(repos.selected);
      }
      if (!quiet) { setToast('Dashboard data refreshed'); setTimeout(() => setToast(''), 2200); }
    } catch { setError('Cannot reach Marigold server. Start: npm run dashboard'); }
  }, []);
  useEffect(() => { load(true); const id = setInterval(() => load(true), 3000); return () => clearInterval(id); }, [load]);

  const onControl = async (action) => {
    try {
      const res = await fetch('/api/control', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'start' ? { action, hours: 6, repositoryPath: selectedRepo, createPr: true } : { action }) });
      const body = await res.json().catch(() => ({}));
      setToast(body.message || body.error || action); setTimeout(() => setToast(''), 3000); load(true);
    } catch { setToast('Control failed — server not reachable'); setTimeout(() => setToast(''), 3000); }
  };
  const onDecision = async (command, decision) => {
    const res = await fetch('/api/decision', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: d.runId, command, decision }) }).catch(() => null);
    setToast(res?.ok ? `Extreme task ${decision === 'allow' ? 'allowed' : 'denied'}: ${command}` : 'Decision failed');
    setTimeout(() => setToast(''), 3000); load(true);
  };
  const onAddRepo = async () => {
    setRepoStatus('Cloning / updating repository...');
    try {
      const res = await fetch('/api/repositories', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repository: repoLink }) });
      const body = await res.json().catch(() => ({}));
      if (body.repositories?.length) setRepositories(body.repositories);
      if (res.ok && body.repositoryPath) {
        setSelectedRepo(body.repositoryPath);
        try { localStorage.setItem('marigold-selected-repo', body.repositoryPath); } catch { /* private mode */ }
        setRepoLink('');
      }
      setRepoStatus(body.message || body.error || 'Repository add failed');
      load(true);
    } catch { setRepoStatus('Repository add failed — server not reachable'); }
  };
  const onSelectRepo = async (value) => {
    setSelectedRepo(value);
    try { localStorage.setItem('marigold-selected-repo', value); } catch { /* private mode */ }
    const res = await fetch('/api/repositories', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ select: value }) }).catch(() => null);
    setRepoStatus(res?.ok ? `Selected repository: ${value === '.' ? 'Boring-Worker (this repo)' : value}. Start run will use it.` : 'Select failed');
  };
  const onSpeak = () => {
    if (!d.spoken || !window.speechSynthesis) return;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(d.spoken));
  };
  const select = (x) => { setActive(x); setDetail(false); };
  const titles = { Overview: 'Marigold metrics', Agents: 'Agents', Tasks: 'Tasks', Queue: 'Queue & Repo',
    'Live Activity': 'Live Activity', Severity: detail ? 'Severity detail' : 'Severity', 'Pull Request': 'Pull Request', Reports: 'Reports' };
  const subtitles = { Overview: 'Marigold fixes your repo at night. Wake up to a PR.',
    Agents: 'Five Omega agents, Ollama AI brain, synchronous handoffs.',
    Tasks: 'Solved one by one. Unknown proposed in PR. Extreme needs you.',
    Queue: 'Continuous Mode watches the repo and reacts to updates.',
    'Live Activity': 'Real agent events, heartbeat and AI status.',
    Severity: 'X: number of tasks · Y: severity (Simple, Complex, Extreme).',
    'Pull Request': 'Branch and PR only. Never main, never merge.',
    Reports: 'Morning report, spoken summary and run history.' };

  return <main className={'app-shell ' + (dark ? 'dark-mode' : '')}>
    <Sidebar active={active} onSelect={select} collapsed={collapsed} setCollapsed={setCollapsed}
      onHelp={() => setModal('Help & Support')} onSettings={() => setModal('Settings')} />
    <div className="main-content">
      <Header title={titles[active]} subtitle={subtitles[active]} period={period} setPeriod={setPeriod}
        brand={brand} setBrand={setBrand} onRefresh={() => load()} />
      {error && <section className="panel" style={{ marginBottom: 10 }}><h3>Waiting</h3><p>{error}</p></section>}
      {active === 'Overview' ? <Overview d={d} control={control} onControl={onControl} onSpeak={onSpeak} onSelect={select} onDecision={onDecision} />
        : active === 'Agents' ? <Agents d={d} onView={(t, body) => setView({ t, body })} />
        : active === 'Tasks' ? <Tasks d={d} onView={(t, body) => setView({ t, body })} />
        : active === 'Queue' ? <Queue d={d} control={control} onView={(t, body) => setView({ t, body })} />
        : active === 'Live Activity' ? <LiveActivity d={d} onView={(t, body) => setView({ t, body })} />
        : active === 'Severity' ? detail ? <SeverityDetail d={d} /> : <Severity d={d} onOther={() => setDetail(true)} />
        : active === 'Pull Request' ? <PullRequest d={d} onView={(t, body) => setView({ t, body })} />
        : <Reports d={d} onSpeak={onSpeak} onView={(t, body) => setView({ t, body })} />}
      <p style={{ color: '#969c9b', fontSize: 9, marginTop: 14 }}>Built by Raj Mahajan · <a href="https://github.com/RajMahajan-Dev/Boring-Worker" target="_blank" rel="noreferrer">GitHub repo</a></p>
    </div>
    <button className="theme-toggle" title="Toggle theme" onClick={() => setDark(!dark)}>{dark ? '☼' : '◐'}</button>
    {toast && <div className="toast"><Check size={14} />{toast}</div>}
    {view && <Modal title={view.t} onClose={() => setView(null)}>
      <pre style={{ whiteSpace: 'pre-wrap', fontSize: 11, lineHeight: 1.6, maxHeight: '55vh', overflow: 'auto' }}>{view.body}</pre>
      <button className="primary-button modal-done" onClick={() => setView(null)}>Close</button></Modal>}
    {modal && <Modal title={modal} onClose={() => setModal('')}>
      {modal === 'Settings' ? <>
        <p>Customize your Marigold workspace.</p>
        <label className="setting-row">Dark appearance <input type="checkbox" checked={dark} onChange={(e) => setDark(e.target.checked)} /></label>
        <label className="setting-row">Compact sidebar <input type="checkbox" checked={collapsed} onChange={(e) => setCollapsed(e.target.checked)} /></label>
        <label className="setting-row">Repository
          <select className="setting-input" value={selectedRepo} onChange={(e) => onSelectRepo(e.target.value)}>
            {repositories.map((r) => <option key={r.repositoryPath} value={r.repositoryPath}>{r.label}</option>)}
          </select></label>
        <label className="setting-row">Add repository link
          <input className="setting-input" value={repoLink} onChange={(e) => setRepoLink(e.target.value)}
            placeholder="https://github.com/owner/repo" /></label>
        <button className="primary-button" onClick={onAddRepo}>Add repository</button>
        {repoStatus && <p>{repoStatus}</p>}
        <p>Selected: {selectedRepo === '.' ? 'Boring-Worker (this repo)' : selectedRepo}. Start run uses this repository. Public repos clone directly; private repos use your existing git/gh login.</p>
        <button className="primary-button modal-done" onClick={() => setModal('')}>Save settings</button></>
      : <>
        <p>Marigold: five Omega agents fix boring repo tasks overnight and open a PR.</p>
        <div className="help-option"><CircleHelp size={16} /><div><b>How it works</b><small>Scout → Triager → Fixer → Verifier → Reporter, Ollama AI, no fallback.</small></div></div>
        <div className="help-option"><FileText size={16} /><div><b>Repository</b><small>github.com/RajMahajan-Dev/Boring-Worker</small></div></div>
        <button className="primary-button modal-done" onClick={() => setModal('')}>Got it</button></>}
    </Modal>}
  </main>;
}
