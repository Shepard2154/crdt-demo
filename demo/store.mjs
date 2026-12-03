import { createStore } from 'zustand/vanilla';
import { HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';
import { patchJSON } from '../src/document-json.mjs';

const emptySession = {
  role: null, connected: false, synced: false, pending: false, connecting: false,
  loginRequired: false, error: '', value: '', json: null, jsonMode: false, inputValid: true,
  selection: { start: 0, end: 0, direction: 'none' },
  exporting: false, result: null, versions: [], selectedVersion: '', historyHead: null,
  nextPage: null, historyBusy: false, historyStatus: '', versionText: null,
};

// Одна фабрика — одна сессия документа. Y.Doc, provider и токен закрыты внутри store.
export function createDocumentStore({ documentId, websocketUrl, apiBase = '', fetch: fetchRequest = globalThis.fetch }) {
  let session = null;
  let generation = 0;
  let accessToken = '';
  const localEdit = Symbol('store edit');

  return createStore((set, get) => {
    function release() {
      const previous = session;
      session = null;
      previous?.provider?.destroy();
      previous?.doc.destroy();
      accessToken = '';
    }

    async function request(path, params = {}, method = 'GET', credential = accessToken) {
      const query = new URLSearchParams({ doc: documentId, ...params });
      const response = await fetchRequest(apiBase + '/api/' + path + '?' + query, {
        method, headers: credential ? { Authorization: 'Bearer ' + credential } : {},
      });
      const data = await response.json();
      if (!response.ok) {
        const error = new Error(data.error ?? 'HTTP ' + response.status);
        error.status = response.status;
        throw error;
      }
      return data;
    }

    function updateConnection(current) {
      // Колбэки provider могут сработать ещё до завершения его конструктора.
      queueMicrotask(() => {
        if (session !== current) return;
        set({ synced: current.provider.synced, pending: current.provider.hasUnsyncedChanges });
      });
    }

    function readDocument(current) {
      const jsonMode = current.doc.share.has('root');
      const json = jsonMode ? current.doc.getMap('root').toJSON() : null;
      set({ jsonMode, json, value: jsonMode ? JSON.stringify(json, null, 2) : current.text.toString(), inputValid: true });
    }

    async function fetchHistory(before, active) {
      const page = await request('history', before ? { before } : {});
      if (active !== generation) return;
      set({ versions: page.versions, selectedVersion: String(page.versions[0]?.id ?? ''),
        historyHead: page.head, nextPage: page.next, versionText: null,
        historyStatus: page.versions.length ? '' : 'Версий пока нет' });
    }

    async function withHistory(task) {
      if (get().historyBusy || get().role !== 'restorer') return;
      const active = generation;
      set({ historyBusy: true });
      try { await task(active); }
      catch (error) { if (active === generation) set({ historyStatus: error.message }); }
      finally { if (active === generation) set({ historyBusy: false }); }
    }

    return {
      ...emptySession, documentId,

      async connect(credential = '') {
        const active = ++generation;
        release();
        set({ ...emptySession, connecting: true });
        try {
          const { role } = await request('session', {}, 'GET', credential);
          if (active !== generation) return;
          accessToken = credential;
          const doc = new Y.Doc();
          const text = doc.getText('body');
          const current = { doc, text, provider: null };
          session = current;
          set({ role });

          // Полученные операции публикуются в Zustand; обратной записи в Y.Doc здесь нет.
          doc.on('afterTransaction', transaction => {
            if (session !== current || transaction.origin === localEdit) return;
            readDocument(current);
          });
          text.observe(event => {
            if (session !== current || get().jsonMode || event.transaction.origin === localEdit) return;
            let { start, end, direction } = get().selection;
            let index = 0;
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
            set({ selection: { start, end, direction } });
          });

          current.provider = new HocuspocusProvider({
            url: websocketUrl, name: documentId, document: doc, token: accessToken,
            onStatus({ status }) {
              if (session !== current) return;
              set({ connected: status === 'connected' });
              updateConnection(current);
            },
            onSynced() {
              if (session !== current) return;
              readDocument(current);
              updateConnection(current);
            },
            onUnsyncedChanges() { updateConnection(current); },
            onAuthenticationFailed() {
              if (session !== current) return;
              set({ error: 'Сервер отклонил подключение к документу', loginRequired: true,
                connected: false, synced: false });
            },
          });
          if (role === 'restorer') await get().loadHistory();
        } catch (error) {
          if (active !== generation) return;
          release();
          set({ error: error.status === 401 ? 'Войдите для работы с документом' : error.message,
            loginRequired: true, connected: false, synced: false });
        } finally {
          if (active === generation) set({ connecting: false });
        }
      },

      disconnect() {
        generation++;
        release();
        set({ ...emptySession });
      },

      setSelection(selection) {
        const previous = get().selection;
        if (previous.start !== selection.start || previous.end !== selection.end || previous.direction !== selection.direction) {
          set({ selection });
        }
      },

      edit(value, selection = get().selection) {
        const state = get();
        if (!session || !state.connected || !state.synced || state.error) return;
        const { doc, text } = session;
        if (state.jsonMode) {
          let json;
          try {
            json = JSON.parse(value);
            if (!json || Array.isArray(json) || typeof json !== 'object') throw new Error('Expected object');
          } catch {
            set({ value, selection, inputValid: false });
            return;
          }
          doc.transact(() => patchJSON(doc.getMap('root'), json), localEdit);
          set({ value, selection, json, inputValid: true });
        } else {
          const before = Array.from(text.toString());
          const after = Array.from(value);
          let start = 0;
          let oldEnd = before.length;
          let newEnd = after.length;
          while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
          while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
            oldEnd--; newEnd--;
          }
          const offset = before.slice(0, start).join('').length;
          const removed = before.slice(start, oldEnd).join('').length;
          const inserted = after.slice(start, newEnd).join('');
          doc.transact(() => {
            if (removed) text.delete(offset, removed);
            if (inserted) text.insert(offset, inserted);
          }, localEdit);
          set({ value, selection, inputValid: true });
        }
      },

      async exportDocument() {
        const state = get();
        if (!state.connected || !state.synced || state.pending || !state.inputValid || state.exporting || state.error) return;
        const active = generation;
        set({ exporting: true });
        try {
          const data = await request('export', {}, 'POST');
          if (active === generation) set({ result: JSON.stringify(data, null, 2) });
        } catch (error) {
          if (active === generation) set({ result: 'Ошибка выгрузки: ' + error.message });
        } finally { if (active === generation) set({ exporting: false }); }
      },

      selectVersion(selectedVersion) { set({ selectedVersion, versionText: null }); },
      loadHistory(before) { return withHistory(active => fetchHistory(before, active)); },
      previewVersion() {
        if (!get().selectedVersion) return;
        return withHistory(async active => {
          const snapshot = await request('version', { version: get().selectedVersion });
          if (active === generation) set({ versionText: JSON.stringify(snapshot.json, null, 2),
            historyStatus: 'Предпросмотр версии ' + snapshot.revision + ' · ID ' + snapshot.id });
        });
      },
      restoreVersion() {
        if (!get().selectedVersion) return;
        return withHistory(async active => {
          const restored = await request('restore', { version: get().selectedVersion, head: get().historyHead }, 'POST');
          if (active !== generation) return;
          await fetchHistory(undefined, active);
          if (active === generation) set({ historyStatus: 'Создана версия ' + restored.revision + ' · ID ' + restored.id +
            ' · восстановлена из ID ' + restored.restoredFrom });
        });
      },
      deliverVersion() {
        if (!get().selectedVersion) return;
        return withHistory(async active => {
          const delivered = await request('deliver', { version: get().selectedVersion, head: get().historyHead }, 'POST');
          if (active !== generation) return;
          await fetchHistory(undefined, active);
          if (active === generation) set({ historyStatus: 'Версия ID ' + delivered.id + ' проверена и сохранена в PostgreSQL' });
        });
      },
    };
  });
}

export function syncStatus(state) {
  if (state.error) return state.error;
  if (!state.connected) return 'Подключаемся…';
  if (!state.synced) return 'Загружаем документ…';
  if (state.pending) return 'Отправляем правки…';
  if (!state.inputValid) return 'Некорректный JSON — исправьте структуру';
  return 'Документ «' + state.documentId + '» синхронизирован';
}
