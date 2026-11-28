// Adds or removes our Ollama rows in Claude Code's /model picker (modelPicker.options in settings.json).
// Usage: node model-picker.mjs install --catalog-stdin | uninstall
// Exit: 0 ok, 2 usage/bad stdin, 3 settings.json unreadable or not a JSON object, 75 lock busy (retry).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOCK_STALE_MS = 30_000;

const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const settingsPath = path.join(configDir, 'settings.json');
const sidecarPath = settingsPath + '.team-progress-picker.json';
const lockPath = settingsPath + '.team-progress-picker.lock';

let lockToken = null; // { pid, at } written into the lock file when we hold it

// Releases our lock (only if we hold it), prints an optional message and ends the process.
function fail(code, message) {
  if (message) process.stderr.write(message + '\n');
  releaseLock();
  process.exit(code);
}

// Removes the lock file only if its content still carries our pid and timestamp (never a successor's lock).
function releaseLock() {
  if (!lockToken) return;
  const token = lockToken;
  lockToken = null;
  try {
    const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (cur && cur.pid === token.pid && cur.at === token.at) fs.unlinkSync(lockPath);
  } catch {}
}

// True when two rows match on the three fields we manage.
function sameRow(a, b) {
  return a.model === b.model && a.label === b.label && a.description === b.description;
}

// True for a plain object (not null, not an array).
function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Keeps only the fields we own from a catalog entry; null when it has no usable model id.
function toRow(entry) {
  if (!isObject(entry) || typeof entry.model !== 'string' || !entry.model) return null;
  return {
    model: entry.model,
    label: typeof entry.label === 'string' ? entry.label : entry.model,
    description: typeof entry.description === 'string' ? entry.description : '',
  };
}

// Sleeps synchronously for ms milliseconds (used between rename retries).
function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Writes data to a fsynced temp file next to the real target (symlinks followed), then renames over it.
// Rename is retried on Windows sharing errors; persistent failure exits 75 so the caller retries.
function atomicWrite(file, data) {
  let target = file;
  try { target = fs.realpathSync(file); } catch {}
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, target);
        return;
      } catch (err) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
        if (attempt >= 5) { try { fs.unlinkSync(tmp); } catch {} fail(75, 'model-picker: file busy, retry'); }
        sleepMs(50);
      }
    }
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

// Takes the lock with the wx flag, writing {pid, at}. A lock older than 30 s is stale: it is renamed to a
// unique name (so only one racer can claim it) and deleted, then wx is tried again. Exits 75 when busy.
function acquireLock() {
  fs.mkdirSync(configDir, { recursive: true });
  const token = { pid: process.pid, at: Date.now() };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(lockPath, JSON.stringify(token), { flag: 'wx' });
      lockToken = token;
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let age;
      try { age = Date.now() - fs.statSync(lockPath).mtimeMs; } catch { continue; }
      if (age < LOCK_STALE_MS) fail(75, 'model-picker: another run holds the lock, retry');
      const grave = `${lockPath}.${process.pid}.${Date.now()}`;
      try { fs.renameSync(lockPath, grave); } catch { continue; } // another racer claimed it
      let moved = 0;
      try { moved = Date.now() - fs.statSync(grave).mtimeMs; } catch {}
      if (moved < LOCK_STALE_MS) { // we grabbed a fresh lock by mistake: put it back
        try { if (!fs.existsSync(lockPath)) fs.renameSync(grave, lockPath); } catch {}
        fail(75, 'model-picker: another run holds the lock, retry');
      }
      try { fs.unlinkSync(grave); } catch {}
    }
  }
  fail(75, 'model-picker: could not take the lock');
}

// Reads settings.json (following symlinks) into { obj, fmt, exists }, where fmt records the newline, indent and
// BOM to reuse on write. Exits 3 if invalid or not a plain object.
function readSettings() {
  const fresh = { newline: true, indent: 2, bom: false };
  let text;
  try {
    text = fs.readFileSync(settingsPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { obj: {}, fmt: fresh, exists: false };
    fail(3, `model-picker: cannot read settings.json (${err.code})`);
  }
  const bom = text.charCodeAt(0) === 0xFEFF;
  if (bom) text = text.slice(1);
  let obj;
  try { obj = JSON.parse(text); } catch { fail(3, 'model-picker: settings.json is not valid JSON'); }
  if (!isObject(obj)) fail(3, 'model-picker: settings.json is not a JSON object');
  const m = /^([ \t]+)\S/m.exec(text);
  const indent = !m ? 2 : m[1][0] === '\t' ? '\t' : m[1].length;
  return { obj, fmt: { newline: text.endsWith('\n'), indent, bom }, exists: true };
}

// Reads our sidecar; a missing or damaged one means we own nothing (so we touch no rows).
function readSidecar() {
  try {
    const data = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    if (isObject(data) && data.version === 1 && Array.isArray(data.rows)) {
      return { rows: data.rows.map(toRow).filter(Boolean), createdKey: data.createdKey === true, exists: true };
    }
  } catch {}
  return { rows: [], createdKey: false, exists: false };
}

// Reads all of stdin and parses the catalog JSON; exits 2 on bad input.
function readCatalog() {
  let text;
  try { text = fs.readFileSync(0, 'utf8'); } catch { fail(2, 'model-picker: cannot read stdin'); }
  let data;
  try { data = JSON.parse(text); } catch { fail(2, 'model-picker: stdin is not valid JSON'); }
  if (!isObject(data) || !Array.isArray(data.models)) fail(2, 'model-picker: stdin needs {models: [...]}');
  return { rows: data.models.map(toRow).filter(Boolean), complete: data.complete === true };
}

// Returns the options array (or null) from settings; exits 3 if modelPicker has an unexpected shape.
function getOptions(settings) {
  const mp = settings.modelPicker;
  if (mp === undefined) return null;
  if (!isObject(mp)) fail(3, 'model-picker: modelPicker is not an object');
  if (mp.options === undefined) return null;
  if (!Array.isArray(mp.options)) fail(3, 'model-picker: modelPicker.options is not an array');
  return mp.options;
}

// Serializes settings with the original indent, BOM and trailing newline (fmt from readSettings).
function serialize(obj, fmt) {
  return (fmt.bom ? '﻿' : '') + JSON.stringify(obj, null, fmt.indent) + (fmt.newline ? '\n' : '');
}

// Builds the sidecar JSON text for a set of owned rows.
function sidecarText(rows, createdKey) {
  const data = { version: 1, rows };
  if (createdKey) data.createdKey = true;
  return JSON.stringify(data, null, 2) + '\n';
}

// Install: drop our old untouched rows the new catalog replaces, add new rows whose model is not present.
function install() {
  const catalog = readCatalog();
  acquireLock();
  const { obj: settings, fmt } = readSettings();
  const before = serialize(settings, fmt);
  const sidecar = readSidecar();
  const existing = getOptions(settings);
  const next = existing ? existing.slice() : [];
  const newModels = new Set(catalog.rows.map((r) => r.model));
  const hasModel = (m) => next.some((o) => isObject(o) && o.model === m);
  let removed = 0;
  let added = 0;
  const owned = [];

  for (const old of sidecar.rows) {
    const idx = next.findIndex((o) => isObject(o) && o.model === old.model);
    if (idx === -1) continue; // gone from settings: no longer ours
    if (!sameRow(next[idx], old)) continue; // user edited it: theirs now
    const fresh = catalog.rows.find((r) => r.model === old.model);
    if (fresh && sameRow(fresh, old)) { owned.push(old); continue; } // unchanged: leave in place
    if (!catalog.complete && !newModels.has(old.model)) { owned.push(old); continue; } // partial catalog: keep
    next.splice(idx, 1);
    removed++;
  }
  for (const row of catalog.rows) {
    if (hasModel(row.model)) continue;
    next.push({ ...row });
    owned.push(row);
    added++;
  }

  const createdKey = sidecar.createdKey || (added > 0 && !existing);
  if (existing || added > 0) {
    if (!isObject(settings.modelPicker)) settings.modelPicker = {};
    settings.modelPicker.options = next;
  }
  const after = serialize(settings, fmt);
  const settingsChanged = after !== before;
  const sidecarChanged = owned.length === 0 && !sidecar.exists
    ? false
    : sidecarText(owned, createdKey && owned.length > 0) !== sidecarText(sidecar.rows, sidecar.createdKey);

  if (settingsChanged) {
    // Record old plus new rows first so a crash between the two writes never leaves unrecorded rows.
    if (added > 0) {
      const union = [...sidecar.rows, ...owned.filter((r) => !sidecar.rows.some((s) => sameRow(s, r)))];
      atomicWrite(sidecarPath, sidecarText(union, createdKey));
    }
    atomicWrite(settingsPath, after);
  }
  if (sidecarChanged) atomicWrite(sidecarPath, sidecarText(owned, createdKey && owned.length > 0));
  return { changed: settingsChanged || sidecarChanged, added, removed };
}

// Uninstall: remove only rows identical to our sidecar rows, drop the key we created, delete the sidecar.
function uninstall() {
  if (!fs.existsSync(configDir)) return { changed: false, added: 0, removed: 0 };
  acquireLock();
  const sidecar = readSidecar();
  if (!sidecar.exists) {
    if (!fs.existsSync(sidecarPath)) return { changed: false, added: 0, removed: 0 };
    fs.unlinkSync(sidecarPath); // damaged sidecar: nothing is provably ours
    return { changed: true, added: 0, removed: 0 };
  }
  const { obj: settings, fmt, exists } = readSettings();
  let removed = 0;
  if (exists) {
    const before = serialize(settings, fmt);
    const options = getOptions(settings);
    if (options) {
      const kept = options.filter((o) => {
        const ours = isObject(o) && sidecar.rows.some((r) => sameRow(o, r));
        if (ours) removed++;
        return !ours;
      });
      settings.modelPicker.options = kept;
      if (kept.length === 0 && sidecar.createdKey) {
        delete settings.modelPicker.options;
        if (Object.keys(settings.modelPicker).length === 0) delete settings.modelPicker;
      }
    }
    const after = serialize(settings, fmt);
    if (after !== before) atomicWrite(settingsPath, after);
  }
  fs.unlinkSync(sidecarPath);
  return { changed: true, added: 0, removed };
}

const [command, ...flags] = process.argv.slice(2);
let result;
try {
  if (command === 'install' && flags.includes('--catalog-stdin')) result = install();
  else if (command === 'uninstall') result = uninstall();
  else fail(2, 'usage: model-picker.mjs install --catalog-stdin | uninstall');
} catch (err) {
  fail(1, `model-picker: ${err.message}`);
}
releaseLock();
process.stdout.write(JSON.stringify(result) + '\n');
