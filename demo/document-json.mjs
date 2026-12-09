import * as Y from 'yjs';

export function jsonValue(value) {
  if (Array.isArray(value)) return Y.Array.from(value.map(jsonValue));
  if (value !== null && typeof value === 'object') {
    return new Y.Map(Object.entries(value).map(([key, child]) => [key, jsonValue(child)]));
  }
  return value;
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
