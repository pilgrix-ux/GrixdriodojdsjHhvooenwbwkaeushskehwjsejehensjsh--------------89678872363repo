begin;

alter table public.cloud_devices
  drop constraint if exists cloud_devices_device_model_check;

alter table public.cloud_devices
  add constraint cloud_devices_device_model_check
  check (device_model = any (array[
    'pixel_6', 'pixel_6_pro', 'pixel_7', 'pixel_7_pro', 'pixel_8', 'pixel_8_pro',
    'pixel_9', 'pixel_9_pro', 'samsung_galaxy_s22', 'samsung_galaxy_s23',
    'samsung_galaxy_s24', 'samsung_galaxy_s24_ultra', 'oppo_find_x8_pro',
    'xiaomi_14_ultra', 'tecno_spark_30c'
  ]::text[]));

create table if not exists grixdroid_private.phone_worker_pairings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  pairing_code_hash text not null unique check (pairing_code_hash ~ '^[0-9a-f]{64}$'),
  device_name text not null check (char_length(btrim(device_name)) between 2 and 40),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists phone_worker_pairings_user_expiry_idx
  on grixdroid_private.phone_worker_pairings (user_id, expires_at desc);

create table if not exists grixdroid_private.phone_workers (
  device_id uuid primary key references public.cloud_devices(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid not null references public.cloud_device_sessions(id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  manufacturer text not null default 'Android',
  model text not null default 'Android phone',
  android_release text,
  status text not null default 'paired' check (status in ('paired', 'revoked')),
  last_seen_at timestamptz,
  created_at timestamptz not null default now()
);

alter table grixdroid_private.phone_worker_pairings enable row level security;
alter table grixdroid_private.phone_workers enable row level security;
revoke all on grixdroid_private.phone_worker_pairings from public, anon, authenticated;
revoke all on grixdroid_private.phone_workers from public, anon, authenticated;
grant usage on schema grixdroid_private to service_role;
grant all on grixdroid_private.phone_worker_pairings to service_role;
grant all on grixdroid_private.phone_workers to service_role;

create or replace function public.grixdroid_create_phone_pairing(
  p_user_id uuid,
  p_code_hash text,
  p_device_name text,
  p_expires_at timestamptz
)
returns timestamptz
language plpgsql
security definer
set search_path = pg_catalog, public, grixdroid_private, auth, pg_temp
as $$
begin
  if (auth.jwt() ->> 'role') is distinct from 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;
  if p_user_id is null or p_code_hash !~ '^[0-9a-f]{64}$'
     or char_length(btrim(p_device_name)) not between 2 and 40
     or p_expires_at <= now() or p_expires_at > now() + interval '10 minutes' then
    raise exception 'invalid_phone_pairing_request' using errcode = '22023';
  end if;

  delete from grixdroid_private.phone_worker_pairings
  where expires_at < now() - interval '1 day';

  insert into grixdroid_private.phone_worker_pairings (
    user_id, pairing_code_hash, device_name, expires_at
  ) values (p_user_id, p_code_hash, p_device_name, p_expires_at);

  return p_expires_at;
end;
$$;

create or replace function public.grixdroid_exchange_phone_pairing(
  p_code_hash text,
  p_device_name text,
  p_manufacturer text,
  p_model text,
  p_android_release text,
  p_token_hash text
)
returns table(device_id uuid, session_id uuid, user_id uuid)
language plpgsql
security definer
set search_path = pg_catalog, public, grixdroid_private, auth, pg_temp
as $$
declare
  v_pairing grixdroid_private.phone_worker_pairings%rowtype;
  v_device_id uuid;
  v_session_id uuid;
begin
  if (auth.jwt() ->> 'role') is distinct from 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;
  if p_code_hash !~ '^[0-9a-f]{64}$' or p_token_hash !~ '^[0-9a-f]{64}$'
     or char_length(btrim(p_device_name)) not between 2 and 40 then
    raise exception 'invalid_phone_pairing_request' using errcode = '22023';
  end if;

  select * into v_pairing
  from grixdroid_private.phone_worker_pairings
  where pairing_code_hash = p_code_hash
    and consumed_at is null
    and expires_at > now()
  for update;

  if not found then
    raise exception 'pairing_code_expired_or_used' using errcode = 'P0001';
  end if;

  update grixdroid_private.phone_worker_pairings
  set consumed_at = now()
  where id = v_pairing.id;

  insert into public.cloud_devices (
    user_id, name, profile, android_release, state, storage_state,
    storage_bytes, device_model, stream_state
  ) values (
    v_pairing.user_id, p_device_name, 'standard', nullif(p_android_release, ''),
    'running', 'pending', 0, 'tecno_spark_30c', 'starting'
  ) returning id into v_device_id;

  insert into public.cloud_device_sessions (
    user_id, device_id, state, started_at, last_seen_at, expires_at
  ) values (
    v_pairing.user_id, v_device_id, 'connected', now(), now(), now() + interval '2 minutes'
  ) returning id into v_session_id;

  insert into grixdroid_private.phone_workers (
    device_id, user_id, session_id, token_hash, manufacturer, model, android_release
  ) values (
    v_device_id, v_pairing.user_id, v_session_id, p_token_hash,
    left(coalesce(nullif(btrim(p_manufacturer), ''), 'Android'), 40),
    left(coalesce(nullif(btrim(p_model), ''), 'Android phone'), 80),
    nullif(left(coalesce(p_android_release, ''), 16), '')
  );

  return query select v_device_id, v_session_id, v_pairing.user_id;
end;
$$;

create or replace function public.grixdroid_heartbeat_phone_worker(
  p_token_hash text,
  p_stream_state text default 'ready'
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public, grixdroid_private, auth, pg_temp
as $$
declare
  v_worker grixdroid_private.phone_workers%rowtype;
begin
  if (auth.jwt() ->> 'role') is distinct from 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;
  if p_token_hash !~ '^[0-9a-f]{64}$' or p_stream_state not in ('starting', 'ready', 'error') then
    raise exception 'invalid_phone_worker_heartbeat' using errcode = '22023';
  end if;

  select * into v_worker
  from grixdroid_private.phone_workers
  where token_hash = p_token_hash and status = 'paired'
  for update;
  if not found then return false; end if;

  update public.cloud_device_sessions
  set last_seen_at = now(), expires_at = now() + interval '2 minutes'
  where id = v_worker.session_id
    and device_id = v_worker.device_id
    and user_id = v_worker.user_id
    and state = 'connected';
  if not found then return false; end if;

  update public.cloud_devices
  set state = 'running', stream_state = p_stream_state, updated_at = now()
  where id = v_worker.device_id and user_id = v_worker.user_id;

  update grixdroid_private.phone_workers
  set last_seen_at = now()
  where device_id = v_worker.device_id;

  return true;
end;
$$;

create or replace function public.grixdroid_list_phone_workers_for_user(p_user_id uuid)
returns table(
  device_id uuid,
  device_name text,
  manufacturer text,
  model text,
  android_release text,
  state text,
  stream_state text,
  session_id uuid,
  session_state text,
  expires_at timestamptz,
  last_seen_at timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog, public, grixdroid_private, auth, pg_temp
as $$
begin
  if (auth.jwt() ->> 'role') is distinct from 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;
  return query
    select d.id, d.name, p.manufacturer, p.model, d.android_release,
           d.state, d.stream_state, s.id, s.state, s.expires_at, s.last_seen_at
    from grixdroid_private.phone_workers p
    join public.cloud_devices d on d.id = p.device_id and d.user_id = p.user_id
    join public.cloud_device_sessions s on s.id = p.session_id
      and s.device_id = p.device_id and s.user_id = p.user_id
    where p.user_id = p_user_id and p.status = 'paired'
    order by d.created_at desc;
end;
$$;

create or replace function public.grixdroid_revoke_phone_worker(
  p_device_id uuid,
  p_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public, grixdroid_private, auth, pg_temp
as $$
declare
  v_session_id uuid;
begin
  if (auth.jwt() ->> 'role') is distinct from 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;
  update grixdroid_private.phone_workers
  set status = 'revoked'
  where device_id = p_device_id and user_id = p_user_id and status = 'paired'
  returning session_id into v_session_id;
  if not found then return false; end if;

  update public.cloud_device_sessions
  set state = 'disconnected', expires_at = now(), last_seen_at = now()
  where id = v_session_id and device_id = p_device_id and user_id = p_user_id;
  update public.cloud_devices
  set state = 'stopped', stream_state = 'disabled', updated_at = now()
  where id = p_device_id and user_id = p_user_id;
  return true;
end;
$$;

revoke all on function public.grixdroid_create_phone_pairing(uuid, text, text, timestamptz) from public, anon, authenticated;
revoke all on function public.grixdroid_exchange_phone_pairing(text, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.grixdroid_heartbeat_phone_worker(text, text) from public, anon, authenticated;
revoke all on function public.grixdroid_list_phone_workers_for_user(uuid) from public, anon, authenticated;
revoke all on function public.grixdroid_revoke_phone_worker(uuid, uuid) from public, anon, authenticated;

grant execute on function public.grixdroid_create_phone_pairing(uuid, text, text, timestamptz) to service_role;
grant execute on function public.grixdroid_exchange_phone_pairing(text, text, text, text, text, text) to service_role;
grant execute on function public.grixdroid_heartbeat_phone_worker(text, text) to service_role;
grant execute on function public.grixdroid_list_phone_workers_for_user(uuid) to service_role;
grant execute on function public.grixdroid_revoke_phone_worker(uuid, uuid) to service_role;

commit;
