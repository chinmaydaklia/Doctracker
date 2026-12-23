// Google Sheet sync: the real Apps Script (js/sync-gas.js) runs against an in-memory
// imitation of Google Sheets, and several phones (stores) sync through it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, lines, R } from "./helpers.js";
import { Store } from "../js/store.js";
import "../js/clinical-store.js";
import { memoryAdapter } from "../js/db.js";
import { setupFirstDoctor, signIn } from "../js/auth.js";
import { buildBackup, restoreBackup } from "../js/backup.js";
import { SheetSync, scriptWithKey, newSyncKey, connectCode, readConnectCode, syncStatus } from "../js/sync.js";
import { GAS_SCRIPT } from "../js/sync-gas.js";

const IT = 1000;
const D = "2026-03-10";
import { URL, deploy, sheetRows } from "./fake-gas.js";

async function phone(clockStart) {
  let t = clockStart;
  return Store.open(memoryAdapter(), { clock: () => ++t });
}

// ---------------------------------------------------------------------- tests

test("the script refuses calls without the right key, and a script with no key filled in", async () => {
  const key = newSyncKey();
  const g = deploy(scriptWithKey(key));
  assert.deepEqual(await g.post(URL, { op: "info", key: "nope" }), { ok: false, error: "wrong key" });
  assert.equal((await g.post(URL, { op: "info", key })).ok, true);
  const raw = deploy(GAS_SCRIPT);
  const r = await raw.post(URL, { op: "info", key: "__KEY__" });
  assert.equal(r.ok, false);
  assert.match(r.error, /no key/);
  const { store } = await setup();
  await assert.rejects(new SheetSync(store, { post: g.post }).connect(URL, "wrong"), /different key/);
  await assert.rejects(new SheetSync(store, { post: g.post }).connect("https://example.com/x", key), /Web app link/);
});

test("two phones share data through the Sheet in both directions, readable in the Sheet", async () => {
  const key = newSyncKey();
  const g = deploy(scriptWithKey(key));
  const { store: a, clinic } = await setup();
  await a.saveSummarySession({ date: D, locationId: clinic.id, sessionName: "morning", lines: lines(a, clinic.id, D, { new: 4, followup: 3 }), collections: { cash: R(1000) } });
  const syncA = new SheetSync(a, { post: g.post });
  await syncA.connect(URL, key);
  assert.equal(syncStatus(a).waiting, 0);

  // Readable rows: one tab per kind of record, fees in rupees.
  const locs = sheetRows(g, "locations");
  assert.deepEqual(locs.map((r) => r.name).sort(), ["Hospital A — Private ward", "Own clinic"]);
  assert.ok(sheetRows(g, "sessions").length === 1);
  assert.ok(sheetRows(g, "audit").length > 0);

  // A second, empty phone joins and gets everything.
  const b = await phone(Date.UTC(2026, 0, 2));
  const syncB = new SheetSync(b, { post: g.post });
  await syncB.connect(URL, key);
  assert.equal(b.data.locations.length, 2);
  assert.equal(b.data.sessions.length, 1);
  assert.equal(b.data.visits.length, a.data.visits.length);
  assert.deepEqual(b.counts().allocations, a.counts().allocations);

  // B records a visit; A picks it up on its next sync.
  await b.addVisit({ date: D, locationId: clinic.id, sessionName: "evening", category: "new", payment: { amountPaise: R(300), method: "cash" } });
  assert.ok(syncStatus(b).waiting > 0);
  await syncB.syncNow();
  assert.equal(syncStatus(b).waiting, 0);
  await syncA.syncNow();
  assert.equal(a.data.visits.length, b.data.visits.length);
  assert.equal(a.data.payments.length, b.data.payments.length);

  // Nothing is sent back and forth once both are up to date.
  const before = sheetRows(g, "visits").map((r) => r.seq).join();
  await syncA.syncNow();
  await syncB.syncNow();
  assert.equal(sheetRows(g, "visits").map((r) => r.seq).join(), before);

  // Device-only records stay on the phone.
  assert.equal(sheetRows(g, "backups").length, 0);
  assert.deepEqual(sheetRows(g, "meta").map((r) => r.id), []);
});

test("the later change wins when two phones edit the same record", async () => {
  const key = newSyncKey();
  const g = deploy(scriptWithKey(key));
  const { store: a, clinic } = await setup();
  const syncA = new SheetSync(a, { post: g.post });
  await syncA.connect(URL, key);
  const b = await phone(Date.UTC(2026, 0, 2));
  const syncB = new SheetSync(b, { post: g.post });
  await syncB.connect(URL, key);

  await a.saveLocation({ ...a.get("locations", clinic.id), name: "Clinic (A's edit)" });
  await b.saveLocation({ ...b.get("locations", clinic.id), name: "Clinic (B's later edit)" });
  await syncB.syncNow();
  await syncA.syncNow(); // A's older edit is refused by the Sheet, and A takes B's
  await syncB.syncNow();
  assert.equal(a.get("locations", clinic.id).name, "Clinic (B's later edit)");
  assert.equal(b.get("locations", clinic.id).name, "Clinic (B's later edit)");
  assert.equal(sheetRows(g, "locations").find((r) => r.id === clinic.id).name, "Clinic (B's later edit)");
});

test("changes made offline are kept in the queue across a restart and sent later", async () => {
  const key = newSyncKey();
  const g = deploy(scriptWithKey(key));
  const adapter = memoryAdapter();
  const { store: a, clinic } = await setup(adapter);
  let online = true;
  const flaky = (url, body) => (online ? g.post(url, body) : Promise.reject(new Error("offline")));
  await new SheetSync(a, { post: flaky }).connect(URL, key);

  online = false;
  await a.addVisit({ date: D, locationId: clinic.id, sessionName: "morning", category: "new" });
  await assert.rejects(new SheetSync(a, { post: flaky }).syncNow(), /offline/);
  assert.match(syncStatus(a).lastError, /offline/);

  // App closed and reopened: the waiting change is still queued.
  const again = await Store.open(adapter, { clock: () => Date.UTC(2026, 0, 5) });
  assert.ok(syncStatus(again).waiting > 0);
  online = true;
  await new SheetSync(again, { post: flaky }).syncNow();
  assert.equal(syncStatus(again).waiting, 0);
  assert.equal(syncStatus(again).lastError, null);
  assert.equal(sheetRows(g, "visits").length, 1);
});

test("a joining phone that already has records merges them into the Sheet", async () => {
  const key = newSyncKey();
  const g = deploy(scriptWithKey(key));
  const { store: a } = await setup();
  await new SheetSync(a, { post: g.post }).connect(URL, key);
  const { store: b } = await setup(); // its own locations, no accounts on either phone
  await new SheetSync(b, { post: g.post }).connect(URL, key);
  await new SheetSync(a, { post: g.post }).syncNow();
  assert.equal(a.data.locations.length, 4);
  assert.equal(b.data.locations.length, 4);
});

test("clinical records sync readable; another phone stores them once the doctor signs in there", async () => {
  const key = newSyncKey();
  const g = deploy(scriptWithKey(key));
  const { store: a, clinic } = await setup();
  await setupFirstDoctor(a, { name: "Dr Daklia", username: "doctor", password: "correct horse 1", iterations: IT });
  const { patient } = await a.registerPatient({ name: "=HYPERLINK(\"http://x\")", ageYears: 54, sex: "male", mobile: "09876543210" });
  const enc = await a.createEncounter({ patientId: patient.id, date: D, locationId: clinic.id });
  const syncA = new SheetSync(a, { post: g.post });
  await syncA.connect(URL, key);

  // Readable in the Sheet, with formulas kept as text.
  const pRow = sheetRows(g, "patients")[0];
  assert.equal(pRow.name, "'=HYPERLINK(\"http://x\")");
  assert.equal(JSON.parse(pRow.json).name, "=HYPERLINK(\"http://x\")");
  assert.equal(sheetRows(g, "encounters")[0].id, enc.id);
  assert.equal(sheetRows(g, "meta")[0].id, "keys");
  assert.ok(!sheetRows(g, "encounters")[0].json.includes('"enc"'), "no encrypted content in the Sheet");

  // A new phone gets the accounts, so the same password works there.
  const b = await phone(Date.UTC(2026, 0, 9));
  const syncB = new SheetSync(b, { post: g.post });
  await syncB.connect(URL, key);
  assert.ok(b.authEnabled);
  assert.equal(b.data.encounters.length, 0, "clinical records wait for a doctor to sign in");
  await signIn(b, b.data.users[0].id, "correct horse 1");
  await syncB.syncNow();
  assert.equal(b.data.encounters.length, 1);
  assert.equal(b.get("encounters", enc.id).patientId, patient.id);
  // Stored encrypted on phone B, with phone B able to read it after a restart.
  const sealed = b.diskData().encounters[0];
  assert.ok(sealed.enc);

  // B edits a clinical record; A picks it up.
  await b.addVitals(enc.id, [{ type: "pulse", value: 72 }]);
  await syncB.syncNow();
  await syncA.syncNow();
  assert.equal(a.data.vitals.length, 1);
});

test("a phone with its own different accounts must choose to take the Sheet's data; its own is kept as a safety copy", async () => {
  const key = newSyncKey();
  const g = deploy(scriptWithKey(key));
  const { store: a } = await setup();
  await setupFirstDoctor(a, { name: "Dr A", username: "doctor", password: "correct horse 1", iterations: IT });
  await new SheetSync(a, { post: g.post }).connect(URL, key);

  const { store: b } = await setup();
  await setupFirstDoctor(b, { name: "Dr B", username: "other", password: "battery staple 2", iterations: IT });
  const syncB = new SheetSync(b, { post: g.post });
  const r = await syncB.connect(URL, key);
  assert.equal(r.conflict, true);
  assert.equal(b.syncConnected, false, "nothing changes until the doctor chooses");

  await syncB.connect(URL, key, { replaceLocal: true });
  assert.equal(b.syncConnected, true);
  assert.deepEqual(b.data.users.map((u) => u.name), ["Dr A"]);
  assert.equal(b.data.locations.length, 2);
  assert.equal((await b.adapter.getAll("snapshots")).length, 1);
  assert.equal(sheetRows(g, "users").length, 1, "the Sheet keeps only the first setup's accounts");
});

test("after a restore, the restored records replace the Sheet's", async () => {
  const key = newSyncKey();
  const g = deploy(scriptWithKey(key));
  const { store: a, clinic } = await setup();
  const backup = await buildBackup(a);
  const syncA = new SheetSync(a, { post: g.post });
  await syncA.connect(URL, key);
  await a.saveLocation({ ...a.get("locations", clinic.id), name: "Renamed after backup" });
  await syncA.syncNow();
  await restoreBackup(a, backup);
  assert.equal(a.syncConnected, true, "restore keeps the Sheet link");
  await syncA.syncNow();
  assert.equal(sheetRows(g, "locations").find((r) => r.id === clinic.id).name, "Own clinic");
  assert.equal(a.get("locations", clinic.id).name, "Own clinic");
});

test("deletes reach the other phones", async () => {
  const key = newSyncKey();
  const g = deploy(scriptWithKey(key));
  const { store: a } = await setup();
  await setupFirstDoctor(a, { name: "Dr A", username: "doctor", password: "correct horse 1", iterations: IT });
  const t = await a.saveTemplate({ kind: "exam", name: "Chest", data: { text: "Clear" } });
  const syncA = new SheetSync(a, { post: g.post });
  await syncA.connect(URL, key);
  const b = await phone(Date.UTC(2026, 0, 9));
  const syncB = new SheetSync(b, { post: g.post });
  await syncB.connect(URL, key);
  assert.equal(b.data.templates.length, 1);
  await a.deleteTemplate(t.id);
  await syncA.syncNow();
  await syncB.syncNow();
  assert.equal(b.data.templates.length, 0);
  assert.equal(sheetRows(g, "templates")[0].deleted, "1");
});

test("connect code carries the link and key; disconnect stops syncing", async () => {
  const code = connectCode({ url: URL, key: "abc" });
  assert.deepEqual(readConnectCode(code), { url: URL, key: "abc" });
  assert.throws(() => readConnectCode("junk"), /not valid/);
  const key = newSyncKey();
  const g = deploy(scriptWithKey(key));
  const { store: a, clinic } = await setup();
  const s = new SheetSync(a, { post: g.post });
  await s.connect(URL, key);
  await s.disconnect();
  assert.equal(a.syncConnected, false);
  await a.addVisit({ date: D, locationId: clinic.id, sessionName: "morning", category: "new" });
  assert.equal(Object.keys(a._syncQueue).length, 0);
  const n = g.calls();
  await s.syncNow();
  assert.equal(g.calls(), n);
});
