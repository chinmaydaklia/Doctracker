// Google Sheet sync. A private Google Sheet, with the Apps Script in sync-gas.js, holds
// all the practice's data in readable form. Every phone sends its changes to the Sheet
// and picks up the other phones' changes from it, automatically.
//
// - Each synced record carries `_syncAt`, the time of its last change. When two phones
//   change the same record, the later change wins.
// - Changes waiting to be sent are queued in the same transaction as the change
//   (store._syncQueue, saved as meta "syncQueue"), so closing the app loses nothing.
// - The Sheet numbers every write (seq). Each phone remembers the last number it has
//   seen, separately for plain and clinical records: clinical records can only be
//   stored on this phone while a doctor is signed in (they are encrypted on the phone).
// - Photos and other attachments are not synced.

import { CLINICAL_STORES, DATA_STORES } from "./model.js";
import { SYNC_STORES, SYNC_PLAIN, SYNC_CLINICAL, syncable } from "./sync-stores.js";
import { GAS_SCRIPT } from "./sync-gas.js";
import { keepSafetyCopy } from "./backup.js";

export const URL_RE = /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/;
const PUSH_BATCH = 200;
const PULL_LIMIT = 500;
const TIMEOUT_MS = 60000;

export function newSyncKey() {
  const b = new Uint8Array(18);
  globalThis.crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function scriptWithKey(key) {
  return GAS_SCRIPT.replace("'__KEY__'", "'" + key + "'");
}

// POST without custom headers (a "simple" request, so the browser sends no preflight,
// which Apps Script cannot answer). Apps Script replies through a redirect.
export async function fetchPost(url, body) {
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), TIMEOUT_MS) : null;
  try {
    const res = await fetch(url, { method: "POST", body: JSON.stringify(body), redirect: "follow", signal: ctl ? ctl.signal : undefined });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("The Sheet did not answer like the Doctracker sync script. Check the Web app link and that it is deployed for “Anyone”.");
    }
  } catch (e) {
    if (e.name === "AbortError") throw new Error("The Sheet did not answer in time.");
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const strip = (r) => {
  const o = { ...r };
  delete o._syncAt;
  delete o._unreadable;
  return o;
};

export class SheetSync {
  constructor(store, { post = fetchPost } = {}) {
    this.store = store;
    this.post = post;
    this.running = null;
    this.again = false;
  }

  get config() {
    return this.store.get("meta", "sync");
  }

  async call(body) {
    const c = this.config;
    const res = await this.post(c.url, { ...body, key: c.key });
    if (!res || !res.ok) throw new Error(res && res.error === "wrong key" ? "The Sheet's script has a different key. Copy the script from this app again, or use the connect code from the first phone." : "Sheet: " + ((res && res.error) || "no answer"));
    return res;
  }

  async _saveMeta(records, ops = []) {
    records = records.filter((r) => r && r.id);
    await this.store.commit([...ops, ...records.map((put) => ({ store: "meta", put }))], [], { dataChange: false, remote: true });
  }

  // Check the link and key, and whether this phone and the Sheet belong to different
  // setups (each has its own accounts). Returns { conflict, info }.
  async check(url, key) {
    if (!URL_RE.test(url)) throw new Error("Paste the Web app link: it starts with https://script.google.com/macros/s/ and ends with /exec.");
    const info = await this.post(url, { op: "info", key });
    if (!info || !info.ok) throw new Error(info && info.error === "wrong key" ? "The script in this Sheet has a different key. Copy the script from this app again, or use the connect code." : "Sheet: " + ((info && info.error) || "no answer"));
    const mine = this.store.get("meta", "keys");
    const id = (k) => k && k.recovery && k.recovery.salt;
    const conflict = !!(mine && info.keys && id(mine) !== id(info.keys));
    return { conflict, info };
  }

  // Start syncing. `replaceLocal`: this phone's own records are first kept as a safety
  // copy and then replaced by the Sheet's (used when the two belong to different setups).
  async connect(url, key, { replaceLocal = false } = {}) {
    const { conflict, info } = await this.check(url, key);
    if (conflict && !replaceLocal) return { conflict, info };
    const st = this.store;
    if (replaceLocal) {
      await keepSafetyCopy(st, "Before joining a Google Sheet");
      const keep = { backups: st.data.backups, meta: st.data.meta.filter((m) => !["keys", "syncQueue", "sync"].includes(m.id)) };
      await st.replaceAll(keep, { action: "replace", entity: "database", entityId: "all", reason: "Joined a Google Sheet: this phone's records replaced by the Sheet's" });
      await st.endSession();
      await st.reload();
    }
    st._syncQueue = {};
    await this._saveMeta([
      { id: "sync", url, key, cursor: { plain: 0, clinical: 0 }, connectedAt: st.clock(), lastSyncAt: null, lastError: null },
      { id: "syncQueue", items: {}, full: replaceLocal ? null : "merge" },
    ]);
    await this.syncNow();
    return { conflict: false, info };
  }

  async disconnect() {
    this.store._syncQueue = {};
    await this.store.commit([{ store: "meta", del: "sync" }, { store: "meta", del: "syncQueue" }], [], { dataChange: false, remote: true });
  }

  // One sync: send waiting changes, then fetch what is new. Calls while a sync is
  // running are not lost: the running sync goes round once more.
  syncNow() {
    if (!this.store.syncConnected) return Promise.resolve({ applied: 0 });
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      let applied = 0;
      let skipped = 0;
      try {
        do {
          this.again = false;
          skipped = await this.pushAll();
          if (!this.config) return { applied }; // stopped while syncing
          applied += await this.pullGroup("plain", SYNC_PLAIN);
          if (this.store.dek) applied += await this.pullGroup("clinical", SYNC_CLINICAL);
        } while (this.again && this.config);
        if (!this.config) return { applied };
        // Records too large for a Sheet cell stay queued; everything else is in step.
        const warning = skipped ? `${skipped} record(s) are too large for a Sheet cell and were not sent.` : null;
        await this._saveMeta([{ ...this.config, lastSyncAt: this.store.clock(), lastError: warning, lastErrorAt: warning ? this.store.clock() : null }]);
        return { applied, skipped };
      } catch (e) {
        if (this.config) await this._saveMeta([{ ...this.config, lastError: e.message, lastErrorAt: this.store.clock() }]).catch(() => {});
        throw e;
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  // A full push queues every synced record: "merge" keeps each record's own change
  // time (joining a Sheet), "restamp" marks them all as changed now (after a restore,
  // so the restored records replace the Sheet's).
  async _expandFull() {
    const st = this.store;
    const q = st.get("meta", "syncQueue");
    if (!q || !q.full) return;
    const now = st.clock();
    for (const s of [...SYNC_STORES, "meta"]) {
      for (const r of st.data[s]) {
        if (!syncable(s, r.id)) continue;
        const k = s + "/" + r.id;
        // Records saved before change times were kept fall back to their own dates.
        if (!st._syncQueue[k]) st._syncQueue[k] = { at: q.full === "restamp" ? now : r._syncAt || r.updatedAt || r.createdAt || r.at || 0 };
      }
    }
    await this._saveMeta([st.syncQueueRecord({ full: null })]);
  }

  async pushAll() {
    const st = this.store;
    await this._expandFull();
    const tried = new Set();
    let skippedTotal = 0;
    for (;;) {
      const batch = [];
      for (const [k, item] of Object.entries(st._syncQueue)) {
        if (tried.has(k)) continue;
        const i = k.indexOf("/");
        const store = k.slice(0, i);
        const id = k.slice(i + 1);
        if (item.del) {
          batch.push({ k, item, change: { store, id, at: item.at, del: 1 } });
        } else {
          const rec = st.get(store, id);
          if (!rec) {
            delete st._syncQueue[k]; // gone without a delete (e.g. erased): nothing to send
            continue;
          }
          if (CLINICAL_STORES.includes(store) && (!st.dek || rec._unreadable)) continue; // wait for a doctor to sign in
          batch.push({ k, item, change: { store, id, at: item.at, data: strip(rec) } });
        }
        if (batch.length >= PUSH_BATCH) break;
      }
      if (!batch.length) break;
      if (!this.config) break;
      const res = await this.call({ op: "push", changes: batch.map((b) => b.change) });
      const skipped = new Set(res.skipped || []);
      skippedTotal += skipped.size;
      for (const b of batch) {
        tried.add(b.k);
        if (skipped.has(b.k)) continue;
        // Clear only if the record was not changed again while it was being sent.
        if (st._syncQueue[b.k] && st._syncQueue[b.k].at === b.item.at) delete st._syncQueue[b.k];
      }
      await this._saveMeta([st.syncQueueRecord()]);
    }
    return skippedTotal;
  }

  async pullGroup(group, stores) {
    const st = this.store;
    let applied = 0;
    for (;;) {
      if (!this.config) return applied;
      const since = (this.config.cursor || {})[group] || 0;
      const res = await this.call({ op: "pull", stores, since, limit: PULL_LIMIT });
      // Locked while the answer was on its way: clinical records cannot be stored now.
      // Leave the cursor where it was so they are fetched after the next sign-in.
      if ((group === "clinical" && !st.dek) || !this.config) return applied;
      const ops = [];
      for (const row of res.rows || []) {
        if (!syncable(row.store, row.id) || !DATA_STORES.concat("meta").includes(row.store)) continue;
        if (CLINICAL_STORES.includes(row.store) && !st.dek) continue;
        const k = row.store + "/" + row.id;
        const local = st.get(row.store, row.id);
        const waiting = st._syncQueue[k];
        const localAt = Math.max((local && local._syncAt) || 0, (waiting && waiting.at) || 0);
        if (row.at <= localAt && (local || waiting)) continue; // this phone has the same or a newer version
        delete st._syncQueue[k];
        if (row.del) {
          if (local) ops.push({ store: row.store, del: row.id });
        } else if (row.data && typeof row.data === "object") {
          ops.push({ store: row.store, put: { ...row.data, id: row.id, _syncAt: row.at } });
        }
      }
      const cfg = { ...this.config, cursor: { ...(this.config.cursor || {}), [group]: res.last ?? since } };
      await this._saveMeta([cfg, st.syncQueueRecord()], ops);
      applied += ops.length;
      if (!res.more) break;
    }
    return applied;
  }
}

// What to show about sync on this phone.
export function syncStatus(store) {
  const c = store.get("meta", "sync");
  if (!c || !c.url) return { connected: false };
  const q = store.get("meta", "syncQueue");
  const waiting = Object.keys(store._syncQueue).length;
  return { connected: true, waiting, full: !!(q && q.full), lastSyncAt: c.lastSyncAt, lastError: c.lastError, lastErrorAt: c.lastErrorAt };
}

// Connect code: lets another phone join the same Sheet without retyping the link and key.
export function connectCode(cfg) {
  return "DT1:" + btoa(JSON.stringify({ u: cfg.url, k: cfg.key }));
}
export function readConnectCode(text) {
  const raw = String(text || "").trim();
  if (!raw.startsWith("DT1:")) throw new Error("That connect code is not valid.");
  let o;
  try {
    o = JSON.parse(atob(raw.slice(4)));
  } catch {
    throw new Error("That connect code is not valid.");
  }
  if (!o || !URL_RE.test(o.u) || !o.k) throw new Error("That connect code is not valid.");
  return { url: o.u, key: o.k };
}
