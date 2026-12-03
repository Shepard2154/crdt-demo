import * as Y from 'yjs';

// Все корневые shared-типы экспортируются без уплощения вложенных Map/Array/Text.
export function documentJSON(document) {
  return document.share.has('root') ? document.getMap('root').toJSON() : document.toJSON();
}

export function jsonValue(value) {
  if (Array.isArray(value)) return Y.Array.from(value.map(jsonValue));
  if (value !== null && typeof value === 'object') {
    return new Y.Map(Object.entries(value).map(([key, child]) => [key, jsonValue(child)]));
  }
  return value;
}

export function seedJSON(document, value) {
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    throw new Error('Initial document must be a JSON object');
  }
  document.transact(() => {
    const root = document.getMap('root');
    for (const [key, child] of Object.entries(value)) root.set(key, jsonValue(child));
  });
}

export function snapshotJSON(state) {
  const document = new Y.Doc();
  try {
    Y.applyUpdate(document, state);
    // applyUpdate создаёт AbstractType: тип корня нужно определить перед toJSON.
    for (const [key, type] of document.share) {
      if (key === 'root' || type._map.size) document.getMap(key);
      else if (key === 'body' || type._start?.content?.constructor.name === 'ContentString') document.getText(key);
      else document.getArray(key);
    }
    return documentJSON(document);
  } finally { document.destroy(); }
}

// Восстановление значений поверх текущей CRDT-истории: applyUpdate старого снимка
// само по себе не отменяет более поздние операции.
export function restoreSnapshot(document, state) {
  const source = new Y.Doc();
  try {
    Y.applyUpdate(source, state);
    for (const [key, type] of source.share) {
      if (key === 'root' || type._map.size) source.getMap(key);
      else if (key === 'body' || type._start?.content?.constructor.name === 'ContentString') source.getText(key);
      else source.getArray(key);
    }
    document.transact(() => {
      for (const key of new Set([...document.share.keys(), ...source.share.keys()])) {
        const from = source.share.get(key);
        const existing = document.share.get(key);
        if (from instanceof Y.Map || (!from && existing instanceof Y.Map)) {
          const target = document.getMap(key);
          target.clear();
          for (const [name, child] of Object.entries(from?.toJSON() ?? {})) target.set(name, jsonValue(child));
        } else if (from instanceof Y.Text || (!from && existing instanceof Y.Text)) {
          const target = document.getText(key);
          target.delete(0, target.length);
          const text = from?.toString() ?? '';
          if (text) target.insert(0, text);
        } else {
          const target = document.getArray(key);
          target.delete(0, target.length);
          const values = from?.toJSON() ?? [];
          if (values.length) target.push(values.map(jsonValue));
        }
      }
    });
  } finally { source.destroy(); }
}

function sameJSON(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function compatible(current, value) {
  return (current instanceof Y.Map && value !== null && !Array.isArray(value) && typeof value === 'object') ||
    (current instanceof Y.Array && Array.isArray(value));
}

export function patchJSON(current, value) {
  if (current instanceof Y.Map) {
    for (const key of current.keys()) if (!Object.hasOwn(value, key)) current.delete(key);
    for (const [key, child] of Object.entries(value)) {
      const existing = current.get(key);
      if (compatible(existing, child)) patchJSON(existing, child);
      else if (!sameJSON(existing instanceof Y.AbstractType ? existing.toJSON() : existing, child)) current.set(key, jsonValue(child));
    }
  } else {
    for (let i = 0; i < value.length; i++) {
      const existing = current.get(i);
      if (compatible(existing, value[i])) patchJSON(existing, value[i]);
      else if (i >= current.length) current.push([jsonValue(value[i])]);
      else if (!sameJSON(existing instanceof Y.AbstractType ? existing.toJSON() : existing, value[i])) {
        current.delete(i, 1); current.insert(i, [jsonValue(value[i])]);
      }
    }
    if (current.length > value.length) current.delete(value.length, current.length - value.length);
  }
}
