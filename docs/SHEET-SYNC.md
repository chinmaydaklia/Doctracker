# Google Sheet sync

A private Google Sheet, owned by the doctor, holds all of the practice's data. Every phone with the app sends its changes to the Sheet and picks up the other phones' changes from it, automatically.

## Setting it up

1. **First phone:** More → Backup & restore → Google Sheet.
   1. Create a new Google Sheet (sheets.new). Keep it private.
   2. In the Sheet open Extensions → Apps Script, delete what is there, and paste the script from **Show the script**. The script already contains a random key for this practice.
   3. Choose Deploy → New deployment → Web app, with Execute as **Me** and Who has access **Anyone**. Deploy, and allow access when Google asks.
   4. Paste the Web app link (it ends in `/exec`) and press **Connect**. The phone's existing records are sent to the Sheet.
2. **Each other phone:** on the first phone press **Connect code** and copy the code. On the other phone, open Backup & restore (on a new phone: More → Backup & restore, or `#backup`), paste the code and press **Join**.

"Anyone" access is needed so the app can reach the script without a Google sign-in. Every request must carry the key, and the script refuses anything without it. A plain visit to the link returns no data.

## What is in the Sheet

- There is one tab per kind of record (`locations`, `sessions`, `visits`, `payments`, `patients`, `encounters`, `prescriptions`, …), with one row per record.
- `id`, `at` (time of the last change), `seq` (write order), `deleted`, and `json`. The `json` column is the full record: this is what phones read back.
- The other columns are a readable copy of the record's fields. Amounts are shown in rupees (`fee (Rs)`). Text that would act as a formula is stored with a leading `'`.
- **Edits made directly in the Sheet are not read back.** Make changes in the app. An **About** tab in the Sheet says so. The script finds columns by their header names, so moving or adding columns is safe. A record field that has the same name as one of the script's own columns is shown as `record <name>`.
- Patient details and clinical notes are in plain, readable form, as requested. Anyone who can open the Sheet can read them, so keep it private and do not share it or the connect code.

### Not synced (stays on each phone)

- This phone's preferences and sync settings
- Local backup history and safety copies
- Photos and other attachment files: their records sync, but not the files themselves
- The AI-reading key
- The log of who opened which clinical record on this phone

## When it syncs

- A few seconds after each change is saved.
- Every minute while the app is open, to pick up other phones' changes.
- When the network comes back, when the app comes to the front, and right after a doctor signs in.
- **Sync now** on the Backup & restore screen.

The status chip in the header shows **☁ Synced**, **☁ n waiting** (offline: changes are kept and sent later), or **⚠ Sheet not synced**.

## How it works

- **Queue.** Each synced record carries `_syncAt`, the time of its last change. It is stamped even while sync is off, so edits made before connecting (or after **Stop syncing**) still count as newer when the phone connects. Records saved before this feature existed fall back to their own `updatedAt` / `createdAt`. A change is queued (meta `syncQueue`) in the same database transaction as the change itself, so closing the app or losing the network never loses a change waiting to be sent.
- **Push.** Queued records are sent in batches of up to 200. The script, holding a lock, writes a row only if it is newer than the row it has (the later change wins). It numbers every write with an increasing `seq`.
- **Pull.** Each phone remembers the last `seq` it has seen and asks only for newer rows. It applies a row unless it has the same or a newer version itself.
- **Clinical records** are still encrypted on each phone, so a phone stores them only while a doctor is signed in. Plain and clinical records have separate `seq` cursors. A phone without a doctor signed in (a receptionist, or a locked phone) still syncs everything else, and catches up on clinical records at the next doctor sign-in.
- **Accounts.** Accounts and the clinical key record (meta `keys`) are synced. The same usernames, passwords and recovery code then work on every phone, and every phone can read the clinical records it receives.
- **Joining with different accounts.** If a phone already has its own accounts, different from the Sheet's, it cannot merge with the Sheet. **Connect** asks whether to replace this phone's records with the Sheet's. A safety copy of the phone's data is kept first (Backup & restore → Safety copies). A phone with records but no accounts simply merges its records into the Sheet.
- **Restore.** Restoring a backup file keeps the Sheet link. The restored records, clinical ones included once a doctor signs in, are sent as the newest version, replacing the Sheet's copies of those records. The phone then fetches everything again, so records added after the backup (and still in the Sheet) come back. Rows in the Sheet are never deleted by a restore.
- **Backup files** never contain the Sheet link or key.
- **Locking mid-sync.** If the phone locks while clinical records are being fetched, they are fetched again after the next doctor sign-in.
- **Failures.** The script saves its sequence number before writing, so a write that fails partway never makes phones skip rows. A tab whose header row is missing gets it back. A record too large for a cell is reported as a warning; it does not stop the rest of the sync.
- **Stop syncing** disconnects the phone. Nothing is deleted from the phone or the Sheet.

## Limits

- Apps Script has daily quotas for a free Google account. Each sync reads the record tabs, which is comfortable for one practice with a few phones. A Google Sheet holds at most 10 million cells, and the audit tab grows with every change. For years of heavy use, start a new Sheet (connect a new one and the phone sends everything to it).
- The Sheet key (inside the script, and the connect code) opens every record in the Sheet. It is stored on every connected phone, including receptionist phones. Keep the connect code private.
- A single record larger than about 49,000 characters cannot be stored in a Sheet cell. It is reported as an error and kept in the queue.

Tests: `tests/sync.test.js` runs the real Apps Script against an in-memory Sheet with several phones. `tests/e2e/sync.test.js` covers the setup and join flow in a browser.
