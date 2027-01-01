'use strict';
/**
 * Pushes local CUA Amazon JP ranking snapshots (JSONL) to https://enbanuriage.top/pt/api/ingest
 * Reads Bearer token from %USERPROFILE%\.gemini\config\pt_token (never printed or logged).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_JSONL = path.join(__dirname, 'amazon_cua_2027.jsonl');
const CURSOR_PATH = path.join(__dirname, 'push_cursor.json');
const TOKEN_PATH = path.join(os.homedir(), '.gemini', 'config', 'pt_token');
const ENDPOINT = process.env.PT_INGEST_URL || 'https://enbanuriage.top/pt/api/ingest';

function loadCursor() {
  try {
    if (fs.existsSync(CURSOR_PATH)) return JSON.parse(fs.readFileSync(CURSOR_PATH, 'utf8'));
  } catch {}
  return {};
}

function saveCursor(cur) {
  const tmp = CURSOR_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cur, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, CURSOR_PATH);
}

async function main() {
  const filePath = path.resolve(process.argv[2] || DEFAULT_JSONL);
  const explicitN = process.argv[3] !== undefined ? Math.max(1, Math.min(50, Number(process.argv[3]))) : null;
  if (!fs.existsSync(TOKEN_PATH)) {
    console.error('Missing token file:', TOKEN_PATH);
    process.exit(1);
  }
  const token = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
  if (!token) {
    console.error('Empty token file');
    process.exit(1);
  }
  if (!fs.existsSync(filePath)) {
    console.error('Snapshot file not found:', filePath);
    process.exit(1);
  }
  const lines = fs.readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  if (!lines.length) {
    console.error('No JSONL lines found in', filePath);
    process.exit(1);
  }
  const cursors = loadCursor();
  const prevIdx = Number.isInteger(cursors[filePath]?.lastLineCount) && cursors[filePath].lastLineCount <= lines.length
    ? cursors[filePath].lastLineCount
    : Math.max(0, lines.length - 4);
  const startIdx = explicitN != null ? Math.max(0, lines.length - explicitN) : prevIdx;
  if (startIdx >= lines.length) {
    console.log(`Cursor already up to date (${lines.length}/${lines.length} lines pushed) for ${path.basename(filePath)}`);
    return;
  }
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (e) {
      console.error(`Skipping malformed JSONL line ${i + 1}:`, e.message);
      continue;
    }
    const r = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(obj),
      signal: AbortSignal.timeout(15000),
    });
    const text = await r.text();
    if (!r.ok) {
      console.error(`Ingest failed HTTP ${r.status} at line ${i + 1}:`, text.slice(0, 200));
      process.exit(1);
    }
    cursors[filePath] = { lastLineCount: i + 1, lastPushedAt: new Date().toISOString(), lastBoard: obj.board || 'unknown' };
    saveCursor(cursors);
    console.log(`Pushed [${i + 1}/${lines.length}] board=${obj.board || 'unknown'} -> HTTP ${r.status}`, text);
  }
}

main().catch(err => {
  console.error('push_pt error:', err?.message || err);
  process.exit(1);
});
