alter table public.monitor_servers
    add column telegram_chat_id bigint,
    add column telegram_pair_hash text unique,
    add column telegram_pair_expires_at timestamptz;

