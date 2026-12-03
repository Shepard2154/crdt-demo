import { HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';
import { patchJSON } from './document-json.mjs';

const editor = document.querySelector('#editor');
const status = document.querySelector('#status');
const exportButton = document.querySelector('#export');
const result = document.querySelector('#result');
const id = new URLSearchParams(location.search).get('doc') ?? 'demo';

const doc = new Y.Doc();
const text = doc.getText('body');
const localEdit = Symbol('local edit');
let connected = false;
let exporting = false;
let jsonMode = false;
let inputValid = true;

// Вкладка начинает с пустого Y.Doc. Поле заполняется при получении
// обновления с сервера. В общий документ при открытии ничего не записываем.
let provider;
let accessToken = '';
const login = document.querySelector('#login');
const accessTokenInput = document.querySelector('#accessToken');

async function request(path, params = {}, method = 'GET', credential = accessToken) {
  const query = new URLSearchParams({ doc: id, ...params });
  const headers = credential ? { Authorization: 'Bearer ' + credential } : {};
  const response = await fetch('/api/' + path + '?' + query, { method, headers });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error ?? 'HTTP ' + response.status);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function connect(credential) {
  const { role } = await request('session', {}, 'GET', credential);
  accessToken = credential;
  login.hidden = true;
  status.textContent = 'Подключаемся…';
  provider = new HocuspocusProvider({
    url: (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/hocuspocus',
    name: id,
    document: doc,
    token: accessToken, // Имя поля задано протоколом Hocuspocus.
    onStatus({ status: connectionStatus }) {
      connected = connectionStatus === 'connected';
      queueMicrotask(updateControls);
    },
    onSynced: () => {
      if (!jsonMode && doc.share.has('root')) {
        jsonMode = true;
        const root = doc.getMap('root');
        editor.value = JSON.stringify(root.toJSON(), null, 2);
        document.querySelector('label[for="editor"]').textContent = 'JSON документа';
        root.observeDeep((_events, transaction) => {
          if (transaction.origin === localEdit) return;
          const start = editor.selectionStart;
          const end = editor.selectionEnd;
          editor.value = JSON.stringify(root.toJSON(), null, 2);
          editor.setSelectionRange(start, end);
          inputValid = true;
          updateControls();
        });
      }
      queueMicrotask(updateControls);
    },
    onUnsyncedChanges: () => queueMicrotask(updateControls),
    onAuthenticationFailed() {
      status.textContent = 'Сервер отклонил подключение к документу';
    },
  });
  if (role === 'restorer') {
    historyPanel.hidden = false;
    await loadHistory();
  }
}

function updateControls() {
  const ready = connected && provider?.synced;
  editor.readOnly = !ready;
  exportButton.disabled = !ready || provider.hasUnsyncedChanges || exporting || !inputValid;

  if (!connected) status.textContent = 'Подключаемся…';
  else if (!ready) status.textContent = 'Загружаем документ…';
  else if (provider.hasUnsyncedChanges) status.textContent = 'Отправляем правки…';
  else if (!inputValid) status.textContent = 'Некорректный JSON — исправьте структуру';
  else status.textContent = 'Документ «' + id + '» синхронизирован';
}

text.observe(event => {
  if (jsonMode || event.transaction.origin === localEdit) return;

  // Привязываем позиции выделения к операциям удалённого изменения.
  let index = 0;
  let start = editor.selectionStart;
  let end = editor.selectionEnd;
  const direction = editor.selectionDirection;
  for (const part of event.delta) {
    if (part.retain) index += part.retain;
    if (part.delete) {
      start -= Math.min(part.delete, Math.max(0, start - index));
      end -= Math.min(part.delete, Math.max(0, end - index));
    }
    if (typeof part.insert === 'string') {
      if (index < start) start += part.insert.length;
      if (index < end) end += part.insert.length;
      index += part.insert.length;
    }
  }
  editor.value = text.toString();
  editor.setSelectionRange(start, end, direction);
});

editor.addEventListener('input', () => {
  if (jsonMode) {
    try {
      const value = JSON.parse(editor.value);
      if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Expected object');
      doc.transact(() => patchJSON(doc.getMap('root'), value), localEdit);
      inputValid = true;
    } catch { inputValid = false; }
    updateControls();
    return;
  }
  const before = Array.from(text.toString());
  const after = Array.from(editor.value);

  // Оставляем общие начало и конец. В Y.Text отправляем только правку.
  let start = 0;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }

  const offset = before.slice(0, start).join('').length;
  const removed = before.slice(start, oldEnd).join('').length;
  const inserted = after.slice(start, newEnd).join('');
  doc.transact(() => {
    if (removed) text.delete(offset, removed);
    if (inserted) text.insert(offset, inserted);
  }, localEdit);
});

exportButton.addEventListener('click', async () => {
  exporting = true;
  updateControls();
  result.hidden = false;
  try {
    result.textContent = JSON.stringify(await request('export', {}, 'POST'), null, 2);
  } catch (error) {
    result.textContent = 'Ошибка выгрузки: ' + error.message;
  } finally {
    exporting = false;
    updateControls();
  }
});

const historyPanel = document.querySelector('#history');
const versions = document.querySelector('#versions');
const refresh = document.querySelector('#refresh');
const older = document.querySelector('#older');
const preview = document.querySelector('#preview');
const restore = document.querySelector('#restore');
const deliver = document.querySelector('#deliver');
const historyStatus = document.querySelector('#history-status');
const versionText = document.querySelector('#version-text');
let historyHead;
let nextPage;
let historyBusy = false;

function updateHistoryControls() {
  refresh.disabled = historyBusy;
  older.disabled = historyBusy || !nextPage;
  versions.disabled = historyBusy || !versions.length;
  preview.disabled = historyBusy || !versions.value;
  restore.disabled = preview.disabled;
  deliver.disabled = preview.disabled;
}

async function withHistory(task) {
  historyBusy = true;
  updateHistoryControls();
  try {
    await task();
  } catch (error) {
    historyStatus.textContent = error.message;
  } finally {
    historyBusy = false;
    updateHistoryControls();
  }
}

async function fetchHistory(before) {
  const page = await request('history', before ? { before } : {});
  historyHead = page.head;
  nextPage = page.next;
  versions.replaceChildren(...page.versions.map(({ id, revision, created_at, restored_from, actor_id, actor_name, status }) => {
    const date = new Date(created_at).toLocaleString('ru-RU');
    const source = restored_from ? ' · восстановлена из #' + restored_from : '';
    const author = actor_id ? ' · ' + (actor_name ?? actor_id) : '';
    const verified = status === 'verified' ? ' · verified' : '';
    return new Option('Версия ' + revision + ' · ID ' + id + ' · ' + date + author + source + verified, id);
  }));
  versionText.hidden = true;
  historyStatus.textContent = versions.length ? '' : 'Версий пока нет';
}

function loadHistory(before) {
  return withHistory(() => fetchHistory(before));
}

refresh.addEventListener('click', () => loadHistory());
older.addEventListener('click', () => loadHistory(nextPage));
versions.addEventListener('change', () => { versionText.hidden = true; });
preview.addEventListener('click', () => withHistory(async () => {
  const snapshot = await request('version', { version: versions.value });
  versionText.textContent = JSON.stringify(snapshot.json, null, 2);
  versionText.hidden = false;
  historyStatus.textContent = 'Предпросмотр версии ' + snapshot.revision + ' · ID ' + snapshot.id;
}));
restore.addEventListener('click', () => {
  const version = versions.value;
  if (!confirm('Восстановить текст версии #' + version + ' как новую версию?')) return;
  void withHistory(async () => {
    const restored = await request('restore', { version, head: historyHead }, 'POST');
    await fetchHistory();
    historyStatus.textContent = 'Создана версия ' + restored.revision + ' · ID ' + restored.id +
      ' · восстановлена из ID ' + restored.restoredFrom;
  });
});

deliver.addEventListener('click', () => withHistory(async () => {
  const delivered = await request('deliver', { version: versions.value, head: historyHead }, 'POST');
  await fetchHistory();
  historyStatus.textContent = 'Версия ID ' + delivered.id + ' проверена и сохранена в PostgreSQL';
}));

login.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = login.querySelector('button');
  submit.disabled = true;
  try {
    await connect(accessTokenInput.value.trim());
    accessTokenInput.value = '';
  } catch (error) {
    status.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

connect('').catch(error => {
  status.textContent = error.status === 401 ? 'Войдите для работы с документом' : error.message;
  login.hidden = error.status !== 401;
});
