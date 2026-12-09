// 极简 IndexedDB 封装：items（内容）、kv（设置/快照）、share（系统分享的待处理投递）
const NAME = 'shoulong';
const VER = 2;
let _p = null;

function open() {
  if (_p) return _p;
  _p = new Promise((res, rej) => {
    const r = indexedDB.open(NAME, VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('items')) {
        const s = db.createObjectStore('items', { keyPath: 'id' });
        s.createIndex('createdAt', 'createdAt');
      }
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('share')) {
        db.createObjectStore('share', { keyPath: 'id', autoIncrement: true });
      }
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return _p;
}

function tx(store, mode, fn) {
  return open().then(db => new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    try { out = fn(s); } catch (e) { rej(e); return; }
    t.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  }));
}

export const db = {
  async allItems() {
    const db0 = await open();
    return new Promise((res, rej) => {
      const t = db0.transaction('items', 'readonly');
      const req = t.objectStore('items').getAll();
      req.onsuccess = () => res(req.result || []);
      req.onerror = () => rej(req.error);
    });
  },
  put(item) { return tx('items', 'readwrite', s => s.put(item)); },
  async putMany(items) {
    const db0 = await open();
    return new Promise((res, rej) => {
      const t = db0.transaction('items', 'readwrite');
      const s = t.objectStore('items');
      items.forEach(i => s.put(i));
      t.oncomplete = () => res(true);
      t.onerror = () => rej(t.error);
    });
  },
  del(id) { return tx('items', 'readwrite', s => s.delete(id)); },
  clear() { return tx('items', 'readwrite', s => s.clear()); },
  kvGet(k, dflt) {
    const db0P = open();
    return db0P.then(db0 => new Promise((res, rej) => {
      const t = db0.transaction('kv', 'readonly');
      const r = t.objectStore('kv').get(k);
      r.onsuccess = () => res(r.result === undefined ? dflt : r.result);
      r.onerror = () => rej(r.error);
    }));
  },
  kvSet(k, v) { return tx('kv', 'readwrite', s => s.put(v, k)); },

  // 系统分享（POST）先落到这里，页面启动时再取走
  async pendingShares() {
    const db0 = await open();
    return new Promise((res, rej) => {
      const t = db0.transaction('share', 'readonly');
      const r = t.objectStore('share').getAll();
      r.onsuccess = () => res(r.result || []);
      r.onerror = () => rej(r.error);
    });
  },
  addShare(payload) { return tx('share', 'readwrite', s => s.add(payload)); },
  clearShares() { return tx('share', 'readwrite', s => s.clear()); }
};

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
