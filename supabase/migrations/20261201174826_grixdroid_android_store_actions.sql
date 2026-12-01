ALTER TABLE public.cloud_device_actions
  DROP CONSTRAINT IF EXISTS cloud_device_actions_command_check;

ALTER TABLE public.cloud_device_actions
  ADD CONSTRAINT cloud_device_actions_command_check CHECK (
    jsonb_typeof(command) = 'object'
    AND command ? 'type'
    AND (command ->> 'type') = ANY (ARRAY[
      'tap', 'swipe', 'key', 'text', 'rotate', 'night_mode',
      'font_scale', 'fingerprint', 'install_apk', 'resolution', 'open_app_store'
    ])
    AND (
      (command ->> 'type') <> 'resolution'
      OR COALESCE(
        (command ->> 'preset') = ANY (ARRAY['native', '180p', '360p', '480p', '720p', '1080p', '2k']),
        false
      )
    )
    AND (
      (command ->> 'type') <> 'open_app_store'
      OR COALESCE((command ->> 'store') = ANY (ARRAY['google_play', 'fdroid']), false)
    )
  );
