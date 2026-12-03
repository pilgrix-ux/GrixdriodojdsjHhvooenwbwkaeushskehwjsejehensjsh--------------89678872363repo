-- Allow Nredroid as a registered provider in the private inventory and usage ledger.
-- The host must still enroll and pass health/readiness checks before a device is usable.
alter table grixdroid_private.provider_nodes
  drop constraint if exists provider_nodes_provider_id_check;
alter table grixdroid_private.provider_nodes
  add constraint provider_nodes_provider_id_check
  check (provider_id in ('freestyle', 'instabox', 'gratisvps', 'github-emuly', 'nredroid'));

alter table grixdroid_private.provider_usage
  drop constraint if exists provider_usage_provider_id_check;
alter table grixdroid_private.provider_usage
  add constraint provider_usage_provider_id_check
  check (provider_id in ('freestyle', 'instabox', 'gratisvps', 'github-emuly', 'nredroid'));

comment on column grixdroid_private.provider_nodes.provider_id is
  'Provider identifier. nredroid is an independently enrolled Linux/Docker host, not a hosted compute service.';
