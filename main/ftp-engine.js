'use strict';
/**
 * ByteBouncer transfer engine.
 *
 * - One "control" connection is used for browsing (LIST / MKD / DELE / RNFR ...).
 * - Transfers run on their own pool of data connections.
 * - Large downloads are split into segments and fetched over several
 *   connections at once (REST + RETR on each), which is what lets a single
 *   file saturate the downloading machine's bandwidth even when the server
 *   throttles each connection.
 * - Several files transfer concurrently on top of that.
 */
const ftp = require('basic-ftp');
const { SftpClient } = require('./sftp-client');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Writable, Transform } = require('stream');
const EventEmitter = require('events');

const posix = path.posix;

const DEFAULT_SETTINGS = {
  maxTransfers: 3,          // files transferring at the same time
  connectionsPerFile: 4,    // segments / connections for one large download
  maxConnections: 10,       // cap on simultaneous data connections (browsing connection is extra)
  segmentMinMB: 2,          // files smaller than this use one connection
  overwrite: 'overwrite',   // overwrite | skip
  acceptAnyCert: true,
  timeoutSec: 60,
  requireVpn: false,       // kill switch: no transfers unless a VPN tunnel is up
  reuseConnections: true,  // keep logged-in sessions alive and hand them to the next segment/file
  resumeDownloads: true,   // keep a .bbpart sidecar so an interrupted download continues where it stopped
  burst: true,             // when nothing else is queued, let running files use every available connection
  writeBufferMB: 4,        // coalesce disk writes into chunks of this size
  minStealMB: 4,           // only split a segment if the thief gets at least this much
};
const POOL_IDLE_MS = 45000;

class Semaphore {
  constructor(max) { this.max = max; this.used = 0; this.waiters = []; }
  tryAcquire(n = 1) { if (this.used + n <= this.max) { this.used += n; return true; } return false; }
  acquire() { if (this.tryAcquire()) return Promise.resolve(); return new Promise(r => this.waiters.push(r)); }
  release(n = 1) { this.used = Math.max(0, this.used - n); this._wake(); }
  setMax(n) { this.max = n; this._wake(); }
  available() { return Math.max(0, this.max - this.used); }
  _wake() { while (this.waiters.length && this.used < this.max) { this.used++; this.waiters.shift()(); } }
}

class Mutex {
  constructor() { this.p = Promise.resolve(); }
  run(fn) {
    const next = this.p.then(() => fn());
    this.p = next.catch(() => {});
    return next;
  }
}

let nextId = 1;
const sleep = ms => new Promise(r => setTimeout(r, ms));

class FtpEngine extends EventEmitter {
  constructor(settings = {}) {
    super();
    this.settings = { ...DEFAULT_SETTINGS, ...settings };
    this.site = null;
    this.control = null;
    this.features = new Map();
    this.controlLock = new Mutex();
    this.sem = new Semaphore(this.settings.maxConnections);
    this.queue = [];
    this.active = 0;
    this.paused = false;
    this.bytesTick = 0;
    this.speedSamples = [];
    this._tick = setInterval(() => this._onTick(), 500);
    this._queueDirty = false;
    this.connectedSince = null;
    this.vpnOk = false;
    this.liveData = new Set();
    this.pool = [];            // idle, logged-in data clients: { client, since, timer }
  }

  // ---------------------------------------------------------------- vpn kill switch
  transfersBlocked() { return !!this.settings.requireVpn && !this.vpnOk; }
  setVpnStatus(ok) {
    const was = this.vpnOk; this.vpnOk = !!ok;
    if (this.settings.requireVpn && was && !ok) {
      let n = 0;
      for (const it of this.queue) if (it.status === 'running' || it.status === 'starting') { it.requeue = true; this.cancel(it.id); n++; }
      this.log('error', `VPN tunnel dropped - kill switch stopped ${n} active transfer${n === 1 ? '' : 's'}; they will resume when the VPN is back.`);
    }
    if (ok && !was && this.settings.requireVpn) this.log('status', 'VPN tunnel detected - transfers allowed.');
    this._dirty(); this._pump();
  }

  // ---------------------------------------------------------------- settings
  updateSettings(s) {
    const hadRequire = this.settings.requireVpn;
    this.settings = { ...this.settings, ...s };
    if (this.settings.requireVpn && !hadRequire && !this.vpnOk) { this.vpnOk = true; this.setVpnStatus(false); }
    this.sem.setMax(Math.max(1, this.settings.maxConnections | 0));
    this._pump();
  }

  log(type, msg) { this.emit('log', { type, msg, at: Date.now() }); }

  // ------------------------------------------------------------- connections
  _accessOptions(site) {
    if (site.protocol === 'sftp') return { host: site.host, port: Number(site.port) || 22, user: site.user, password: site.password, keyFile: site.keyFile };
    const secure = site.protocol === 'ftps' ? true : site.protocol === 'ftps-implicit' ? 'implicit' : false;
    return {
      host: site.host,
      port: Number(site.port) || (secure === 'implicit' ? 990 : 21),
      user: site.user || 'anonymous',
      password: site.password || (site.user ? '' : 'bytebouncer@'),
      secure,
      secureOptions: { rejectUnauthorized: !this.settings.acceptAnyCert },
    };
  }

  async _newClient(tag = 'data') {
    const client = this.site.protocol === 'sftp' ? new SftpClient(this.settings.timeoutSec * 1000) : new ftp.Client(this.settings.timeoutSec * 1000);
    client.ftp.log = (m) => { if (tag !== 'control') return; const t = String(m).trim(); if (/^[<>]|^[A-Z][a-z]+ /.test(t) && !/^[-dl][rwx-]{9}/.test(t)) this.log('proto', t.split('\n')[0]); };
    await client.access(this._accessOptions(this.site));
    try { await client.send('TYPE I'); } catch (_) { /* some servers refuse, fine */ }
    if (tag !== 'control') {
      // track live data connections so the server's login cap can be learned exactly
      this.liveData.add(client);
      this.peakLive = Math.max(this.peakLive || 0, this.liveData.size);
      const origClose = client.close.bind(client);
      client.close = () => { this.liveData.delete(client); origClose(); };
    }
    return client;
  }

  /** Get a logged-in data client, reusing an idle pooled session when possible. Caller holds a sem slot. */
  async _acquireClient() {
    while (this.pool.length) {
      const e = this.pool.shift(); clearTimeout(e.timer);
      if (e.client.closed) { try { e.client.close(); } catch (_) {} continue; }
      e.client._pooledHits = (e.client._pooledHits || 0) + 1;
      return e.client;
    }
    return this._newClient();
  }
  /** Return a client. `reusable` = control channel is known to be in sync (transfer ended at EOF / clean op). */
  _releaseClient(client, reusable) {
    if (!client) return;
    if (!reusable || !this.settings.reuseConnections || client.closed || !this.site) { try { client.close(); } catch (_) {} return; }
    // keep total logins (in use + idle) within the server cap
    while (this.sem.used + this.pool.length >= this.sem.max && this.pool.length) { const e = this.pool.shift(); clearTimeout(e.timer); try { e.client.close(); } catch (_) {} }
    if (this.sem.used + this.pool.length >= this.sem.max) { try { client.close(); } catch (_) {} return; }
    const entry = { client, since: Date.now(), timer: null };
    entry.timer = setTimeout(() => { const i = this.pool.indexOf(entry); if (i >= 0) { this.pool.splice(i, 1); try { client.close(); } catch (_) {} } }, POOL_IDLE_MS);
    this.pool.push(entry);
  }
  _drainPool() { for (const e of this.pool) { clearTimeout(e.timer); try { e.client.close(); } catch (_) {} } this.pool = []; }

  async connect(site) {
    await this.disconnect();
    this.site = site;
    this.sem.setMax(Math.max(1, this.settings.maxConnections | 0)); this.learnedCap = 0; this.peakLive = 0; this._busyUntil = 0;
    this.log('status', `Connecting to ${site.host}:${site.port || 21} ...`);
    this.control = await this._newClient('control');
    try { this.features = await this.control.features(); } catch (_) { this.features = new Map(); }
    const cwd = site.remoteDir ? site.remoteDir : await this.control.pwd();
    if (site.remoteDir) { try { await this.control.cd(site.remoteDir); } catch (e) { this.log('error', `Cannot open ${site.remoteDir}: ${e.message}`); } }
    this.connectedSince = Date.now();
    const rest = this.features.has('REST');
    this.log('status', site.protocol === 'sftp' ? 'Connected over SSH (encrypted). Segmented downloads enabled.' : `Connected. Server ${rest ? 'supports' : 'does NOT support'} REST - segmented downloads ${rest ? 'enabled' : 'disabled'}.`);
    this.emit('connected', { site: { ...site, password: undefined }, cwd: await this.control.pwd() });
    return { cwd: await this.control.pwd(), features: [...this.features.keys()] };
  }

  async disconnect() {
    this._drainPool();
    if (this.control) {
      const c = this.control; this.control = null;
      try { c.close(); } catch (_) {}
      this.log('status', 'Disconnected.');
      this.emit('disconnected');
    }
    this.connectedSince = null;
  }

  isConnected() { return !!this.control && !this.control.closed; }

  _ctl(fn) {
    if (!this.isConnected()) return Promise.reject(new Error('Not connected'));
    return this.controlLock.run(async () => {
      try { return await fn(this.control); }
      catch (e) {
        if (this.control && this.control.closed) { this.log('error', 'Control connection lost, reconnecting...'); this.control = await this._newClient('control'); return await fn(this.control); }
        throw e;
      }
    });
  }

  // ------------------------------------------------------------- browsing
  async list(dir) {
    return this._ctl(async (c) => {
      const items = await c.list(dir);
      return items.map(f => ({
        name: f.name,
        size: f.size,
        type: f.isDirectory ? 'dir' : f.isSymbolicLink ? 'link' : 'file',
        modified: f.modifiedAt ? f.modifiedAt.getTime() : null,
        raw: f.rawModifiedAt || '',
        perm: f.permissions ? `${f.permissions.user}${f.permissions.group}${f.permissions.world}` : '',
      })).filter(f => f.name !== '.' && f.name !== '..');
    });
  }
  pwd() { return this._ctl(c => c.pwd()); }
  mkdir(p) { return this._ctl(c => c.ensureDir(p)); }
  rename(a, b) { return this._ctl(c => c.rename(a, b)); }
  remove(p, isDir) { return this._ctl(c => isDir ? c.removeDir(p) : c.remove(p)); }
  size(p) { return this._ctl(c => c.size(p)); }

  // ------------------------------------------------------------- queue
  _item(base) {
    const it = {
      id: nextId++, status: 'queued', transferred: 0, size: base.size || 0,
      speed: 0, connections: 0, error: null, added: Date.now(), ...base,
    };
    it._bytesTick = 0; it._samples = []; it._clients = new Set();
    return it;
  }
  _snapshot() {
    return this.queue.map(it => {
      const pub = {};
      for (const k of Object.keys(it)) if (k[0] !== '_') pub[k] = it[k];
      return pub;
    });
  }
  _dirty() { this._queueDirty = true; }

  async enqueueDownload(remotePath, localDir, isDir) {
    if (isDir) {
      const name = posix.basename(remotePath);
      const localRoot = path.join(localDir, name);
      await fsp.mkdir(localRoot, { recursive: true });
      await this._walkRemote(remotePath, localRoot);
    } else {
      const name = posix.basename(remotePath);
      let size = 0;
      try { size = await this.size(remotePath); } catch (_) {}
      this.queue.push(this._item({ type: 'download', remotePath, localPath: path.join(localDir, name), name, size }));
    }
    this._dirty(); this._pump();
  }

  async enqueueDownloads(entries, remoteDir, localDir) {
    for (const e of entries) {
      const rp = posix.join(remoteDir, e.name);
      if (e.type === 'dir') await this.enqueueDownload(rp, localDir, true);
      else { this.queue.push(this._item({ type: 'download', remotePath: rp, localPath: path.join(localDir, e.name), name: e.name, size: e.size || 0 })); }
    }
    this._dirty(); this._pump();
  }

  async _walkRemote(remoteDir, localDir) {
    // Breadth-first walk with up to 3 listings in flight on pooled data connections,
    // so a big tree fills the queue quickly instead of one LIST at a time.
    const pending = [[remoteDir, localDir]]; let inFlight = 0;
    await new Promise((resolve) => {
      const next = () => {
        while (pending.length && inFlight < 3) {
          const [rd, ld] = pending.shift(); inFlight++;
          this._listVia(rd).then(async (entries) => {
            for (const e of entries) {
              const rp = posix.join(rd, e.name);
              if (e.type === 'dir') { const sub = path.join(ld, e.name); await fsp.mkdir(sub, { recursive: true }); pending.push([rp, sub]); }
              else { this.queue.push(this._item({ type: 'download', remotePath: rp, localPath: path.join(ld, e.name), name: e.name, size: e.size || 0 })); this._dirty(); this._pump(); }
            }
          }).catch(e => this.log('error', `Cannot list ${rd}: ${e.message}`))
            .finally(() => { inFlight--; if (!pending.length && !inFlight) resolve(); else next(); });
        }
        if (!pending.length && !inFlight) resolve();
      };
      next();
    });
  }
  /** List a directory on a pooled data connection when one is free, else on the control connection. */
  async _listVia(dir) {
    if (!this.settings.reuseConnections || !this.sem.tryAcquire(1)) return this.list(dir);
    let client, ok = false;
    try {
      client = await this._acquireClient();
      const items = await client.list(dir); ok = true;
      return items.map(f => ({ name: f.name, size: f.size, type: f.isDirectory ? 'dir' : f.isSymbolicLink ? 'link' : 'file', modified: f.modifiedAt ? f.modifiedAt.getTime() : null })).filter(f => f.name !== '.' && f.name !== '..');
    } catch (e) { if (client) { this._releaseClient(client, false); client = null; } return this.list(dir); }
    finally { if (client) this._releaseClient(client, ok); this.sem.release(1); }
  }

  async enqueueUploads(localPaths, remoteDir) {
    for (const lp of localPaths) {
      let st;
      try { st = await fsp.stat(lp); } catch (e) { this.log('error', `Cannot read ${lp}: ${e.message}`); continue; }
      if (st.isDirectory()) await this._walkLocal(lp, posix.join(remoteDir, path.basename(lp)));
      else this.queue.push(this._item({ type: 'upload', localPath: lp, remotePath: posix.join(remoteDir, path.basename(lp)), name: path.basename(lp), size: st.size }));
    }
    this._dirty(); this._pump();
  }

  async _walkLocal(localDir, remoteDir) {
    const entries = await fsp.readdir(localDir, { withFileTypes: true });
    // make sure empty folders also get created remotely
    try { await this.mkdir(remoteDir); } catch (e) { this.log('error', `mkdir ${remoteDir}: ${e.message}`); }
    for (const d of entries) {
      const lp = path.join(localDir, d.name);
      if (d.isDirectory()) await this._walkLocal(lp, posix.join(remoteDir, d.name));
      else if (d.isFile()) {
        const st = await fsp.stat(lp);
        this.queue.push(this._item({ type: 'upload', localPath: lp, remotePath: posix.join(remoteDir, d.name), name: d.name, size: st.size }));
        this._dirty(); this._pump();
      }
    }
  }

  cancel(id) {
    const it = this.queue.find(i => i.id === id);
    if (!it) return;
    if (it.status === 'running' || it.status === 'starting') {
      it.cancelled = true;
      for (const c of it._clients) { try { c.close(); } catch (_) {} }
    } else if (it.status === 'queued') { it.status = 'cancelled'; }
    this._dirty();
  }
  /** Remove a cancelled/failed download's partial file and resume sidecar. */
  async discardPartial(id) {
    const it = this.queue.find(i => i.id === id);
    if (!it || it.type !== 'download' || it.status === 'running') return;
    try { await fsp.unlink(it.localPath); } catch (_) {}
    try { await fsp.unlink(it.localPath + '.bbpart'); } catch (_) {}
    it.transferred = 0; it.resumedFrom = 0; this._dirty();
  }
  retry(id) {
    const it = this.queue.find(i => i.id === id);
    if (it && (it.status === 'error' || it.status === 'cancelled' || it.status === 'skipped')) {
      it.status = 'queued'; it.error = null; it.cancelled = false; this._dirty(); this._pump();
    }
  }
  removeItem(id) {
    const it = this.queue.find(i => i.id === id);
    if (!it) return;
    if (it.status === 'running') this.cancel(id);
    this.queue = this.queue.filter(i => i.id !== id); this._dirty();
  }
  clearFinished() { this.queue = this.queue.filter(i => !['done', 'cancelled', 'skipped', 'error'].includes(i.status)); this._dirty(); }
  setPaused(p) { this.paused = !!p; this._dirty(); this._pump(); }

  // ------------------------------------------------------------- scheduler
  _pump() {
    if (this.paused || !this.site || this.transfersBlocked()) return;
    while (this.active < this.settings.maxTransfers) {
      const next = this.queue.find(i => i.status === 'queued');
      if (!next) break;
      next.status = 'starting';
      this.active++;
      const run = next.type === 'download' ? this._download(next) : this._upload(next);
      run.catch(e => { next.status = 'error'; next.error = e.message; })
        .finally(() => { this.active--; this._dirty(); this._pump(); });
    }
    this._boost();
    this._dirty();
  }

  /** Hand spare connections to running downloads (work stealing across files). */
  _boost() {
    if (this.paused || !this.site || this.transfersBlocked()) return;
    if (this._busyUntil && Date.now() < this._busyUntil) { if (!this._boostTimer) this._boostTimer = setTimeout(() => { this._boostTimer = null; this._boost(); }, this._busyUntil - Date.now() + 50); return; }
    const queued = this.queue.some(i => i.status === 'queued');
    for (const it of this.queue) {
      if (it.status !== 'running' || it.type !== 'download' || !it._segs || !it._spawn || it.cancelled) continue;
      const perFile = (!queued && this.settings.burst) ? this.sem.max : this.settings.connectionsPerFile;
      while (it._workers < perFile && this._stealable(it) && this.sem.tryAcquire(1)) it._spawn(null);
    }
  }
  _stealable(it) {
    const minSteal = Math.max(256 * 1024, this.settings.minStealMB * 1024 * 1024);
    return it._segs.some(sg => !sg.done && (sg.end - sg.start - sg.received) >= 2 * minSteal) || it._segs.some(sg => !sg.done && sg.worker === null);
  }

  _onTick() {
    // global speed (2 samples / sec, 2 second rolling average)
    this.speedSamples.push(this.bytesTick * 2); this.bytesTick = 0;
    if (this.speedSamples.length > 4) this.speedSamples.shift();
    const speed = this.speedSamples.reduce((a, b) => a + b, 0) / this.speedSamples.length;
    for (const it of this.queue) {
      if (it.status !== 'running') { it.speed = 0; continue; }
      it._samples.push(it._bytesTick * 2); it._bytesTick = 0;
      if (it._samples.length > 4) it._samples.shift();
      it.speed = it._samples.reduce((a, b) => a + b, 0) / it._samples.length;
    }
    if (this.learnedCap && this.site && this.sem.max < (this.settings.maxConnections | 0) && this.active > 0 &&
        Date.now() > (this._busyUntil || 0) && Date.now() - (this._lastProbe || 0) > (Date.now() - (this._lastBusyAt || 0) < 60000 ? 20000 : 6000)) {
      this._lastProbe = Date.now(); this.sem.setMax(this.sem.max + 1); this._boost();
    }
    const stats = {
      speed, active: this.active, connections: this.sem.used, idle: this.pool.length, maxConnections: this.sem.max,
      queued: this.queue.filter(i => i.status === 'queued').length, paused: this.paused,
      connected: this.isConnected(), vpnBlocked: this.transfersBlocked(),
    };
    this.emit('stats', stats);
    if (this._queueDirty || this.active > 0) { this._queueDirty = false; this.emit('queue', this._snapshot()); }
  }

  // ------------------------------------------------------------- download
  async _download(it) {
    it.status = 'running'; it.started = Date.now(); it.transferred = 0; it.resumedFrom = 0;
    await fsp.mkdir(path.dirname(it.localPath), { recursive: true });
    const partPath = it.localPath + '.bbpart';
    if (this.settings.overwrite === 'skip' && fs.existsSync(it.localPath) && !fs.existsSync(partPath)) { it.status = 'skipped'; return; }

    await this.sem.acquire();                      // first stream's slot
    let fd = null, client0 = null;
    const minSteal = Math.max(256 * 1024, this.settings.minStealMB * 1024 * 1024);
    try {
      for (let since = 0; ;) {
        try { client0 = await this._acquireClient(); break; }
        catch (e) {
          if (!isServerBusy(e) || it.cancelled) throw e;
          this._onServerBusy(); if (!since) since = Date.now();
          if (Date.now() - since > 10 * 60 * 1000) throw new Error(`server kept refusing new connections for 10 minutes (${e.message})`);
          if (!it._busyLogged || Date.now() - it._busyLogged > 15000) { it._busyLogged = Date.now(); this.log('warn', `${it.name}: server connection limit reached - waiting for a free slot`); }
          await sleep(1500 + Math.random() * 2500);
        }
      }
      if (!it.size) { try { it.size = await client0.size(it.remotePath); } catch (_) {} }
      const canSegment = this.features.has('REST') && this.settings.connectionsPerFile > 1 && it.size >= 2 * Math.max(256 * 1024, this.settings.segmentMinMB * 1024 * 1024);

      // ---- segment map: resume from sidecar if it matches, else fresh
      let segs = null;
      if (this.settings.resumeDownloads && it.size > 0) {
        try {
          const part = JSON.parse(await fsp.readFile(partPath, 'utf8'));
          const st = await fsp.stat(it.localPath);
          if (part.size === it.size && part.remotePath === it.remotePath && st.size === it.size && Array.isArray(part.segs)) {
            segs = part.segs.map(sg => ({ start: sg.start, end: sg.end, received: Math.min(sg.received, sg.end - sg.start), done: sg.received >= sg.end - sg.start, worker: null }));
            it.resumedFrom = segs.reduce((a, sg) => a + sg.received, 0);
          }
        } catch (_) {}
      }
      if (!segs) {
        segs = [{ start: 0, end: it.size, received: 0, done: it.size === 0, worker: null }];
        fd = await fsp.open(it.localPath, 'w');
        if (it.size > 0) await fd.truncate(it.size);
      } else {
        fd = await fsp.open(it.localPath, 'r+');
      }
      it.transferred = it.resumedFrom;
      it._segs = segs; it._workers = 0; it._fd = fd; it._partPath = partPath;
      if (it.resumedFrom > 0) this.log('transfer', `Resuming ${it.name} at ${fmt(it.resumedFrom)} of ${fmt(it.size)} (${(it.resumedFrom / it.size * 100).toFixed(1)}%)`);
      else this.log('transfer', `Download ${it.remotePath} (${fmt(it.size)})${canSegment ? '' : ' - single stream'}`);

      // ---- sidecar writer (debounced)
      let partTimer = null, partDirty = false;
      const savePart = async () => {
        partDirty = false;
        if (!this.settings.resumeDownloads || it.size === 0) return;
        try { await fsp.writeFile(partPath + '.tmp', JSON.stringify({ size: it.size, remotePath: it.remotePath, segs: segs.map(sg => ({ start: sg.start, end: sg.end, received: sg.received })) })); await fsp.rename(partPath + '.tmp', partPath); } catch (_) {}
      };
      const touchPart = () => { partDirty = true; if (!partTimer) partTimer = setTimeout(() => { partTimer = null; savePart(); }, 1000); };

      // ---- worker: pulls a segment (its own, or steals), streams it, repeats until nothing is left
      const workers = new Set();
      let fatal = null;
      const takeWork = () => {
        // 1) an unclaimed, unfinished segment
        let sg = segs.find(x => !x.done && x.worker === null);
        if (sg) return sg;
        if (!canSegment) return null;
        // 2) steal: split the segment with the most left, if the half is worth a login
        let victim = null, best = 0;
        for (const x of segs) { if (x.done || x.worker === null) continue; const rem = x.end - x.start - x.received; if (rem > best) { best = rem; victim = x; } }
        if (!victim || best < 2 * minSteal) return null;
        const cut = victim.start + victim.received + Math.floor(best / 2);
        const thief = { start: cut, end: victim.end, received: 0, done: false, worker: null };
        victim.end = cut;                       // victim's writer sees the new end on its next chunk
        if (victim.received >= victim.end - victim.start) victim.done = true;
        segs.push(thief); segs.sort((a, b) => a.start - b.start);
        return thief;
      };

      const runWorker = async (client) => {
        it._workers++; it.connections = it._workers;
        let attempts = 0, busySince = 0, reusable = !!client;
        try {
          while (!it.cancelled && !fatal) {
            const sg = takeWork();
            if (!sg) break;
            sg.worker = client || true;
            try {
              if (!client) { client = await this._acquireClient(); reusable = true; }
              it._clients.add(client);
              busySince = 0;
              const endedAtEof = await this._streamSegment(it, sg, fd, client, touchPart);
              reusable = endedAtEof || this.site.protocol === 'sftp';
              if (!reusable) { this._releaseClient(client, false); client = null; }
              attempts = 0;
            } catch (e) {
              sg.worker = null;
              if (client) { it._clients.delete(client); this._releaseClient(client, false); client = null; }
              if (it.cancelled) break;
              if (sg.done) continue;
              const msg = e.message || String(e);
              if (isServerBusy(e)) {
                this._onServerBusy();
                if (!busySince) busySince = Date.now();
                const waited = Date.now() - busySince;
                if (waited > 10 * 60 * 1000) { fatal = new Error(`server kept refusing new connections for 10 minutes (${msg})`); break; }
                if (!it._busyLogged || Date.now() - it._busyLogged > 15000) { it._busyLogged = Date.now(); this.log('warn', `${it.name}: server connection limit reached - extra streams will wait for free slots`); }
                // give the slot back while waiting if other streams are running this file
                if (it._workers > 1) break;
                await sleep(Math.min(10000, 1500 + Math.random() * 2500 + waited / 20));
                continue;
              }
              attempts++;
              if (attempts > 4) { if (it._workers > 1) break; fatal = new Error(`segment at ${sg.start + sg.received} failed: ${msg}`); break; }
              this.log('warn', `${it.name}: ${msg} - retrying (${attempts}/4) from offset ${sg.start + sg.received}`);
              await sleep(1000 * attempts);
              continue;
            } finally { if (sg.worker) sg.worker = null; if (client) it._clients.delete(client); }
          }
        } finally {
          if (client) { it._clients.delete(client); this._releaseClient(client, reusable && !it.cancelled); }
          it._workers--; it.connections = it._workers;
          this.sem.release(1);
          setImmediate(() => { this._boost(); this._pump(); });
        }
      };
      it._spawn = (client) => { if (it.cancelled || fatal) { this.sem.release(1); if (client) this._releaseClient(client, false); return Promise.resolve(); } const p = runWorker(client).catch(e => { fatal = fatal || e; }).finally(() => workers.delete(p)); workers.add(p); return p; };
      it._spawn(client0); client0 = null;
      // initial fan-out: claim extra slots now (boost adds more later as others finish)
      const queued = this.queue.some(i => i.status === 'queued' && i !== it);
      const perFile = (!queued && this.settings.burst) ? this.sem.max : this.settings.connectionsPerFile;
      if (canSegment && !(this._busyUntil && Date.now() < this._busyUntil)) { let extra = Math.min(perFile, Math.floor(it.size / minSteal)) - 1; while (extra-- > 0 && this._stealable(it) && this.sem.tryAcquire(1)) it._spawn(null); }

      // wait until every worker has exited; re-spawn single worker if segments remain unclaimed (e.g. all workers broke)
      for (let round = 0; round < 50; round++) {
        while (workers.size) await Promise.race([...workers]).catch(() => {});
        if (it.cancelled || fatal) break;
        if (!segs.some(sg => !sg.done)) break;
        await this.sem.acquire(); it._spawn(null);
      }
      if (partTimer) { clearTimeout(partTimer); partTimer = null; }
      if (it.cancelled) throw new Error('cancelled');
      if (fatal) throw fatal;
      if (segs.some(sg => !sg.done)) throw new Error('download incomplete');
      await fd.close(); fd = null;
      try { await fsp.unlink(partPath); } catch (_) {}
      it.transferred = it.size;
      it.status = 'done'; it.finished = Date.now();
      const secs = Math.max(0.001, (it.finished - it.started) / 1000);
      const got = it.size - it.resumedFrom;
      this.log('transfer', `Done ${it.name} - ${fmt(got)}${it.resumedFrom ? ' more' : ''} in ${secs.toFixed(1)}s (${fmt(got / secs)}/s)`);
    } catch (e) {
      if (it._segs && this.settings.resumeDownloads && it.size > 0) {
        try { await fsp.writeFile(partPath, JSON.stringify({ size: it.size, remotePath: it.remotePath, segs: it._segs.map(sg => ({ start: sg.start, end: sg.end, received: sg.received })) })); } catch (_) {}
      }
      if (it.cancelled) { if (it.requeue) { it.requeue = false; it.cancelled = false; it.status = 'queued'; } else it.status = 'cancelled'; }
      else { it.status = 'error'; it.error = e.message; this.log('error', `${it.name}: ${e.message}`); }
    } finally {
      if (client0) this._releaseClient(client0, false);
      if (fd) { try { await fd.close(); } catch (_) {} }
      it._segs = null; it._spawn = null; it._fd = null; it._clients.clear(); it.connections = 0; this._dirty();
    }
  }

  /**
   * Stream one segment through `client` into `fd`, coalescing writes into large blocks.
   * Resolves true if the transfer ran to the server's EOF (control channel clean, client reusable),
   * false if we cut it off at the segment boundary (FTP control channel now out of sync).
   */
  _streamSegment(it, sg, fd, client, touchPart) {
    const bufSize = Math.max(256 * 1024, (this.settings.writeBufferMB || 4) * 1024 * 1024);
    let buf = Buffer.allocUnsafe(bufSize), used = 0, cut = false;
    const flush = async () => {
      if (!used) return;
      const data = buf.subarray(0, used), n = used, at = sg.start + sg.received;
      buf = Buffer.allocUnsafe(bufSize); used = 0;
      sg.received += n; it.transferred += n; it._bytesTick += n; this.bytesTick += n;
      await fd.write(data, 0, n, at); touchPart();
    };
    const wanted = () => sg.end - sg.start - sg.received - used;
    const stop = () => { try { if (client.abort) client.abort(); else client.close(); } catch (_) {} };
    const sink = new Writable({
      highWaterMark: 1 << 20,
      write: (chunk, enc, cb) => {
        (async () => {
          if (it.cancelled) throw new Error('cancelled');
          const remaining = wanted();
          if (remaining <= 0) { if (!cut) { cut = true; await flush(); sg.done = true; stop(); } return; }
          const take = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          let off = 0;
          while (off < take.length) {
            const n = Math.min(bufSize - used, take.length - off);
            take.copy(buf, used, off, off + n); used += n; off += n;
            if (used === bufSize) await flush();
          }
          if (wanted() <= 0 && !cut) { cut = true; await flush(); sg.done = true; if (sg.end < it.size) stop(); }
        })().then(() => cb(), cb);
      },
      final: (cb) => { flush().then(() => cb(), cb); },
    });
    const finish = async () => { await flush(); if (sg.received >= sg.end - sg.start) { sg.done = true; return true; } return false; };
    return client.downloadTo(sink, it.remotePath, sg.start + sg.received)
      .then(async () => { if (await finish()) return !cut || sg.end >= it.size; throw new Error('connection closed early'); },
            async (e) => { if (await finish().catch(() => false)) return false; throw e; });
  }

  /** Called whenever the server refuses a login for being at its connection cap. */
  _onServerBusy() {
    this._busyUntil = Date.now() + 3000; this._lastBusyAt = Date.now();
    // A refusal means the server is full right now. The most data connections we have ever
    // had logged in at once is therefore the server's real cap (minus our browsing connection).
    const observed = Math.max(2, this.peakLive || 0, this.liveData.size);
    const changed = observed !== this.learnedCap;
    this.learnedCap = observed; this._lastProbe = Date.now();
    if (observed < this.sem.max) this.sem.setMax(observed);
    if (changed) this.log('status', `Server limits simultaneous logins - using at most ${observed} connections for now (ByteBouncer keeps probing for more; Settings > Max total data connections sets the ceiling).`);
  }

  // ------------------------------------------------------------- upload
  async _upload(it) {
    it.status = 'running'; it.transferred = 0; it.started = Date.now();
    await this.sem.acquire();
    let client, ok = false;
    try {
      client = await this._acquireClient();
      it._clients.add(client); it.connections = 1;
      const dir = posix.dirname(it.remotePath);
      if (dir && dir !== '.') await client.ensureDir(dir);
      const src = fs.createReadStream(it.localPath, { highWaterMark: 1 << 20 });
      const counter = new Transform({
        highWaterMark: 1 << 20,
        transform: (b, enc, cb) => { it.transferred += b.length; it._bytesTick += b.length; this.bytesTick += b.length; cb(null, b); },
      });
      src.pipe(counter);
      src.on('error', e => counter.destroy(e));
      this.log('transfer', `Upload ${it.localPath} -> ${it.remotePath} (${fmt(it.size)})`);
      await client.uploadFrom(counter, posix.basename(it.remotePath));
      if (it.cancelled) throw new Error('cancelled');
      ok = true;
      it.status = 'done'; it.finished = Date.now();
      const secs = Math.max(0.001, (it.finished - it.started) / 1000);
      this.log('transfer', `Done ${it.name} - ${fmt(it.size)} in ${secs.toFixed(1)}s (${fmt(it.size / secs)}/s)`);
    } catch (e) {
      if (it.cancelled) { if (it.requeue) { it.requeue = false; it.cancelled = false; it.status = 'queued'; } else it.status = 'cancelled'; }
      else { it.status = 'error'; it.error = e.message; this.log('error', `${it.name}: ${e.message}`); }
    } finally {
      if (client) { it._clients.delete(client); this._releaseClient(client, ok); }
      this.sem.release(1); it.connections = 0; this._dirty();
    }
  }

  destroy() { clearInterval(this._tick); this.disconnect(); }
}

function isServerBusy(e) {
  const m = (e && e.message) || ''; const code = e && e.code;
  return code === 421 || /^421\b/.test(m) || /maximum|too many (connections|users)|already logged in|connection limit|max(imum)? number of/i.test(m);
}

function fmt(b) {
  if (!b || b < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; let n = b;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

// ---------------------------------------------------------------- local fs
async function listLocal(dir) {
  const ents = await fsp.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const d of ents) {
    const full = path.join(dir, d.name);
    try {
      const st = await fsp.stat(full);
      out.push({ name: d.name, size: st.isDirectory() ? 0 : st.size, type: st.isDirectory() ? 'dir' : 'file', modified: st.mtimeMs });
    } catch (_) { out.push({ name: d.name, size: 0, type: d.isDirectory() ? 'dir' : 'file', modified: null }); }
  }
  return out;
}

async function listDrives() {
  if (process.platform !== 'win32') return ['/'];
  const drives = [];
  for (let i = 65; i <= 90; i++) {
    const d = `${String.fromCharCode(i)}:\\`;
    try { await fsp.access(d); drives.push(d); } catch (_) {}
  }
  return drives;
}

module.exports = { FtpEngine, DEFAULT_SETTINGS, listLocal, listDrives, fmt };
