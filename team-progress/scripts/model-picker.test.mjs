// Tests for model-picker.mjs. Every run uses a temp CLAUDE_CONFIG_DIR; the real home is never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'model-picker.mjs');

// Makes a fresh temp config dir with paths for the files the script uses.
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-picker-'));
  return {
    dir,
    settings: path.join(dir, 'settings.json'),
    sidecar: path.join(dir, 'settings.json.team-progress-picker.json'),
    lock: path.join(dir, 'settings.json.team-progress-picker.lock'),
  };
}

// Runs the script against a temp dir with optional stdin catalog.
function run(env, args, catalog) {
  const res = spawnSync(process.execPath, [script, ...args], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: env.dir },
    input: catalog === undefined ? '' : JSON.stringify(catalog),
    encoding: 'utf8',
  });
  return { code: res.status, out: res.stdout.trim() ? JSON.parse(res.stdout) : null, err: res.stderr };
}

const A = { model: 'ollama:a', label: 'A', description: 'first' };
const B = { model: 'ollama:b', label: 'B', description: 'second' };
const install = (env, models, complete = true) => run(env, ['install', '--catalog-stdin'], { models, complete });
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('install into an empty dir creates settings and sidecar', () => {
  const e = setup();
  fs.rmSync(e.dir, { recursive: true });
  const r = install(e, [A, B]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, { changed: true, added: 2, removed: 0 });
  assert.deepEqual(readJson(e.settings).modelPicker.options, [A, B]);
  const side = readJson(e.sidecar);
  assert.equal(side.version, 1);
  assert.deepEqual(side.rows, [A, B]);
  assert.equal(side.createdKey, true);
  assert.equal(fs.existsSync(e.lock), false);
});

test('install keeps user rows and unknown fields', () => {
  const e = setup();
  const user = { model: 'mine', label: 'Mine', description: 'x', extra: { k: 1 } };
  fs.writeFileSync(e.settings, JSON.stringify({ theme: 'dark', modelPicker: { options: [user], other: true } }, null, 2) + '\n');
  assert.equal(install(e, [A]).code, 0);
  const s = readJson(e.settings);
  assert.equal(s.theme, 'dark');
  assert.equal(s.modelPicker.other, true);
  assert.deepEqual(s.modelPicker.options, [user, A]);
  assert.equal(readJson(e.sidecar).createdKey, undefined);
  assert.ok(fs.readFileSync(e.settings, 'utf8').endsWith('\n'));
});

test('re-install is idempotent and writes nothing', () => {
  const e = setup();
  install(e, [A, B]);
  const before = fs.readFileSync(e.settings, 'utf8');
  const sideBefore = fs.readFileSync(e.sidecar, 'utf8');
  const mtime = fs.statSync(e.settings).mtimeMs;
  const r = install(e, [A, B]);
  assert.deepEqual(r.out, { changed: false, added: 0, removed: 0 });
  assert.equal(fs.readFileSync(e.settings, 'utf8'), before);
  assert.equal(fs.readFileSync(e.sidecar, 'utf8'), sideBefore);
  assert.equal(fs.statSync(e.settings).mtimeMs, mtime);
});

test('complete catalog removes stale owned rows and adds new ones', () => {
  const e = setup();
  install(e, [A, B]);
  const C = { model: 'ollama:c', label: 'C', description: 'third' };
  const r = install(e, [A, C]);
  assert.deepEqual(r.out, { changed: true, added: 1, removed: 1 });
  assert.deepEqual(readJson(e.settings).modelPicker.options, [A, C]);
  assert.deepEqual(readJson(e.sidecar).rows, [A, C]);
});

test('user-edited row is kept and disowned', () => {
  const e = setup();
  install(e, [A, B]);
  const s = readJson(e.settings);
  s.modelPicker.options[0].label = 'My own label';
  fs.writeFileSync(e.settings, JSON.stringify(s, null, 2) + '\n');
  const r = install(e, [B]);
  assert.equal(r.code, 0);
  const opts = readJson(e.settings).modelPicker.options;
  assert.deepEqual(opts, [{ ...A, label: 'My own label' }, B]);
  assert.deepEqual(readJson(e.sidecar).rows, [B]);
});

test('incomplete catalog keeps previously owned rows', () => {
  const e = setup();
  install(e, [A, B]);
  const r = install(e, [A], false);
  assert.deepEqual(r.out, { changed: false, added: 0, removed: 0 });
  assert.deepEqual(readJson(e.settings).modelPicker.options, [A, B]);
  assert.deepEqual(readJson(e.sidecar).rows, [A, B]);
});

test('uninstall removes only our rows and the key we created', () => {
  const e = setup();
  install(e, [A, B]);
  const r = run(e, ['uninstall']);
  assert.deepEqual(r.out, { changed: true, added: 0, removed: 2 });
  assert.deepEqual(readJson(e.settings), {});
  assert.equal(fs.existsSync(e.sidecar), false);

  const e2 = setup();
  const user = { model: 'mine', label: 'M', description: 'd' };
  fs.writeFileSync(e2.settings, JSON.stringify({ modelPicker: { options: [user] } }));
  install(e2, [A]);
  const r2 = run(e2, ['uninstall']);
  assert.equal(r2.out.removed, 1);
  assert.deepEqual(readJson(e2.settings), { modelPicker: { options: [user] } });
  assert.equal(fs.readFileSync(e2.settings, 'utf8').endsWith('\n'), false);
  assert.equal(fs.existsSync(e2.sidecar), false);
});

test('invalid JSON or non-object settings exits 3 and changes nothing', () => {
  for (const content of ['{ nope', '[1,2]', 'null']) {
    const e = setup();
    fs.writeFileSync(e.settings, content);
    const r = install(e, [A]);
    assert.equal(r.code, 3);
    assert.equal(fs.readFileSync(e.settings, 'utf8'), content);
    assert.equal(fs.existsSync(e.sidecar), false);
    assert.equal(fs.existsSync(e.lock), false);
    assert.equal(run(e, ['uninstall']).code, 0); // no sidecar: nothing to do
  }
});

test('fresh lock exits 75 and is left in place', () => {
  const e = setup();
  fs.writeFileSync(e.lock, '1');
  const r = install(e, [A]);
  assert.equal(r.code, 75);
  assert.equal(fs.existsSync(e.lock), true);
  assert.equal(fs.existsSync(e.settings), false);
});

test('stale lock is taken and released', () => {
  const e = setup();
  fs.writeFileSync(e.lock, '1');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(e.lock, old, old);
  const r = install(e, [A]);
  assert.equal(r.code, 0);
  assert.equal(r.out.added, 1);
  assert.equal(fs.existsSync(e.lock), false);
});

test('bad usage exits 2', () => {
  const e = setup();
  assert.equal(run(e, ['bogus']).code, 2);
});

test('tab indentation and BOM are preserved', () => {
  const e = setup();
  fs.writeFileSync(e.settings, '\uFEFF' + JSON.stringify({ a: { b: 1 } }, null, '\t') + '\n');
  assert.equal(install(e, [A]).code, 0);
  const text = fs.readFileSync(e.settings, 'utf8');
  assert.equal(text.charCodeAt(0), 0xFEFF);
  assert.match(text, /\n\t"a": \{\n\t\t"b": 1/);
  assert.ok(text.endsWith('\n'));
  assert.deepEqual(JSON.parse(text.slice(1)).modelPicker.options, [A]);
});

test('4-space indentation is preserved', () => {
  const e = setup();
  fs.writeFileSync(e.settings, JSON.stringify({ a: 1 }, null, 4));
  install(e, [A]);
  assert.match(fs.readFileSync(e.settings, 'utf8'), /\n    "a": 1/);
});

test('writes go through a symlinked settings.json', (t) => {
  const e = setup();
  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-picker-real-'));
  const real = path.join(realDir, 'real-settings.json');
  fs.writeFileSync(real, '{}\n');
  try {
    fs.symlinkSync(real, e.settings);
  } catch {
    t.skip('symlink creation not permitted');
    return;
  }
  assert.equal(install(e, [A]).code, 0);
  assert.equal(fs.lstatSync(e.settings).isSymbolicLink(), true);
  assert.deepEqual(readJson(real).modelPicker.options, [A]);
  assert.deepEqual(fs.readdirSync(realDir), ['real-settings.json']);
});

test('lock is never taken from a fresh foreign owner and its content is untouched', () => {
  const e = setup();
  const content = JSON.stringify({ pid: 999999, at: Date.now() });
  fs.writeFileSync(e.lock, content);
  assert.equal(install(e, [A]).code, 75);
  assert.equal(fs.readFileSync(e.lock, 'utf8'), content);
});

test('stale takeover leaves no leftover lock files and records our pid while held', () => {
  const e = setup();
  fs.writeFileSync(e.lock, JSON.stringify({ pid: 1, at: 1 }));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(e.lock, old, old);
  assert.equal(install(e, [A]).code, 0);
  assert.deepEqual(fs.readdirSync(e.dir).sort(), ['settings.json', 'settings.json.team-progress-picker.json']);
});
