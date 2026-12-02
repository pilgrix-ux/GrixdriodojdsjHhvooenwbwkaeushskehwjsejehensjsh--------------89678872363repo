-- Server-only RPC facade for private provider registry tables.
-- These SECURITY DEFINER functions are explicitly unavailable to browser roles.

create or replace function public.grixdroid_provider_upsert_node(
  p_provider_id text,
  p_external_id text,
  p_label text,
  p_node_state text,
  p_capabilities jsonb default '{}'::jsonb,
  p_resource_snapshot jsonb default '{}'::jsonb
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
    provider_id, external_id, label, node_state, capabilities, resource_snapshot, last_seen_at, updated_at
  ) values (
    p_provider_id, p_external_id, left(coalesce(p_label, p_external_id), 120),
    coalesce(p_node_state, 'unknown'), coalesce(p_capabilities, '{}'::jsonb),
    coalesce(p_resource_snapshot, '{}'::jsonb), now(), now()
  )
  on conflict (provider_id, external_id) do update set
    label = excluded.label,
    node_state = excluded.node_state,
    capabilities = excluded.capabilities,
    resource_snapshot = excluded.resource_snapshot,
    last_seen_at = now(),
    updated_at = now()
  returning * into v_row;
  return jsonb_build_object(
    'id', v_row.id, 'provider_id', v_row.provider_id, 'external_id', v_row.external_id,
    'label', v_row.label, 'node_state', v_row.node_state,
    'capabilities', v_row.capabilities, 'resource_snapshot', v_row.resource_snapshot,
    'last_seen_at', v_row.last_seen_at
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
    'resource_snapshot', resource_snapshot, 'last_seen_at', last_seen_at
  ) order by last_seen_at desc nulls last), '[]'::jsonb)
  into v_result
  from grixdroid_private.provider_nodes;
  return v_result;
end;
$$;

create or replace function public.grixdroid_provider_record_usage(
  p_provider_id text,
  p_vcpu_hours numeric default 0,
  p_memory_gib_hours numeric default 0,
  p_storage_gib_hours numeric default 0,
  p_egress_gib numeric default 0,
  p_source text default 'grix-session'
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role text := coalesce(auth.jwt() ->> 'role', '');
  v_id bigint;
begin
  if v_role <> 'service_role' then
    raise exception 'service_role is required' using errcode = '42501';
  end if;
  insert into grixdroid_private.provider_usage (
    provider_id, month_start, vcpu_hours, memory_gib_hours, storage_gib_hours, egress_gib, source
  ) values (
    p_provider_id, date_trunc('month', now())::date,
    greatest(0, coalesce(p_vcpu_hours, 0)), greatest(0, coalesce(p_memory_gib_hours, 0)),
    greatest(0, coalesce(p_storage_gib_hours, 0)), greatest(0, coalesce(p_egress_gib, 0)),
    left(coalesce(p_source, 'grix-session'), 80)
  ) returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.grixdroid_provider_upsert_node(text, text, text, text, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.grixdroid_provider_list_nodes() from public, anon, authenticated;
revoke all on function public.grixdroid_provider_record_usage(text, numeric, numeric, numeric, numeric, text) from public, anon, authenticated;
grant execute on function public.grixdroid_provider_upsert_node(text, text, text, text, jsonb, jsonb) to service_role;
grant execute on function public.grixdroid_provider_list_nodes() to service_role;
grant execute on function public.grixdroid_provider_record_usage(text, numeric, numeric, numeric, numeric, text) to service_role;
