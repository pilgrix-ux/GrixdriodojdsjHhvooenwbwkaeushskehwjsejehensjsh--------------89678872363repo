-- Persist session deadlines so a scheduler restart cannot lose expiry work.
alter table grixdroid_private.provider_nodes
  add column if not exists session_expires_at timestamptz;

drop function if exists public.grixdroid_provider_upsert_node(text, text, text, text, jsonb, jsonb);

create function public.grixdroid_provider_upsert_node(
  p_provider_id text,
  p_external_id text,
  p_label text,
  p_node_state text,
  p_capabilities jsonb default '{}'::jsonb,
  p_resource_snapshot jsonb default '{}'::jsonb,
  p_session_expires_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role text := coalesce(auth.jwt() ->> 'role', '');
  v_row grixdroid_private.provider_nodes%rowtype;
begin
  if v_role <> 'service_role' then
    raise exception 'service_role is required' using errcode = '42501';
  end if;
  insert into grixdroid_private.provider_nodes (
    provider_id, external_id, label, node_state, capabilities, resource_snapshot,
    session_expires_at, last_seen_at, updated_at
  ) values (
    p_provider_id, p_external_id, left(coalesce(p_label, p_external_id), 120),
    coalesce(p_node_state, 'unknown'), coalesce(p_capabilities, '{}'::jsonb),
    coalesce(p_resource_snapshot, '{}'::jsonb), p_session_expires_at, now(), now()
  )
  on conflict (provider_id, external_id) do update set
    label = excluded.label,
    node_state = excluded.node_state,
    capabilities = excluded.capabilities,
    resource_snapshot = excluded.resource_snapshot,
    session_expires_at = excluded.session_expires_at,
    last_seen_at = now(),
    updated_at = now()
  returning * into v_row;
  return jsonb_build_object(
    'id', v_row.id, 'provider_id', v_row.provider_id, 'external_id', v_row.external_id,
    'label', v_row.label, 'node_state', v_row.node_state,
    'capabilities', v_row.capabilities, 'resource_snapshot', v_row.resource_snapshot,
    'session_expires_at', v_row.session_expires_at, 'last_seen_at', v_row.last_seen_at
  );
end;
$$;

create or replace function public.grixdroid_provider_list_nodes()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role text := coalesce(auth.jwt() ->> 'role', '');
  v_result jsonb;
begin
  if v_role <> 'service_role' then
    raise exception 'service_role is required' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id, 'provider_id', provider_id, 'external_id', external_id, 'label', label,
    'node_state', node_state, 'capabilities', capabilities,
    'resource_snapshot', resource_snapshot, 'session_expires_at', session_expires_at,
    'last_seen_at', last_seen_at
  ) order by last_seen_at desc nulls last), '[]'::jsonb)
  into v_result
  from grixdroid_private.provider_nodes;
  return v_result;
end;
$$;

revoke all on function public.grixdroid_provider_upsert_node(text, text, text, text, jsonb, jsonb, timestamptz) from public, anon, authenticated;
revoke all on function public.grixdroid_provider_list_nodes() from public, anon, authenticated;
grant execute on function public.grixdroid_provider_upsert_node(text, text, text, text, jsonb, jsonb, timestamptz) to service_role;
grant execute on function public.grixdroid_provider_list_nodes() to service_role;
