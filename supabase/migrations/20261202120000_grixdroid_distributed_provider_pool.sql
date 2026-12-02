-- Distributed provider registry for GRIXDroid.
-- Provider credentials and runtime handles never enter this schema.
-- All tables remain private and service-role-only.

create table if not exists grixdroid_private.provider_nodes (
  id uuid primary key default gen_random_uuid(),
  provider_id text not null check (provider_id in ('freestyle', 'instabox', 'gratisvps', 'github-emuly')),
  external_id text not null,
  label text not null,
  node_state text not null default 'unknown'
    check (node_state in ('unknown', 'provisioning', 'ready', 'busy', 'paused', 'stopped', 'cooldown', 'unhealthy', 'disabled')),
  capabilities jsonb not null default '{}'::jsonb,
  resource_snapshot jsonb not null default '{}'::jsonb,
  last_seen_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(provider_id, external_id)
);

create table if not exists grixdroid_private.provider_usage (
  id bigint generated always as identity primary key,
  provider_id text not null check (provider_id in ('freestyle', 'instabox', 'gratisvps', 'github-emuly')),
  month_start date not null,
  vcpu_hours numeric(12,4) not null default 0 check (vcpu_hours >= 0),
  memory_gib_hours numeric(12,4) not null default 0 check (memory_gib_hours >= 0),
  storage_gib_hours numeric(12,4) not null default 0 check (storage_gib_hours >= 0),
  egress_gib numeric(12,4) not null default 0 check (egress_gib >= 0),
  source text not null default 'grix-session',
  created_at timestamptz not null default now()
);

create index if not exists provider_nodes_provider_state_idx
  on grixdroid_private.provider_nodes(provider_id, node_state, last_seen_at desc);
create index if not exists provider_usage_month_provider_idx
  on grixdroid_private.provider_usage(provider_id, month_start desc);

alter table grixdroid_private.provider_nodes enable row level security;
alter table grixdroid_private.provider_usage enable row level security;
revoke all on table grixdroid_private.provider_nodes from public, anon, authenticated;
revoke all on table grixdroid_private.provider_usage from public, anon, authenticated;
grant all on table grixdroid_private.provider_nodes to service_role;
grant all on table grixdroid_private.provider_usage to service_role;

comment on table grixdroid_private.provider_nodes is
  'Private inventory of externally provisioned compute nodes. A registered device target is not a guaranteed running Android device.';
comment on table grixdroid_private.provider_usage is
  'Monthly resource usage and reservations by provider; reconcile with each provider account before provisioning.';
