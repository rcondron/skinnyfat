const input = document.getElementById('server-url');
const saveBtn = document.getElementById('save');
const saved = document.getElementById('saved');

async function load() {
  const { serverUrl } = await chrome.storage.local.get('serverUrl');
  input.value = serverUrl || 'http://localhost:3000';
}

saveBtn.addEventListener('click', async () => {
  const url = input.value.trim().replace(/\/+$/, '');
  await chrome.storage.local.set({ serverUrl: url });
  saved.classList.remove('hidden');
  setTimeout(() => saved.classList.add('hidden'), 1500);
});

load();
