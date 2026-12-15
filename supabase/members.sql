alter table public.monitor_servers
  add column canonical_id uuid references public.monitor_servers(id);
create index monitor_canonical on public.monitor_servers(canonical_id);

create table public.monitor_members (
  server_id uuid references public.monitor_servers(id) on delete cascade,
  chat_id bigint not null,
  alias text not null default '',
  favorite boolean not null default false,
  compact boolean not null default false,
  tehran boolean not null default true,
  threshold smallint not null default 85 check (threshold in (70,80,85,90,95)),
  cpu boolean not null default true,
  memory boolean not null default true,
  disk boolean not null default true,
  primary key (server_id,chat_id)
);
create index monitor_by_chat on public.monitor_members(chat_id);
create table public.monitor_invites (
  hash text primary key,
  server_id uuid not null references public.monitor_servers(id) on delete cascade,
  expires_at timestamptz not null default now() + interval '10 minutes'
);
create index monitor_invite_server on public.monitor_invites(server_id);
alter table public.monitor_members enable row level security;
alter table public.monitor_invites enable row level security;
revoke all on public.monitor_members,public.monitor_invites from public,anon,authenticated;
grant select,insert,update,delete on public.monitor_members,public.monitor_invites to service_role;

insert into public.monitor_members(server_id,chat_id)
select id,telegram_chat_id from public.monitor_servers where telegram_chat_id is not null;

-- A server credential is checked by the Edge Function before issuing an invitation.
create function public.monitor_invite(p_key text,p_label text,p_hash text)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare target uuid;
begin
  perform pg_advisory_xact_lock(147795,1);
  select coalesce(canonical_id,id) into target from public.monitor_servers
    where push_token_hash=p_key;
  if target is null then
    if not public.monitor_enroll(p_label,p_key,p_hash) then return null; end if;
    select id into target from public.monitor_servers where push_token_hash=p_key;
  end if;
  delete from public.monitor_invites where expires_at <= now();
  if (select count(*) from public.monitor_invites where server_id=target) >= 20 then return null; end if;
  update public.monitor_servers set telegram_pair_expires_at=now()+interval '10 minutes',
    telegram_pair_hash=null where id=target and telegram_chat_id is null and operator_token_hash is null;
  insert into public.monitor_invites(hash,server_id) values (p_hash,target);
  return target;
end;
$$;

create function public.monitor_join(p_hash text,p_chat bigint,p_alias text)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare target uuid;
begin
  perform pg_advisory_xact_lock(147795,1);
  delete from public.monitor_invites where hash=p_hash and expires_at>now() returning server_id into target;
  if target is null then
    select id into target from public.monitor_servers
      where telegram_pair_hash=p_hash and telegram_pair_expires_at>now() and telegram_chat_id is null;
  end if;
  if target is null then return null; end if;
  update public.monitor_servers set telegram_chat_id=coalesce(telegram_chat_id,p_chat),
    telegram_pair_hash=null,telegram_pair_expires_at=null where id=target;
  insert into public.monitor_members(server_id,chat_id,alias) values (target,p_chat,p_alias)
    on conflict(server_id,chat_id) do update set alias=excluded.alias;
  return target;
end;
$$;
revoke all on function public.monitor_invite(text,text,text),public.monitor_join(text,bigint,text) from public,anon,authenticated;
grant execute on function public.monitor_invite(text,text,text),public.monitor_join(text,bigint,text) to service_role;
