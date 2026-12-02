import './single-device-workspace.css';

function create<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function copySelectOptions(source: HTMLSelectElement, target: HTMLSelectElement): void {
  const current = source.value;
  target.replaceChildren(...Array.from(source.options, (option) => {
    const copy = document.createElement('option');
    copy.value = option.value;
    copy.textContent = option.textContent;
    copy.disabled = option.disabled;
    if (option.dataset.available) copy.dataset.available = option.dataset.available;
    return copy;
  }));
  target.value = current;
  target.disabled = source.disabled;
}

export function mountWorkspaceExperience(): void {
  const root = document.querySelector<HTMLElement>('#grixdroid-cloud-devices');
  const dashboard = root?.querySelector<HTMLElement>('#grix-cloud-dashboard');
  if (!root || !dashboard) return;

  const originalToolbar = dashboard.querySelector<HTMLElement>('.grix-cloud-toolbar');
  const account = originalToolbar?.querySelector<HTMLElement>('#grix-cloud-account');
  const signOut = originalToolbar?.querySelector<HTMLButtonElement>('#grix-cloud-signout');
  const refresh = originalToolbar?.querySelector<HTMLButtonElement>('#grix-cloud-refresh');
  const deviceList = dashboard.querySelector<HTMLElement>('#grix-cloud-device-list');
  const requestBox = dashboard.querySelector<HTMLElement>('.grix-cloud-request-box');
  const requestForm = requestBox?.querySelector<HTMLFormElement>('#grix-cloud-request-form');
  const requestList = dashboard.querySelector<HTMLElement>('#grix-cloud-request-list');
  const viewer = dashboard.querySelector<HTMLElement>('#grix-cloud-viewer')!;

  const modelSelect = requestBox?.querySelector<HTMLSelectElement>('#grix-cloud-device-model')!;
  const versionSelect = requestBox?.querySelector<HTMLSelectElement>('#grix-cloud-android-version')!;
  const nameInput = requestBox?.querySelector<HTMLInputElement>('#grix-cloud-device-name')!;
  const profileSelect = requestBox?.querySelector<HTMLSelectElement>('#grix-cloud-profile')!;
  const submitButton = requestBox?.querySelector<HTMLButtonElement>('#grix-cloud-request-submit')!;
  const targetStatus = requestBox?.querySelector<HTMLElement>('#grix-cloud-target-status')!;

  if (
    !originalToolbar || !account || !signOut || !refresh || !deviceList || !requestBox ||
    !requestForm || !requestList || !viewer || !modelSelect || !versionSelect ||
    !nameInput || !profileSelect || !submitButton || !targetStatus
  ) return;

  const shell = create('div', 'grixdroid-single-workspace');
  shell.innerHTML = [
    '<header class="grix-studio-header">',
    '  <div class="grix-studio-brand"><span class="grix-studio-mark">G</span><span><strong>GRIXDROID</strong><small>ANDROID DEVICE STUDIO</small></span></div>',
    '  <div class="grix-studio-account"></div>',
    '  <div class="grix-studio-account-actions"></div>',
    '</header>',
    '<main class="grix-studio-main">',
    '  <section class="grix-studio-selector" aria-label="Android device selector">',
    '    <div class="grix-studio-selector-heading"><div><span class="grix-studio-eyebrow">DEVICE SELECTOR</span><h1>Choose your Android</h1><p>One live device at a time. Select a model and Android version to launch it.</p></div><span class="grix-studio-ready-indicator"><i></i> WORKER AVAILABILITY</span></div>',
    '    <div class="grix-studio-selector-row">',
    '      <label class="grix-studio-field"><span>Device model</span><select id="grix-studio-model" aria-label="Device model"></select></label>',
    '      <label class="grix-studio-field"><span>Android version</span><select id="grix-studio-android" aria-label="Android version"></select></label>',
    '      <button class="grix-studio-create" id="grix-studio-create" type="button">Create device <span aria-hidden="true">↗</span></button>',
    '    </div>',
    '    <p class="grix-studio-target-status" id="grix-studio-target-status" role="status">Checking available Android workers…</p>',
    '  </section>',
    '  <section class="grix-studio-player" aria-label="Single live Android device">',
    '    <div class="grix-studio-player-heading"><div><span class="grix-studio-eyebrow">LIVE DEVICE</span><h2>Your device screen</h2></div><span class="grix-studio-player-note">Real Android stream · Touch enabled</span></div>',
    '    <div class="grix-studio-live-toolbar" hidden></div>',
    '    <div class="grix-studio-device-controls" hidden></div>',
    '    <div class="grix-studio-empty-screen">',
    '      <div class="grix-studio-empty-phone"><span class="grix-studio-empty-camera"></span><div class="grix-studio-empty-screen-inner"><span class="grix-studio-empty-time">9:41</span><span class="grix-studio-empty-symbol">G</span><strong>No device connected</strong><p>Choose a model above, create your device, then open its live screen below.</p></div><span class="grix-studio-empty-home"></span></div>',
    '      <p class="grix-studio-empty-caption">ONE DEVICE · ONE LIVE SCREEN</p>',
    '    </div>',
    '    <div class="grix-studio-viewer-host"></div>',
    '    <div class="grix-studio-devtools-toggle" hidden></div>',
    '  </section>',
    '  <details class="grix-studio-details grix-studio-saved-devices">',
    '    <summary><span><strong>Your saved devices</strong><small>Open an existing Android session</small></span><span class="grix-studio-details-chevron">⌄</span></summary>',
    '    <div class="grix-studio-details-content" id="grix-studio-saved-devices"></div>',
    '  </details>',
    '  <details class="grix-studio-details grix-studio-activity">',
    '    <summary><span><strong>Provisioning activity</strong><small>Track device requests</small></span><span class="grix-studio-details-chevron">⌄</span></summary>',
    '    <div class="grix-studio-details-content" id="grix-studio-request-activity"></div>',
    '  </details>',
    '  <div class="grix-studio-internals" hidden></div>',
    '</main>',
  ].join('');

  const accountSlot = shell.querySelector<HTMLElement>('.grix-studio-account');
  const accountActions = shell.querySelector<HTMLElement>('.grix-studio-account-actions');
  const savedDevices = shell.querySelector<HTMLElement>('#grix-studio-saved-devices');
  const requestActivity = shell.querySelector<HTMLElement>('#grix-studio-request-activity');
  const internals = shell.querySelector<HTMLElement>('.grix-studio-internals');
  const modelCopy = shell.querySelector<HTMLSelectElement>('#grix-studio-model')!;
  const versionCopy = shell.querySelector<HTMLSelectElement>('#grix-studio-android')!;
  const createButton = shell.querySelector<HTMLButtonElement>('#grix-studio-create')!;
  const visibleTargetStatus = shell.querySelector<HTMLElement>('#grix-studio-target-status')!;
  const emptyScreen = shell.querySelector<HTMLElement>('.grix-studio-empty-screen')!;
  const liveToolbar = shell.querySelector<HTMLElement>('.grix-studio-live-toolbar')!;
  const deviceControlsBar = shell.querySelector<HTMLElement>('.grix-studio-device-controls')!;
  const devtoolsBar = shell.querySelector<HTMLElement>('.grix-studio-devtools-toggle')!;
  const viewerHost = shell.querySelector<HTMLElement>('.grix-studio-viewer-host')!;

  if (
    !accountSlot || !accountActions || !savedDevices || !requestActivity || !internals ||
    !modelCopy || !versionCopy || !createButton || !visibleTargetStatus || !emptyScreen ||
    !liveToolbar || !deviceControlsBar || !devtoolsBar || !viewerHost
  ) return;

  accountSlot.append(account);
  for (const control of [refresh, signOut]) {
    control.classList.add('grix-studio-header-button');
    accountActions.append(control);
  }
  refresh.textContent = 'Refresh';
  signOut.textContent = 'Sign out';

  savedDevices.append(deviceList);
  requestActivity.append(requestList);
  internals.append(requestBox);
  requestBox.hidden = true;
  viewerHost.append(viewer);

  const internalPicker = requestBox.querySelector<HTMLElement>('#grix-cloud-device-picker');
  const internalModelLabel = modelSelect.closest('label');
  const internalVersionLabel = versionSelect.closest('label');
  const internalNameLabel = nameInput.closest('label');
  const internalProfileLabel = profileSelect.closest('label');
  if (internalPicker) internalPicker.hidden = true;
  if (internalModelLabel) internalModelLabel.hidden = true;
  if (internalVersionLabel) internalVersionLabel.hidden = true;
  if (internalNameLabel) internalNameLabel.hidden = true;
  if (internalProfileLabel) internalProfileLabel.hidden = true;

  copySelectOptions(modelSelect, modelCopy);
  copySelectOptions(versionSelect, versionCopy);

  function syncSelectors(): void {
    copySelectOptions(modelSelect, modelCopy);
    copySelectOptions(versionSelect, versionCopy);
    createButton.disabled = submitButton.disabled;
    visibleTargetStatus.textContent = targetStatus.textContent || 'Checking available Android workers…';
    visibleTargetStatus.dataset.available = targetStatus.classList.contains('is-available') ? 'true' : 'false';
  }

  modelCopy.addEventListener('change', () => {
    modelSelect.value = modelCopy.value;
    modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
    syncSelectors();
  });

  versionCopy.addEventListener('change', () => {
    versionSelect.value = versionCopy.value;
    versionSelect.dispatchEvent(new Event('change', { bubbles: true }));
    syncSelectors();
  });

  createButton.addEventListener('click', () => {
    if (submitButton.disabled) return;
    const selectedLabel = modelCopy.selectedOptions[0]?.textContent?.split(' · ')[0] || 'Android device';
    nameInput.value = (selectedLabel + ' · GRIXDroid').slice(0, 40);
    profileSelect.value = 'standard';
    modelSelect.value = modelCopy.value;
    versionSelect.value = versionCopy.value;
    requestForm.requestSubmit();
  });

  const selectorObserver = new MutationObserver(syncSelectors);
  selectorObserver.observe(modelSelect, { childList: true, subtree: true, attributes: true });
  selectorObserver.observe(versionSelect, { childList: true, subtree: true, attributes: true });
  selectorObserver.observe(submitButton, { attributes: true, attributeFilter: ['disabled'] });
  selectorObserver.observe(targetStatus, { childList: true, characterData: true, subtree: true, attributes: true });
  syncSelectors();

  const sessionSettings = viewer.querySelector<HTMLElement>('#grix-cloud-session-settings');
  const settingsRows = sessionSettings
    ? [...sessionSettings.querySelectorAll<HTMLElement>(':scope > .grix-appetize-setting-row')]
    : [];
  if (settingsRows[0]) deviceControlsBar.append(settingsRows[0]);
  if (settingsRows[1]) devtoolsBar.append(settingsRows[1]);
  if (settingsRows[2]) liveToolbar.append(settingsRows[2]);

  const viewerHeader = viewer.querySelector<HTMLElement>('.grix-appetize-header');
  const connection = viewerHeader?.querySelector<HTMLElement>('.grix-appetize-connection');
  const storeButton = viewerHeader?.querySelector<HTMLButtonElement>('#grix-cloud-store-open');
  const closeButton = viewerHeader?.querySelector<HTMLButtonElement>('#grix-cloud-viewer-close');
  const viewerMenu = viewerHeader?.querySelector<HTMLButtonElement>('#grix-cloud-viewer-menu');
  if (connection) liveToolbar.append(connection);
  if (storeButton) liveToolbar.append(storeButton);
  if (closeButton) liveToolbar.append(closeButton);
  if (viewerMenu) viewerMenu.hidden = true;

  dashboard.replaceChildren(shell);

  function syncViewerVisibility(): void {
    const isOpen = !viewer.hidden;
    emptyScreen.hidden = isOpen;
    liveToolbar.hidden = !isOpen;
    deviceControlsBar.hidden = !isOpen;
    devtoolsBar.hidden = !isOpen;

    if (isOpen) {
      const controls = viewer.querySelector<HTMLElement>('#grix-cloud-device-controls');
      const showControls = viewer.querySelector<HTMLButtonElement>('#grix-cloud-controls-show');
      const hideControls = viewer.querySelector<HTMLButtonElement>('#grix-cloud-controls-hide');
      const devtools = viewer.querySelector<HTMLElement>('#grix-cloud-devtools');
      const hideDevtools = viewer.querySelector<HTMLButtonElement>('#grix-cloud-devtools-hide');
      const showDevtools = viewer.querySelector<HTMLButtonElement>('#grix-cloud-devtools-show');
      if (controls) controls.hidden = false;
      showControls?.classList.add('selected');
      hideControls?.classList.remove('selected');
      if (devtools) devtools.hidden = true;
      showDevtools?.classList.remove('selected');
      hideDevtools?.classList.add('selected');
    }
  }

  new MutationObserver(syncViewerVisibility).observe(viewer, { attributes: true, attributeFilter: ['hidden'] });
  syncViewerVisibility();

  const brandHeader = root.querySelector<HTMLElement>('.grix-cloud-heading');
  const syncBrandVisibility = () => {
    if (brandHeader) brandHeader.hidden = !dashboard.hidden;
  };
  syncBrandVisibility();
  new MutationObserver(syncBrandVisibility).observe(dashboard, {
    attributes: true,
    attributeFilter: ['hidden'],
  });

  window.addEventListener('grixdroid:workspace-ready', syncSelectors);
}