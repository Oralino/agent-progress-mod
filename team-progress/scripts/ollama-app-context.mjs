// Prints {"contextLength": number|null}: the Ollama desktop app's default context length, read-only.
// Usage: node ollama-app-context.mjs [--db <path>] [--pid <path>] [--skip-listener-check]
// Any failure prints {"contextLength":null} and exits 0. Never writes anything.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const PORT = 11434;

// Returns the value following a flag in argv, or undefined.
function argValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

// Default location of the app's sqlite database for this platform.
function defaultDbPath() {
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Ollama', 'db.sqlite');
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Ollama', 'db.sqlite');
  return path.join(os.homedir(), '.ollama', 'db.sqlite');
}

// Pids listening on 127.0.0.1:11434 (Windows via netstat, elsewhere via lsof).
function listenerPids() {
  if (process.platform === 'win32') {
    const out = execFileSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', timeout: 5000 });
    const pids = [];
    for (const line of out.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 5 && /^LISTENING$/i.test(parts[3]) && /^(127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|\[::\]):(\d+)$/.test(parts[1])
        && Number(parts[1].slice(parts[1].lastIndexOf(':') + 1)) === PORT) {
        pids.push(Number(parts[4]));
      }
    }
    return pids;
  }
  const out = execFileSync('lsof', ['-nP', `-iTCP:${PORT}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 5000 });
  return out.split(/\s+/).filter(Boolean).map(Number);
}

// True when the pid in the pid file owns the localhost listener (so the DB belongs to the serving app).
function appIsServing(pidFile) {
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  return Number.isInteger(pid) && pid > 0 && listenerPids().includes(pid);
}

// Reads context_length from the first table having that column, preferring "settings".
function readContextLength(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    tables.sort((a, b) => (a === 'settings' ? -1 : 0) - (b === 'settings' ? -1 : 0));
    for (const name of tables) {
      const quoted = '"' + name.replace(/"/g, '""') + '"';
      const cols = db.prepare(`PRAGMA table_info(${quoted})`).all().map((c) => c.name);
      if (!cols.includes('context_length')) continue;
      const row = db.prepare(`SELECT context_length FROM ${quoted} ORDER BY rowid DESC LIMIT 1`).get();
      const value = row ? Number(row.context_length) : NaN;
      return Number.isFinite(value) && value > 0 ? value : null;
    }
    return null;
  } finally {
    db.close();
  }
}

// Runs the lookup; any error yields null.
function main() {
  const args = process.argv.slice(2);
  try {
    const dbPath = argValue(args, '--db') || defaultDbPath();
    if (!fs.existsSync(dbPath)) return null;
    if (!args.includes('--skip-listener-check')) {
      const pidFile = argValue(args, '--pid') || path.join(path.dirname(dbPath), 'ollama.pid');
      if (!appIsServing(pidFile)) return null;
    }
    return readContextLength(dbPath);
  } catch {
    return null;
  }
}

process.stdout.write(JSON.stringify({ contextLength: main() }) + '\n');
