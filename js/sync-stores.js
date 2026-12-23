// Which records go to the Google Sheet. Everything that makes up the practice's data
// is synced; device-only records are not: this phone's settings and sync state
// ("meta", except the shared sign-in keys), its local backup history and safety
// copies, attachment bytes (photos), the AI-service key ("secrets") and the log of
// who opened which clinical record on this phone ("clinicalAudit").
import { DATA_STORES, CLINICAL_STORES } from "./model.js";

const DEVICE_ONLY = new Set(["meta", "backups", "blobs", "snapshots", "secrets", "clinicalAudit"]);

export const SYNC_STORES = DATA_STORES.filter((s) => !DEVICE_ONLY.has(s));
export const SYNC_CLINICAL = SYNC_STORES.filter((s) => CLINICAL_STORES.includes(s));
// Pulled without a doctor signed in. "meta" carries only the "keys" record: accounts
// and their keys are shared, so the same sign-in works on every phone.
export const SYNC_PLAIN = [...SYNC_STORES.filter((s) => !CLINICAL_STORES.includes(s)), "meta"];

export function syncable(store, id) {
  return SYNC_STORES.includes(store) || (store === "meta" && id === "keys");
}
