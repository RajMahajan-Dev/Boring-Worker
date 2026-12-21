-- Marigold cloud history (Supabase free Postgres).
-- Paste this whole file once in Supabase Dashboard -> SQL Editor -> Run.
-- Security: use the service_role key only in local .env (never commit it,
-- never put it in frontend code). service_role bypasses RLS.
-- The anon key may only insert/update (no select/delete), as a fallback.

create table if not exists public.marigold_events (
  id text primary key,
  run_id text,
  ts timestamptz not null default now(),
  type text not null,
  agent text,
  status text,
  command text,
  severity text,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists marigold_events_run_ts_idx on public.marigold_events (run_id, ts);
create index if not exists marigold_events_type_ts_idx on public.marigold_events (type, ts);
create index if not exists marigold_events_severity_idx on public.marigold_events (severity);

create table if not exists public.marigold_runs (
  id text primary key,
  started_at timestamptz,
  finished_at timestamptz,
  status text,
  mode text,
  repository_path text,
  counts jsonb not null default '{}'::jsonb,
  pull_request jsonb,
  ai_status jsonb,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
create index if not exists marigold_runs_started_idx on public.marigold_runs (started_at desc);

create table if not exists public.marigold_tasks (
  id text primary key,
  run_id text,
  command text not null,
  status text,
  decision text,
  severity text,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
create index if not exists marigold_tasks_run_idx on public.marigold_tasks (run_id);
create index if not exists marigold_tasks_severity_idx on public.marigold_tasks (severity);

create table if not exists public.marigold_reports (
  id text primary key,
  run_id text,
  status text,
  spoken_summary text,
  markdown text,
  pull_request jsonb,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
create index if not exists marigold_reports_run_idx on public.marigold_reports (run_id);

alter table public.marigold_events enable row level security;
alter table public.marigold_runs enable row level security;
alter table public.marigold_tasks enable row level security;
alter table public.marigold_reports enable row level security;

-- Anon fallback: write-only (insert + update for upsert), never read/delete.
do $$
declare t text;
begin
  foreach t in array array['marigold_events','marigold_runs','marigold_tasks','marigold_reports'] loop
    execute format('drop policy if exists %I on public.%I', t || '_anon_insert', t);
    execute format('drop policy if exists %I on public.%I', t || '_anon_update', t);
    execute format('create policy %I on public.%I for insert to anon with check (true)', t || '_anon_insert', t);
    execute format('create policy %I on public.%I for update to anon using (true) with check (true)', t || '_anon_update', t);
    execute format('grant insert, update on public.%I to anon', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;
