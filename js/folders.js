// Remembers which folder a project's audio lives in (Chrome/Edge: File System Access API).
// Browsers never reveal a picked file's folder, so the folder handle the user grants once is
// stored in IndexedDB and reused the next time the same project is opened.

const DB = 'bass-tabs', STORE = 'folders';

function open() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
function run(mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const req = fn(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}

export const folderKey = (projectFileName) => String(projectFileName || '').toLowerCase();

export async function rememberFolder(key, dirHandle) {
  if (!key || !dirHandle) return;
  try { await run('readwrite', (s) => s.put(dirHandle, key)); } catch (e) { console.warn('could not remember folder', e); }
}
export async function recallFolder(key) {
  if (!key || !window.indexedDB) return null;
  try { return (await run('readonly', (s) => s.get(key))) || null; } catch { return null; }
}

/** 'granted' | 'prompt' | 'denied' (read access to a stored folder). */
export async function folderPermission(dir, ask = false) {
  try {
    const opts = { mode: 'read' };
    let p = await dir.queryPermission(opts);
    if (p === 'prompt' && ask) p = await dir.requestPermission(opts);
    return p;
  } catch { return 'denied'; }
}

/** The files in `dir` whose names (case-insensitive) are in `names`. */
export async function filesFromFolder(dir, names) {
  const want = new Set(names.map((n) => n.toLowerCase()));
  const found = [];
  for await (const h of dir.values()) {
    if (h.kind === 'file' && want.has(h.name.toLowerCase())) found.push(await h.getFile());
  }
  return found;
}
