/**
 * Where the web app keeps its sync-server address and device token:
 * IndexedDB, which only this site can read. Kept out of the SQLite file on
 * purpose, so "Download database" never contains the token.
 */
export interface Credentials {
  url: string;
  token: string;
  /** Set when the token is a per-device token from pairing. */
  deviceId?: string | null;
}

const DB = "trackr-secrets";
const STORE = "kv";
const KEY = "cloud";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = fn(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export const loadCredentials = () => tx<Credentials | undefined>("readonly", (s) => s.get(KEY) as IDBRequest<Credentials | undefined>);
export const saveCredentials = (c: Credentials) => tx("readwrite", (s) => s.put(c, KEY));
export const clearCredentials = () => tx("readwrite", (s) => s.delete(KEY));
