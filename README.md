# OPD Tracker

A simple offline tracker for a doctor who sees outpatients at several places. Add places with a default fee, start a session, log each patient (vitals, diagnosis, prescription), and see patient counts and fees per place for the day or month.

- **App:** [`opd-tracker/opd-tracker.html`](opd-tracker/opd-tracker.html). It is a single HTML file with no build step: open it in a browser (mobile Chrome recommended). Data is stored on the device in IndexedDB. Backup and restore use JSON files.
- **Google Sheet sync (optional):** the Apps Script code is embedded in the HTML (`<script type="text/plain" id="gas">`). In the app, open Sync and copy the script, which already contains your private key. Paste it into Extensions → Apps Script of a private Google Sheet, then deploy it as a Web app and paste the `/exec` link back into the app.
- **Code review:** [`opd-tracker/REVIEW.md`](opd-tracker/REVIEW.md).

> **Note:** the HTML on this branch predates the fixes for the four Important review findings (double-save, new-Sheet upload flags, storage persistence, Medicines text format). Those were fixed separately, and the fixed file will replace this one.
