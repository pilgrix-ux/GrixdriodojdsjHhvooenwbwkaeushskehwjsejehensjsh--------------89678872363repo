import './grix-virtual-phones.css';

type GrixAppId = 'notes' | 'calculator' | 'clock' | 'files' | 'store' | 'settings' | 'tasks' | 'web';

type GrixTask = {
  id: string;
  title: string;
  done: boolean;
};

type GrixPhone = {
  id: string;
  name: string;
  createdAt: string;
  installedApps: GrixAppId[];
  notes: string;
  tasks: GrixTask[];
  wallpaper: 'aurora' | 'sunset' | 'midnight';
  displayProfile: 'standard' | 'compact';
};

type StoredPhoneFile = {
  id: string;
  accountId: string;
  phoneId: string;
  name: string;
  type: string;
  size: number;
  createdAt: string;
  blob: Blob;
};

export type GrixVirtualPhoneWorkspace = {
  refreshForAccount(): void;
  resetForCurrentAccount(): Promise<void>;
  estimateLocalDataBytes(): number;
};

const PHONE_STORAGE_PREFIX = 'grixdroid.virtual-phones.v1:';
const FILE_DATABASE = 'grixdroid-virtual-files';
const FILE_STORE = 'files';
const SYSTEM_APPS: GrixAppId[] = ['notes', 'calculator', 'clock', 'files', 'store', 'settings'];
const APP_CATALOG: Array<{ id: GrixAppId; name: string; icon: string; description: string; version: string }> = [
  { id: 'tasks', name: 'Tasks', icon: '✓', description: 'A private to-do list saved inside this phone.', version: '1.0.0' },
  { id: 'web', name: 'Web', icon: '◎', description: 'Open websites through your device browser.', version: '1.0.0' },
];

const APP_LABELS: Record<GrixAppId, { name: string; icon: string }> = {
  notes: { name: 'Notes', icon: '✎' },
  calculator: { name: 'Calculator', icon: '÷' },
  clock: { name: 'Clock', icon: '◷' },
  files: { name: 'Files', icon: '▤' },
  store: { name: 'GRIX Store', icon: '⌘' },
  settings: { name: 'Settings', icon: '⚙' },
  tasks: { name: 'Tasks', icon: '✓' },
  web: { name: 'Web', icon: '◎' },
};

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function currentAccountId(): string {
  try {
    const session = JSON.parse(localStorage.getItem('grixdroid.auth.session.v1') || '{}') as { user_id?: unknown };
    if (typeof session.user_id === 'string' && session.user_id.length > 0) return session.user_id;
  } catch {
    // Use a separate local profile when no signed-in account is available.
  }
  return 'local';
}

function createPhone(index: number): GrixPhone {
  let defaultDisplayProfile: 'standard' | 'compact' = 'standard';
  try {
    const preferences = JSON.parse(localStorage.getItem('grixdroid.workspace-settings.v1:' + currentAccountId()) || '{}') as { defaultPhoneProfile?: unknown };
    if (preferences.defaultPhoneProfile === 'compact') defaultDisplayProfile = 'compact';
  } catch {
    // Use the standard display profile when workspace preferences are unavailable.
  }
  return {
    id: 'grix-phone-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
    name: 'GRIX Phone ' + String(index).padStart(2, '0'),
    createdAt: new Date().toISOString(),
    installedApps: [...SYSTEM_APPS],
    notes: '',
    tasks: [],
    wallpaper: 'aurora',
    displayProfile: defaultDisplayProfile,
  };
}

function normalizePhone(value: unknown): GrixPhone | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<GrixPhone>;
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string') return null;
  const allowed = Object.keys(APP_LABELS) as GrixAppId[];
  const installed = Array.isArray(raw.installedApps)
    ? raw.installedApps.filter((id): id is GrixAppId => allowed.includes(id as GrixAppId))
    : [...SYSTEM_APPS];
  return {
    id: raw.id,
    name: raw.name.slice(0, 36) || 'GRIX Phone',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    installedApps: [...new Set([...SYSTEM_APPS, ...installed])],
    notes: typeof raw.notes === 'string' ? raw.notes : '',
    tasks: Array.isArray(raw.tasks)
      ? raw.tasks.filter((task): task is GrixTask => Boolean(task)
        && typeof task.id === 'string' && typeof task.title === 'string' && typeof task.done === 'boolean')
      : [],
    wallpaper: raw.wallpaper === 'sunset' || raw.wallpaper === 'midnight' ? raw.wallpaper : 'aurora',
    displayProfile: raw.displayProfile === 'compact' ? 'compact' : 'standard',
  };
}

function openFileDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('This browser does not support local file storage.'));
      return;
    }
    const request = indexedDB.open(FILE_DATABASE, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(FILE_STORE)) {
        db.createObjectStore(FILE_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open local file storage.'));
  });
}

async function storePhoneFile(accountId: string, phoneId: string, file: File): Promise<void> {
  const db = await openFileDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(FILE_STORE, 'readwrite');
      const record: StoredPhoneFile = {
        id: accountId + ':' + phoneId + ':' + crypto.randomUUID(),
        accountId,
        phoneId,
        name: file.name,
        type: file.type || 'application/octet-stream',
        size: file.size,
        createdAt: new Date().toISOString(),
        blob: file,
      };
      transaction.objectStore(FILE_STORE).put(record);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('The file could not be saved.'));
      transaction.onabort = () => reject(transaction.error || new Error('The file save was cancelled.'));
    });
  } finally {
    db.close();
  }
}

async function listPhoneFiles(accountId: string, phoneId: string): Promise<StoredPhoneFile[]> {
  const db = await openFileDatabase();
  try {
    return await new Promise<StoredPhoneFile[]>((resolve, reject) => {
      const request = db.transaction(FILE_STORE, 'readonly').objectStore(FILE_STORE).getAll();
      request.onsuccess = () => resolve((request.result as StoredPhoneFile[]).filter(
        (file) => file.accountId === accountId && file.phoneId === phoneId,
      ));
      request.onerror = () => reject(request.error || new Error('The file list could not be loaded.'));
    });
  } finally {
    db.close();
  }
}

async function removePhoneFile(fileId: string): Promise<void> {
  const db = await openFileDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(FILE_STORE, 'readwrite');
      transaction.objectStore(FILE_STORE).delete(fileId);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('The file could not be removed.'));
    });
  } finally {
    db.close();
  }
}

async function removeAccountFiles(accountId: string): Promise<void> {
  if (!('indexedDB' in window)) return;
  const db = await openFileDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(FILE_STORE, 'readwrite');
      const store = transaction.objectStore(FILE_STORE);
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const file = cursor.value as StoredPhoneFile;
        if (file.accountId === accountId) cursor.delete();
        cursor.continue();
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('Phone files could not be cleared.'));
    });
  } finally {
    db.close();
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function evaluateExpression(source: string): number {
  const compact = source.replace(/\s+/g, '');
  if (!compact || !/^[0-9.+\-*/()]+$/.test(compact)) throw new Error('Enter a valid calculation.');
  const tokens = compact.match(/\d+(?:\.\d+)?|[()+\-*/]/g) || [];
  if (tokens.join('') !== compact) throw new Error('That calculation is not supported.');
  let position = 0;

  const primary = (): number => {
    const token = tokens[position++];
    if (token === '(') {
      const value = addition();
      if (tokens[position++] !== ')') throw new Error('Missing closing bracket.');
      return value;
    }
    if (!token || !/^\d+(?:\.\d+)?$/.test(token)) throw new Error('A number is missing.');
    return Number(token);
  };
  const unary = (): number => {
    if (tokens[position] === '+') {
      position++;
      return unary();
    }
    if (tokens[position] === '-') {
      position++;
      return -unary();
    }
    return primary();
  };
  const multiplication = (): number => {
    let value = unary();
    while (tokens[position] === '*' || tokens[position] === '/') {
      const operator = tokens[position++];
      const right = unary();
      if (operator === '/' && right === 0) throw new Error('Cannot divide by zero.');
      value = operator === '*' ? value * right : value / right;
    }
    return value;
  };
  const addition = (): number => {
    let value = multiplication();
    while (tokens[position] === '+' || tokens[position] === '-') {
      const operator = tokens[position++];
      const right = multiplication();
      value = operator === '+' ? value + right : value - right;
    }
    return value;
  };

  const result = addition();
  if (position !== tokens.length || !Number.isFinite(result)) throw new Error('That calculation is not valid.');
  return Number(result.toPrecision(10));
}

export function mountGrixVirtualPhoneWorkspace(page: HTMLElement): GrixVirtualPhoneWorkspace {
  page.innerHTML = [
    '<div class="grix-vphone-intro">',
    '  <div><span class="grix-vphone-eyebrow">GRIX BROWSER PREVIEW · NOT ANDROID</span><h2>GRIX app preview</h2><p>This browser-only preview runs GRIX apps, not the Android operating system. It does not run Android APKs or Google Play. Use Android Devices for a genuine Android screen.</p></div>',
    '  <div class="grix-vphone-intro-actions"><span class="grix-vphone-runtime-status"><i></i> Browser preview active</span><button class="grix-workspace-button secondary" id="grix-vphone-open-android" type="button">Open Android Devices</button><button class="grix-workspace-button primary" id="grix-vphone-create" type="button">＋ New preview</button></div>',
    '</div>',
    '<div class="grix-vphone-workspace">',
    '  <section class="grix-vphone-stage">',
    '    <div class="grix-vphone-stage-header"><div><strong id="grix-vphone-selected-name">GRIX Phone 01</strong><span id="grix-vphone-selected-profile">GRIX Preview · Standard display</span></div><div class="grix-vphone-stage-actions"><button class="grix-vphone-icon-button" id="grix-vphone-rotate" type="button" aria-label="Rotate phone" title="Rotate phone">↻</button><button class="grix-vphone-icon-button" id="grix-vphone-home" type="button" aria-label="Go to home screen" title="Home">⌂</button></div></div>',
    '    <div class="grix-vphone-device-area"><div class="grix-vphone-frame" id="grix-vphone-frame"><div class="grix-vphone-speaker"></div><div class="grix-vphone-screen" id="grix-vphone-screen" role="application" aria-label="GRIX virtual phone screen"></div></div></div>',
    '    <div class="grix-vphone-stage-footer"><span><i></i> Running locally in this browser</span><span id="grix-vphone-save-state">Changes save automatically</span></div>',
    '  </section>',
    '  <aside class="grix-vphone-manager">',
    '    <div class="grix-vphone-manager-head"><div><span class="grix-vphone-eyebrow">DEVICE MANAGER</span><h3>Your phones</h3></div><span id="grix-vphone-count">1 phone</span></div>',
    '    <div class="grix-vphone-list" id="grix-vphone-list"></div>',
    '    <div class="grix-vphone-manager-note"><span class="grix-vphone-manager-note-icon">◈</span><div><strong>Private phone data</strong><p>Each phone keeps its own apps, notes, tasks and files in this browser profile.</p></div></div>',
    '    <div class="grix-vphone-manager-note grix-vphone-compat-note"><span class="grix-vphone-manager-note-icon">⌘</span><div><strong>Android compatibility</strong><p>GRIX apps run natively here. Existing Android APK compatibility is a separate project and is not implied by this preview.</p></div></div>',
    '  </aside>',
    '</div>',
  ].join('');

  const list = page.querySelector<HTMLElement>('#grix-vphone-list')!;
  const screen = page.querySelector<HTMLElement>('#grix-vphone-screen')!;
  const frame = page.querySelector<HTMLElement>('#grix-vphone-frame')!;
  const selectedName = page.querySelector<HTMLElement>('#grix-vphone-selected-name')!;
  const selectedProfile = page.querySelector<HTMLElement>('#grix-vphone-selected-profile')!;
  const count = page.querySelector<HTMLElement>('#grix-vphone-count')!;
  const saveState = page.querySelector<HTMLElement>('#grix-vphone-save-state')!;
  let accountId = currentAccountId();
  let phones: GrixPhone[] = [];
  let activePhoneId = '';
  let activeApp: GrixAppId | null = null;
  let orientation: 'portrait' | 'landscape' = 'portrait';
  let calculatorExpression = '';
  let clockTimer = 0;

  const activePhone = (): GrixPhone => {
    let phone = phones.find((item) => item.id === activePhoneId);
    if (!phone) {
      if (!phones.length) phones = [createPhone(1)];
      activePhoneId = phones[0].id;
      phone = phones[0];
      persistPhones();
    }
    return phone;
  };

  function storageKey(): string {
    return PHONE_STORAGE_PREFIX + accountId;
  }

  function persistPhones(): void {
    try {
      localStorage.setItem(storageKey(), JSON.stringify(phones));
      saveState.textContent = 'Saved automatically';
      saveState.dataset.kind = 'success';
    } catch {
      saveState.textContent = 'Browser storage is full; changes may not persist';
      saveState.dataset.kind = 'error';
    }
  }

  function loadPhones(): void {
    accountId = currentAccountId();
    let stored: unknown[] = [];
    try {
      const parsed = JSON.parse(localStorage.getItem(storageKey()) || '[]') as unknown;
      if (Array.isArray(parsed)) stored = parsed;
    } catch {
      stored = [];
    }
    phones = stored.map(normalizePhone).filter((item): item is GrixPhone => item !== null);
    if (!phones.length) {
      phones = [createPhone(1)];
      persistPhones();
    }
    if (!phones.some((item) => item.id === activePhoneId)) activePhoneId = phones[0].id;
    activeApp = null;
    orientation = 'portrait';
  }

  function renderPhoneList(): void {
    list.replaceChildren();
    count.textContent = phones.length + (phones.length === 1 ? ' phone' : ' phones');
    for (const phone of phones) {
      const row = element('div', 'grix-vphone-list-row');
      const button = element('button', 'grix-vphone-list-item' + (phone.id === activePhoneId ? ' active' : ''));
      button.type = 'button';
      button.setAttribute('aria-pressed', String(phone.id === activePhoneId));
      const icon = element('span', 'grix-vphone-list-icon', 'G');
      const details = element('span', 'grix-vphone-list-details');
      details.append(element('strong', '', phone.name), element('small', '', 'GRIX OS · ' + (phone.displayProfile === 'compact' ? 'Compact' : 'Standard')));
      const state = element('span', 'grix-vphone-list-state', phone.id === activePhoneId ? 'OPEN' : 'READY');
      button.append(icon, details, state);
      button.addEventListener('click', () => {
        activePhoneId = phone.id;
        activeApp = null;
        orientation = 'portrait';
        render();
      });
      row.append(button);
      if (phones.length > 1) {
        const remove = element('button', 'grix-vphone-list-delete', '×');
        remove.type = 'button';
        remove.dataset.deletePhone = phone.id;
        remove.setAttribute('aria-label', 'Delete ' + phone.name);
        remove.title = 'Delete phone';
        row.append(remove);
      }
      list.append(row);
    }
  }

  function statusBar(): HTMLElement {
    const status = element('div', 'grix-vphone-status');
    const left = element('span', 'grix-vphone-status-time');
    const right = element('span', 'grix-vphone-status-right');
    const refresh = () => {
      left.textContent = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date());
      right.textContent = 'GRIX OS  ·  ◉  ▰';
    };
    refresh();
    status.append(left, right);
    return status;
  }

  function renderHome(phone: GrixPhone): HTMLElement {
    const home = element('div', 'grix-vphone-home wallpaper-' + phone.wallpaper);
    const greeting = element('div', 'grix-vphone-home-greeting');
    greeting.append(element('span', 'grix-vphone-home-kicker', 'GRIX OS 0.1'), element('strong', 'grix-vphone-home-date', new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' }).format(new Date())));
    const clock = element('div', 'grix-vphone-home-clock', new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date()));
    greeting.append(clock);
    const grid = element('div', 'grix-vphone-app-grid');
    for (const appId of phone.installedApps) {
      const app = APP_LABELS[appId];
      const button = element('button', 'grix-vphone-app-icon');
      button.type = 'button';
      button.setAttribute('aria-label', 'Open ' + app.name);
      const glyph = element('span', 'grix-vphone-app-glyph app-' + appId, app.icon);
      button.append(glyph, element('span', 'grix-vphone-app-label', app.name));
      button.addEventListener('click', () => openApp(appId));
      grid.append(button);
    }
    home.append(greeting, grid);
    return home;
  }

  function appHeader(appId: GrixAppId): HTMLElement {
    const header = element('div', 'grix-vphone-app-header');
    const back = element('button', 'grix-vphone-back', '‹');
    back.type = 'button';
    back.setAttribute('aria-label', 'Back to home');
    back.addEventListener('click', goHome);
    header.append(back, element('strong', '', APP_LABELS[appId].name), element('span', 'grix-vphone-app-header-mark', 'G'));
    return header;
  }

  function renderNotes(content: HTMLElement, phone: GrixPhone): void {
    content.append(element('p', 'grix-vphone-app-caption', 'A quiet place for your thoughts.'));
    const textarea = element('textarea', 'grix-vphone-notes') as HTMLTextAreaElement;
    textarea.value = phone.notes;
    textarea.placeholder = 'Write something…';
    textarea.setAttribute('aria-label', 'Phone notes');
    textarea.addEventListener('input', () => {
      phone.notes = textarea.value;
      persistPhones();
    });
    content.append(textarea, element('span', 'grix-vphone-inline-hint', 'Saved on this phone automatically'));
  }

  function renderCalculator(content: HTMLElement): void {
    const display = element('div', 'grix-vphone-calculator-display', '0');
    display.setAttribute('aria-live', 'polite');
    const hint = element('span', 'grix-vphone-inline-hint', 'GRIX Calculator');
    const keys = element('div', 'grix-vphone-calculator-keys');
    const controls = ['AC', '(', ')', '⌫', '7', '8', '9', '÷', '4', '5', '6', '×', '1', '2', '3', '−', '0', '.', '=', '+'];
    const update = () => { display.textContent = calculatorExpression || '0'; };
    for (const label of controls) {
      const key = element('button', 'grix-vphone-calc-key' + (['÷', '×', '−', '+', '='].includes(label) ? ' operator' : label === 'AC' ? ' utility' : ''), label);
      key.type = 'button';
      key.addEventListener('click', () => {
        if (label === 'AC') calculatorExpression = '';
        else if (label === '⌫') calculatorExpression = calculatorExpression.slice(0, -1);
        else if (label === '=') {
          try {
            calculatorExpression = String(evaluateExpression(calculatorExpression));
          } catch (error) {
            display.textContent = error instanceof Error ? error.message : 'Invalid calculation';
            return;
          }
        } else {
          const value = label === '÷' ? '/' : label === '×' ? '*' : label === '−' ? '-' : label;
          if (calculatorExpression.length < 48) calculatorExpression += value;
        }
        update();
      });
      keys.append(key);
    }
    content.append(hint, display, keys);
  }

  function renderClock(content: HTMLElement): void {
    const time = element('div', 'grix-vphone-clock-face');
    const date = element('div', 'grix-vphone-clock-date');
    const timezone = element('div', 'grix-vphone-clock-zone', Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local time');
    const refresh = () => {
      const now = new Date();
      time.textContent = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(now);
      date.textContent = new Intl.DateTimeFormat(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(now);
    };
    refresh();
    window.clearInterval(clockTimer);
    clockTimer = window.setInterval(refresh, 1000);
    content.append(time, date, timezone, element('p', 'grix-vphone-app-caption', 'This clock follows the device running GRIXDroid.'));
  }

  async function renderFiles(content: HTMLElement, phone: GrixPhone): Promise<void> {
    const toolbar = element('div', 'grix-vphone-files-toolbar');
    const importButton = element('button', 'grix-vphone-small-button', '＋ Add files');
    importButton.type = 'button';
    const input = element('input') as HTMLInputElement;
    input.type = 'file';
    input.multiple = true;
    input.hidden = true;
    importButton.addEventListener('click', () => input.click());
    input.addEventListener('change', async () => {
      const chosen = [...(input.files || [])];
      for (const file of chosen) {
        if (file.size > 25 * 1024 * 1024) {
          content.prepend(element('p', 'grix-vphone-error', file.name + ' is larger than 25 MB.'));
          continue;
        }
        try {
          await storePhoneFile(accountId, phone.id, file);
        } catch (error) {
          content.prepend(element('p', 'grix-vphone-error', error instanceof Error ? error.message : 'A file could not be saved.'));
        }
      }
      await renderFilesList(content, phone);
    });
    toolbar.append(element('span', '', 'Private files'), importButton);
    content.append(toolbar, input);
    await renderFilesList(content, phone);
  }

  async function renderFilesList(content: HTMLElement, phone: GrixPhone): Promise<void> {
    content.querySelector('.grix-vphone-file-list')?.remove();
    const fileList = element('div', 'grix-vphone-file-list');
    try {
      const files = await listPhoneFiles(accountId, phone.id);
      if (!files.length) {
        fileList.append(element('div', 'grix-vphone-empty-state', 'No files yet. Add a file to keep it inside this phone.'));
      }
      for (const file of files.sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
        const row = element('div', 'grix-vphone-file-row');
        const info = element('div', 'grix-vphone-file-info');
        info.append(element('strong', '', file.name), element('small', '', formatBytes(file.size)));
        const actions = element('div', 'grix-vphone-file-actions');
        const download = element('button', 'grix-vphone-file-action', '↓');
        download.type = 'button';
        download.title = 'Download ' + file.name;
        download.addEventListener('click', () => {
          const url = URL.createObjectURL(file.blob);
          const anchor = element('a') as HTMLAnchorElement;
          anchor.href = url;
          anchor.download = file.name;
          anchor.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        });
        const remove = element('button', 'grix-vphone-file-action danger', '×');
        remove.type = 'button';
        remove.title = 'Delete ' + file.name;
        remove.addEventListener('click', async () => {
          await removePhoneFile(file.id);
          await renderFilesList(content, phone);
        });
        actions.append(download, remove);
        row.append(info, actions);
        fileList.append(row);
      }
    } catch (error) {
      fileList.append(element('div', 'grix-vphone-empty-state', error instanceof Error ? error.message : 'File storage is unavailable.'));
    }
    content.append(fileList);
  }

  function renderStore(content: HTMLElement, phone: GrixPhone): void {
    content.append(element('p', 'grix-vphone-app-caption', 'Small apps made for the GRIX runtime.'));
    const catalog = element('div', 'grix-vphone-store-list');
    for (const app of APP_CATALOG) {
      const installed = phone.installedApps.includes(app.id);
      const row = element('article', 'grix-vphone-store-item');
      const icon = element('span', 'grix-vphone-store-icon app-' + app.id, app.icon);
      const info = element('div', 'grix-vphone-store-info');
      info.append(element('strong', '', app.name), element('small', '', app.description), element('em', '', 'GRIX package · v' + app.version));
      const action = element('button', 'grix-vphone-small-button' + (installed ? ' installed' : ''), installed ? 'Installed' : 'Install');
      action.type = 'button';
      action.disabled = installed;
      action.addEventListener('click', () => {
        if (!phone.installedApps.includes(app.id)) phone.installedApps.push(app.id);
        persistPhones();
        renderPhoneList();
        renderPhone();
      });
      row.append(icon, info, action);
      catalog.append(row);
    }
    content.append(catalog, element('p', 'grix-vphone-inline-hint', 'These apps are bundled with this GRIXDroid version. Remote third-party package downloads will be added with signed .gapp packages.'));
  }

  function renderSettings(content: HTMLElement, phone: GrixPhone): void {
    content.append(element('p', 'grix-vphone-app-caption', 'Personalize this virtual phone.'));
    const nameLabel = element('label', 'grix-vphone-field-label', 'Phone name');
    const nameInput = element('input', 'grix-vphone-field') as HTMLInputElement;
    nameInput.value = phone.name;
    nameInput.maxLength = 36;
    nameInput.addEventListener('change', () => {
      phone.name = nameInput.value.trim().slice(0, 36) || 'GRIX Phone';
      persistPhones();
      renderPhoneList();
      selectedName.textContent = phone.name;
    });
    nameLabel.append(nameInput);
    const profileLabel = element('label', 'grix-vphone-field-label', 'Display profile');
    const profileSelect = element('select', 'grix-vphone-field') as HTMLSelectElement;
    for (const [value, label] of [['standard', 'Standard · 360 × 800'], ['compact', 'Compact · 320 × 720']]) {
      const option = element('option', '', label) as HTMLOptionElement;
      option.value = value;
      profileSelect.append(option);
    }
    profileSelect.value = phone.displayProfile;
    profileSelect.addEventListener('change', () => {
      phone.displayProfile = profileSelect.value === 'compact' ? 'compact' : 'standard';
      persistPhones();
      selectedProfile.textContent = 'GRIX OS · ' + (phone.displayProfile === 'compact' ? 'Compact display' : 'Standard display');
    });
    profileLabel.append(profileSelect);
    content.append(nameLabel, profileLabel, element('span', 'grix-vphone-inline-hint', 'Wallpaper'));
    const wallpapers = element('div', 'grix-vphone-wallpaper-options');
    for (const choice of ['aurora', 'sunset', 'midnight'] as const) {
      const button = element('button', 'grix-vphone-wallpaper-choice wallpaper-' + choice + (phone.wallpaper === choice ? ' selected' : ''));
      button.type = 'button';
      button.setAttribute('aria-label', choice + ' wallpaper');
      button.title = choice;
      button.addEventListener('click', () => {
        phone.wallpaper = choice;
        persistPhones();
        renderPhone();
      });
      wallpapers.append(button);
    }
    content.append(wallpapers);
    const restart = element('button', 'grix-vphone-small-button', 'Restart to home screen');
    restart.type = 'button';
    restart.addEventListener('click', goHome);
    content.append(restart);
  }

  function renderTasks(content: HTMLElement, phone: GrixPhone): void {
    const form = element('form', 'grix-vphone-task-form');
    const input = element('input', 'grix-vphone-field') as HTMLInputElement;
    input.placeholder = 'Add a task';
    input.maxLength = 100;
    input.required = true;
    const add = element('button', 'grix-vphone-small-button', 'Add');
    add.type = 'submit';
    form.append(input, add);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const title = input.value.trim();
      if (!title) return;
      phone.tasks.unshift({ id: crypto.randomUUID(), title, done: false });
      persistPhones();
      renderPhone();
    });
    const tasks = element('div', 'grix-vphone-task-list');
    for (const task of phone.tasks) {
      const row = element('label', 'grix-vphone-task-row' + (task.done ? ' done' : ''));
      const checkbox = element('input') as HTMLInputElement;
      checkbox.type = 'checkbox';
      checkbox.checked = task.done;
      checkbox.addEventListener('change', () => {
        task.done = checkbox.checked;
        persistPhones();
        renderPhone();
      });
      const title = element('span', '', task.title);
      const remove = element('button', 'grix-vphone-task-remove', '×');
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Delete task');
      remove.addEventListener('click', (event) => {
        event.preventDefault();
        phone.tasks = phone.tasks.filter((item) => item.id !== task.id);
        persistPhones();
        renderPhone();
      });
      row.append(checkbox, title, remove);
      tasks.append(row);
    }
    if (!phone.tasks.length) tasks.append(element('div', 'grix-vphone-empty-state', 'Your task list is clear. Add something you want to remember.'));
    content.append(element('p', 'grix-vphone-app-caption', 'Your tasks stay on this phone.'), form, tasks);
  }

  function renderWeb(content: HTMLElement): void {
    content.append(element('p', 'grix-vphone-app-caption', 'Open a website using your browser. Pages open outside the virtual phone for now.'));
    const form = element('form', 'grix-vphone-web-form');
    const input = element('input', 'grix-vphone-field') as HTMLInputElement;
    input.type = 'url';
    input.placeholder = 'https://example.com';
    input.value = 'https://';
    input.required = true;
    const open = element('button', 'grix-vphone-small-button', 'Open website');
    open.type = 'submit';
    form.append(input, open);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      try {
        const url = new URL(input.value.trim());
        if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Only HTTP and HTTPS websites are supported.');
        window.open(url.href, '_blank', 'noopener,noreferrer');
      } catch (error) {
        content.querySelector('.grix-vphone-error')?.remove();
        content.append(element('p', 'grix-vphone-error', error instanceof Error ? error.message : 'Enter a valid website address.'));
      }
    });
    content.append(form);
  }

  function openApp(appId: GrixAppId): void {
    const phone = activePhone();
    if (!phone.installedApps.includes(appId)) {
      activeApp = 'store';
    } else {
      activeApp = appId;
    }
    calculatorExpression = '';
    renderPhone();
  }

  function goHome(): void {
    activeApp = null;
    window.clearInterval(clockTimer);
    renderPhone();
  }

  function renderPhone(): void {
    window.clearInterval(clockTimer);
    const phone = activePhone();
    selectedName.textContent = phone.name;
    selectedProfile.textContent = 'GRIX OS · ' + (phone.displayProfile === 'compact' ? 'Compact display' : 'Standard display');
    frame.classList.toggle('landscape', orientation === 'landscape');
    frame.classList.toggle('compact', phone.displayProfile === 'compact');
    screen.classList.toggle('home-active', !activeApp);
    screen.replaceChildren(statusBar());
    const body = element('div', 'grix-vphone-screen-body');
    if (!activeApp) {
      body.append(renderHome(phone));
    } else {
      const appBody = element('div', 'grix-vphone-app-body');
      appBody.append(appHeader(activeApp));
      const content = element('div', 'grix-vphone-app-content');
      if (activeApp === 'notes') renderNotes(content, phone);
      else if (activeApp === 'calculator') renderCalculator(content);
      else if (activeApp === 'clock') renderClock(content);
      else if (activeApp === 'files') void renderFiles(content, phone);
      else if (activeApp === 'store') renderStore(content, phone);
      else if (activeApp === 'settings') renderSettings(content, phone);
      else if (activeApp === 'tasks') renderTasks(content, phone);
      else if (activeApp === 'web') renderWeb(content);
      appBody.append(content);
      body.append(appBody);
    }
    screen.append(body);
    const homeBar = element('button', 'grix-vphone-home-bar');
    homeBar.type = 'button';
    homeBar.setAttribute('aria-label', 'Return to home screen');
    homeBar.addEventListener('click', goHome);
    screen.append(homeBar);
  }

  function render(): void {
    renderPhoneList();
    renderPhone();
  }

  function addPhone(): void {
    const phone = createPhone(phones.length + 1);
    phones.push(phone);
    activePhoneId = phone.id;
    activeApp = null;
    orientation = 'portrait';
    persistPhones();
    render();
  }

  function deletePhone(phoneId: string): void {
    if (phones.length <= 1) {
      window.alert('Keep at least one GRIX virtual phone. You can reset its apps and data from Settings.');
      return;
    }
    const phone = phones.find((item) => item.id === phoneId);
    if (!phone || !window.confirm('Delete ' + phone.name + ' and its private files? This cannot be undone.')) return;
    void (async () => {
      try {
        const files = await listPhoneFiles(accountId, phone.id);
        for (const file of files) await removePhoneFile(file.id);
      } catch {
        // The phone record can still be removed if file storage is unavailable.
      }
      phones = phones.filter((item) => item.id !== phoneId);
      if (activePhoneId === phoneId) {
        activePhoneId = phones[0].id;
        activeApp = null;
      }
      persistPhones();
      render();
    })();
  }

  page.querySelector<HTMLButtonElement>('#grix-vphone-create')?.addEventListener('click', addPhone);
  page.querySelector<HTMLButtonElement>('#grix-vphone-rotate')?.addEventListener('click', () => {
    orientation = orientation === 'portrait' ? 'landscape' : 'portrait';
    renderPhone();
  });
  page.querySelector<HTMLButtonElement>('#grix-vphone-home')?.addEventListener('click', goHome);

  page.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const deleteButton = target.closest<HTMLButtonElement>('[data-delete-phone]');
    if (deleteButton?.dataset.deletePhone) deletePhone(deleteButton.dataset.deletePhone);
  });

  page.addEventListener('grix-vphone:delete', (event) => {
    const custom = event as CustomEvent<string>;
    if (custom.detail) deletePhone(custom.detail);
  });

  function refreshForAccount(): void {
    const nextAccount = currentAccountId();
    if (nextAccount !== accountId) {
      activePhoneId = '';
      loadPhones();
      render();
    }
  }

  function estimateLocalDataBytes(): number {
    try {
      return new Blob([localStorage.getItem(storageKey()) || '']).size;
    } catch {
      return 0;
    }
  }

  async function resetForCurrentAccount(): Promise<void> {
    const oldAccount = accountId;
    await removeAccountFiles(oldAccount);
    localStorage.removeItem(PHONE_STORAGE_PREFIX + oldAccount);
    activePhoneId = '';
    loadPhones();
    render();
  }

  loadPhones();
  render();
  window.addEventListener('grixdroid:workspace-ready', refreshForAccount);
  window.addEventListener('beforeunload', () => window.clearInterval(clockTimer));

  return { refreshForAccount, resetForCurrentAccount, estimateLocalDataBytes };
}
