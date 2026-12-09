import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { useStore } from 'zustand';
import { createDocumentStore, syncStatus } from './store.mjs';

// Same canonical wire format as the sync API; demo has no server source dependency.
const documentName = (bucket, key) => new URLSearchParams({ bucket, key }).toString();

const params = new URLSearchParams(location.search);
const store = createDocumentStore({
  documentId: params.has('bucket') || params.has('key')
    ? documentName(params.get('bucket'), params.get('key'))
    : params.get('doc') ?? documentName('demo', 'demo.json'),
  websocketUrl: (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/hocuspocus',
});

function selectionOf(element) {
  return { start: element.selectionStart, end: element.selectionEnd, direction: element.selectionDirection };
}

function Editor() {
  const value = useStore(store, state => state.value);
  const selection = useStore(store, state => state.selection);
  const jsonMode = useStore(store, state => state.jsonMode);
  const ready = useStore(store, state => state.connected && state.synced && !state.error);
  const edit = useStore(store, state => state.edit);
  const setSelection = useStore(store, state => state.setSelection);
  const editor = useRef(null);
  useLayoutEffect(() => {
    if (document.activeElement === editor.current) {
      editor.current.setSelectionRange(selection.start, selection.end, selection.direction);
    }
  }, [value, selection]);
  return <>
    <label htmlFor="editor">{jsonMode ? 'JSON документа' : 'Текст документа'}</label>
    <textarea id="editor" ref={editor} readOnly={!ready} spellCheck={false} value={value}
      onChange={event => edit(event.target.value, selectionOf(event.target))}
      onSelect={event => setSelection(selectionOf(event.target))} />
  </>;
}

function Export() {
  const disabled = useStore(store, state => !state.connected || !state.synced || state.pending ||
    state.exporting || !state.inputValid || Boolean(state.error));
  const result = useStore(store, state => state.result);
  const exportDocument = useStore(store, state => state.exportDocument);
  return <>
    <button id="export" disabled={disabled} onClick={exportDocument}>Получить JSON с сервера</button>
    {result !== null && <pre id="result" aria-live="polite">{result}</pre>}
  </>;
}

function versionLabel(version) {
  const { id, revision, created_at, restored_from, actor_id, actor_name, status } = version;
  return 'Версия ' + revision + ' · ID ' + id + ' · ' + new Date(created_at).toLocaleString('ru-RU') +
    (actor_id ? ' · ' + (actor_name ?? actor_id) : '') +
    (restored_from ? ' · восстановлена из #' + restored_from : '') + (status === 'verified' ? ' · verified' : '');
}

function History() {
  const state = useStore(store);
  const disabled = state.historyBusy || !state.selectedVersion;
  return <section id="history" aria-labelledby="history-title">
    <h2 id="history-title">История версий</h2>
    <label htmlFor="versions">Версия документа</label>
    <select id="versions" disabled={state.historyBusy || !state.versions.length}
      value={state.selectedVersion} onChange={event => state.selectVersion(event.target.value)}>
      {state.versions.map(version => <option key={version.id} value={version.id}>{versionLabel(version)}</option>)}
    </select>
    <div>
      <button id="refresh" disabled={state.historyBusy} onClick={() => state.loadHistory()}>Обновить историю</button>{' '}
      <button id="older" disabled={state.historyBusy || !state.nextPage}
        onClick={() => state.loadHistory(state.nextPage)}>Более ранние</button>{' '}
      <button id="preview" disabled={disabled} onClick={state.previewVersion}>Предпросмотр</button>{' '}
      <button id="restore" disabled={disabled} onClick={() => {
        if (confirm('Восстановить версию #' + state.selectedVersion + ' как новую версию?')) void state.restoreVersion();
      }}>Восстановить версию</button>{' '}
      <button id="deliver" disabled={disabled} onClick={state.deliverVersion}>Доставить</button>
    </div>
    <p id="history-status" role="status">{state.historyStatus}</p>
    {state.versionText !== null && <pre id="version-text">{state.versionText}</pre>}
  </section>;
}

function App() {
  const status = useStore(store, syncStatus);
  useEffect(() => {
    void store.getState().connect();
    return () => store.getState().disconnect();
  }, []);
  return <main>
    <h1>Совместный черновик</h1>
    <p id="status" role="status">{status}</p>
    <Editor />
    <Export />
    <History />
  </main>;
}

createRoot(document.getElementById('root')).render(<App />);
window.addEventListener('pagehide', () => store.getState().disconnect());
window.addEventListener('pageshow', event => { if (event.persisted) void store.getState().connect(); });
