# OPD Tracker: code review (2026-12-18)

Scope: `opd-tracker.html` (911 lines), including the Google Apps Script sync code embedded in it at lines 123–286 (`<script type="text/plain" id="gas">`). The whole file was read and tested in headless Chromium; the sync script was exercised with Node. Findings are marked **Confirmed** (reproduced) or **Plausible** (traced in code, not reproduced).

**Verdict: usable with fixes.** No critical issues. Two confirmed bugs silently give wrong totals or an incomplete Sheet.

## Strengths
- The sync web app requires a 144-bit random key (line 145). `doGet` returns no data.
- `LockService` serialises writes. Pushes are idempotent: rows are upserted by id and only newer rows are accepted, so resends never duplicate.
- An edit made while a sync is running is kept (line 794).
- Formula injection is guarded: `cell()` (lines 277–281) prefixes `'` to strings starting with `= + - @`.
- User text is escaped via `esc()` before `innerHTML`, except for visit dates (Minor 1).
- Dates use local getters, so IST day and month boundaries are correct.
- Restore merges records (newer wins) instead of wiping.

## Important (should fix)
1. **A double-tap on Save creates a duplicate visit and patient, so the fee counts twice.** `saveVisit`, lines 606–621. There is no re-entry guard, and `form.vid` is set only after two awaited writes. **Confirmed:** a double-click created 2 visits and 2 patients. *Fix:* add a `saving` flag, or disable the button until navigation.
2. **Connecting a new Sheet flags existing records for upload only in memory.** Lines 872–874 (`r._d=1` is never saved). If that first sync fails or only partly completes, a reload drops the flags, and those records never reach the new Sheet. **Confirmed:** 4 records waiting dropped to 0 after a reload. *Fix:* save the flags, or store a "full push needed" marker in meta until one sync completes.
3. **Browser storage is not made persistent.** `navigator.storage.persist()` is never called, so Chrome may evict IndexedDB under storage pressure. On Android, opening the file from different apps can change the origin, so the data looks gone. **Plausible.** *Fix:* call `persist()` at startup, show the origin on the Backup page, and strengthen the backup reminder when sync is off.
4. **Medicines tab: plain-text format covers only the first 1000 rows** (line 272). Past that, "1-1-1" can become a date, and the bad value syncs back into the app. **Plausible.** *Fix:* format whole columns as `@` every time `tab()` runs, or treat Date values as unchanged in `sheetMedicines`.

## Minor
1. Visit `date` is not escaped (`nice()`, line 302). A crafted backup file or Sheet row can run script. **Confirmed.** It needs the backup, Sheet access or the connect code. *Fix:* use `esc(nice(…))` or validate the date format on import.
2. `num()` (line 305): `"1,000"` is read as 1 and `"₹300"` as 0. **Confirmed.**
3. A non-numeric duration gains another " days" on each Sheet edit (lines 208–213, 259–261), and "5-7" becomes "5". **Confirmed.**
4. An edit made during a sync waits up to 5 minutes. There is no re-run flag (lines 776/784).
5. `fetch` has no timeout (line 778), so a hung request blocks sync until reload.
6. `waitLock` throws outside the try block (line 147). The client then shows a misleading error. Use `tryLock` and return `{ok:false,error:'busy'}`.
7. A script pasted without the key substituted accepts the public placeholder `'__KEY__'` (line 129). Reject it.
8. If ScriptProperties are lost, the seq counter resets and other devices miss new rows. Use max(prop, max seq column).
9. IndexedDB `tx.onabort` is unhandled (line 327), so Save can hang on a quota error. In localStorage mode, a quota failure still shows "Saved".
10. A failed IndexedDB open silently falls back to an empty localStorage store (line 318).
11. A visit's date is the save time, not the session date. Reopening a past session lets today's visits attach to it.
12. Every sync reads all rows of every tab, which grows against Apps Script quotas.
13. Import gaps: xlsx files with namespace prefixes give 0 rows. CSV is always decoded as UTF-8. A "Dosage" header isn't recognised.
14. `lastBackup` is set even if the download was cancelled. Backups are unencrypted health records.
15. Editing the name of a picked returning patient renames that patient. Back discards unsaved entry without a warning.

## Recommended order
Fix Important 1 and 2 first. Then fix 3 and the Medicines formatting. Then validate incoming records (`date`, `time`, `fee`, `updatedAt`) in `applyRemote` and `restore`.
