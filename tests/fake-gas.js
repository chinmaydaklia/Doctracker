// An in-memory imitation of Google Sheets, enough to run the real Apps Script
// (js/sync-gas.js) in tests.
import assert from "node:assert/strict";

export const URL = "https://script.google.com/macros/s/AKfyTEST_123/exec";

// Cells in text format ("@") keep what was written as text, as Sheets does.
class FakeSheet {
  constructor(name, faults = {}) {
    this.name = name;
    this.cells = [];
    this.faults = faults;
  }
  getName() {
    return this.name;
  }
  setFrozenRows() {}
  getDataRange() {
    const w = Math.max(1, ...this.cells.map((r) => r.length));
    const v = this.cells.length ? this.cells.map((r) => Array.from({ length: w }, (_, i) => (r[i] === undefined ? "" : r[i]))) : [[""]];
    return { getValues: () => v.map((r) => [...r]) };
  }
  getRange(row, col, nr, nc) {
    const self = this;
    return {
      setNumberFormat() {
        return this;
      },
      setValues(vals) {
        if (self.faults.failWrite === self.name) {
          self.faults.failWrite = null;
          throw new Error("Service Spreadsheets timed out");
        }
        assert.equal(vals.length, nr);
        for (let i = 0; i < nr; i++) {
          assert.equal(vals[i].length, nc);
          const r = (self.cells[row - 1 + i] = self.cells[row - 1 + i] || []);
          for (let j = 0; j < nc; j++) r[col - 1 + j] = typeof vals[i][j] === "number" ? String(vals[i][j]) : vals[i][j];
        }
        return this;
      },
    };
  }
}

export function fakeGoogle() {
  const sheets = [];
  const props = new Map();
  const faults = {};
  const ss = {
    getSheetByName: (n) => sheets.find((s) => s.name === n) || null,
    insertSheet: (n) => {
      const s = new FakeSheet(n, faults);
      sheets.push(s);
      return s;
    },
    getSheets: () => [...sheets],
  };
  const env = {
    SpreadsheetApp: { getActiveSpreadsheet: () => ss },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (props.has(k) ? props.get(k) : null), setProperty: (k, v) => props.set(k, v) }) },
    ContentService: { MimeType: { JSON: "json" }, createTextOutput: (s) => ({ s, setMimeType() { return this; } }) },
  };
  return { ss, sheets, env, props, faults };
}

// Deploy a script into a fake Sheet; returns the post() a phone uses to call it.
export function deploy(script) {
  const g = fakeGoogle();
  const fn = new Function(...Object.keys(g.env), script + "\nreturn { doPost, doGet };");
  const { doPost } = fn(...Object.values(g.env));
  let calls = 0;
  const post = async (url, body) => {
    assert.equal(url, URL);
    calls++;
    return JSON.parse(doPost({ postData: { contents: JSON.stringify(structuredClone(body)) } }).s);
  };
  return { ...g, post, calls: () => calls };
}

export function sheetRows(g, name) {
  const s = g.ss.getSheetByName(name);
  if (!s) return [];
  const [head, ...body] = s.getDataRange().getValues();
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
