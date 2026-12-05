import './phone-worker.css';

type PhoneDevice = {
  device_id: string;
  device_name: string;
  manufacturer: string;
  model: string;
  android_release: string | null;
  state: string;
  stream_state: string;
  session_id: string;
  session_state: string;
  expires_at: string | null;
  last_seen_at: string | null;
};

type PhoneDevicesResponse = { devices?: PhoneDevice[] };
type PairingResponse = { code: string; expiresAt: string; expiresInSeconds: number };
type ViewerTokenResponse = { token: string; expiresAt: string };

const PHONE_API = '/api/phone-worker';

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  label?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (label !== undefined) node.textContent = label;
  return node;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : 'The phone connection request failed.';
}

export function mountPhoneWorker(
  container: HTMLElement,
  getAccessToken: () => Promise<string>,
): void {
  const card = element('section', 'grix-phone-worker-card');
  card.setAttribute('aria-label', 'Personal Android phone connection');
  card.innerHTML = [
    '<div class="grix-phone-worker-head">',
    '  <div><span class="grix-phone-worker-eyebrow">PERSONAL DEVICE</span><h3>Connect your Android phone</h3><p>Pair the GRIXDroid Worker app to show your own phone screen inside this workspace.</p></div>',
    '  <span class="grix-phone-worker-status" id="grix-phone-worker-status" data-state="offline"><i></i><span>Not connected</span></span>',
    '</div>',
    '<div class="grix-phone-worker-actions"><button class="grix-phone-worker-button primary" id="grix-phone-worker-pair" type="button">Generate pairing code</button><button class="grix-phone-worker-button danger" id="grix-phone-worker-unpair" type="button" hidden>Unpair phone</button></div>',
    '<div class="grix-phone-worker-pairing" id="grix-phone-worker-pairing" hidden><div><span>PAIRING CODE</span><strong id="grix-phone-worker-code">--------</strong><small id="grix-phone-worker-expiry">Expires in 5 minutes</small></div><p>Open GRIXDroid Phone Worker on your Android phone, enter this code, and tap Pair phone. Keep this page open.</p></div>',
    '<div class="grix-phone-worker-message" id="grix-phone-worker-message" role="status">Generate a code to securely pair your Android phone. Your phone will ask you to approve screen sharing before anything is sent.</div>',
    '<div class="grix-phone-worker-device" id="grix-phone-worker-device" hidden>',
    '  <div class="grix-phone-worker-device-info"><div><strong id="grix-phone-worker-name">Android phone</strong><span id="grix-phone-worker-meta">Waiting for screen sharing</span></div><span class="grix-phone-worker-live" id="grix-phone-worker-live">OFFLINE</span></div>',
    '  <div class="grix-phone-worker-screen"><img id="grix-phone-worker-image" alt="Live screen from your paired Android phone. Tap or swipe to control it." draggable="false" hidden><div class="grix-phone-worker-placeholder" id="grix-phone-worker-placeholder"><span class="grix-phone-worker-phone">▯</span><strong>Your Android screen will appear here</strong><span>Open the GRIXDroid Worker app and start screen sharing.</span></div></div>',
    '  <div class="grix-phone-worker-nav"><button type="button" data-phone-key="BACK" disabled>Back</button><button type="button" data-phone-key="HOME" disabled>Home</button><button type="button" data-phone-key="RECENTS" disabled>Recent apps</button></div>',
    '</div>',
    '<p class="grix-phone-worker-footnote">Tap or swipe the live screen to control your phone. Enable the GRIXDroid Remote Control accessibility service in the phone app first. Android keeps a visible screen-sharing notification and you can stop sharing at any time.</p>',
  ].join('');
  container.prepend(card);

  const get = <T extends HTMLElement>(selector: string): T => {
    const node = card.querySelector<T>(selector);
    if (!node) throw new Error('Missing phone-worker element: ' + selector);
    return node;
  };
  const status = get<HTMLElement>('#grix-phone-worker-status');
  const statusText = get<HTMLElement>('#grix-phone-worker-status span');
  const message = get<HTMLElement>('#grix-phone-worker-message');
  const pairButton = get<HTMLButtonElement>('#grix-phone-worker-pair');
  const unpairButton = get<HTMLButtonElement>('#grix-phone-worker-unpair');
  const pairing = get<HTMLElement>('#grix-phone-worker-pairing');
  const code = get<HTMLElement>('#grix-phone-worker-code');
  const expiry = get<HTMLElement>('#grix-phone-worker-expiry');
  const devicePanel = get<HTMLElement>('#grix-phone-worker-device');
  const deviceName = get<HTMLElement>('#grix-phone-worker-name');
  const deviceMeta = get<HTMLElement>('#grix-phone-worker-meta');
  const liveLabel = get<HTMLElement>('#grix-phone-worker-live');
  const image = get<HTMLImageElement>('#grix-phone-worker-image');
  const placeholder = get<HTMLElement>('#grix-phone-worker-placeholder');

  let currentDevice: PhoneDevice | null = null;
  let viewerToken = '';
  let viewerTokenExpiresAt = 0;
  let imageUrl = '';
  let pollingDevices = false;
  let fetchingFrame = false;
  let pairingInProgress = false;
  let disposed = false;

  function showMessage(text: string, kind: 'info' | 'success' | 'error' = 'info'): void {
    message.textContent = text;
    message.dataset.kind = kind;
    message.hidden = false;
  }

  function setStatus(label: string, state: 'online' | 'offline' | 'pending' | 'error'): void {
    status.dataset.state = state;
    statusText.textContent = label;
  }

  function clearImage(): void {
    image.hidden = true;
    image.removeAttribute('src');
    placeholder.hidden = false;
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = '';
  }

  function showDevice(device: PhoneDevice | null, online: boolean): void {
    currentDevice = device;
    if (!device) {
      devicePanel.hidden = true;
      unpairButton.hidden = true;
      card.querySelectorAll<HTMLButtonElement>('[data-phone-key]').forEach(button => { button.disabled = true; });
      viewerToken = '';
      viewerTokenExpiresAt = 0;
      clearImage();
      setStatus('Not connected', 'offline');
      return;
    }
    devicePanel.hidden = false;
    unpairButton.hidden = false;
    deviceName.textContent = device.device_name || device.model || 'Android phone';
    deviceMeta.textContent = [
      device.manufacturer,
      device.model,
      device.android_release ? 'Android ' + device.android_release : '',
    ].filter(Boolean).join(' · ');
    card.querySelectorAll<HTMLButtonElement>('[data-phone-key]').forEach(button => { button.disabled = !online; });
    liveLabel.textContent = online ? 'SCREEN SHARING' : 'OFFLINE';
    liveLabel.dataset.state = online ? 'online' : 'offline';
    setStatus(online ? 'Phone online' : 'Phone paired · offline', online ? 'online' : 'offline');
    if (!online) {
      viewerToken = '';
      viewerTokenExpiresAt = 0;
      clearImage();
    }
  }

  async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await getAccessToken();
    const headers = new Headers(init.headers);
    headers.set('Authorization', 'Bearer ' + token);
    if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    let response: Response;
    try {
      response = await fetch(PHONE_API + path, { ...init, headers, cache: 'no-store' });
    } catch {
      throw new Error('The phone connection service could not be reached. Try again in a moment.');
    }
    const payload = response.status === 204 ? null : await response.json().catch(() => null) as { error?: string } | null;
    if (!response.ok) throw new Error(payload?.error || 'The phone connection request failed (' + response.status + ').');
    return payload as T;
  }

  async function refreshViewerToken(): Promise<void> {
    if (!currentDevice) return;
    const result = await api<ViewerTokenResponse>('/v1/phone/viewer-token', {
      method: 'POST',
      body: JSON.stringify({ deviceId: currentDevice.device_id }),
    });
    viewerToken = result.token;
    viewerTokenExpiresAt = Date.parse(result.expiresAt);
  }

  async function pollSnapshot(): Promise<void> {
    if (disposed || fetchingFrame || !currentDevice || status.dataset.state !== 'online') return;
    fetchingFrame = true;
    try {
      if (!viewerToken || viewerTokenExpiresAt - Date.now() < 20_000) await refreshViewerToken();
      const response = await fetch(
        PHONE_API + '/v1/phone/snapshot?deviceId=' + encodeURIComponent(currentDevice.device_id) + '&t=' + Date.now(),
        { headers: { Authorization: 'Bearer ' + viewerToken }, cache: 'no-store' },
      );
      if (response.status === 401) {
        viewerToken = '';
        viewerTokenExpiresAt = 0;
        return;
      }
      if (response.status === 204) return;
      if (!response.ok) throw new Error('The phone screen could not be loaded.');
      const blob = await response.blob();
      if (!blob.size) return;
      const nextUrl = URL.createObjectURL(blob);
      const previousUrl = imageUrl;
      imageUrl = nextUrl;
      image.src = nextUrl;
      image.hidden = false;
      placeholder.hidden = true;
      if (previousUrl) URL.revokeObjectURL(previousUrl);
      const timestamp = Number(response.headers.get('X-Frame-Timestamp') || 0);
      if (timestamp && Date.now() - timestamp > 8_000) {
        liveLabel.textContent = 'SCREEN STALE';
        liveLabel.dataset.state = 'pending';
      } else {
        liveLabel.textContent = 'SCREEN SHARING';
        liveLabel.dataset.state = 'online';
      }
    } catch (error) {
      showMessage(describeError(error), 'error');
    } finally {
      fetchingFrame = false;
    }
  }

  async function sendRemoteAction(action: Record<string, unknown>): Promise<void> {
    if (!currentDevice || status.dataset.state !== 'online') throw new Error('Connect your phone and start screen sharing first.');
    if (!viewerToken || viewerTokenExpiresAt - Date.now() < 20_000) await refreshViewerToken();
    const response = await fetch(PHONE_API + '/v1/phone/actions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + viewerToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(action),
      cache: 'no-store',
    });
    const payload = await response.json().catch(() => null) as { error?: string } | null;
    if (!response.ok) throw new Error(payload?.error || 'The phone did not accept that control action.');
  }

  let pointerStart: { x: number; y: number; clientX: number; clientY: number; at: number; pointerId: number } | null = null;
  image.style.touchAction = 'none';
  image.addEventListener('pointerdown', (event: PointerEvent) => {
    if (status.dataset.state !== 'online' || image.hidden) return;
    const rect = image.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    pointerStart = {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
      clientX: event.clientX,
      clientY: event.clientY,
      at: Date.now(),
      pointerId: event.pointerId,
    };
    try { image.setPointerCapture(event.pointerId); } catch { /* Pointer capture is best-effort. */ }
    event.preventDefault();
  });
  image.addEventListener('pointerup', (event: PointerEvent) => {
    const start = pointerStart;
    pointerStart = null;
    if (!start || start.pointerId !== event.pointerId) return;
    const rect = image.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const end = {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    };
    const distance = Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY);
    const action = distance < 12
      ? { type: 'tap', x: start.x, y: start.y }
      : { type: 'swipe', x1: start.x, y1: start.y, x2: end.x, y2: end.y, durationMs: Math.max(120, Math.min(900, Date.now() - start.at)) };
    void sendRemoteAction(action).catch(error => showMessage(describeError(error), 'error'));
    event.preventDefault();
  });
  image.addEventListener('pointercancel', () => { pointerStart = null; });

  card.querySelectorAll<HTMLButtonElement>('[data-phone-key]').forEach(button => {
    button.addEventListener('click', () => {
      const key = button.dataset.phoneKey;
      if (key) void sendRemoteAction({ type: 'key', key }).catch(error => showMessage(describeError(error), 'error'));
    });
  });

  async function pollDevices(): Promise<void> {
    if (disposed || pollingDevices || pairingInProgress) return;
    pollingDevices = true;
    try {
      const result = await api<PhoneDevicesResponse>('/v1/phone/devices');
      const devices = Array.isArray(result.devices) ? result.devices : [];
      const device = devices[0] || null;
      if (!device) {
        if (pairing.hidden === false) setStatus('Waiting for phone', 'pending');
        else showDevice(null, false);
        return;
      }
      const online = device.session_state === 'connected' &&
        Boolean(device.expires_at) && Date.parse(device.expires_at as string) > Date.now();
      const changedDevice = currentDevice?.device_id !== device.device_id;
      if (changedDevice) {
        viewerToken = '';
        viewerTokenExpiresAt = 0;
        clearImage();
      }
      showDevice(device, online);
      if (online) {
        pairing.hidden = true;
        if (changedDevice || !viewerToken) await refreshViewerToken();
        if (image.hidden) showMessage('Phone connected. Waiting for the first screen frame…', 'success');
      } else if (device.session_state === 'connected') {
        showMessage('Phone is paired, but screen sharing is not active. Start sharing in the Android app.', 'info');
      } else {
        showMessage('Phone is paired but offline. Open the Android app and start screen sharing.', 'info');
      }
    } catch (error) {
      setStatus('Connection unavailable', 'error');
      showMessage(describeError(error), 'error');
    } finally {
      pollingDevices = false;
    }
  }

  pairButton.addEventListener('click', async () => {
    if (pairingInProgress) return;
    pairingInProgress = true;
    pairButton.disabled = true;
    pairButton.textContent = 'Generating…';
    try {
      const result = await api<PairingResponse>('/v1/phone/pairings', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      code.textContent = result.code.replace(/(\d{4})(\d{4})/, '$1 $2');
      expiry.textContent = 'Expires at ' + new Date(result.expiresAt).toLocaleTimeString();
      pairing.hidden = false;
      showMessage('Pairing code created. Enter it in the GRIXDroid Phone Worker app on your Android phone.', 'success');
      setStatus('Waiting for phone', 'pending');
    } catch (error) {
      showMessage(describeError(error), 'error');
    } finally {
      pairingInProgress = false;
      pairButton.disabled = false;
      pairButton.textContent = 'Generate new pairing code';
    }
  });

  unpairButton.addEventListener('click', async () => {
    if (!currentDevice || !window.confirm('Unpair this Android phone? The app will need a new pairing code before it can connect again.')) return;
    unpairButton.disabled = true;
    try {
      await api('/v1/phone/unpair', {
        method: 'POST',
        body: JSON.stringify({ deviceId: currentDevice.device_id }),
      });
      showDevice(null, false);
      pairing.hidden = true;
      showMessage('Phone unpaired. Generate a new code to connect it again.', 'success');
      await pollDevices();
    } catch (error) {
      showMessage(describeError(error), 'error');
    } finally {
      unpairButton.disabled = false;
    }
  });

  void pollDevices();
  const deviceTimer = window.setInterval(() => { void pollDevices(); }, 2_500);
  const frameTimer = window.setInterval(() => { void pollSnapshot(); }, 500);
  window.addEventListener('beforeunload', () => {
    disposed = true;
    window.clearInterval(deviceTimer);
    window.clearInterval(frameTimer);
    clearImage();
  }, { once: true });
}
