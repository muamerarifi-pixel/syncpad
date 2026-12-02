// File uploads (chunked, resumable, offline-queued), thumbnails, downloads and sharing.
import { rid, fileKind, fmtBytes, sleep, isTouch } from './util.js';

const CHUNK = 1024 * 1024;
const PARALLEL = 3;

export class Files extends EventTarget {
  constructor(store, sync) {
    super();
    this.store = store;
    this.sync = sync;
    this.progress = new Map(); // id -> {sent, total, state: 'up'|'wait'|'err', err}
    this.mem = new Map();      // id -> Blob kept in memory for this session (instant previews)
    this.urls = new Map();     // id -> object URL
    this.queue = [];
    this.busy = false;
    this.published = new Set();
    this.prefetched = new Map();
    this.offlineInFlight = new Map(); // id -> Promise
    this.offlineQueue = [];           // [id, ...] background auto-offline queue
    this.offlineQueued = new Set();
    this.offlineSyncing = new Set();  // ids currently being saved offline
    this.offlineFailed = new Set();   // ids that failed until next online/synced
    this.offlineRunning = 0;
    this.offlineQuotaHit = false;
    this.offlineVerified = false;
    this.offlineInitP = null;
    this.offlineSchedT = 0;
    this.persistAsked = false;

    sync.addEventListener('incomplete', (e) => this.requeue(e.detail.id, e.detail.have));
    sync.addEventListener('synced', () => { this.dropSentBlobs(); this.retryFolderOffline(); });
    store.addEventListener('deleted', (e) => e.detail.forEach((id) => this.forget(id)));
    addEventListener('online', () => this.retryFolderOffline());
  }

  get space() { return this.store.get('space'); }
  get maxFile() { return (this.sync.info && this.sync.info.maxFile) || 200 * 1024 * 1024; }
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  url(id, download = false) {
    return `/api/s/${this.space}/file/${id}?k=${encodeURIComponent(this.sync.token)}${download ? '&dl=1' : ''}`;
  }
  /** Cache key (no token in it, so a link change doesn't lose offline copies) */
  cacheKey(id) { return `${location.origin}/api/s/${this.space}/file/${id}`; }

  /* ───── keep files on this device ───── */
  offlineIds() { return new Set(this.store.get('offline', [])); }
  offlineManualIds() { return new Set(this.store.get('offlineManual', [])); }
  isOffline(id) { return this.offlineIds().has(id); }
  isManualOffline(id) { return this.offlineManualIds().has(id); }
  isOfflineSyncing(id) { return this.offlineSyncing.has(id) || this.offlineQueued.has(id); }

  isFolderedDrop(it) {
    if (!it || it.kind !== 'file') return false;
    const d = it.data;
    if (!d || d.parent || d.trashed || !d.folder) return false;
    const f = this.store.items.get(d.folder);
    return !!(f && f.kind === 'folder');
  }

  folderOfflineStats(folderId) {
    let total = 0;
    let ready = 0;
    let syncing = 0;
    for (const it of this.store.list('file')) {
      const d = it.data;
      if (!d || d.parent || d.trashed || d.folder !== folderId) continue;
      total++;
      if (this.isOffline(it.id)) ready++;
      else if (this.isOfflineSyncing(it.id)) syncing++;
    }
    return { total, ready, syncing };
  }

  requestPersist() {
    if (this.persistAsked) return;
    this.persistAsked = true;
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }

  async keepOffline(item, { manual = true } = {}) {
    if (!item || !item.id) return;
    if (!('caches' in window)) throw new Error('no caches');
    this.requestPersist();
    if (manual) {
      const m = this.offlineManualIds();
      if (!m.has(item.id)) {
        m.add(item.id);
        await this.store.set('offlineManual', [...m]);
      }
    }
    const existing = this.offlineInFlight.get(item.id);
    if (existing) return existing;

    const task = (async () => {
      const cache = await caches.open('sp-offline');
      const key = this.cacheKey(item.id);
      const already = await cache.match(key);
      if (!already) {
        let res = null;
        const b = this.mem.get(item.id) || (await this.store.getBlob(item.id).catch(() => null));
        if (b) {
          res = new Response(b, {
            headers: {
              'content-type': (item.data && item.data.type) || b.type || 'application/octet-stream',
              'content-length': String(b.size),
              'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent((item.data && item.data.name) || 'file')}`,
              'accept-ranges': 'bytes'
            }
          });
        } else {
          // Reuse already-cached small file preview from sp-files if available (works offline too)
          try {
            const fromFiles = await (await caches.open('sp-files')).match(key);
            if (fromFiles && fromFiles.ok) res = fromFiles.clone();
          } catch {}
          if (!res) {
            if (item.local && item.local.up) throw new Error('uploading');
            if (!navigator.onLine) throw new Error('offline');
            const fetched = await fetch(this.url(item.id));
            if (!fetched.ok || fetched.status !== 200) throw new Error('http ' + fetched.status);
            res = fetched;
          }
        }
        // If this was an auto-folder cache and the item left all folders mid-download, skip storing it
        if (!manual && !this.isManualOffline(item.id) && !this.isFolderedDrop(this.store.items.get(item.id))) return;
        try {
          await cache.put(key, res);
        } catch (err) {
          if (err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message || '')))) {
            if (!this.offlineQuotaHit) {
              this.offlineQuotaHit = true;
              this.emit('offline-quota');
            }
          }
          throw err;
        }
      }
      if (!manual && !this.isManualOffline(item.id) && !this.isFolderedDrop(this.store.items.get(item.id))) return;
      this.offlineFailed.delete(item.id);
      const ids = this.offlineIds();
      const added = !ids.has(item.id);
      ids.add(item.id);
      if (added) await this.store.set('offline', [...ids]);
      this.emit('offline', { id: item.id });
    })();

    this.offlineInFlight.set(item.id, task);
    this.offlineSyncing.add(item.id);
    this.emit('offline', { id: item.id });
    try {
      await task;
    } finally {
      this.offlineInFlight.delete(item.id);
      this.offlineSyncing.delete(item.id);
      this.emit('offline', { id: item.id });
    }
  }

  async removeOffline(id, { keepManual = false } = {}) {
    const ids = this.offlineIds();
    const had = ids.delete(id);
    if (had) await this.store.set('offline', [...ids]);
    if (!keepManual) {
      const m = this.offlineManualIds();
      if (m.delete(id)) await this.store.set('offlineManual', [...m]);
    }
    this.offlineQueued.delete(id);
    this.offlineFailed.delete(id);
    if ('caches' in window) {
      try { await (await caches.open('sp-offline')).delete(this.cacheKey(id)); } catch {}
    }
    if (had) this.emit('offline', { id });
  }

  /** On startup: migrate manual pins, verify sp-offline cache hasn't been evicted, and sync all foldered drops */
  initOffline() {
    if (this.offlineInitP) return this.offlineInitP;
    this.offlineInitP = (async () => {
      if (this.store.get('offlineManual') === undefined) {
        const manual = [];
        for (const id of this.offlineIds()) {
          const it = this.store.items.get(id);
          if (!it || !this.isFolderedDrop(it)) manual.push(id);
        }
        await this.store.set('offlineManual', manual);
      }
      await this.verifyOfflineCache();
      this.offlineVerified = true;
      this.syncFolderOffline();
    })();
    return this.offlineInitP;
  }

  /** Reconcile offline KV against actual Cache Storage entries so evicted files auto-heal */
  async verifyOfflineCache() {
    if (!('caches' in window) || !this.space) return;
    try {
      const cache = await caches.open('sp-offline');
      const keys = await cache.keys();
      const cached = new Set(keys.map((r) => r.url));
      const ids = this.offlineIds();
      let changed = false;
      for (const id of [...ids]) {
        if (!cached.has(this.cacheKey(id))) {
          ids.delete(id);
          changed = true;
        }
      }
      const prefix = `${location.origin}/api/s/${this.space}/file/`;
      for (const u of cached) {
        if (!u.startsWith(prefix)) continue;
        const id = u.slice(prefix.length);
        const it = this.store.items.get(id);
        if (it && this.isFolderedDrop(it) && !ids.has(id)) {
          ids.add(id);
          changed = true;
        }
      }
      if (changed) {
        await this.store.set('offline', [...ids]);
        this.emit('offline', { all: true });
      }
    } catch {}
  }

  /** Reset per-space offline metadata after switching to another space */
  async onSpaceChanged() {
    this.offlineQueue.length = 0;
    this.offlineQueued.clear();
    this.offlineFailed.clear();
    this.offlineQuotaHit = false;
    await this.store.set('offline', []);
    await this.store.set('offlineManual', []);
    this.emit('offline', { all: true });
  }

  scheduleFolderOffline(delay = 180) {
    clearTimeout(this.offlineSchedT);
    this.offlineSchedT = setTimeout(() => {
      this.offlineSchedT = 0;
      this.syncFolderOffline();
    }, delay);
  }

  retryFolderOffline() {
    this.offlineFailed.clear();
    this.offlineQuotaHit = false;
    this.syncFolderOffline();
  }

  /** Keep every file drop inside a folder cached offline automatically, and prune auto-copies that left folders */
  syncFolderOffline({ prune = true } = {}) {
    if (!('caches' in window) || !this.space) return;
    if (this.offlineInitP && !this.offlineVerified) return;
    const needed = new Set();
    const toQueue = [];
    for (const it of this.store.list('file')) {
      if (!this.isFolderedDrop(it)) continue;
      needed.add(it.id);
      if (this.isOffline(it.id)) continue;
      if (this.offlineQueued.has(it.id) || this.offlineInFlight.has(it.id)) continue;
      if (this.offlineFailed.has(it.id)) continue;
      if (this.offlineQuotaHit) continue;
      toQueue.push(it);
    }

    if (prune) {
      const manual = this.offlineManualIds();
      for (const id of [...this.offlineIds()]) {
        if (needed.has(id) || manual.has(id)) continue;
        const it = this.store.items.get(id);
        // Keep note attachments and trashed folder drops (so Undo stays offline until permanent delete)
        if (it && it.kind === 'file' && it.data) {
          if (it.data.parent) continue;
          if (it.data.trashed && it.data.folder && this.store.items.get(it.data.folder)) continue;
        }
        this.removeOffline(id, { keepManual: true }).catch(() => {});
      }
      if (this.offlineQueue.length) {
        this.offlineQueue = this.offlineQueue.filter((id) => {
          const keep = needed.has(id);
          if (!keep) this.offlineQueued.delete(id);
          return keep;
        });
      }
    }

    if (toQueue.length) {
      // Cache smaller files first so IDs, receipts, PDFs and photos finish almost immediately
      toQueue.sort((a, b) => (a.data.size || 0) - (b.data.size || 0));
      for (const it of toQueue) {
        this.offlineQueued.add(it.id);
        this.offlineQueue.push(it.id);
      }
      this.emit('offline', { queued: toQueue.length });
      this.pumpOffline();
    }
  }

  pumpOffline() {
    const MAX_CONCURRENT = 2;
    while (this.offlineRunning < MAX_CONCURRENT && this.offlineQueue.length && !this.offlineQuotaHit) {
      const id = this.offlineQueue.shift();
      this.offlineQueued.delete(id);
      const it = this.store.items.get(id);
      if (!it || !this.isFolderedDrop(it) || this.isOffline(id)) continue;
      this.offlineRunning++;
      this.keepOffline(it, { manual: false })
        .catch(() => {
          this.offlineFailed.add(id);
        })
        .finally(() => {
          this.offlineRunning--;
          this.pumpOffline();
        });
    }
  }

  /** Ensure a cached offline file has a local blob: URL ready (works even without SW interception) */
  async prepareLocalSrc(id) {
    if (this.urls.has(id) || this.mem.has(id)) return this.src(id);
    const b = await this.cachedBlob(id);
    if (b) {
      this.mem.set(id, b);
      return this.src(id);
    }
    return this.url(id);
  }
  /** Files added on this device stay viewable offline (small ones; big ones via "Keep offline") */
  cacheCopy(id, blob, type) {
    if (!('caches' in window) || !blob || blob.size === 0 || blob.size >= 15 * 1024 * 1024) return;
    caches.open('sp-files').then((c) => c.put(this.cacheKey(id), new Response(blob, { headers: { 'content-type': type || blob.type || 'application/octet-stream', 'content-length': String(blob.size) } }))).catch(() => {});
  }
  async cachedBlob(id) {
    try {
      for (const name of ['sp-offline', 'sp-files']) {
        const hit = await (await caches.open(name)).match(this.cacheKey(id));
        if (hit) return await hit.blob();
      }
    } catch {}
    return null;
  }

  /** Best URL to show a file: local copy if we have one, else the cloud copy */
  src(id) {
    if (this.urls.has(id)) return this.urls.get(id);
    const b = this.mem.get(id);
    if (b) {
      const u = URL.createObjectURL(b);
      this.urls.set(id, u);
      return u;
    }
    return this.url(id);
  }

  async add(fileList, { parent = null, folder = null, created: at = 0, keep = false } = {}) {
    const created = [];
    for (const file of fileList) {
      if (file.size > this.maxFile) {
        this.emit('error', { message: `“${file.name}” is ${fmtBytes(file.size)} — the limit is ${fmtBytes(this.maxFile)} per file.` });
        continue;
      }
      const id = rid(16);
      const now = Date.now();
      const name = !file.name || /^image\.\w{2,5}$/i.test(file.name) ? defaultName(file) : file.name;
      const data = { name, size: file.size, type: file.type || '', parent };
      if (folder && !parent) data.folder = folder;
      if (keep) data.keep = true;
      try { Object.assign(data, (await withTimeout(makeThumb(file), 8000)) || {}); } catch {}
      const item = { id, kind: 'file', rev: 0, created: at || now, updated: now, device: this.store.get('device'), data, local: { up: true } };
      this.mem.set(id, file);
      this.cacheCopy(id, file, data.type);
      await this.store.save(item, { sync: false });
      this.store.putBlob(id, file).catch(() => {});
      if (folder && !parent) this.keepOffline(item, { manual: false }).catch(() => {});
      this.progress.set(id, { sent: 0, total: file.size, state: 'up' });
      this.queue.push({ id, have: [] });
      created.push(item);
    }
    this.pump();
    return created;
  }

  /** Resume uploads that were interrupted (app closed, offline, moved to another space) */
  resumeAll() {
    for (const it of this.store.list('file')) {
      if (it.local && it.local.up && !this.queue.some((j) => j.id === it.id)) {
        this.progress.set(it.id, { sent: 0, total: it.data.size, state: 'wait' });
        this.queue.push({ id: it.id });
      }
    }
    this.pump();
  }

  requeue(id, have) {
    const it = this.store.items.get(id);
    if (!it) return;
    it.local = { ...(it.local || {}), up: true };
    this.store.save(it, { sync: false });
    this.queue.push({ id, have: have || [] });
    this.pump();
  }

  setProg(id, p) {
    this.progress.set(id, { ...(this.progress.get(id) || {}), ...p });
    this.emit('progress', { id });
  }

  async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        const job = this.queue[0];
        let res;
        try { res = await this.uploadOne(job); } catch { res = 'retry'; }
        if (res === 'retry') {
          await waitForNetwork(8000);
          continue;
        }
        this.queue.shift();
      }
    } finally {
      this.busy = false;
    }
  }

  async uploadOne(job) {
    const id = job.id;
    const item = this.store.items.get(id);
    if (!item || !item.local || !item.local.up) { this.progress.delete(id); return 'done'; }
    if (!navigator.onLine) { this.setProg(id, { state: 'wait' }); return 'retry'; }

    let blob = this.mem.get(id) || (await this.store.getBlob(id).catch(() => null));
    if (!blob && item.local.from) {
      const r = await fetch(`/api/s/${item.local.from}/file/${id}?k=${encodeURIComponent(item.local.fromK || item.local.from)}`).catch(() => null);
      if (r && r.ok) blob = await r.blob();
      else if (r && r.status === 404) { await this.store.remove(item); return 'done'; }
      else return 'retry';
    }
    if (!blob) {
      this.setProg(id, { state: 'err', err: 'Not on this device any more — add it again' });
      return 'done';
    }
    this.mem.set(id, blob);

    let have = job.have;
    if (!have) {
      have = await fetch(`/api/s/${this.space}/file/${id}/have`, { headers: this.sync.headers() }).then((r) => r.json()).then((j) => j.have || []).catch(() => null);
      if (!have) return 'retry';
    }
    const total = blob.size;
    const n = Math.ceil(total / CHUNK);
    const doneSet = new Set(have);
    let sent = 0;
    const todo = [];
    for (let i = 0; i < n; i++) {
      if (doneSet.has(i)) sent += Math.min(CHUNK, total - i * CHUNK);
      else todo.push(i);
    }
    this.setProg(id, { sent, total, state: 'up', err: null });
    let failed = null;
    const space = this.space;

    const worker = async () => {
      while (todo.length && !failed) {
        const i = todo.shift();
        if (!this.store.items.has(id)) { failed = 'gone'; return; }
        const part = blob.slice(i * CHUNK, Math.min(total, (i + 1) * CHUNK));
        for (let attempt = 1; ; attempt++) {
          try {
            const r = await fetch(`/api/s/${space}/file/${id}/${i}`, { method: 'PUT', body: part, headers: this.sync.headers() });
            if (r.status === 507) { failed = 'full'; return; }
            if (r.status === 410) { failed = 'gone'; return; }
            if (!r.ok) throw new Error('http ' + r.status);
            sent += part.size;
            this.setProg(id, { sent, total, state: 'up' });
            break;
          } catch {
            if (attempt >= 4 || !navigator.onLine) { failed = 'net'; todo.unshift(i); return; }
            await sleep(700 * attempt);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));

    if (failed === 'gone') { this.progress.delete(id); return 'done'; }
    if (failed === 'full') {
      this.setProg(id, { state: 'err', err: 'Cloud storage is full' });
      this.emit('full');
      return 'done';
    }
    if (failed === 'net') {
      this.setProg(id, { state: 'wait' });
      job.have = null;
      return 'retry';
    }

    const cur = this.store.items.get(id);
    if (!cur) return 'done';
    delete cur.local;
    await this.store.save(cur); // queues the file entry, which makes it appear everywhere
    this.progress.delete(id);
    this.emit('progress', { id });
    this.published.add(id);
    this.sync.schedule();
    return 'done';
  }

  async dropSentBlobs() {
    for (const id of [...this.published]) {
      const it = this.store.items.get(id);
      if (!it || it.rev > 0) {
        this.published.delete(id);
        this.store.delBlob(id).catch(() => {});
      }
    }
  }

  forget(id) {
    const u = this.urls.get(id);
    if (u) URL.revokeObjectURL(u);
    this.urls.delete(id);
    this.mem.delete(id);
    this.progress.delete(id);
    this.offlineQueued.delete(id);
    this.offlineFailed.delete(id);
    if ('caches' in window) for (const n of ['sp-files', 'sp-offline']) caches.open(n).then((c) => c.delete(this.cacheKey(id))).catch(() => {});
    if (this.isOffline(id) || this.isManualOffline(id)) this.removeOffline(id);
  }

  /* ───── getting files out ───── */

  async download(item) {
    if (!this.mem.has(item.id) && (this.isOffline(item.id) || !navigator.onLine)) {
      const b = await this.cachedBlob(item.id);
      if (b) this.mem.set(item.id, b);
    }
    const a = document.createElement('a');
    a.href = this.mem.has(item.id) ? this.src(item.id) : this.url(item.id, true);
    a.download = item.data.name || 'file';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  canShare() {
    try {
      return isTouch() && !!navigator.canShare && navigator.canShare({ files: [new File([''], 'x.txt', { type: 'text/plain' })] });
    } catch { return false; }
  }

  /** Start fetching a file early so the share sheet can open instantly on tap */
  prefetch(item) {
    if (this.mem.has(item.id) || this.prefetched.has(item.id) || item.data.size > 60 * 1024 * 1024) return;
    const p = fetch(this.url(item.id)).then((r) => (r.ok ? r.blob() : null)).catch(() => null);
    this.prefetched.set(item.id, p);
  }

  async blobOf(item) {
    if (this.mem.has(item.id)) return this.mem.get(item.id);
    const cached = await this.cachedBlob(item.id);
    if (cached) { this.mem.set(item.id, cached); return cached; }
    const p = this.prefetched.get(item.id) || fetch(this.url(item.id)).then((r) => (r.ok ? r.blob() : null));
    const b = await p;
    if (b) this.mem.set(item.id, b);
    return b;
  }

  async share(item) {
    const blob = await this.blobOf(item);
    if (!blob) throw new Error('unavailable');
    const file = new File([blob], item.data.name || 'file', { type: item.data.type || blob.type || 'application/octet-stream' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file] });
    } else {
      this.download(item);
    }
  }

  async copyImage(item) {
    const png = (async () => {
      const blob = await this.blobOf(item);
      if (!blob) throw new Error('missing');
      if (blob.type === 'image/png') return blob;
      const bmp = await createImageBitmap(blob);
      const c = document.createElement('canvas');
      c.width = bmp.width; c.height = bmp.height;
      c.getContext('2d').drawImage(bmp, 0, 0);
      if (bmp.close) bmp.close();
      return new Promise((res) => c.toBlob(res, 'image/png'));
    })();
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  }
}

function defaultName(file) {
  const ext = (file.type.split('/')[1] || 'bin').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '').slice(0, 5);
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${file.type.startsWith('image/') ? 'Screenshot' : 'File'} ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${ext}`;
}

function withTimeout(p, ms) {
  return Promise.race([p, new Promise((res) => setTimeout(() => res(null), ms))]);
}

function waitForNetwork(ms) {
  return new Promise((res) => {
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); removeEventListener('online', done); res(); }
    addEventListener('online', done);
  });
}

export async function makeFileThumb(input, meta) {
  const { makeFileThumb: gen } = await import('./thumb.js');
  return gen(input, meta);
}

export async function makePdfThumb(input) {
  const { renderPdfThumb } = await import('./thumb.js');
  const res = await renderPdfThumb(input);
  return res && !res.failed ? res : null;
}

async function makeThumb(file) {
  return makeFileThumb(file, { name: file.name, type: file.type, size: file.size });
}
