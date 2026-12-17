// Saves: kept in this browser (IndexedDB) and, when the app is served by the Overscanned server,
// also on the server so every device on the LAN shares battery saves and save states.
const DB_NAME = 'hd2d-snes';  // storage name from before the rename: keeps existing browser saves
const STORE = 'files';

let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
  });
}

// ---- server detection
let serverInfo = null;
export async function server() {
  if (serverInfo !== null) return serverInfo;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2500);
    const res = await fetch('api/info', { signal: ctrl.signal, cache: 'no-store' });
    clearTimeout(t);
    serverInfo = res.ok ? await res.json() : false;
  } catch {
    serverInfo = false;
  }
  return serverInfo;
}

export async function listServerRoms() {
  if (!(await server())?.library) return [];
  try {
    const res = await fetch('api/roms', { cache: 'no-store' });
    return res.ok ? await res.json() : [];
  } catch { return []; }
}

export async function fetchServerRom(path) {
  const res = await fetch(`api/rom?path=${encodeURIComponent(path)}`);
  if (!res.ok) throw new Error(`Could not load ${path} (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

// Upload a ROM file into the server's library (the server must allow it: info.upload).
export async function uploadRom(file) {
  const res = await fetch(`api/rom?name=${encodeURIComponent(file.name)}`, { method: 'PUT', body: file });
  if (!res.ok) throw new Error((await res.text()) || `upload failed (${res.status})`);
}

// ---- binary saves
export async function put(key, value) {
  try { await tx('readwrite', (s) => s.put(value, key)); } catch (e) { console.warn('local save failed', e); }
  if ((await server())?.saves) {
    try {
      await fetch(`api/save?key=${encodeURIComponent(key)}`, { method: 'PUT', body: value });
    } catch (e) { console.warn('server save failed', e); }
  }
}

export async function get(key) {
  if ((await server())?.saves) {
    try {
      const res = await fetch(`api/save?key=${encodeURIComponent(key)}`, { cache: 'no-store' });
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
    } catch { /* fall back to local */ }
  }
  try { return await tx('readonly', (s) => s.get(key)); } catch { return undefined; }
}

// ---- small settings in localStorage (blocked storage never breaks the app)
export function loadSettings(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? { ...fallback, ...JSON.parse(raw) } : { ...fallback };
  } catch {
    return { ...fallback };
  }
}

export function saveSettings(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
}

// ---- per-game settings: kept in this browser and, with the server, shared by every device like saves
const pendingSettings = new Map();
export async function loadGameSettings(key, fallback) {
  if ((await server())?.saves) {
    try {
      const res = await fetch(`api/save?key=${encodeURIComponent(key)}`, { cache: 'no-store' });
      if (res.ok) {
        const saved = JSON.parse(await res.text());
        saveSettings(key, saved);
        return { ...fallback, ...saved };
      }
    } catch { /* fall back to this browser */ }
  }
  return loadSettings(key, fallback);
}

export function saveGameSettings(key, value) {
  saveSettings(key, value);
  // sliders fire many changes a second: send the last one after a short pause
  clearTimeout(pendingSettings.get(key));
  pendingSettings.set(key, setTimeout(async () => {
    pendingSettings.delete(key);
    if (!(await server())?.saves) return;
    try {
      await fetch(`api/save?key=${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify(value) });
    } catch (e) { console.warn('server settings save failed', e); }
  }, 600));
}

export function getPref(key, fallback = null) {
  try { const v = localStorage.getItem('pref:' + key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
}

export function setPref(key, value) {
  try { localStorage.setItem('pref:' + key, JSON.stringify(value)); } catch { /* ignore */ }
}
