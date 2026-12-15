create function public.monitor_enroll(p_label text, p_push_hash text, p_pair_hash text)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
    perform pg_catalog.pg_advisory_xact_lock(147795, 1);

    delete from public.monitor_servers
    where telegram_chat_id is null
      and operator_token_hash is null
      and telegram_pair_expires_at < now();

    if exists (
        select 1 from public.monitor_servers
        where push_token_hash = p_push_hash
          and telegram_pair_hash = p_pair_hash
          and telegram_pair_expires_at > now()
    ) then
        return true;
    end if;

    if (select count(*) from public.monitor_servers
        where telegram_chat_id is null and operator_token_hash is null
          and telegram_pair_expires_at > now()) >= 100 then
        return false;
    end if;

    insert into public.monitor_servers
        (label, push_token_hash, telegram_pair_hash, telegram_pair_expires_at)
    values (p_label, p_push_hash, p_pair_hash, now() + interval '10 minutes')
    on conflict do nothing;
    return found;
end;
$$;

revoke all on function public.monitor_enroll(text, text, text) from public, anon, authenticated;
grant execute on function public.monitor_enroll(text, text, text) to service_role;
grant insert, delete on public.monitor_servers to service_role;

