// A canonical query string is also the Hocuspocus room name and database key.
export function documentName(bucket, key) {
  if (typeof bucket !== 'string' || typeof key !== 'string' || !bucket || !key ||
      bucket.length > 255 || key.length > 1024 || /[\u0000-\u001f\u007f]/.test(bucket + key)) {
    throw new Error('Document requires bucket and key');
  }
  return new URLSearchParams({ bucket, key }).toString();
}

export function documentLocation(name) {
  const params = new URLSearchParams(name);
  const bucket = params.get('bucket');
  const key = params.get('key');
  if (documentName(bucket, key) !== name) throw new Error('Non-canonical document name');
  return { bucket, key };
}

export function validDocumentName(name) {
  // Old rooms remain accessible, but cannot be used for source preloading.
  if (typeof name !== 'string') return false;
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return true;
  try { documentLocation(name); return true; } catch { return false; }
}

export function initialDocumentURL(template, name) {
  const { bucket, key } = documentLocation(name);
  return template.replace('{bucket}', encodeURIComponent(bucket)).replace('{key}', encodeURIComponent(key));
}
