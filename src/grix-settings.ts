import './grix-settings.css';

type GrixSettingsPhone = {
  id: string;
  name: string;
  createdAt: string;
  installedApps: string[];
  notes: string;
  tasks: Array<{ id: string; title: string; done: boolean }>;
  wallpaper: 'aurora' | 'sunset' | 'midnight';
  displayProfile: 'standard' | 'compact' | 'desktop';
  brightness: number;
  quickSettings: {
    wifi: boolean;
    bluetooth: boolean;
    airplaneMode: boolean;
    location: boolean;
    hotspot: boolean;
    batterySaver: boolean;
    doNotDisturb: boolean;
    autoRotate: boolean;
  };
};

type GrixSettingsFile = {
  id: string;
  name: string;
  type: string;
  size: number;
};

type GrixSettingsContext = {
  accountId: string;
  section: string;
  screen: HTMLElement;
  phone: GrixSettingsPhone;
  navigate(section: string): void;
  persistPhone(): void;
  refresh(): void;
  setDisplayProfile(profile: 'standard' | 'compact' | 'desktop'): void;
  openApp(appId: string): void;
  listFiles(): Promise<GrixSettingsFile[]>;
  removeFile(fileId: string): Promise<void>;
};

type GrixSettingsState = {
  theme: 'system' | 'light' | 'dark';
  reduceMotion: boolean;
  highContrast: boolean;
  fontScale: 'small' | 'normal' | 'large';
  notificationEnabled: boolean;
  vibration: boolean;
  mediaVolume: number;
  ringVolume: number;
  alarmVolume: number;
  callVolume: number;
  dataSaver: boolean;
  networkProfile: 'shared' | 'offline' | 'limited' | 'high-latency';
  clipboardSharing: boolean;
  hostFileSharing: boolean;
  confirmExternalLinks: boolean;
  language: 'English';
  automaticDateTime: boolean;
};

const SETTINGS_PREFIX = 'grixdroid.settings.v2:';
const SYSTEM_APPS = ['notes', 'calculator', 'clock', 'files', 'store', 'settings'];
const APP_NAMES: Record<string, string> = {
  notes: 'Notes',
  calculator: 'Calculator',
  clock: 'Clock',
  files: 'Files',
  store: 'GRIX Store',
  settings: 'Settings',
  tasks: 'Tasks',
  web: 'Web',
};

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function safePercent(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.max(0, Math.min(100, numeric)) : fallback;
}

function defaults(): GrixSettingsState {
  return {
    theme: 'dark',
    reduceMotion: false,
    highContrast: false,
    fontScale: 'normal',
    notificationEnabled: true,
    vibration: true,
    mediaVolume: 70,
    ringVolume: 65,
    alarmVolume: 75,
    callVolume: 70,
    dataSaver: false,
    networkProfile: 'shared',
    clipboardSharing: false,
    hostFileSharing: false,
    confirmExternalLinks: true,
    language: 'English',
    automaticDateTime: true,
  };
}

function readState(phone: GrixSettingsPhone, accountId: string): GrixSettingsState {
  const fallback = defaults();
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_PREFIX + accountId + ':' + phone.id) || '{}') as Partial<GrixSettingsState>;
    return {
      ...fallback,
      ...raw,
      theme: raw.theme === 'light' ? 'light' : 'dark',
      reduceMotion: raw.reduceMotion === true,
      highContrast: raw.highContrast === true,
      fontScale: raw.fontScale === 'small' || raw.fontScale === 'large' ? raw.fontScale : 'normal',
      notificationEnabled: raw.notificationEnabled !== false,
      vibration: raw.vibration !== false,
      mediaVolume: safePercent(raw.mediaVolume, fallback.mediaVolume),
      ringVolume: safePercent(raw.ringVolume, fallback.ringVolume),
      alarmVolume: safePercent(raw.alarmVolume, fallback.alarmVolume),
      callVolume: safePercent(raw.callVolume, fallback.callVolume),
      dataSaver: raw.dataSaver === true,
      networkProfile: raw.networkProfile === 'offline' || raw.networkProfile === 'limited' || raw.networkProfile === 'high-latency' ? raw.networkProfile : 'shared',
      clipboardSharing: raw.clipboardSharing === true,
      hostFileSharing: raw.hostFileSharing === true,
      confirmExternalLinks: raw.confirmExternalLinks !== false,
      language: 'English',
      automaticDateTime: raw.automaticDateTime !== false,
    };
  } catch {
    return fallback;
  }
}

export function renderGrixSettings(
  content: HTMLElement,
  phone: GrixSettingsPhone,
  context: GrixSettingsContext,
): void {
  const state = readState(phone, context.accountId);
  content.classList.add('grix-os-settings', 'grix-settings-v2');
  content.dataset.theme = state.theme;
  content.dataset.fontScale = state.fontScale;
  content.classList.toggle('grix-settings-reduced-motion', state.reduceMotion);
  content.classList.toggle('grix-settings-high-contrast', state.highContrast);

  const save = (): void => {
    try {
      localStorage.setItem(SETTINGS_PREFIX + context.accountId + ':' + phone.id, JSON.stringify(state));
    } catch {
      // The phone remains usable if the browser blocks or fills local storage.
    }
    context.persistPhone();
  };

  const refresh = (): void => {
    save();
    context.refresh();
  };

  const divider = (): HTMLElement => el('div', 'grix-settings-divider');
  const helper = (text: string): HTMLElement => el('p', 'grix-settings-helper', text);
  const panel = (title: string, description?: string): HTMLElement => {
    const node = el('section', 'grix-settings-panel');
    const head = el('div', 'grix-settings-panel-head');
    head.append(el('strong', '', title));
    if (description) head.append(el('small', '', description));
    node.append(head);
    return node;
  };

  const settingRow = (
    title: string,
    summary: string,
    value: string,
    onClick: () => void,
    icon = '›',
  ): HTMLButtonElement => {
    const row = el('button', 'grix-settings-row') as HTMLButtonElement;
    row.type = 'button';
    const copy = el('span', 'grix-settings-row-copy');
    copy.append(el('strong', '', title), el('small', '', summary));
    row.append(el('span', 'grix-settings-row-icon', icon), copy);
    const end = el('span', 'grix-settings-row-end');
    end.append(el('small', '', value), el('span', '', '›'));
    row.append(end);
    row.addEventListener('click', onClick);
    return row;
  };

  const switchRow = (
    title: string,
    summary: string,
    checked: boolean,
    onChange: (value: boolean) => void,
    disabled = false,
  ): HTMLElement => {
    const row = el('label', 'grix-settings-switch-row' + (disabled ? ' is-disabled' : ''));
    const copy = el('span', 'grix-settings-row-copy');
    copy.append(el('strong', '', title), el('small', '', summary));
    const input = el('input') as HTMLInputElement;
    input.type = 'checkbox';
    input.className = 'grix-settings-switch';
    input.checked = checked;
    input.disabled = disabled;
    input.addEventListener('change', () => onChange(input.checked));
    row.append(copy, input);
    return row;
  };

  const selectRow = (
    title: string,
    summary: string,
    value: string,
    options: Array<{ label: string; value: string }>,
    onChange: (value: string) => void,
  ): HTMLElement => {
    const row = el('label', 'grix-settings-select-row');
    const copy = el('span', 'grix-settings-row-copy');
    copy.append(el('strong', '', title), el('small', '', summary));
    const select = el('select', 'grix-settings-select') as HTMLSelectElement;
    for (const option of options) {
      const item = el('option', '', option.label) as HTMLOptionElement;
      item.value = option.value;
      select.append(item);
    }
    select.value = value;
    select.addEventListener('change', () => onChange(select.value));
    row.append(copy, select);
    return row;
  };

  const rangeRow = (
    title: string,
    value: number,
    onChange: (value: number) => void,
    min = 0,
    max = 100,
  ): HTMLElement => {
    const row = el('div', 'grix-settings-range-row');
    const head = el('div', 'grix-settings-range-head');
    head.append(el('strong', '', title));
    const output = el('span', '', value + '%');
    head.append(output);
    const input = el('input') as HTMLInputElement;
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.value = String(value);
    input.addEventListener('input', () => {
      const next = Number(input.value);
      output.textContent = next + '%';
      onChange(next);
    });
    row.append(head, input);
    return row;
  };

  const unavailable = (title: string, description: string): HTMLElement => {
    const card = el('div', 'grix-settings-unavailable');
    card.append(el('strong', '', title), el('p', '', description), el('span', '', 'Not connected in this runtime'));
    return card;
  };

  const pageTitle: Record<string, string> = {
    network: 'Network & internet',
    devices: 'Connected devices',
    apps: 'Apps',
    notifications: 'Notifications',
    display: 'Display & layout',
    sound: 'Sound & vibration',
    wallpaper: 'Wallpaper & style',
    storage: 'Storage & backup',
    privacy: 'Privacy & security',
    location: 'Location',
    accounts: 'Passwords & accounts',
    google: 'Google services',
    wellbeing: 'Digital wellbeing',
    safety: 'Safety & emergency',
    accessibility: 'Accessibility',
    profile: 'Virtual device',
    performance: 'Performance & resources',
    hardware: 'Sensors & hardware',
    system: 'System',
    developer: 'Developer tools',
    about: 'About Grixdroid',
  };

  content.replaceChildren();

  if (context.section !== 'home') {
    const header = el('div', 'grix-settings-detail-header');
    const back = el('button', 'grix-settings-back', '‹') as HTMLButtonElement;
    back.type = 'button';
    back.setAttribute('aria-label', 'Back to all settings');
    back.addEventListener('click', () => context.navigate('home'));
    header.append(back, el('div', 'grix-settings-detail-title', pageTitle[context.section] || 'Settings'));
    content.append(header);
  } else {
    const top = el('div', 'grix-settings-home-head');
    top.append(
      el('span', 'grix-settings-eyebrow', 'GRIX / DEVICE CENTER'),
      el('strong', '', 'Settings'),
      el('small', '', 'Everything your virtual phone needs.'),
    );
    const device = el('div', 'grix-settings-device-card');
    const deviceGlyph = el('span', 'grix-settings-device-glyph', 'G');
    const deviceCopy = el('span', 'grix-settings-device-copy');
    deviceCopy.append(
      el('strong', '', phone.name),
      el('small', '', 'GRIX native phone · ' + (phone.displayProfile === 'desktop' ? 'Desktop profile' : phone.displayProfile === 'compact' ? 'Compact profile' : 'Standard profile')),
    );
    const deviceStatus = el('span', 'grix-settings-device-status', 'ACTIVE');
    device.append(deviceGlyph, deviceCopy, deviceStatus);
    const searchWrap = el('label', 'grix-settings-search');
    searchWrap.append(el('span', '', '⌕'));
    const search = el('input') as HTMLInputElement;
    search.type = 'search';
    search.placeholder = 'Search settings';
    search.autocomplete = 'off';
    searchWrap.append(search);
    const list = el('div', 'grix-settings-home-list');
    const groups: Array<{ title: string; entries: Array<{ key: string; icon: string; title: string; summary: string; search: string }> }> = [
      {
        title: 'CONNECTIONS',
        entries: [
          { key: 'network', icon: '◉', title: 'Network & internet', summary: 'Wi-Fi, connection mode and data behavior', search: 'network internet wifi mobile data airplane hotspot dns' },
          { key: 'devices', icon: '⌁', title: 'Connected devices', summary: 'Bluetooth, USB and device sharing', search: 'connected devices bluetooth usb nfc cast' },
        ],
      },
      {
        title: 'PHONE EXPERIENCE',
        entries: [
          { key: 'display', icon: '◐', title: 'Display & layout', summary: 'Brightness, screen mode and appearance', search: 'display brightness screen resolution orientation theme dark light' },
          { key: 'sound', icon: '◖', title: 'Sound & vibration', summary: 'Volume levels, sound and touch feedback', search: 'sound volume vibration ringtone media alarm' },
          { key: 'wallpaper', icon: '▧', title: 'Wallpaper & style', summary: 'Phone background and visual theme', search: 'wallpaper style background theme' },
          { key: 'accessibility', icon: '◎', title: 'Accessibility', summary: 'Motion, contrast and readable text', search: 'accessibility motion contrast font text' },
        ],
      },
      {
        title: 'APPS & DATA',
        entries: [
          { key: 'apps', icon: '▦', title: 'Apps', summary: 'Installed apps and app management', search: 'apps installed app manager defaults uninstall' },
          { key: 'notifications', icon: '◌', title: 'Notifications', summary: 'Notification preferences and quiet mode', search: 'notifications alerts do not disturb quiet' },
          { key: 'storage', icon: '▤', title: 'Storage & backup', summary: 'Files, phone data and restore points', search: 'storage files data backup restore import export' },
        ],
      },
      {
        title: 'PRIVACY & ACCOUNT',
        entries: [
          { key: 'privacy', icon: '◇', title: 'Privacy & security', summary: 'Data isolation, sharing and access', search: 'privacy security isolation clipboard host files permissions' },
          { key: 'location', icon: '⌖', title: 'Location', summary: 'Location provider and test location support', search: 'location gps mock location' },
          { key: 'accounts', icon: '◉', title: 'Passwords & accounts', summary: 'Passwords, passkeys and account management', search: 'passwords passkeys accounts autofill sync sign in profile cloud' },
          { key: 'google', icon: 'G', title: 'Google services', summary: 'Google account, Play services and app services', search: 'google services play store play protect google account' },
          { key: 'wellbeing', icon: '◷', title: 'Digital wellbeing', summary: 'Screen time, app activity and focus tools', search: 'digital wellbeing screen time app timers focus bedtime usage' },
          { key: 'safety', icon: '＋', title: 'Safety & emergency', summary: 'Emergency features and safety information', search: 'safety emergency alerts contacts sos medical' },
        ],
      },
      {
        title: 'GRIX VIRTUAL DEVICE',
        entries: [
          { key: 'profile', icon: '▣', title: 'Virtual device', summary: 'Device identity and screen profile', search: 'virtual device identity name profile model' },
          { key: 'performance', icon: '▥', title: 'Performance & resources', summary: 'Runtime limits and resource information', search: 'performance cpu ram memory resources graphics' },
          { key: 'hardware', icon: '⌘', title: 'Sensors & hardware', summary: 'Camera, microphone and sensor capabilities', search: 'hardware sensors camera microphone gyroscope accelerometer' },
          { key: 'developer', icon: '</>', title: 'Developer tools', summary: 'Runtime information and diagnostic report', search: 'developer tools diagnostics logs runtime' },
          { key: 'system', icon: '⚙', title: 'System', summary: 'Language, date, system behavior and recovery', search: 'system language date time reset recovery' },
          { key: 'about', icon: 'ⓘ', title: 'About Grixdroid', summary: 'Runtime version and virtual device information', search: 'about version grixdroid build' },
        ],
      },
    ];

    for (const groupData of groups) {
      const group = el('section', 'grix-settings-home-group');
      group.append(el('div', 'grix-settings-group-label', groupData.title));
      for (const entry of groupData.entries) {
        const row = settingRow(
          entry.title,
          entry.summary,
          '',
          () => context.navigate(entry.key),
          entry.icon,
        );
        row.dataset.settingsSearch = (entry.title + ' ' + entry.summary + ' ' + entry.search).toLowerCase();
        group.append(row);
      }
      list.append(group);
    }
    search.addEventListener('input', () => {
      const term = search.value.trim().toLowerCase();
      for (const row of Array.from(list.querySelectorAll<HTMLButtonElement>('[data-settings-search]'))) {
        row.hidden = Boolean(term) && !row.dataset.settingsSearch?.includes(term);
      }
      for (const group of Array.from(list.querySelectorAll<HTMLElement>('.grix-settings-home-group'))) {
        group.hidden = !Array.from(group.querySelectorAll('[data-settings-search]')).some((row) => !(row as HTMLElement).hidden);
      }
    });
    const foot = el('p', 'grix-settings-home-foot', 'Settings belong to this virtual phone. Grix keeps phone data separate from the host device.');
    content.append(top, device, searchWrap, list, foot);
  }

  if (context.section === 'home') return;

  const addSection = (node: HTMLElement): void => { content.append(node); };
  if (context.section === 'network') {
    const card = panel('Connection preferences', 'Saved per virtual phone');
    card.append(
      switchRow('Wi-Fi preference', phone.quickSettings.wifi ? 'Enabled' : 'Disabled', phone.quickSettings.wifi, (value) => {
        phone.quickSettings.wifi = value;
        refresh();
      }),
      divider(),
      switchRow('Airplane mode', phone.quickSettings.airplaneMode ? 'Enabled' : 'Disabled', phone.quickSettings.airplaneMode, (value) => {
        phone.quickSettings.airplaneMode = value;
        if (value) phone.quickSettings.wifi = false;
        refresh();
      }),
      divider(),
      switchRow('Hotspot preference', phone.quickSettings.hotspot ? 'Enabled' : 'Disabled', phone.quickSettings.hotspot, (value) => {
        phone.quickSettings.hotspot = value;
        refresh();
      }),
      divider(),
      switchRow('Data Saver', state.dataSaver ? 'Enabled' : 'Disabled', state.dataSaver, (value) => {
        state.dataSaver = value;
        refresh();
      }),
      divider(),
      selectRow('Network testing profile', 'Choose a profile for Grix network testing', state.networkProfile, [
        { label: 'Shared host connection', value: 'shared' },
        { label: 'Offline test', value: 'offline' },
        { label: 'Limited bandwidth test', value: 'limited' },
        { label: 'High latency test', value: 'high-latency' },
      ], (value) => { state.networkProfile = value as GrixSettingsState['networkProfile']; refresh(); }),
    );
    card.append(helper('These are GRIX-side saved preferences. The browser-native phone currently uses the host browser network; it does not have a separately emulated Wi-Fi radio, SIM, carrier or cellular modem.'));
    addSection(card);
    addSection(unavailable('Mobile network & SIM', 'This runtime has no SIM slot, phone number, cellular radio or carrier service.'));
    addSection(unavailable('Private DNS & proxy', 'Per-device DNS and proxy routing need the GRIX network service before they can affect traffic.'));
  } else if (context.section === 'devices') {
    const card = panel('Device connections', 'Virtual device capabilities');
    card.append(
      switchRow('Bluetooth preference', phone.quickSettings.bluetooth ? 'Enabled' : 'Disabled', phone.quickSettings.bluetooth, (value) => {
        phone.quickSettings.bluetooth = value;
        refresh();
      }),
      divider(),
      switchRow('Location preference', phone.quickSettings.location ? 'Enabled' : 'Disabled', phone.quickSettings.location, (value) => {
        phone.quickSettings.location = value;
        refresh();
      }),
    );
    card.append(helper('Bluetooth and location values are saved for this phone, but a host-radio and sensor bridge is not connected to the GRIX-native runtime yet.'));
    addSection(card);
    addSection(unavailable('USB & file transfer', 'Direct USB device routing is not available in the browser-native phone.'));
    addSection(unavailable('NFC, nearby share & casting', 'These require native hardware or operating-system services that this runtime does not expose.'));
  } else if (context.section === 'display') {
    const card = panel('Screen appearance', 'These options change the GRIX phone display');
    card.append(
      rangeRow('Brightness', phone.brightness, (value) => {
        phone.brightness = Math.max(35, value);
        context.screen.style.setProperty('--phone-brightness', String(phone.brightness / 100));
        save();
      }, 35, 100),
      divider(),
      selectRow('Appearance', 'Settings screen color scheme', state.theme, [
        { label: 'System default', value: 'system' },
        { label: 'Light', value: 'light' },
        { label: 'Dark', value: 'dark' },
      ], (value) => {
        state.theme = value as GrixSettingsState['theme'];
        save();
        context.refresh();
      }),
      divider(),
      selectRow('Screen layout', 'Choose the shape of your virtual phone', phone.displayProfile, [
        { label: 'Standard phone', value: 'standard' },
        { label: 'Compact phone', value: 'compact' },
        { label: 'Desktop / wide', value: 'desktop' },
      ], (value) => context.setDisplayProfile(value as GrixSettingsPhone['displayProfile'])),
      divider(),
      switchRow('Auto-rotate preference', phone.quickSettings.autoRotate ? 'Enabled' : 'Disabled', phone.quickSettings.autoRotate, (value) => {
        phone.quickSettings.autoRotate = value;
        refresh();
      }),
    );
    card.append(helper('Brightness, appearance and phone/desktop layout are applied in this preview. Screen resolution and refresh rate are determined by the host viewport and are not independently emulated here.'));
    addSection(card);
  } else if (context.section === 'sound') {
    const card = panel('Volume preferences', 'Saved for this virtual phone');
    card.append(
      rangeRow('Media volume', state.mediaVolume, (value) => { state.mediaVolume = value; save(); }),
      divider(),
      rangeRow('Ring volume', state.ringVolume, (value) => { state.ringVolume = value; save(); }),
      divider(),
      rangeRow('Alarm volume', state.alarmVolume, (value) => { state.alarmVolume = value; save(); }),
      divider(),
      rangeRow('Call volume', state.callVolume, (value) => { state.callVolume = value; save(); }),
      divider(),
      switchRow('Touch vibration preference', state.vibration ? 'Enabled' : 'Disabled', state.vibration, (value) => { state.vibration = value; save(); }),
    );
    card.append(helper('The GRIX-native apps do not currently include a phone-call or system audio engine. These preferences are saved, but do not change host-device volume.'));
    addSection(card);
  } else if (context.section === 'wallpaper') {
    const card = panel('Wallpaper', 'Choose the virtual phone home background');
    const choices = el('div', 'grix-settings-wallpaper-grid');
    const names: Record<GrixSettingsPhone['wallpaper'], string> = { aurora: 'Aurora', sunset: 'Sunset', midnight: 'Midnight' };
    for (const choice of ['aurora', 'sunset', 'midnight'] as const) {
      const button = el('button', 'grix-settings-wallpaper-choice' + (phone.wallpaper === choice ? ' active' : '')) as HTMLButtonElement;
      button.type = 'button';
      button.setAttribute('aria-pressed', String(phone.wallpaper === choice));
      button.append(el('span', 'grix-settings-wallpaper-preview wallpaper-' + choice), el('strong', '', names[choice]));
      button.addEventListener('click', () => {
        phone.wallpaper = choice;
        refresh();
      });
      choices.append(button);
    }
    card.append(choices);
    addSection(card);
  } else if (context.section === 'apps') {
    const card = panel('Installed apps', 'Apps currently available on this GRIX phone');
    const list = el('div', 'grix-settings-app-list');
    for (const appId of phone.installedApps) {
      const row = el('div', 'grix-settings-app-row');
      const copy = el('div', 'grix-settings-app-copy');
      copy.append(
        el('strong', '', APP_NAMES[appId] || appId),
        el('small', '', SYSTEM_APPS.includes(appId) ? 'GRIX system application' : 'Installed on this phone'),
      );
      const actions = el('div', 'grix-settings-app-actions');
      const open = el('button', 'grix-settings-action', 'Open') as HTMLButtonElement;
      open.type = 'button';
      open.addEventListener('click', () => context.openApp(appId));
      actions.append(open);
      if (appId !== 'settings' && appId !== 'store') {
        const remove = el('button', 'grix-settings-action danger', 'Remove') as HTMLButtonElement;
        remove.type = 'button';
        remove.addEventListener('click', () => {
          if (!window.confirm('Remove ' + (APP_NAMES[appId] || appId) + ' from this phone?')) return;
          phone.installedApps = phone.installedApps.filter((item) => item !== appId);
          if (!phone.installedApps.includes('store')) phone.installedApps.push('store');
          refresh();
        });
        actions.append(remove);
      } else {
        actions.append(el('span', 'grix-settings-system-tag', 'Protected'));
      }
      row.append(copy, actions);
      list.append(row);
    }
    if (!phone.installedApps.length) list.append(helper('No apps are installed.'));
    card.append(list);
    card.append(helper('Settings and GRIX Store stay installed because they are required to manage the phone and reinstall bundled apps.'));
    addSection(card);
  } else if (context.section === 'notifications') {
    const card = panel('Notification preferences', 'Saved per virtual phone');
    card.append(
      switchRow('Notifications', state.notificationEnabled ? 'Allowed' : 'Muted', state.notificationEnabled, (value) => { state.notificationEnabled = value; save(); }),
      divider(),
      switchRow('Do Not Disturb', phone.quickSettings.doNotDisturb ? 'On' : 'Off', phone.quickSettings.doNotDisturb, (value) => {
        phone.quickSettings.doNotDisturb = value;
        refresh();
      }),
      divider(),
      switchRow('Notification vibration', state.vibration ? 'On' : 'Off', state.vibration, (value) => { state.vibration = value; save(); }),
    );
    card.append(helper('Notification preferences are stored. A full GRIX notification center and per-app notification channels are not connected yet.'));
    addSection(card);
  } else if (context.section === 'storage') {
    const dataSize = new Blob([JSON.stringify({
      name: phone.name,
      notes: phone.notes,
      tasks: phone.tasks,
      installedApps: phone.installedApps,
      wallpaper: phone.wallpaper,
      displayProfile: phone.displayProfile,
      brightness: phone.brightness,
      quickSettings: phone.quickSettings,
    })]).size;
    const dataCard = panel('Phone data', 'Local data saved for this virtual phone');
    dataCard.append(
      el('div', 'grix-settings-storage-total', formatBytes(dataSize)),
      helper('Settings, Notes, Tasks, app inventory and phone preferences.'),
    );
    addSection(dataCard);

    const filesCard = panel('Uploaded files', 'Files stored privately for this phone');
    const fileList = el('div', 'grix-settings-file-list');
    filesCard.append(el('p', 'grix-settings-helper', 'Loading saved files…'), fileList);
    addSection(filesCard);
    void context.listFiles().then((files) => {
      if (!filesCard.isConnected) return;
      filesCard.querySelector('.grix-settings-helper')?.remove();
      if (!files.length) {
        fileList.append(helper('No uploaded files are saved on this phone.'));
        return;
      }
      for (const file of files) {
        const row = el('div', 'grix-settings-file-row');
        const copy = el('div', 'grix-settings-file-copy');
        copy.append(el('strong', '', file.name), el('small', '', (file.type || 'File') + ' · ' + formatBytes(file.size)));
        const remove = el('button', 'grix-settings-action danger', 'Delete') as HTMLButtonElement;
        remove.type = 'button';
        remove.addEventListener('click', async () => {
          if (!window.confirm('Delete ' + file.name + ' from this phone?')) return;
          try {
            await context.removeFile(file.id);
            context.refresh();
          } catch {
            window.alert('The file could not be deleted.');
          }
        });
        row.append(copy, remove);
        fileList.append(row);
      }
    }).catch(() => {
      fileList.append(helper('Saved files could not be read in this browser.'));
    });

    const backupCard = panel("Backup & restore", "Export this phone's profile and preferences. Uploaded file contents are not included in this JSON backup yet.");
    const exportButton = el('button', 'grix-settings-primary-action', 'Export phone backup') as HTMLButtonElement;
    exportButton.type = 'button';
    exportButton.addEventListener('click', () => {
      const payload = {
        format: 'grixdroid-phone-backup',
        version: 1,
        exportedAt: new Date().toISOString(),
        phone: {
          name: phone.name,
          notes: phone.notes,
          tasks: phone.tasks,
          installedApps: phone.installedApps,
          wallpaper: phone.wallpaper,
          displayProfile: phone.displayProfile,
          brightness: phone.brightness,
          quickSettings: phone.quickSettings,
        },
        settings: state,
      };
      const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
      const anchor = el('a') as HTMLAnchorElement;
      anchor.href = url;
      anchor.download = 'grixdroid-' + phone.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-backup.json';
      anchor.click();
      URL.revokeObjectURL(url);
    });
    const importLabel = el('label', 'grix-settings-import-label', 'Restore from backup');
    const importInput = el('input') as HTMLInputElement;
    importInput.type = 'file';
    importInput.accept = 'application/json,.json';
    importInput.addEventListener('change', async () => {
      const file = importInput.files?.[0];
      if (!file) return;
      try {
        const payload = JSON.parse(await file.text()) as { format?: string; version?: number; phone?: Partial<GrixSettingsPhone>; settings?: Partial<GrixSettingsState> };
        if (payload.format !== 'grixdroid-phone-backup' || payload.version !== 1 || !payload.phone) {
          throw new Error('This file is not a supported GRIX phone backup.');
        }
        if (!window.confirm('Restore this backup over the current phone data? This replaces its Notes, Tasks, app list and preferences.')) return;
        const source = payload.phone;
        if (typeof source.name === 'string') phone.name = source.name.slice(0, 36) || phone.name;
        if (typeof source.notes === 'string') phone.notes = source.notes;
        if (Array.isArray(source.tasks)) phone.tasks = source.tasks.filter((task): task is { id: string; title: string; done: boolean } =>
          Boolean(task) && typeof task.id === 'string' && typeof task.title === 'string' && typeof task.done === 'boolean');
        if (Array.isArray(source.installedApps)) {
          const allowed = Object.keys(APP_NAMES);
          phone.installedApps = [...new Set([...SYSTEM_APPS, ...source.installedApps.filter((id): id is string => typeof id === 'string' && allowed.includes(id))])];
        }
        if (source.wallpaper === 'aurora' || source.wallpaper === 'sunset' || source.wallpaper === 'midnight') phone.wallpaper = source.wallpaper;
        if (source.displayProfile === 'standard' || source.displayProfile === 'compact' || source.displayProfile === 'desktop') phone.displayProfile = source.displayProfile;
        if (typeof source.brightness === 'number') phone.brightness = Math.max(35, Math.min(100, source.brightness));
        if (source.quickSettings) Object.assign(phone.quickSettings, source.quickSettings);
        if (payload.settings) {
          localStorage.setItem(SETTINGS_PREFIX + context.accountId + ':' + phone.id, JSON.stringify(payload.settings));
          Object.assign(state, readState(phone, context.accountId));
        }
        save();
        context.refresh();
      } catch (error) {
        window.alert(error instanceof Error ? error.message : 'The backup could not be restored.');
      } finally {
        importInput.value = '';
      }
    });
    importLabel.append(importInput);
    backupCard.append(exportButton, importLabel);
    addSection(backupCard);
  } else if (context.section === 'privacy') {
    const card = panel('GRIX data protection', 'How this virtual phone is separated from the host');
    card.append(
      el('div', 'grix-settings-security-status', '●  Per-phone data separation is active'),
      helper('Each virtual phone has its own saved phone record. Uploaded files are stored under that phone ID in the browser file database.'),
      divider(),
      switchRow('Ask before opening external websites', 'Confirm before the Web app opens a site outside the phone', state.confirmExternalLinks, (value) => { state.confirmExternalLinks = value; save(); }),
      divider(),
      switchRow('Host clipboard sharing', 'Remember this preference for a future host integration', state.clipboardSharing, (value) => { state.clipboardSharing = value; save(); }),
      divider(),
      switchRow('Host file sharing', 'Remember this preference for a future host integration', state.hostFileSharing, (value) => { state.hostFileSharing = value; save(); }),
    );
    card.append(helper('Grix-native apps run in a browser sandbox. Android app permission management is only available when a real Android runtime is attached.'));
    addSection(card);
  } else if (context.section === 'location') {
    const card = panel('Location services', 'Virtual location capability');
    card.append(
      switchRow('Location preference', phone.quickSettings.location ? 'Enabled' : 'Disabled', phone.quickSettings.location, (value) => {
        phone.quickSettings.location = value;
        refresh();
      }),
      helper('The browser-native GRIX phone does not currently include a GPS provider. This preference is saved but does not spoof or change the host device location.'),
    );
    addSection(card);
    addSection(unavailable('Mock location provider', 'Test coordinates and GPS routes require a dedicated sensor/location service.'));
  } else if (context.section === 'accounts') {
    const card = panel('Grix workspace account', 'The account that owns this virtual phone');
    card.append(
      el('div', 'grix-settings-security-status', context.accountId === 'local' ? '●  Local workspace' : '●  Signed-in workspace'),
      helper('Virtual phones are stored in the current Grix account scope. Account sign-in, password changes and billing are managed by the Grix workspace, outside the virtual phone.'),
    );
    addSection(card);
    addSection(unavailable('Android accounts & sync', 'Google account sign-in and Android account sync require a genuine Android runtime with the required system services.'));
  } else if (context.section === 'google') {
    addSection(unavailable('Google account & synchronization', 'The GRIX-native browser phone does not ship Google Play services or a Google account framework. Use a genuine Android compatibility device with licensed Google services for this workflow.'));
    addSection(unavailable('Google Play Store & Play Protect', 'Play Store, Play Protect and Google device certification are provided only by a compatible Android image or physical device, when legitimately available.'));
    addSection(helper('Grix does not imitate Google certification or claim Play Store availability on the native browser runtime.'));
  } else if (context.section === 'wellbeing') {
    addSection(unavailable('App activity & screen time', 'The current runtime does not yet collect accurate per-app foreground time, unlock counts or daily usage history.'));
    addSection(unavailable('Focus mode & app timers', 'Focus schedules, app limits and bedtime modes need app-lifecycle and scheduling services in the GRIX runtime.'));
    addSection(unavailable('Usage dashboard', 'A future Grix wellbeing dashboard can show per-phone app usage after usage events are collected with clear user consent.'));
  } else if (context.section === 'safety') {
    addSection(unavailable('Emergency calling & cellular alerts', 'The browser-native virtual phone has no SIM, cellular modem, emergency-call path or carrier emergency alert service.'));
    addSection(unavailable('Emergency contacts & SOS', 'Emergency contact storage and SOS actions must not be simulated as real emergency services. They require an explicitly supported native device integration.'));
    addSection(helper('Grix should clearly identify safety features that are unavailable in a virtual environment and never suggest that a browser phone can contact emergency services.'));
  } else if (context.section === 'accessibility') {
    const card = panel('Visual preferences', 'Applied to the GRIX Settings interface');
    card.append(
      selectRow('Text size', 'Increase or reduce settings text', state.fontScale, [
        { label: 'Small', value: 'small' },
        { label: 'Default', value: 'normal' },
        { label: 'Large', value: 'large' },
      ], (value) => { state.fontScale = value as GrixSettingsState['fontScale']; save(); context.refresh(); }),
      divider(),
      switchRow('High contrast', 'Increase contrast in settings', state.highContrast, (value) => { state.highContrast = value; save(); context.refresh(); }),
      divider(),
      switchRow('Reduce motion', 'Reduce interface transitions', state.reduceMotion, (value) => { state.reduceMotion = value; save(); context.refresh(); }),
    );
    addSection(card);
    addSection(unavailable('Screen reader & magnification', 'Native accessibility services need the GRIX Android host integration.'));
  } else if (context.section === 'profile') {
    const card = panel('Virtual device identity', 'Identity and screen profile for this GRIX phone');
    const nameInput = el('input', 'grix-settings-text-field') as HTMLInputElement;
    nameInput.type = 'text';
    nameInput.value = phone.name;
    nameInput.maxLength = 36;
    nameInput.addEventListener('change', () => {
      phone.name = nameInput.value.trim().slice(0, 36) || 'GRIX Phone';
      refresh();
    });
    card.append(el('strong', 'grix-settings-field-title', 'Device name'), nameInput, divider());
    card.append(selectRow('Device profile', 'Change the virtual screen layout', phone.displayProfile, [
      { label: 'Standard phone', value: 'standard' },
      { label: 'Compact phone', value: 'compact' },
      { label: 'Desktop / wide', value: 'desktop' },
    ], (value) => context.setDisplayProfile(value as GrixSettingsPhone['displayProfile'])));
    addSection(card);
  } else if (context.section === 'performance') {
    addSection(unavailable('CPU & memory allocation', 'The browser-native phone shares CPU and memory with the browser tab. It cannot reserve virtual cores or RAM. Use a worker-backed Android device for real resource allocation.'));
    const card = panel('Runtime behavior', 'What the current phone uses');
    card.append(
      el('div', 'grix-settings-metric', 'GRIX native browser runtime'),
      helper('Phone and app data are stored locally per account. CPU scheduling and memory use are managed by the host browser.'),
    );
    addSection(card);
  } else if (context.section === 'hardware') {
    addSection(unavailable('Camera & microphone', 'The bundled GRIX apps do not currently use a virtual camera or microphone service.'));
    addSection(unavailable('Accelerometer, gyroscope & NFC', 'Sensor emulation and NFC are not implemented in the browser-native phone.'));
    const card = panel('Input support', 'Available in this runtime');
    card.append(
      el('div', 'grix-settings-security-status', '●  Touch and pointer input'),
      el('div', 'grix-settings-security-status', '●  Keyboard input'),
      el('div', 'grix-settings-security-status', '●  Home / back navigation'),
    );
    addSection(card);
  } else if (context.section === 'system') {
    const card = panel('System preferences', 'Current GRIX-native system settings');
    card.append(
      selectRow('Language', 'Interface language currently available', state.language, [
        { label: 'English', value: 'English' },
      ], (value) => { state.language = value as 'English'; save(); }),
      divider(),
      switchRow('Automatic date & time', 'Use the host device date and time', state.automaticDateTime, (value) => { state.automaticDateTime = value; save(); }),
    );
    card.append(helper('More languages, time-zone overrides, OS updates and Android system services require additional runtime support.'));
    addSection(card);
  } else if (context.section === 'developer') {
    const card = panel('Runtime diagnostics', 'Information from the current GRIX phone');
    card.append(
      el('div', 'grix-settings-metric', 'GRIX native browser runtime'),
      el('div', 'grix-settings-security-status', '●  Local phone storage available'),
      el('div', 'grix-settings-security-status', '●  IndexedDB file storage adapter'),
      el('div', 'grix-settings-security-status', '●  Bundled GRIX app catalogue'),
      helper('This is not a full Android OS or a general-purpose APK emulator. Android framework debugging tools appear only in a connected Android runtime.'),
    );
    const report = el('button', 'grix-settings-primary-action', 'Export diagnostic report') as HTMLButtonElement;
    report.type = 'button';
    report.addEventListener('click', () => {
      const payload = {
        generatedAt: new Date().toISOString(),
        runtime: 'GRIX native browser runtime',
        phone: { id: phone.id, name: phone.name, displayProfile: phone.displayProfile, installedApps: phone.installedApps },
        capabilities: { localPhoneStorage: true, indexedDbFiles: true, androidFramework: false, hostRadioBridge: false, sensorProvider: false },
      };
      const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
      const anchor = el('a') as HTMLAnchorElement;
      anchor.href = url;
      anchor.download = 'grixdroid-diagnostics.json';
      anchor.click();
      URL.revokeObjectURL(url);
    });
    card.append(report);
    addSection(card);
  } else if (context.section === 'about') {
    const card = panel('Grixdroid', 'Virtual phone environment');
    for (const [label, value] of [
      ['Device name', phone.name],
      ['Device type', 'GRIX virtual phone'],
      ['Operating environment', 'Browser-native runtime'],
      ['Interface version', '0.1'],
      ['Display profile', phone.displayProfile],
      ['Installed apps', String(phone.installedApps.length)],
      ['Created', new Date(phone.createdAt).toLocaleDateString()],
    ]) {
      const row = el('div', 'grix-settings-about-row');
      row.append(el('span', '', label), el('strong', '', value));
      card.append(row);
    }
    addSection(card);
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const unit = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return (bytes / Math.pow(1024, unit)).toFixed(unit === 0 ? 0 : 1) + ' ' + units[unit];
}
