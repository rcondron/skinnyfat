const els = {
  serverUrl: document.getElementById('server-url'),
  openOptions: document.getElementById('open-options'),
  generateKey: document.getElementById('generate-key'),
  addKey: document.getElementById('add-key'),
  addKeyForm: document.getElementById('add-key-form'),
  addKeyInput: document.getElementById('add-key-input'),
  addKeyCancel: document.getElementById('add-key-cancel'),
  addKeySave: document.getElementById('add-key-save'),
  addKeyError: document.getElementById('add-key-error'),
  keyList: document.getElementById('key-list'),
  emptyState: document.getElementById('empty-state'),
  confirmModal: document.getElementById('confirm-modal'),
  confirmKey: document.getElementById('confirm-key'),
  confirmCancel: document.getElementById('confirm-cancel'),
  confirmOk: document.getElementById('confirm-ok'),
};

let state = { serverUrl: '', keys: [] };
let pendingRemoval = null;

function shortKey(k) {
  if (!k) return '';
  if (k.length <= 14) return k;
  return `${k.slice(0, 8)}…${k.slice(-4)}`;
}

function setAddError(msg) {
  if (!msg) {
    els.addKeyError.classList.add('hidden');
    els.addKeyError.textContent = '';
  } else {
    els.addKeyError.textContent = msg;
    els.addKeyError.classList.remove('hidden');
  }
}

async function loadState() {
  const resp = await chrome.runtime.sendMessage({ type: 'getState' });
  state = resp || { serverUrl: '', keys: [] };
  render();
}

function render() {
  els.serverUrl.textContent = state.serverUrl || '(not set)';
  els.keyList.innerHTML = '';
  if (!state.keys || state.keys.length === 0) {
    els.emptyState.classList.remove('hidden');
    return;
  }
  els.emptyState.classList.add('hidden');
  for (const k of state.keys) {
    els.keyList.appendChild(renderKey(k));
  }
}

function renderKey(k) {
  const li = document.createElement('li');
  li.className = 'key-item';

  const top = document.createElement('div');
  top.className = 'top';
  const txt = document.createElement('div');
  txt.className = 'key-text';
  txt.textContent = shortKey(k.key);
  txt.title = k.key;
  const copy = document.createElement('button');
  copy.className = 'icon-btn';
  copy.title = 'Copy key';
  copy.textContent = '⧉';
  copy.addEventListener('click', () => navigator.clipboard.writeText(k.key));
  top.appendChild(txt);
  top.appendChild(copy);

  const meta = document.createElement('div');
  meta.className = 'meta';
  const label = document.createElement('span');
  label.className = 'label' + (k.sharing ? ' sharing' : '');
  label.textContent = k.sharing ? 'Sharing' : 'Idle';
  meta.appendChild(label);

  if (k.sharing) {
    const tabTitle = document.createElement('div');
    tabTitle.className = 'tab-title';
    tabTitle.textContent = k.sharing.tabTitle || `Tab ${k.sharing.tabId}`;
    meta.appendChild(tabTitle);
  }

  const controls = document.createElement('div');
  controls.className = 'controls';
  const shareBtn = document.createElement('button');
  shareBtn.className = k.sharing ? 'secondary' : 'primary';
  shareBtn.textContent = k.sharing ? 'Stop sharing' : 'Share tab';
  shareBtn.addEventListener('click', () => toggleShare(k));
  const removeBtn = document.createElement('button');
  removeBtn.className = 'secondary';
  removeBtn.textContent = 'Remove';
  removeBtn.addEventListener('click', () => askRemove(k));
  controls.appendChild(shareBtn);
  controls.appendChild(removeBtn);

  li.appendChild(top);
  li.appendChild(meta);
  li.appendChild(controls);
  return li;
}

async function toggleShare(k) {
  if (k.sharing) {
    await chrome.runtime.sendMessage({ type: 'stopShare', key: k.key });
  } else {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) return;
    const resp = await chrome.runtime.sendMessage({
      type: 'shareTab',
      key: k.key,
      tabId: tab.id,
      tabTitle: tab.title,
      tabUrl: tab.url,
    });
    if (resp && resp.error) {
      alert(`Could not share tab: ${resp.error}`);
    }
  }
  await loadState();
}

function askRemove(k) {
  pendingRemoval = k.key;
  els.confirmKey.textContent = k.key;
  els.confirmModal.classList.remove('hidden');
}

function closeConfirm() {
  pendingRemoval = null;
  els.confirmModal.classList.add('hidden');
}

els.confirmCancel.addEventListener('click', closeConfirm);
els.confirmOk.addEventListener('click', async () => {
  if (!pendingRemoval) return closeConfirm();
  await chrome.runtime.sendMessage({ type: 'removeKey', key: pendingRemoval });
  closeConfirm();
  await loadState();
});

els.openOptions.addEventListener('click', () => chrome.runtime.openOptionsPage());

els.generateKey.addEventListener('click', async () => {
  els.generateKey.disabled = true;
  els.generateKey.textContent = 'Generating…';
  const resp = await chrome.runtime.sendMessage({ type: 'generateKey' });
  els.generateKey.disabled = false;
  els.generateKey.textContent = 'Generate new key';
  if (resp && resp.error) {
    alert(`Could not generate key: ${resp.error}`);
    return;
  }
  await loadState();
});

els.addKey.addEventListener('click', () => {
  els.addKeyForm.classList.remove('hidden');
  els.addKeyInput.value = '';
  setAddError('');
  els.addKeyInput.focus();
});
els.addKeyCancel.addEventListener('click', () => {
  els.addKeyForm.classList.add('hidden');
  setAddError('');
});
els.addKeySave.addEventListener('click', async () => {
  const key = els.addKeyInput.value.trim();
  if (!key) {
    setAddError('Enter a key.');
    return;
  }
  els.addKeySave.disabled = true;
  const resp = await chrome.runtime.sendMessage({ type: 'addKey', key });
  els.addKeySave.disabled = false;
  if (resp && resp.error) {
    setAddError(resp.error);
    return;
  }
  els.addKeyForm.classList.add('hidden');
  await loadState();
});

loadState();
