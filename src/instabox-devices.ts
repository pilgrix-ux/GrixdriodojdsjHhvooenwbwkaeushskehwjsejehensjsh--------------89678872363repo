import './instabox-devices.css';
import {
  InstaBoxApiError, createInstaBoxClient, creationNote, failedCheckLabels, formatCountdown, safeStreamUrl, secondsUntil, stateLabel,
  type InstaBoxDevice, type InstaBoxFacts, type InstaBoxLifecycle, type InstaBoxPlan,
} from './instabox-api';

type Options = {
  getToken: () => Promise<string>;
  notify?: (message: string, kind: 'info' | 'success' | 'error') => void;
};

export type InstaBoxManagerTarget = { canCreate: boolean; device: InstaBoxDevice | null };

export type InstaBoxSection = {
  reload: () => Promise<boolean>;
  clear: () => void;
  getManagerTarget: () => Promise<InstaBoxManagerTarget>;
  createFromManager: (requestId: string) => Promise<InstaBoxDevice>;
  openFromManager: () => Promise<void>;
};

const ACTION_LABELS: Record<string, string> = {
  verify: 'Verify now', start: 'Start', resume: 'Resume', pause: 'Pause', stop: 'Stop', reconcile: 'Sync status', open: 'Open phone',
};
const MAX_AUTO_VERIFY_ROUNDS = 8;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function newRequestId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return 'web-' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function selectPrimaryDevice(devices: InstaBoxDevice[]): InstaBoxDevice[] {
  const stateRank = (device: InstaBoxDevice): number => device.verified ? 4
    : ['running', 'starting', 'provisioning'].includes(device.state) ? 3
    : device.state === 'paused' ? 2
    : device.state === 'stopped' ? 1 : 0;
  const seenAt = (device: InstaBoxDevice): number => Math.max(
    Date.parse(device.lastSeenAt || '') || 0,
    Date.parse(device.verifiedAt || '') || 0,
  );
  const primary = [...devices].sort((a, b) => stateRank(b) - stateRank(a) || seenAt(b) - seenAt(a))[0];
  return primary ? [primary] : [];
}

/** Mounts the InstaBox section. It is a separate list: InstaBox phones are never mixed into the worker queue. */
export function mountInstaBoxSection(root: HTMLElement, options: Options): InstaBoxSection {
  const client = createInstaBoxClient({ getToken: options.getToken });
  root.classList.add('grix-instabox');
  root.hidden = true;

  const heading = el('div', 'grix-instabox-heading');
  const headingCopy = el('div');
  headingCopy.append(
    el('span', 'grix-instabox-kicker', 'INSTABOX ANDROID'),
    el('h3', '', 'Android 14 cloud phone'),
    el('p', '', 'A generic Android 14 image you can open in the browser, not a specific handset model.'),
  );
  const headingActions = el('div', 'grix-instabox-actions');
  const refreshButton = el('button', 'grix-cloud-secondary', 'Refresh');
  refreshButton.type = 'button';
  const createButton = el('button', 'grix-cloud-primary', 'Create Android 14 phone');
  createButton.type = 'button';
  createButton.disabled = true;
  headingActions.append(refreshButton, createButton);
  heading.append(headingCopy, headingActions);

  const facts = el('ul', 'grix-instabox-facts');
  const limits = el('p', 'grix-instabox-limits');
  const creation = el('p', 'grix-instabox-creation');
  const compatibility = el('section', 'grix-instabox-compatibility');
  const status = el('div', 'grix-instabox-status');
  status.setAttribute('role', 'status');
  const list = el('div', 'grix-instabox-list');
  const viewer = el('div', 'grix-instabox-viewer');
  viewer.hidden = false;
  viewer.append(el('div', 'grix-instabox-screen-placeholder', 'Your connected Android screen will appear here when the phone is ready.'));
  root.append(heading, facts, limits, creation, compatibility, viewer, status, list);

  let plan: InstaBoxPlan | null = null;
  let platformFacts: InstaBoxFacts | null = null;
  let devices: InstaBoxDevice[] = [];
  let loaded = false;
  let generation = 0; // bumps on clear(): stale responses and loops from a previous account are dropped
  let busyId: string | null = null;
  let creating = false;
  const verifying = new Set<string>();
  let streamTimer: number | null = null;
  let openDeviceId: string | null = null;

  function notify(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
    options.notify?.(message, kind);
  }

  function errorText(error: unknown): string {
    if (error instanceof InstaBoxApiError) return error.message;
    return error instanceof Error && error.message ? error.message : 'Something went wrong. Try again.';
  }

  function setStatus(message: string, kind: 'loading' | 'error' | 'info' = 'info'): void {
    status.textContent = message;
    status.className = 'grix-instabox-status ' + kind;
    status.hidden = !message;
  }

  function renderFacts(): void {
    const info = platformFacts;
    const items = [
      'Generic Android ' + (info?.androidVersion || '14'),
      (info?.architecture || 'x86_64') + ' only',
      info?.googlePlayServices === false || !info ? 'No Google Play or Google services' : 'Google services available',
      (info?.rendering === 'software' || !info ? 'Software graphics' : info.rendering),
    ];
    facts.replaceChildren(...items.map((text) => el('li', '', text)));
    const runMinutes = Math.round((info?.freePlan.initialRunSeconds || 7200) / 60);
    const idleMinutes = Math.round((info?.freePlan.idlePauseSeconds || 1800) / 60);
    limits.textContent = 'Free plan: one phone, ' + Math.round(runMinutes / 60) + '-hour maximum run, paused after ' + idleMinutes + ' minutes idle. Not available 24/7. The time limit ends a run, not the saved phone: Start or Resume reopens the same device and its saved apps and data.';
    creation.textContent = creationNote(plan);

    if (info?.appCompatibility) {
      const heading = el('strong', '', 'Native app compatibility');
      const explanation = el('p', '', 'This is a Redroid-based Android container, not a manufacturer stock ROM or Play Protect-certified handset. WhatsApp officially says rooted phones and custom ROMs are unsupported, so native WhatsApp cannot be guaranteed here. GRIXDroid will not spoof certification or bypass app security checks.');
      const constraints = el('p', '', info.compatibilityNote + ' Play Protect certification: ' + info.playProtectCertification + '.');
      const links = el('div', 'grix-instabox-compatibility-links');
      const apps = [
        { id: 'whatsapp', name: 'WhatsApp', ...info.appCompatibility.whatsapp },
        { id: 'tiktok', name: 'TikTok', ...info.appCompatibility.tiktok },
        { id: 'youtube', name: 'YouTube', ...info.appCompatibility.youtube },
        { id: 'instagram', name: 'Instagram', native: 'web-only', note: 'Use the official Instagram website inside Chrome. Some native-only features may be unavailable.', webUrl: 'https://www.instagram.com/', webLabel: 'Instagram' },
        { id: 'facebook', name: 'Facebook', native: 'web-only', note: 'Use the official Facebook website inside Chrome. Some native-only features may be unavailable.', webUrl: 'https://m.facebook.com/', webLabel: 'Facebook' },
        { id: 'gmail', name: 'Gmail', native: 'web-only', note: 'Use Gmail in Chrome. Google Play services are not installed in this Android image.', webUrl: 'https://mail.google.com/', webLabel: 'Gmail' },
        { id: 'x', name: 'X', native: 'web-only', note: 'Use the official X website inside Chrome.', webUrl: 'https://x.com/', webLabel: 'X' },
      ];
      const statusLabels: Record<string, string> = {
        'unsupported-environment': 'Native app: unsupported environment',
        'arm64-only-risk': 'Native app: ARM64 compatibility required',
        limited: 'Native app: some features may be limited',
        'web-only': 'Use the official web version',
      };
      const readyDevice = devices.find((device) => device.verified);
      for (const app of apps) {
        const item = el('div', 'grix-instabox-compatibility-item');
        const copy = el('div');
        copy.append(el('strong', '', app.name + ' · ' + (statusLabels[app.native] || 'Native app: compatibility not verified')));
        copy.append(el('p', '', app.note));
        const link = el('a', '', 'Open ' + app.webLabel);
        link.href = app.webUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        copy.append(link);
        const launch = el('button', 'grix-cloud-secondary', 'Open in phone');
        launch.type = 'button';
        launch.disabled = !readyDevice || busyId === readyDevice.id;
        launch.title = readyDevice ? 'Open ' + app.webLabel + ' inside Chrome on Android' : 'Open a verified Android phone first';
        launch.addEventListener('click', () => { void launchInPhone(app.id, app.webLabel); });
        copy.append(launch);
        item.append(copy);
        links.append(item);
      }
      const fallbackNote = el('p', 'grix-instabox-compatibility-footnote', 'Open in phone launches the official website inside Chrome on your virtual Android screen. WhatsApp Web may need Chrome desktop-site mode and account linking. Browser versions do not provide every native feature, such as all push notifications or background calling.');
      compatibility.replaceChildren(heading, explanation, constraints, links, fallbackNote);
    } else {
      compatibility.replaceChildren();
    }

    createButton.disabled = !plan?.canCreate || creating;
    createButton.title = plan?.canCreate ? '' : creationNote(plan);
  }

  async function launchInPhone(appId: string, label: string): Promise<void> {
    const device = devices.find((candidate) => candidate.verified);
    if (!device) {
      notify('Open a verified Android phone first.', 'info');
      return;
    }
    const run = generation;
    busyId = device.id;
    setStatus('Opening ' + label + ' inside Chrome on Android…', 'loading');
    renderFacts();
    renderDevices();
    try {
      await client.launchWebApp(device.id, appId);
      if (run !== generation) return;
      setStatus(label + ' opened inside Chrome on your Android phone. Sign in there if needed.', 'info');
      notify(label + ' opened inside your Android phone.', 'success');
    } catch (error) {
      if (run !== generation) return;
      setStatus(errorText(error), 'error');
      notify(errorText(error), 'error');
    } finally {
      if (run === generation) {
        busyId = null;
        renderFacts();
        renderDevices();
      }
    }
  }

  function renderScreenPlaceholder(message: string): void {
    const placeholder = el('div', 'grix-instabox-screen-placeholder');
    placeholder.append(el('span', '', message));
    const readyDevice = devices.find((device) => device.verified);
    if (readyDevice) {
      const openButton = el('button', 'grix-cloud-primary', 'Open phone');
      openButton.type = 'button';
      openButton.addEventListener('click', () => { void openPhone(readyDevice); });
      placeholder.append(openButton);
    }
    viewer.replaceChildren(placeholder);
    viewer.hidden = false;
  }

  function stopStream(revoke: boolean): void {
    if (streamTimer !== null) window.clearInterval(streamTimer);
    streamTimer = null;
    const id = openDeviceId;
    openDeviceId = null;
    renderScreenPlaceholder('Your connected Android screen will appear here when the phone is opened.');
    // The link is a short-lived credential: it lives only in the iframe and is dropped here.
    if (revoke && id) void client.revokeStream(id).catch(() => undefined);
  }

  async function openPhone(device: InstaBoxDevice): Promise<void> {
    const run = generation;
    busyId = device.id;
    setStatus('Starting the Android desktop and connecting the live screen…', 'loading');
    renderDevices();
    try {
      const link = await client.stream(device.id);
      if (run !== generation) return;
      const url = safeStreamUrl(link.url);
      if (!url) throw new InstaBoxApiError(502, 'bad_link', 'InstaBox returned an unusable screen link. Try again.');
      showViewer(device, url, link.expiresAt);
      setStatus('');
      notify('', 'info');
    } catch (error) {
      if (run !== generation) return;
      const detail = errorText(error);
      setStatus('The Android phone is running, but its live screen could not be opened: ' + detail, 'error');
      renderScreenPlaceholder('The phone is listed, but its live screen could not be opened. Use Open phone to retry.');
      notify(detail, 'error');
      // Refresh the reported device state without recursively starting another stream request.
      if (error instanceof InstaBoxApiError && (error.code === 'DEVICE_NOT_READY' || error.status === 404)) {
        await refreshDevices().catch(() => undefined);
      }
    } finally {
      if (run === generation) { busyId = null; renderDevices(); }
    }
  }

  function showViewer(device: InstaBoxDevice, url: string, expiresAt: string | null): void {
    stopStream(false);
    openDeviceId = device.id;
    viewer.hidden = false;
    const bar = el('div', 'grix-instabox-viewer-bar');
    const title = el('strong', '', device.name);
    const countdown = el('span', 'grix-instabox-countdown');
    const newLink = el('button', 'grix-cloud-secondary', 'New link');
    newLink.type = 'button';
    const close = el('button', 'grix-cloud-secondary', 'Close');
    close.type = 'button';
    bar.append(title, countdown, newLink, close);
    const frame = el('iframe', 'grix-instabox-frame');
    frame.title = 'Android 14 phone, ' + device.name;
    frame.referrerPolicy = 'no-referrer';
    frame.allow = 'clipboard-read; clipboard-write; fullscreen';
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-pointer-lock');
    frame.src = url;

    // Mobile browser desktop viewers may emit both touch and compatibility mouse input.
    // Offer a direct ADB touch path on touch devices so one pointer-up becomes one Android tap.
    const supportsTouch = typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0;
    let directTouch = supportsTouch;
    const touchMode = el('button', 'grix-cloud-secondary', directTouch ? 'Direct touch: On' : 'Direct touch: Off');
    touchMode.type = 'button';
    touchMode.hidden = !supportsTouch;
    const touchLayer = el('div', 'grix-instabox-touch-layer');
    touchLayer.hidden = !directTouch;
    touchLayer.setAttribute('aria-label', 'Tap or swipe to control the Android screen');
    const screenWrap = el('div', 'grix-instabox-screen-wrap');
    screenWrap.append(frame, touchLayer);
    bar.append(touchMode);
    touchMode.addEventListener('click', () => {
      directTouch = !directTouch;
      touchLayer.hidden = !directTouch;
      frame.style.pointerEvents = directTouch ? 'none' : 'auto';
      touchMode.textContent = directTouch ? 'Direct touch: On' : 'Direct touch: Off';
    });

    let touchStart: { pointerId: number; x: number; y: number; at: number } | null = null;
    const touchPoint = (event: PointerEvent): { x: number; y: number } | null => {
      const rect = touchLayer.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const x = (event.clientX - rect.left) / rect.width;
      const y = (event.clientY - rect.top) / rect.height;
      if (x < 0 || x > 1 || y < 0 || y > 1) return null;
      return { x, y };
    };
    touchLayer.addEventListener('contextmenu', (event) => event.preventDefault());
    touchLayer.addEventListener('pointerdown', (event) => {
      if (!directTouch || !event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
      const point = touchPoint(event);
      if (!point) return;
      touchStart = { pointerId: event.pointerId, ...point, at: Date.now() };
      touchLayer.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    touchLayer.addEventListener('pointerup', (event) => {
      const start = touchStart;
      if (!start || start.pointerId !== event.pointerId || !directTouch) return;
      touchStart = null;
      event.preventDefault();
      const end = touchPoint(event);
      if (!end) return;
      const distance = Math.hypot(end.x - start.x, end.y - start.y);
      const command = distance > 0.02
        ? { type: 'swipe' as const, x: start.x, y: start.y, endX: end.x, endY: end.y, durationMs: Math.min(900, Math.max(120, Date.now() - start.at)) }
        : { type: 'tap' as const, x: end.x, y: end.y };
      void client.input(device.id, command).catch((error) => {
        const detail = errorText(error);
        setStatus('Android touch input failed: ' + detail, 'error');
        notify(detail, 'error');
      });
    });
    touchLayer.addEventListener('pointercancel', () => { touchStart = null; });
    touchLayer.addEventListener('lostpointercapture', () => { touchStart = null; });
    if (directTouch) frame.style.pointerEvents = 'none';

    viewer.replaceChildren(bar, screenWrap);
    newLink.addEventListener('click', () => { void openPhone(device); });
    close.addEventListener('click', () => stopStream(true));
    const tick = (): void => {
      const left = secondsUntil(expiresAt);
      if (left === null) { countdown.textContent = 'Screen link is short-lived.'; return; }
      if (left <= 0) {
        // Expired links must not leave the device marked as already open.
        frame.removeAttribute('src');
        if (openDeviceId === device.id) openDeviceId = null;
        if (streamTimer !== null) window.clearInterval(streamTimer);
        streamTimer = null;
        renderScreenPlaceholder('The screen link expired. Tap Open phone to reconnect.');
        return;
      }
      countdown.textContent = 'Screen link expires in ' + formatCountdown(left);
    };
    tick();
    streamTimer = window.setInterval(tick, 15_000);
  }

  async function runAction(device: InstaBoxDevice, action: string): Promise<void> {
    if (action === 'open') return openPhone(device);
    const run = generation;
    busyId = device.id;
    renderDevices();
    try {
      if (action === 'verify') {
        await autoVerify(device.id, true);
        return;
      }
      if (action === 'stop' || action === 'pause') { if (openDeviceId === device.id) stopStream(false); }
      await client.lifecycle(device.id, action as InstaBoxLifecycle);
      if (run !== generation) return;
      await refreshDevices();
      notify(action === 'start' || action === 'resume' ? 'Starting. The phone shows as verified only after the checks pass.' : 'Done.', 'success');
      if (action === 'start' || action === 'resume') void autoVerify(device.id, false);
    } catch (error) {
      if (run !== generation) return;
      notify(errorText(error), 'error');
      await refreshDevices().catch(() => undefined);
    } finally {
      if (run === generation) { busyId = null; renderDevices(); }
    }
  }

  /** Runs the server-side readiness checks until they pass, the phone stops being "starting", or the rounds run out. */
  async function autoVerify(id: string, announce: boolean): Promise<void> {
    if (verifying.has(id)) return;
    const run = generation;
    verifying.add(id);
    renderDevices();
    try {
      for (let round = 0; round < MAX_AUTO_VERIFY_ROUNDS; round += 1) {
        const result = await client.verify(id);
        if (run !== generation) return;
        devices = devices.map((d) => (d.id === id ? result.device : d));
        renderFacts();
        renderDevices();
        if (result.ready) {
          if (announce || round > 0) notify('The phone passed every check and is ready to open.', 'success');
          if (!openDeviceId) void openPhone(result.device);
          return;
        }
        if (result.device.state !== 'provisioning') return;
        await new Promise<void>((resolve) => window.setTimeout(resolve, 3000));
        if (run !== generation) return;
      }
      notify('The phone is still starting. Use Verify now again in a minute.', 'info');
    } catch (error) {
      if (run === generation) notify(errorText(error), 'error');
    } finally {
      verifying.delete(id);
      if (run === generation) renderDevices();
    }
  }

  function renderDevices(): void {
    if (!loaded) return;
    if (!devices.length) {
      const empty = el('div', 'grix-cloud-empty', plan?.canCreate
        ? 'No Android 14 phone yet. Create one to open it here.'
        : 'No Android 14 phone on this account. ' + creationNote(plan));
      list.replaceChildren(empty);
      return;
    }
    list.replaceChildren(...devices.map((device) => {
      const card = el('article', 'grix-instabox-card');
      const top = el('div', 'grix-instabox-card-top');
      const name = el('strong', '', device.name);
      const pill = el('span', 'grix-instabox-pill grix-instabox-pill-' + (device.verified ? 'ready' : device.state), stateLabel(device));
      top.append(name, pill);
      const meta = el('p', 'grix-instabox-meta', 'Android ' + device.platform.android + ' · ' + device.platform.architecture + ' · No Google Play · Software graphics');
      card.append(top, meta);
      const left = device.verified ? secondsUntil(device.sessionExpiresAt) : null;
      if (left !== null) card.append(el('p', 'grix-instabox-meta', left > 0 ? 'Run ends in about ' + Math.max(1, Math.round(left / 60)) + ' min, or earlier after 30 idle minutes.' : 'The run limit has passed. Start or Resume will reopen this same saved phone.'));
      if (device.state === 'stopped' || device.state === 'paused') {
        card.append(el('p', 'grix-instabox-persistence-note', 'Your saved Android phone is kept. Starting or resuming reuses this device; it does not create a blank phone.'));
      }
      const failed = failedCheckLabels(device.failedChecks);
      if (device.state === 'unhealthy' || (!device.verified && failed.length)) {
        card.append(el('p', 'grix-instabox-warning', failed.length ? 'Last check failed: ' + failed.join(', ') + '.' : 'The last check failed.'));
      }
      if (verifying.has(device.id)) card.append(el('p', 'grix-instabox-meta', 'Checking boot, ADB, storage and live screen. This can take a minute or two.'));
      const row = el('div', 'grix-instabox-card-actions');
      for (const action of device.actions) {
        const label = ACTION_LABELS[action];
        if (!label) continue;
        const button = el('button', action === 'open' ? 'grix-cloud-primary' : 'grix-cloud-secondary', label);
        button.type = 'button';
        button.disabled = busyId === device.id || (verifying.has(device.id) && action !== 'open');
        button.addEventListener('click', () => { void runAction(device, action); });
        row.append(button);
      }
      card.append(row);
      return card;
    }));
  }

  async function refreshDevices(): Promise<void> {
    const run = generation;
    const [usage, listed] = await Promise.all([client.usage(), client.listDevices()]);
    if (run !== generation) return;
    plan = usage.plan;
    platformFacts = usage.facts;
    devices = selectPrimaryDevice(listed.devices);
    loaded = true;
    renderFacts();
    renderDevices();
  }

  async function reload(): Promise<boolean> {
    const run = generation;
    root.hidden = false;
    if (!loaded) setStatus('Loading your connected Android phone…', 'loading');
    refreshButton.disabled = true;
    try {
      await refreshDevices();
      if (run !== generation) return false;
      setStatus('');
      if (openDeviceId && !devices.some((device) => device.id === openDeviceId)) stopStream(true);
      const connectedDevice = devices.find((device) => device.verified);
      const screenIsAttached = Boolean(viewer.querySelector('iframe.grix-instabox-frame'));
      if (connectedDevice && (openDeviceId !== connectedDevice.id || !screenIsAttached)) {
        await openPhone(connectedDevice);
        if (!viewer.querySelector('iframe.grix-instabox-frame')) return false;
      }
      for (const device of devices) if (device.state === 'provisioning' && !verifying.has(device.id)) void autoVerify(device.id, false);
      return true;
    } catch (error) {
      if (run !== generation) return false;
      if (error instanceof InstaBoxApiError && (error.code === 'not_configured' || error.code === 'account_not_allowed')) {
        loaded = false;
        list.replaceChildren();
        setStatus('The connected Android provider is not enabled for this account.', 'error');
        root.hidden = false;
        createButton.disabled = true;
        return false;
      }
      setStatus(errorText(error) + ' Use Refresh to try again.', 'error');
      return false;
    } finally {
      if (run === generation) refreshButton.disabled = false;
    }
  }

  refreshButton.addEventListener('click', () => { void reload(); });
  createButton.addEventListener('click', async () => {
    if (!plan?.canCreate || creating) return;
    const run = generation;
    creating = true;
    createButton.disabled = true;
    notify('Creating your Android 14 phone…', 'info');
    try {
      const created = await client.createDevice(newRequestId());
      if (run !== generation) return;
      await refreshDevices();
      notify('Phone created. It shows as verified only after boot, ADB, storage and screen checks pass.', 'success');
      void autoVerify(created.device.id, false);
    } catch (error) {
      if (run === generation) { notify(errorText(error), 'error'); await refreshDevices().catch(() => undefined); }
    } finally {
      creating = false;
      if (run === generation) renderFacts();
    }
  });

  renderFacts();

  async function getManagerTarget(): Promise<InstaBoxManagerTarget> {
    const [usage, listed] = await Promise.all([client.usage(), client.listDevices()]);
    plan = usage.plan;
    platformFacts = usage.facts;
    devices = selectPrimaryDevice(listed.devices);
    loaded = true;
    root.hidden = false;
    renderFacts();
    renderDevices();
    const device = devices[0] || null;
    return { canCreate: Boolean(plan?.canCreate) && !device, device };
  }

  async function createFromManager(requestId: string): Promise<InstaBoxDevice> {
    const target = await getManagerTarget();
    if (target.device) throw new InstaBoxApiError(409, 'device_exists', 'Your InstaBox Android 14 phone already exists. Open the existing phone instead.');
    if (!target.canCreate) throw new InstaBoxApiError(409, 'no_free_slot', creationNote(plan));
    const created = await client.createDevice(requestId);
    await refreshDevices();
    void autoVerify(created.device.id, false);
    return created.device;
  }

  async function openFromManager(): Promise<void> {
    const target = await getManagerTarget();
    const device = target.device;
    if (!device) throw new InstaBoxApiError(404, 'device_not_found', 'There is no existing InstaBox Android 14 phone on this account.');
    if (device.verified) {
      await openPhone(device);
      return;
    }
    const action = ['resume', 'start', 'verify'].find((candidate) => device.actions.includes(candidate));
    if (action === 'verify') {
      await autoVerify(device.id, true);
      return;
    }
    if (action === 'resume' || action === 'start') {
      await runAction(device, action);
      return;
    }
    throw new InstaBoxApiError(409, 'device_not_ready', 'Your InstaBox Android 14 phone is not ready yet. Refresh its status below.');
  }

  return {
    reload,
    clear(): void {
      generation += 1;
      stopStream(false);
      plan = null; platformFacts = null; devices = []; loaded = false; busyId = null; creating = false;
      verifying.clear();
      list.replaceChildren();
      setStatus('');
      root.hidden = true;
      renderFacts();
    },
    getManagerTarget,
    createFromManager,
    openFromManager,
  };
}
