import './grix-virtual-phones.css';

type GrixAppId = 'notes' | 'calculator' | 'clock' | 'files' | 'store' | 'settings' | 'tasks' | 'web';

type GrixTask = {
  id: string;
  title: string;
  done: boolean;
};

type GrixQuickSettings = {
  wifi: boolean;
  bluetooth: boolean;
  airplaneMode: boolean;
  location: boolean;
  hotspot: boolean;
  batterySaver: boolean;
  doNotDisturb: boolean;
  autoRotate: boolean;
};

type GrixPhone = {
  id: string;
  name: string;
  createdAt: string;
  installedApps: GrixAppId[];
  notes: string;
  tasks: GrixTask[];
  wallpaper: 'aurora' | 'sunset' | 'midnight';
  displayProfile: 'standard' | 'compact' | 'desktop';
  brightness: number;
  quickSettings: GrixQuickSettings;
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

const APP_ICON_SVGS: Record<GrixAppId, string> = {
  notes: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.5h7l4 4V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z"/><path d="M14 3.5V8h4M9 12h6M9 16h6"/></svg>',
  calculator: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 7h8M8 12h.01M12 12h.01M16 12h.01M8 16h.01M12 16h.01M16 16h.01"/></svg>',
  clock: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>',
  files: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 8a2 2 0 0 1 2-2H10l2 2h6.5a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/><path d="M3.5 10h17"/></svg>',
  store: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 8h14l-1 12H6L5 8Z"/><path d="M8 9V6a4 4 0 0 1 8 0v3M9 13h6"/></svg>',
  settings: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="m19.4 15 .1.1 1.1 1.9-2 2-1.9-1.1a8 8 0 0 1-1.7.7L14.5 21h-5l-.5-2.4a8 8 0 0 1-1.7-.7L5.4 19l-2-2 1.1-1.9a8 8 0 0 1-.7-1.7L1.5 13v-2l2.3-.5a8 8 0 0 1 .7-1.7L3.4 7l2-2 1.9 1.1a8 8 0 0 1 1.7-.7L9.5 3h5l.5 2.4a8 8 0 0 1 1.7.7L18.6 5l2 2-1.1 1.9a8 8 0 0 1 .7 1.7l2.3.5v2l-2.3.5a8 8 0 0 1-.8 1.4Z"/></svg>',
  tasks: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8 12 2.5 2.5L16.5 9"/></svg>',
  web: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3.5 12h17M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
};

const DEFAULT_QUICK_SETTINGS: GrixQuickSettings = {
  wifi: true, bluetooth: false, airplaneMode: false, location: true,
  hotspot: false, batterySaver: false, doNotDisturb: false, autoRotate: true,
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
  let defaultDisplayProfile: 'standard' | 'compact' | 'desktop' = 'standard';
  try {
    const preferences = JSON.parse(localStorage.getItem('grixdroid.workspace-settings.v1:' + currentAccountId()) || '{}') as { defaultPhoneProfile?: unknown };
    if (preferences.defaultPhoneProfile === 'compact' || preferences.defaultPhoneProfile === 'desktop') {
      defaultDisplayProfile = preferences.defaultPhoneProfile;
    }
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
    brightness: 82,
    quickSettings: { ...DEFAULT_QUICK_SETTINGS },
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
    displayProfile: raw.displayProfile === 'desktop' || raw.displayProfile === 'compact' ? raw.displayProfile : 'standard',
    brightness: Number.isFinite(raw.brightness) ? Math.max(35, Math.min(100, Number(raw.brightness))) : 82,
    quickSettings: {
      wifi: raw.quickSettings?.wifi !== false,
      bluetooth: raw.quickSettings?.bluetooth === true,
      airplaneMode: raw.quickSettings?.airplaneMode === true,
      location: raw.quickSettings?.location !== false,
      hotspot: raw.quickSettings?.hotspot === true,
      batterySaver: raw.quickSettings?.batterySaver === true,
      doNotDisturb: raw.quickSettings?.doNotDisturb === true,
      autoRotate: raw.quickSettings?.autoRotate !== false,
    },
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
    '<div class="grix-vphone-menu-wrap">',
    '  <button class="grix-vphone-menu-button" id="grix-vphone-menu-button" type="button" aria-label="Open GRIX menu" aria-haspopup="menu" aria-expanded="false"><span></span><span></span><span></span></button>',
    '  <div class="grix-vphone-menu-panel" id="grix-vphone-menu-panel" role="menu" aria-label="GRIX phone menu" hidden>',
    '    <button type="button" role="menuitem" id="grix-vphone-manage"><span>▣</span> My phones</button>',
    '    <button type="button" role="menuitem" id="grix-vphone-create"><span>＋</span> New phone</button>',
    '    <div class="grix-vphone-menu-divider"></div>',
    '    <button type="button" role="menuitem" id="grix-vphone-open-settings"><span>⚙</span> Settings</button>',
    '  </div>',
    '</div>',
    '<div class="grix-vphone-workspace">',
    '  <section class="grix-vphone-stage">',
    '    <div class="grix-vphone-stage-header"><div><strong id="grix-vphone-selected-name">GRIX Phone 01</strong><span id="grix-vphone-selected-profile">Standard phone</span></div></div>',
    '    <div class="grix-vphone-device-area"><div class="grix-vphone-frame" id="grix-vphone-frame"><div class="grix-vphone-speaker"></div><div class="grix-vphone-screen" id="grix-vphone-screen" role="application" aria-label="GRIX virtual phone screen"></div></div></div>',
    '  </section>',
    '  <button class="grix-vphone-manager-backdrop" id="grix-vphone-manager-backdrop" type="button" aria-label="Close phone list" hidden></button>',
    '  <aside class="grix-vphone-manager" id="grix-vphone-manager" hidden>',
    '    <div class="grix-vphone-manager-head"><div><span class="grix-vphone-eyebrow">DEVICES</span><h3>My phones</h3></div><div class="grix-vphone-manager-head-actions"><span id="grix-vphone-count">1 phone</span><button class="grix-vphone-manager-close" id="grix-vphone-manager-close" type="button" aria-label="Close phones">×</button></div></div>',
    '    <div class="grix-vphone-list" id="grix-vphone-list"></div>',
    '  </aside>',
    '</div>',
  ].join('');

  const list = page.querySelector<HTMLElement>('#grix-vphone-list')!;
  const screen = page.querySelector<HTMLElement>('#grix-vphone-screen')!;
  const frame = page.querySelector<HTMLElement>('#grix-vphone-frame')!;
  const selectedName = page.querySelector<HTMLElement>('#grix-vphone-selected-name')!;
  const selectedProfile = page.querySelector<HTMLElement>('#grix-vphone-selected-profile')!;
  const count = page.querySelector<HTMLElement>('#grix-vphone-count')!;
  const menuButton = page.querySelector<HTMLButtonElement>('#grix-vphone-menu-button')!;
  const menuPanel = page.querySelector<HTMLElement>('#grix-vphone-menu-panel')!;
  const manager = page.querySelector<HTMLElement>('#grix-vphone-manager')!;
  const managerBackdrop = page.querySelector<HTMLButtonElement>('#grix-vphone-manager-backdrop')!;
  let accountId = currentAccountId();
  let menuOpen = false;
  let managerOpen = false;
  let phones: GrixPhone[] = [];
  let activePhoneId = '';
  let activeApp: GrixAppId | null = null;
  let activeSettingsSection: 'home' | 'display' | 'wallpaper' | 'apps' | 'storage' | 'about' = 'home';
  let orientation: 'portrait' | 'landscape' = 'portrait';
  let quickSettingsOpen = false;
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

  function viewStateKey(): string {
    return 'grixdroid.virtual-phones.view.v1:' + accountId;
  }

  function persistViewState(): void {
    try {
      localStorage.setItem(viewStateKey(), JSON.stringify({ activePhoneId, activeApp, orientation }));
    } catch {
      // Phone content still persists independently when view-state storage is unavailable.
    }
  }

  function persistPhones(): void {
    try {
      localStorage.setItem(storageKey(), JSON.stringify(phones));
    } catch {
      // Keep the current session usable; the browser may reject writes when storage is full.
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
    let savedView: { activePhoneId?: unknown; activeApp?: unknown; orientation?: unknown } = {};
    try {
      savedView = JSON.parse(localStorage.getItem(viewStateKey()) || '{}') as typeof savedView;
    } catch {
      savedView = {};
    }
    activePhoneId = typeof savedView.activePhoneId === 'string' && phones.some((item) => item.id === savedView.activePhoneId)
      ? savedView.activePhoneId
      : phones[0].id;
    const savedPhone = phones.find((item) => item.id === activePhoneId) || phones[0];
    activeApp = typeof savedView.activeApp === 'string'
      && Object.prototype.hasOwnProperty.call(APP_LABELS, savedView.activeApp)
      && savedPhone.installedApps.includes(savedView.activeApp as GrixAppId)
      ? savedView.activeApp as GrixAppId
      : null;
    orientation = savedView.orientation === 'landscape' ? 'landscape' : 'portrait';
    if (savedPhone.displayProfile === 'desktop') orientation = 'landscape';
    quickSettingsOpen = false;
  }

  function renderPhoneList(): void {
    list.replaceChildren();
    count.textContent = phones.length + (phones.length === 1 ? ' phone' : ' phones');
    for (const phone of phones) {
      const row = element('div', 'grix-vphone-list-row');
      const button = element('button', 'grix-vphone-list-item' + (phone.id === activePhoneId ? ' active' : ''));
      button.type = 'button';
      button.setAttribute('aria-pressed', String(phone.id === activePhoneId));
      const icon = element('span', 'grix-vphone-device-thumb');
      icon.append(element('span', 'grix-vphone-device-thumb-screen'), element('span', 'grix-vphone-device-thumb-camera'));
      const details = element('span', 'grix-vphone-list-details');
      const profileName = phone.displayProfile === 'desktop' ? 'Desktop · 16:10'
        : phone.displayProfile === 'compact' ? 'Compact phone' : 'Standard phone';
      details.append(
        element('strong', '', phone.name),
        element('small', '', profileName),
      );
      const state = element('span', 'grix-vphone-list-state' + (phone.id === activePhoneId ? ' selected' : ''), phone.id === activePhoneId ? 'ACTIVE' : 'READY');
      button.append(icon, details, state);
      button.addEventListener('click', () => {
        activePhoneId = phone.id;
        activeApp = null;
        activeSettingsSection = 'home';
        quickSettingsOpen = false;
        orientation = phone.displayProfile === 'desktop' ? 'landscape' : 'portrait';
        persistViewState();
        setPhoneManager(false);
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
    const status = element('button', 'grix-vphone-status') as HTMLButtonElement;
    status.type = 'button';
    status.setAttribute('aria-label', 'Open quick settings');
    const left = element('span', 'grix-vphone-status-time');
    const right = element('span', 'grix-vphone-status-right');
    left.textContent = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date());
    right.textContent = 'GRIX OS  ·  ◉  ▰';
    status.append(left, right);
    status.addEventListener('click', () => {
      quickSettingsOpen = !quickSettingsOpen;
      renderPhone();
    });
    return status;
  }

  function renderQuickSettings(phone: GrixPhone): HTMLElement {
    const panel = element('section', 'grix-vphone-quick-settings');
    panel.setAttribute('aria-label', 'Quick controls');
    const heading = element('div', 'grix-vphone-quick-heading');
    const headingCopy = element('div');
    headingCopy.append(element('span', 'grix-vphone-quick-kicker', 'GRIX CONTROLS'));
    headingCopy.append(element('strong', '', new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric' }).format(new Date())));
    const openSettings = element('button', 'grix-vphone-quick-settings-link', 'All settings');
    openSettings.type = 'button';
    openSettings.addEventListener('click', () => {
      quickSettingsOpen = false;
      activeApp = 'settings';
      activeSettingsSection = 'home';
      persistViewState();
      renderPhone();
    });
    heading.append(headingCopy, openSettings);

    const brightness = element('label', 'grix-vphone-brightness');
    const brightnessHead = element('span', '', 'Brightness');
    const brightnessValue = element('strong', '', phone.brightness + '%');
    const brightnessRange = element('input') as HTMLInputElement;
    brightnessRange.type = 'range';
    brightnessRange.min = '35';
    brightnessRange.max = '100';
    brightnessRange.value = String(phone.brightness);
    brightnessRange.setAttribute('aria-label', 'Display brightness');
    brightnessRange.addEventListener('input', () => {
      phone.brightness = Number(brightnessRange.value);
      brightnessValue.textContent = phone.brightness + '%';
      screen.style.setProperty('--phone-brightness', String(phone.brightness / 100));
      persistPhones();
    });
    brightness.append(brightnessHead, brightnessValue, brightnessRange);

    const mode = element('div', 'grix-vphone-quick-mode');
    mode.append(element('span', 'grix-vphone-quick-kicker', 'SCREEN LAYOUT'));
    const modes = element('div', 'grix-vphone-quick-mode-buttons');
    for (const option of [
      { value: 'standard', label: 'Phone' },
      { value: 'desktop', label: 'Desktop' },
    ] as const) {
      const button = element('button', 'grix-vphone-quick-mode-button' + (phone.displayProfile === option.value ? ' active' : ''), option.label);
      button.type = 'button';
      button.setAttribute('aria-pressed', String(phone.displayProfile === option.value));
      button.addEventListener('click', () => {
        phone.displayProfile = option.value;
        orientation = option.value === 'desktop' ? 'landscape' : 'portrait';
        persistPhones();
        persistViewState();
        renderPhone();
      });
      modes.append(button);
    }
    mode.append(modes);
    panel.append(heading, brightness, mode);
    return panel;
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
      const glyph = element('span', 'grix-vphone-app-glyph app-' + appId);
      glyph.innerHTML = APP_ICON_SVGS[appId];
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
      const icon = element('span', 'grix-vphone-store-icon app-' + app.id);
      icon.innerHTML = APP_ICON_SVGS[app.id];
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
    content.classList.add('grix-os-settings');
    const pageTitle = activeSettingsSection === 'display' ? 'Display'
      : activeSettingsSection === 'wallpaper' ? 'Wallpaper'
      : activeSettingsSection === 'apps' ? 'Apps'
      : activeSettingsSection === 'storage' ? 'Storage'
      : activeSettingsSection === 'about' ? 'About phone'
      : 'Settings';

    if (activeSettingsSection !== 'home') {
      const detailHeader = element('div', 'grix-os-settings-detail-header');
      const back = element('button', 'grix-os-settings-back', '‹');
      back.type = 'button';
      back.setAttribute('aria-label', 'Back to Settings');
      back.addEventListener('click', () => {
        activeSettingsSection = 'home';
        renderPhone();
      });
      detailHeader.append(back, element('strong', '', pageTitle));
      content.append(detailHeader);
    } else {
      const profile = element('div', 'grix-os-settings-profile');
      const avatar = element('span', 'grix-os-settings-avatar', 'G');
      const identity = element('span', 'grix-os-settings-identity');
      identity.append(element('strong', '', phone.name), element('small', '', 'GRIX phone · GRIX OS'));
      profile.append(avatar, identity);
      content.append(profile, element('p', 'grix-os-settings-caption', 'Device preferences'));
    }

    const makeRow = (icon: string, title: string, summary: string, action: () => void): HTMLButtonElement => {
      const row = element('button', 'grix-os-settings-row') as HTMLButtonElement;
      row.type = 'button';
      const glyph = element('span', 'grix-os-settings-row-icon', icon);
      const copy = element('span', 'grix-os-settings-row-copy');
      copy.append(element('strong', '', title), element('small', '', summary));
      row.append(glyph, copy, element('span', 'grix-os-settings-chevron', '›'));
      row.addEventListener('click', action);
      return row;
    };

    if (activeSettingsSection === 'home') {
      const group = element('div', 'grix-os-settings-group');
      group.append(element('span', 'grix-os-settings-group-title', 'DEVICE'));
      group.append(
        makeRow('☼', 'Display', 'Brightness and screen layout', () => { activeSettingsSection = 'display'; renderPhone(); }),
        makeRow('◈', 'Wallpaper', 'Choose your phone background', () => { activeSettingsSection = 'wallpaper'; renderPhone(); }),
        makeRow('▦', 'Apps', 'Open and manage installed apps', () => { activeSettingsSection = 'apps'; renderPhone(); }),
      );
      group.append(element('span', 'grix-os-settings-group-title grix-os-settings-group-spaced', 'STORAGE & SYSTEM'));
      group.append(
        makeRow('▤', 'Storage', 'Saved phone data and uploaded files', () => { activeSettingsSection = 'storage'; renderPhone(); }),
        makeRow('ⓘ', 'About phone', 'Device name and software details', () => { activeSettingsSection = 'about'; renderPhone(); }),
      );
      content.append(group);
      return;
    }

    if (activeSettingsSection === 'display') {
      const brightnessGroup = element('section', 'grix-os-settings-control');
      const brightnessHead = element('div', 'grix-os-settings-control-head');
      brightnessHead.append(element('strong', '', 'Brightness'), element('span', '', phone.brightness + '%'));
      const brightnessRange = element('input') as HTMLInputElement;
      brightnessRange.type = 'range';
      brightnessRange.min = '35';
      brightnessRange.max = '100';
      brightnessRange.value = String(phone.brightness);
      brightnessRange.setAttribute('aria-label', 'Display brightness');
      brightnessRange.addEventListener('input', () => {
        phone.brightness = Number(brightnessRange.value);
        brightnessHead.querySelector('span')!.textContent = phone.brightness + '%';
        screen.style.setProperty('--phone-brightness', String(phone.brightness / 100));
        persistPhones();
      });
      brightnessGroup.append(brightnessHead, brightnessRange);

      const modeGroup = element('section', 'grix-os-settings-control');
      modeGroup.append(element('strong', '', 'Screen layout'));
      modeGroup.append(element('p', 'grix-os-settings-helper', 'Phone mode keeps the portrait screen. Desktop mode uses a wide 16:10 layout.'));
      const modes = element('div', 'grix-os-settings-choice-row');
      for (const option of [
        { value: 'standard', title: 'Phone', description: 'Portrait' },
        { value: 'desktop', title: 'Desktop', description: '16:10 wide' },
      ] as const) {
        const choice = element('button', 'grix-os-settings-choice' + (phone.displayProfile === option.value ? ' active' : ''));
        choice.type = 'button';
        choice.setAttribute('aria-pressed', String(phone.displayProfile === option.value));
        choice.append(element('strong', '', option.title), element('small', '', option.description));
        choice.addEventListener('click', () => {
          phone.displayProfile = option.value;
          orientation = option.value === 'desktop' ? 'landscape' : 'portrait';
          persistPhones();
          persistViewState();
          renderPhoneList();
          renderPhone();
        });
        modes.append(choice);
      }
      modeGroup.append(modes);
      content.append(brightnessGroup, modeGroup);
      return;
    }

    if (activeSettingsSection === 'apps') {
      const appList = element('div', 'grix-os-managed-app-list');
      for (const appId of phone.installedApps) {
        const app = APP_LABELS[appId];
        const row = element('article', 'grix-os-managed-app-row');
        const icon = element('span', 'grix-os-managed-app-icon app-' + appId);
        icon.innerHTML = APP_ICON_SVGS[appId];
        const copy = element('span', 'grix-os-managed-app-copy');
        copy.append(element('strong', '', app.name), element('small', '', appId === 'settings' || appId === 'store' ? 'GRIX system app' : 'Installed on this phone'));
        const actions = element('span', 'grix-os-managed-app-actions');
        const open = element('button', 'grix-os-managed-app-open', 'Open');
        open.type = 'button';
        open.addEventListener('click', () => {
          activeApp = appId;
          activeSettingsSection = 'home';
          quickSettingsOpen = false;
          persistViewState();
          renderPhone();
        });
        actions.append(open);
        if (appId !== 'settings' && appId !== 'store') {
          const remove = element('button', 'grix-os-managed-app-remove', 'Remove');
          remove.type = 'button';
          remove.setAttribute('aria-label', 'Uninstall ' + app.name);
          remove.addEventListener('click', () => {
            phone.installedApps = phone.installedApps.filter((item) => item !== appId);
            if (!phone.installedApps.includes('store')) phone.installedApps.push('store');
            persistPhones();
            renderPhoneList();
            renderPhone();
          });
          actions.append(remove);
        } else {
          const systemLabel = element('span', 'grix-os-managed-app-system', 'System');
          actions.append(systemLabel);
        }
        row.append(icon, copy, actions);
        appList.append(row);
      }
      if (!phone.installedApps.length) {
        appList.append(element('p', 'grix-os-settings-empty', 'No apps are installed.'));
      }
      const note = element('p', 'grix-os-settings-note', 'Settings and GRIX Store are protected system apps. Removed apps can be installed again from GRIX Store.');
      content.append(appList, note);
      return;
    }

    if (activeSettingsSection === 'storage') {
      const phoneDataBytes = new Blob([JSON.stringify({
        notes: phone.notes,
        tasks: phone.tasks,
        installedApps: phone.installedApps,
        wallpaper: phone.wallpaper,
        displayProfile: phone.displayProfile,
        brightness: phone.brightness,
      })]).size;

      const dataCard = element('section', 'grix-os-storage-card');
      const dataHead = element('div', 'grix-os-storage-head');
      dataHead.append(element('span', 'grix-os-storage-icon', '▤'));
      const dataCopy = element('div', 'grix-os-storage-copy');
      dataCopy.append(element('strong', '', 'Phone data'), element('small', '', 'Notes, tasks, app list and preferences'));
      dataHead.append(dataCopy, element('strong', 'grix-os-storage-size', formatBytes(phoneDataBytes)));
      dataCard.append(dataHead);

      const fileCard = element('section', 'grix-os-storage-card');
      const fileHeader = element('div', 'grix-os-storage-file-heading');
      const fileTitle = element('strong', '', 'Files');
      const fileCount = element('span', '', 'Loading…');
      fileHeader.append(fileTitle, fileCount);
      const fileTotal = element('div', 'grix-os-storage-file-total', 'Reading saved files…');
      const fileList = element('div', 'grix-os-storage-file-list');
      fileCard.append(fileHeader, fileTotal, fileList);
      content.append(dataCard, fileCard);

      void listPhoneFiles(accountId, phone.id).then((files) => {
        const totalBytes = files.reduce((total, file) => total + file.size, 0);
        fileCount.textContent = files.length + (files.length === 1 ? ' file' : ' files');
        fileTotal.textContent = formatBytes(totalBytes) + ' used by uploaded files';
        fileList.replaceChildren();
        if (!files.length) {
          fileList.append(element('p', 'grix-os-settings-empty', 'No uploaded files are saved on this phone yet.'));
          return;
        }
        for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
          const row = element('div', 'grix-os-storage-file-row');
          const name = element('span', 'grix-os-storage-file-name');
          name.append(element('strong', '', file.name), element('small', '', file.type || 'File'));
          row.append(name, element('span', 'grix-os-storage-file-size', formatBytes(file.size)));
          fileList.append(row);
        }
      }).catch((error) => {
        fileCount.textContent = 'Unavailable';
        fileTotal.textContent = error instanceof Error ? error.message : 'Saved files could not be read.';
      });
      content.append(element('p', 'grix-os-settings-note', 'These figures cover this GRIX virtual phone’s browser-saved data. They are not Android hardware storage readings.'));
      return;
    }

    if (activeSettingsSection === 'wallpaper') {
      const wallpaperGroup = element('section', 'grix-os-settings-control');
      wallpaperGroup.append(element('strong', '', 'Choose a wallpaper'));
      const wallpapers = element('div', 'grix-os-wallpaper-grid');
      const names: Record<GrixPhone['wallpaper'], string> = { aurora: 'Aurora', sunset: 'Sunset', midnight: 'Midnight' };
      for (const choice of ['aurora', 'sunset', 'midnight'] as const) {
        const button = element('button', 'grix-os-wallpaper-choice' + (phone.wallpaper === choice ? ' selected' : ''));
        button.type = 'button';
        button.setAttribute('aria-pressed', String(phone.wallpaper === choice));
        const preview = element('span', 'grix-os-wallpaper-preview wallpaper-' + choice);
        button.append(preview, element('strong', '', names[choice]));
        button.addEventListener('click', () => {
          phone.wallpaper = choice;
          persistPhones();
          renderPhoneList();
          renderPhone();
        });
        wallpapers.append(button);
      }
      wallpaperGroup.append(wallpapers);
      content.append(wallpaperGroup);
      return;
    }

    const nameGroup = element('section', 'grix-os-settings-control');
    nameGroup.append(element('strong', '', 'Device name'));
    const nameInput = element('input', 'grix-vphone-field') as HTMLInputElement;
    nameInput.value = phone.name;
    nameInput.maxLength = 36;
    nameInput.autocomplete = 'off';
    nameInput.addEventListener('change', () => {
      phone.name = nameInput.value.trim().slice(0, 36) || 'GRIX Phone';
      persistPhones();
      renderPhoneList();
      renderPhone();
    });
    nameGroup.append(nameInput);

    const aboutGroup = element('section', 'grix-os-settings-control grix-os-about-list');
    for (const [label, value] of [
      ['Device', 'GRIX Virtual Phone'],
      ['Operating system', 'GRIX OS'],
      ['Version', '0.1'],
      ['Runtime', 'GRIX browser environment'],
    ]) {
      const row = element('div', 'grix-os-about-row');
      row.append(element('span', '', label), element('strong', '', value));
      aboutGroup.append(row);
    }
    content.append(nameGroup, aboutGroup);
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
    if (appId === 'settings') activeSettingsSection = 'home';
    quickSettingsOpen = false;
    calculatorExpression = '';
    persistViewState();
    renderPhone();
  }

  function goHome(): void {
    activeApp = null;
    quickSettingsOpen = false;
    window.clearInterval(clockTimer);
    persistViewState();
    renderPhone();
  }

  function renderPhone(): void {
    window.clearInterval(clockTimer);
    const phone = activePhone();
    selectedName.textContent = phone.name;
    selectedProfile.textContent = phone.displayProfile === 'desktop'
      ? 'Desktop · 16:10'
      : phone.displayProfile === 'compact' ? 'Compact phone' : 'Standard phone';
    frame.classList.toggle('landscape', orientation === 'landscape' || phone.displayProfile === 'desktop');
    frame.classList.toggle('compact', phone.displayProfile === 'compact');
    frame.classList.toggle('desktop', phone.displayProfile === 'desktop');
    screen.style.setProperty('--phone-brightness', String(phone.brightness / 100));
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
    if (quickSettingsOpen) screen.append(renderQuickSettings(phone));
    const homeBar = element('button', 'grix-vphone-home-bar');
    homeBar.type = 'button';
    homeBar.setAttribute('aria-label', 'Return to home screen');
    homeBar.addEventListener('click', goHome);
    screen.append(homeBar);
    persistViewState();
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
    activeSettingsSection = 'home';
    quickSettingsOpen = false;
    orientation = phone.displayProfile === 'desktop' ? 'landscape' : 'portrait';
    persistPhones();
    persistViewState();
    render();
  }

  function deletePhone(phoneId: string): void {
    if (phones.length <= 1) {
      window.alert('Keep at least one GRIX phone.');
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
        activeSettingsSection = 'home';
        quickSettingsOpen = false;
      }
      persistPhones();
      persistViewState();
      render();
    })();
  }

  function closePhoneMenu(): void {
    menuOpen = false;
    menuPanel.hidden = true;
    menuButton.setAttribute('aria-expanded', 'false');
    menuButton.setAttribute('aria-label', 'Open GRIX menu');
  }

  function setPhoneMenu(open: boolean): void {
    menuOpen = open;
    menuPanel.hidden = !open;
    menuButton.setAttribute('aria-expanded', String(open));
    menuButton.setAttribute('aria-label', open ? 'Close GRIX menu' : 'Open GRIX menu');
  }

  function setPhoneManager(open: boolean): void {
    managerOpen = open;
    manager.hidden = !open;
    managerBackdrop.hidden = !open;
    if (open) closePhoneMenu();
  }

  menuButton.addEventListener('click', () => setPhoneMenu(!menuOpen));
  page.querySelector<HTMLButtonElement>('#grix-vphone-create')?.addEventListener('click', () => {
    closePhoneMenu();
    addPhone();
  });
  page.querySelector<HTMLButtonElement>('#grix-vphone-manage')?.addEventListener('click', () => {
    setPhoneManager(!managerOpen);
  });
  page.querySelector<HTMLButtonElement>('#grix-vphone-open-settings')?.addEventListener('click', () => {
    closePhoneMenu();
    openApp('settings');
  });
  page.querySelector<HTMLButtonElement>('#grix-vphone-manager-close')?.addEventListener('click', () => setPhoneManager(false));
  managerBackdrop.addEventListener('click', () => setPhoneManager(false));
  page.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (menuOpen && !menuPanel.contains(target) && !menuButton.contains(target)) closePhoneMenu();
  });
  page.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closePhoneMenu();
      setPhoneManager(false);
    }
  });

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
