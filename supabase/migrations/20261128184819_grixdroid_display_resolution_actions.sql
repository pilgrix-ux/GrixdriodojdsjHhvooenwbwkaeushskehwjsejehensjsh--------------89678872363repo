-- Enable only the worker-allowlisted Android display resolutions.
-- The worker independently validates every preset and never accepts raw dimensions.

alter table public.cloud_device_actions
  drop constraint if exists cloud_device_actions_command_check;

alter table public.cloud_device_actions
  add constraint cloud_device_actions_command_check check (
    jsonb_typeof(command) = 'object'
    and command ? 'type'
    and command ->> 'type' in (
      'tap', 'swipe', 'key', 'text', 'rotate',
      'night_mode', 'font_scale', 'fingerprint',
      'install_apk', 'resolution'
    )
    and (
      command ->> 'type' <> 'resolution'
      or coalesce(
        command ->> 'preset' in ('native', '180p', '360p', '480p', '720p', '1080p', '2k'),
        false
      )
    )
  );

comment on constraint cloud_device_actions_command_check on public.cloud_device_actions is
  'Allowlisted Android controls, including native reset and 180p, 360p, 480p, 720p, 1080p Full HD and 2K QHD presets.';
