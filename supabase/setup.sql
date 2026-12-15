create table public.monitor_servers (
    id uuid primary key default gen_random_uuid(),
    label text not null,
    push_token_hash text not null unique check (push_token_hash ~ '^[a-f0-9]{64}$'),
    operator_token_hash text unique check (operator_token_hash ~ '^[a-f0-9]{64}$'),
    pull_url text,
    pull_token text check (pull_token ~ '^[a-f0-9]{64}$'),
    last_push_at timestamptz,
    last_push_report jsonb,
    last_pull_at timestamptz,
    last_pull_report jsonb,
    check ((pull_url is null) = (pull_token is null))
);

alter table public.monitor_servers enable row level security;
revoke all on public.monitor_servers from public, anon, authenticated;
grant select, update on public.monitor_servers to service_role;

