// Tests for ollama-app-context.mjs, using a temp sqlite file; nothing outside the temp dir is read or written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ollama-app-context.mjs');

// Runs the script and returns { code, out } with out parsed from stdout.
function run(args) {
  const res = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  return { code: res.status, out: JSON.parse(res.stdout) };
}

// Makes a temp dir holding a db with the given SQL statements applied.
function makeDb(statements) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-ollama-'));
  const db = path.join(dir, 'db.sqlite');
  const d = new DatabaseSync(db);
  for (const s of statements) d.exec(s);
  d.close();
  return { dir, db, pid: path.join(dir, 'ollama.pid') };
}

test('reads context_length from the settings table', () => {
  const t = makeDb(['CREATE TABLE settings (id INTEGER, context_length INTEGER)', 'INSERT INTO settings VALUES (1, 32768)']);
  fs.writeFileSync(t.pid, '1234');
  const r = run(['--db', t.db, '--pid', t.pid, '--skip-listener-check']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, { contextLength: 32768 });
});

test('prefers settings over another table with the column', () => {
  const t = makeDb([
    'CREATE TABLE a_other (context_length INTEGER)', 'INSERT INTO a_other VALUES (111)',
    'CREATE TABLE settings (context_length INTEGER)', 'INSERT INTO settings VALUES (4096)',
  ]);
  fs.writeFileSync(t.pid, '1');
  assert.deepEqual(run(['--db', t.db, '--pid', t.pid, '--skip-listener-check']).out, { contextLength: 4096 });
});

test('no table with the column gives null', () => {
  const t = makeDb(['CREATE TABLE settings (id INTEGER)']);
  assert.deepEqual(run(['--db', t.db, '--skip-listener-check']).out, { contextLength: null });
});

test('missing db gives null with exit 0', () => {
  const r = run(['--db', path.join(os.tmpdir(), 'tp-no-such-dir', 'db.sqlite'), '--skip-listener-check']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, { contextLength: null });
});

test('missing pid file gives null when the listener check is on', () => {
  const t = makeDb(['CREATE TABLE settings (context_length INTEGER)', 'INSERT INTO settings VALUES (8192)']);
  const r = run(['--db', t.db, '--pid', t.pid]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, { contextLength: null });
});
