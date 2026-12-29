'use strict';
const fs = require('node:fs');
const { join, dirname } = require('node:path');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { setTimeout: wait } = require('node:timers/promises');
const { K, GITHUB_WORKSPACE: C, RUNNER_TEMP, GITHUB_OUTPUT, HTML } = process.env;
const n = process.argv[2];
const hasKey = K?.length === 44 && K.endsWith('=') && Buffer.from(K, 'base64').toString('base64') === K;
const cancel = new AbortController();
let T, active, tail = Buffer.alloc(0);

function check(ok) { if (!ok) throw Error(); }
function stopGroup(child) {
  if (child?.pid) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
}
function stop() {
  cancel.abort();
  // Nested timeouts create separate groups in the same detached session.
  if (active?.pid) require('node:child_process').spawnSync('pkill',
    ['-KILL', '-s', String(active.pid)], { stdio: 'ignore', timeout: 5000 });
  stopGroup(active);
  active?.stdout.destroy();
  active?.stderr.destroy();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

function run(cmd, args, cwd, env, input) {
  check(!cancel.signal.aborted);
  return new Promise((resolve, reject) => {
    const child = active = spawn(cmd, args, { cwd, env, detached: true,
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    const chunks = [], isGit = cmd === 'git';
    function capture(bytes) {
      tail = Buffer.concat([tail, bytes]).subarray(-65536);
    }
    child.stderr.on('data', capture);
    child.stdout.on('data', isGit && args[0] !== 'fetch' ? b => chunks.push(b) : capture);
    if (input) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    const timer = isGit && setTimeout(() => stopGroup(child), 60000);
    child.on('error', reject);
    if (!isGit) child.on('exit', () => stopGroup(child));
    child.on('close', code => {
      clearTimeout(timer);
      active = null;
      if (code !== 0 || cancel.signal.aborted) reject(Error());
      else resolve(Buffer.concat(chunks));
    });
  });
}

function key(label) {
  return crypto.hkdfSync('sha256', K, '', label, 32);
}
function report(failed) {
  const iv = crypto.randomBytes(12);
  const enc = crypto.createCipheriv('aes-256-gcm', key('l'), iv);
  const data = enc.update(gzipSync(tail.subarray(-2500)));
  const box = Buffer.concat([iv, data, enc.final(), enc.getAuthTag()]);
  console.log('::' + (failed ? 'error' : 'notice') + '::' + box.toString('base64'));
}

async function execute() {
  check(hasKey);
  const box = fs.readFileSync(join(C, '.github/unit.bin'));
  const dec = crypto.createDecipheriv('aes-256-gcm', key('u'), box.subarray(0, 12));
  dec.setAuthTag(box.subarray(-16));
  const data = Buffer.concat([dec.update(box.subarray(12, -16)), dec.final()]);
  T = fs.mkdtempSync(join(RUNNER_TEMP, 'r-'));
  const W = join(T, 'w'), UT = join(T, 'ut'), TMPDIR = join(T, 'tmp');
  fs.mkdirSync(TMPDIR);
  fs.mkdirSync(W);
  for (const [path, content] of JSON.parse(data)) {
    check(path === 'x' || /^[\w-]+\/[\w.-]+$/.test(path));
    const dest = join(W, path);
    fs.mkdirSync(dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(content, 'base64'), { flag: 'wx' });
  }
  const env = { C, T, W, K, UT, TMPDIR, TZ: 'UTC', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' };
  for (const name of `PATH HOME LANG RUNNER_TEMP GITHUB_TOKEN GH_TOKEN GITHUB_REPOSITORY
    GH_REPO GITHUB_EVENT_NAME GITHUB_SHA GITHUB_WORKSPACE`.split(/\s+/)) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  try {
    await run('bash', ['x', n], W, env);
  } finally {
    if (GITHUB_OUTPUT && fs.existsSync(UT)) {
      const line = fs.readFileSync(UT, 'utf8').match(/^a=[01]$/gm)?.at(-1);
      if (line) fs.appendFileSync(GITHUB_OUTPUT, line + '\n');
    }
  }
}

const names = 'x4b g2x c4v n5z m9t f8r r2d j7p k3w q8h t2s h4n v7k b6m'.split(' ').map(s => s + '.js');
const paths = new Set([...names, 'index.html', '.nojekyll', '.github/unit.bin', '.github/run.cjs',
  ...[1, 2, 3].map(i => '.github/workflows/w' + i + '.yml')]);

function decode(s, size) {
  const b = Buffer.from(s, 'base64');
  check(b.toString('base64') === s && (!size || b.length === size));
  return b;
}
function strict(name, text) {
  const prefix = '(window._s=window._s||{})["' + name + '"]=';
  const a = JSON.parse(text.slice(prefix.length, -2));
  check(Array.isArray(a) && a.length === 7 && text === prefix + JSON.stringify(a) + ';\n');
  const [v, id, k, s, iv, d, e] = a;
  check(v === 1 && typeof id === 'string' && /^[a-f0-9]{16}$/.test(id));
  decode(k, 384);
  decode(iv, 12);
  check((s === null) !== (e === null));
  if (s === null) decode(e, 92);
  else decode(s, 60);
  const bytes = decode(d);
  check(bytes.length >= 17 && (bytes.length < 200 || new Set(d).size >= 40));
  let count = 0;
  for (const b of bytes) if (b >= 32 && b <= 126) count++;
  check(count <= bytes.length / 2);
}

const git = (...args) => run('git', args, C, process.env);
const seen = new Set();
const dirs = new Set(['.github', '.github/workflows']);
async function tree(ref, exact) {
  const list = (await git('ls-tree', '-rtz', ref)).toString().split('\0').slice(0, -1);
  const left = new Set(paths);
  for (const entry of list) {
    const [info, name, extra] = entry.split('\t');
    const [mode, type, hash] = info.split(' ');
    check(extra === undefined);
    if (type === 'tree') { check(dirs.has(name)); continue; }
    check(left.delete(name));
    if (exact) check(mode === '100644');
    if (names.includes(name) && !seen.has(name + hash)) {
      check(type === 'blob');
      strict(name, (await git('cat-file', 'blob', hash)).toString());
      seen.add(name + hash);
    }
    if (exact && name === '.nojekyll') check((await git('cat-file', 'blob', hash)).length === 0);
    if (exact && name === 'index.html')
      check(crypto.createHash('sha256').update(await git('cat-file', 'blob', hash)).digest('hex') === HTML);
  }
  if (exact) check(!left.size);
}

async function history(ref) {
  const ids = await git('rev-list', ref);
  const raw = await run('git', ['cat-file', '--batch'], C, process.env, ids);
  const commits = [], roots = [];
  for (let i = 0; i < raw.length;) {
    const start = raw.indexOf(10, i) + 1;
    const [id, type, size] = raw.toString('ascii', i, start - 1).split(' ');
    check(type === 'commit');
    const end = start + Number(size);
    const body = raw.toString('latin1', start, end);
    const match = /^tree [a-f0-9]+\n((?:parent [a-f0-9]+\n)*)author update <update@example\.invalid> (\d+) \+0000\ncommitter update <update@example\.invalid> (\d+) \+0000\n\nupdate\n$/.exec(body);
    check(match);
    const item = { id, author: +match[2], time: +match[3] };
    if (!match[1]) roots.push(item);
    commits.push(item);
    i = end + 1;
  }
  check(roots.length === 1);
  const changes = await git('log', '--format=', '--root', '-m', '--no-renames', '--raw', '-t', '-z', ref);
  const entries = changes.toString().split('\0');
  for (let i = 0; i < entries.length - 1; i += 2) {
    const mode = entries[i].split(' ')[1];
    if (mode !== '000000') check((mode === '040000' ? dirs : paths).has(entries[i + 1]));
  }
  const cutoff = Date.now() / 1000 - 48 * 3600;
  for (const c of commits) {
    check(c.author >= roots[0].author && c.time >= roots[0].time);
    if (c.time >= cutoff) await tree(c.id, false);
  }
}

async function audit() {
  const shallow = async () => (await git('rev-parse', '--is-shallow-repository')).toString().trim() === 'true';
  for (let i = 0; i < 3; i++) {
    try {
      const options = n === '9' && await shallow() ? ['--unshallow'] : [];
      await git('fetch', '-q', ...options, 'origin', 'main');
      if (n === '8') return tree('FETCH_HEAD', true);
      if (!await shallow()) return history('FETCH_HEAD');
    } catch { check(!cancel.signal.aborted); }
    if (i < 2) await wait(10000, null, { signal: cancel.signal });
  }
  console.log('::warning::fetch');
  if (n === '8') {
    let ref = 'origin/main';
    try { await git('rev-parse', '--verify', ref); } catch { ref = 'HEAD'; }
    await tree(ref, true);
  }
}

async function main() {
  let failed = false;
  try {
    if (/^[1-6]$/.test(n)) await execute();
    else if (n === '8' || n === '9') await audit();
    else throw Error();
  } catch { failed = true; }
  if (T) {
    try { fs.rmSync(T, { recursive: true, force: true, maxRetries: 3 }); }
    catch { failed = true; }
  }
  if (/^[1-6]$/.test(n) && hasKey && (failed || n === '6')) report(failed);
  process.exitCode = failed ? 1 : 0;
  console.log((/^[1-689]$/.test(n) ? n : '0') + ' ' + process.exitCode);
}
main();
