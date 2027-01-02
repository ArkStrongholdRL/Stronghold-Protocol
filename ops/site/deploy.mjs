#!/usr/bin/env node
// ops/site/deploy.mjs — nightly deployment of the `deploy` branch with an announced maintenance window
// (docs/MAINTENANCE.md). No dependencies; needs git, tar, cp, npm and Node 22 on PATH.
//
//   node deploy.mjs run [--dry-run] [--manual | --switch-at <ISO time>]
//   node deploy.mjs cancel | rollback | status | adopt <sha>
// Every command takes --config <file> (default SP_DEPLOY_CONFIG, else /etc/stronghold/deploy.json).
//
// Layout under config.root: releases/<sha>/, current and previous (symlinks), repo.git, state.json, deploy.lock.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const MIN = 60_000;
const DEFAULTS = {
  branch: 'deploy',
  noticeMs: 10 * MIN,        // the shortest warning before a switch
  pollMs: 15 * MIN,          // how often to look whether someone is still playing
  watchMs: 5_000,            // how often the announced notice is re-read
  buildTimeoutMs: 40 * MIN,
  healthTimeoutMs: 90_000,
  precheckPort: 3999,
  precheckEnv: {},
};
const REQUIRED = ['repo', 'root', 'healthUrl', 'maintenanceFile', 'restart'];

const log = (line) => console.log(`[deploy] ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class Stop extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}

export function loadConfig(file) {
  const config = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  for (const key of REQUIRED) if (!config[key]) throw new Stop(`${file}: "${key}" is missing`);
  if (!Array.isArray(config.restart)) throw new Stop(`${file}: "restart" must be an argument list`);
  return config;
}

const paths = (c) => ({
  releases: path.join(c.root, 'releases'), current: path.join(c.root, 'current'), previous: path.join(c.root, 'previous'),
  repo: path.join(c.root, 'repo.git'), state: path.join(c.root, 'state.json'), lock: path.join(c.root, 'deploy.lock'),
  cancel: path.join(c.root, 'cancel'),
});

/** Run a command in its own process group, so a timeout ends the whole tree. Resolves its stdout. */
function run(cmd, args, { cwd, env = process.env, timeoutMs = 5 * MIN, quiet = true } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let tail = '';
    const take = (chunk, keep) => {
      if (keep) out += chunk;
      tail = (tail + chunk).slice(-2000);
      if (!quiet) process.stdout.write(chunk);
    };
    child.stdout.on('data', (d) => take(String(d), true));
    child.stderr.on('data', (d) => take(String(d), false));
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      reject(new Stop(`${cmd} ${args[0]} timed out after ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(new Stop(`${cmd}: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out); else reject(new Stop(`${cmd} ${args[0]} exited ${code}\n${tail.trim()}`));
    });
  });
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** Write through a rename: a reader never sees half a file. */
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o644 });
  fs.renameSync(tmp, file);
}

function pointAt(link, target) {
  const tmp = `${link}.${process.pid}.tmp`;
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(target, tmp);
  fs.renameSync(tmp, link);
}

const linkTarget = (link) => { try { return fs.realpathSync(link); } catch { return null; } };

/** The commit a release was built from (its release.env). */
export function releaseRev(dir) {
  try { return /^SP_SOURCE_REV=([0-9a-f]{40})$/m.exec(fs.readFileSync(path.join(dir, 'release.env'), 'utf8'))?.[1] || null; } catch { return null; }
}

const releaseEnv = (sha) => `SP_SOURCE_REV=${sha}\nSP_TRAJECTORY_REVISION=${sha}\n`;

function takeLock(file) {
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(file, 'utf8'));
      let alive = false;
      try { if (pid > 0) { process.kill(pid, 0); alive = true; } } catch (k) { alive = k.code === 'EPERM'; }
      if (alive) throw new Stop(`another deployment is running (pid ${pid})`, 75);
      fs.rmSync(file, { force: true });
    }
  }
  throw new Stop('cannot take the lock', 75);
}

async function remoteHead(c) {
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const out = await run('git', ['ls-remote', c.repo, `refs/heads/${c.branch}`], { timeoutMs: MIN });
      const sha = /^([0-9a-f]{40})\s/.exec(out)?.[1];
      if (!sha) throw new Stop(`no branch ${c.branch} at ${c.repo}`);
      return sha;
    } catch (e) {
      last = e;
      if (attempt < 3) await sleep(Math.min(c.pollMs, attempt * 10_000));
    }
  }
  throw new Stop(`cannot reach the repository: ${last.message}`, 75);
}

async function health(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000), cache: 'no-store' });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** People playing, or null when the server cannot say (down, or older than the field): never taken for nobody. */
const onlineHumans = async (c) => {
  const n = (await health(c.healthUrl))?.onlineHumans;
  return Number.isInteger(n) ? n : null;
};

/** 04:00 Beijing of the Beijing day `now` falls in. */
export function nightlyDeadline(now) {
  const beijing = new Date(now + 8 * 60 * MIN);
  return Date.UTC(beijing.getUTCFullYear(), beijing.getUTCMonth(), beijing.getUTCDate(), 4) - 8 * 60 * MIN;
}

const beijing = (ms) => new Date(ms + 8 * 60 * MIN).toISOString().replace(/\.\d+Z$/, '+08:00');

// ---- candidate -------------------------------------------------------------------------------------------

/** Build releases/<sha> beside the live release, which is never written to. Returns the directory and entry script. */
async function buildCandidate(c, sha, liveDir, liveSha) {
  const p = paths(c);
  const dir = path.join(p.releases, sha);
  if (dir === liveDir) throw new Stop('the candidate is the live release');
  if (!fs.existsSync(p.repo)) await run('git', ['init', '--bare', '--quiet', p.repo]);
  await run('git', ['-C', p.repo, 'fetch', '--quiet', c.repo, `+refs/heads/${c.branch}:refs/heads/${c.branch}`], { timeoutMs: 15 * MIN });
  await run('git', ['-C', p.repo, 'cat-file', '-e', `${sha}^{commit}`]);

  fs.rmSync(dir, { recursive: true, force: true });
  // hard links: assets, fonts, plugins, caches, old hashed builds and local files come along without a second copy.
  // Everything written below replaces its file (new inode), so the live release keeps its own.
  await run('cp', ['-a', '-l', liveDir, dir], { timeoutMs: 15 * MIN });
  for (const rel of ['node_modules', 'public/vendor', '.cache/client-build']) fs.rmSync(path.join(dir, rel), { recursive: true, force: true });
  const gone = await run('git', ['-C', p.repo, 'diff', '--name-only', '--no-renames', '--diff-filter=D', '-z', liveSha, sha]);
  for (const rel of gone.split('\0').filter(Boolean)) fs.rmSync(path.join(dir, rel), { force: true });
  const tar = path.join(p.releases, `${sha}.tar`);
  await run('git', ['-C', p.repo, 'archive', '--format=tar', '-o', tar, sha]);
  await run('tar', ['-x', '-U', '-f', tar, '-C', dir]);
  fs.rmSync(tar);

  const env = { ...process.env, SP_SOURCE_REV: sha };
  log('installing dependencies');
  await run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: dir, env, timeoutMs: c.buildTimeoutMs });
  log('building the client');
  await run('npm', ['run', 'build:client'], { cwd: dir, env, timeoutMs: c.buildTimeoutMs });
  publishClient(dir);
  fs.rmSync(path.join(dir, 'release.env'), { force: true });
  fs.writeFileSync(path.join(dir, 'release.env'), releaseEnv(sha));
  return { dir, entry: await precheck(c, dir) };
}

const REBUILT = new Set(['node_modules', 'public/vendor', '.cache/client-build', 'release.env']);

/**
 * Link into `to` what `from` gained or replaced since the copy was taken (logs, plugin files, uploads). Files of the
 * repository stay as built. `missingOnly`: never replace a file `to` already has.
 */
export function carryOver(from, to, skip, { missingOnly = false } = {}, rel = '') {
  for (const entry of fs.readdirSync(path.join(from, rel), { withFileTypes: true })) {
    const name = rel ? `${rel}/${entry.name}` : entry.name;
    if (REBUILT.has(name) || skip.has(name)) continue;
    const src = path.join(from, name);
    const dst = path.join(to, name);
    const have = fs.lstatSync(dst, { throwIfNoEntry: false });
    if (entry.isDirectory()) {
      if (!have) fs.mkdirSync(dst);
      carryOver(from, to, skip, { missingOnly }, name);
      continue;
    }
    if (have && (missingOnly || have.isDirectory() || have.ino === fs.lstatSync(src).ino)) continue;
    fs.rmSync(dst, { force: true });
    if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), dst); else fs.linkSync(src, dst);
  }
}

/** The repository's files in `shas`: what a carry-over must not touch. */
async function tracked(c, ...shas) {
  const out = new Set();
  for (const sha of shas) {
    for (const f of (await run('git', ['-C', paths(c).repo, 'ls-tree', '-r', '--name-only', '-z', sha])).split('\0')) if (f) out.add(f);
  }
  return out;
}

/** Hashed files first, the entry page last; old hashed files stay for pages still open. */
export function publishClient(dir) {
  const out = path.join(dir, '.cache/client-build');
  const assets = path.join(dir, 'public/build/assets');
  fs.mkdirSync(assets, { recursive: true });
  const put = (from, to) => { fs.rmSync(to, { force: true }); fs.copyFileSync(from, to); };
  for (const name of fs.readdirSync(path.join(out, 'assets'))) put(path.join(out, 'assets', name), path.join(assets, name));
  for (const name of ['about.html', 'LICENSE.txt', 'NOTICE.txt', 'THIRD-PARTY-NOTICES.txt', 'index.html']) {
    put(path.join(out, name), path.join(dir, 'public', name));
  }
}

/** Boot the candidate on its own port, without trajectory or maintenance settings, and fetch what a page needs. */
async function precheck(c, dir) {
  const env = { ...process.env, ...c.precheckEnv, PORT: String(c.precheckPort), HOST: '127.0.0.1' };
  delete env.SP_TRAJECTORY_DIR;
  delete env.SP_MAINTENANCE_FILE;
  const base = `http://127.0.0.1:${c.precheckPort}`;
  if (await health(`${base}/healthz`)) throw new Stop(`port ${c.precheckPort} is already in use`);
  const child = spawn(process.execPath, ['server/index.js'], { cwd: dir, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  try {
    const until = Date.now() + c.healthTimeoutMs;
    let body = null;
    while (!body && Date.now() < until && child.exitCode === null) { await sleep(500); body = await health(`${base}/healthz`); }
    if (!body?.ok || !body.build) throw new Stop(`precheck: the candidate did not become healthy\n${err.trim()}`);
    const page = await (await fetch(`${base}/`, { signal: AbortSignal.timeout(10_000) })).text();
    const entry = /src="(\/build\/assets\/main-[^"]+)"/.exec(page)?.[1];
    if (!entry) throw new Stop('precheck: the entry page does not load the built client');
    for (const url of [entry, '/vendor/pixi.min.js']) {
      const res = await fetch(base + url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Stop(`precheck: ${url} answered ${res.status}`);
      await res.arrayBuffer();
    }
    return entry;
  } finally {
    child.kill('SIGKILL');
  }
}

// ---- switch ----------------------------------------------------------------------------------------------

/** Does the running server's entry page load `entry`? */
async function serves(c, entry) {
  try {
    return (await (await fetch(new URL('/', c.healthUrl), { signal: AbortSignal.timeout(10_000) })).text()).includes(`src="${entry}"`);
  } catch {
    return false;
  }
}

/** Restart the service and wait for a healthy answer from a fresh process (serving `entry`, when known). */
async function restartAndCheck(c, entry = null) {
  const started = Date.now();
  await run(c.restart[0], c.restart.slice(1), { timeoutMs: 2 * MIN });
  while (Date.now() - started < c.healthTimeoutMs) {
    await sleep(1000);
    const body = await health(c.healthUrl);
    if (body?.ok && body.uptimeSec <= (Date.now() - started) / 1000 + 2 && (!entry || await serves(c, entry))) return true;
  }
  return false;
}

async function switchTo(c, dir, entry, skip) {
  const p = paths(c);
  const old = linkTarget(p.current);
  carryOver(old, dir, skip);
  pointAt(p.current, dir);
  let ok = false;
  try { ok = await restartAndCheck(c, entry); } catch (e) { log(e.message); }
  // once more for what the old process wrote while it was stopping (or the new one, before it is abandoned)
  carryOver(ok ? old : dir, ok ? dir : old, skip, { missingOnly: true });
  if (ok) { pointAt(p.previous, old); return; }
  log('the new release is not healthy, rolling back');
  pointAt(p.current, old);
  const back = await restartAndCheck(c).catch(() => false);
  throw new Stop(back ? 'rolled back to the release before' : 'ROLLBACK FAILED: the service needs a person', back ? 1 : 2);
}

/** Keep current and previous only. */
function prune(c) {
  const p = paths(c);
  const keep = new Set([linkTarget(p.current), linkTarget(p.previous)]);
  for (const name of fs.readdirSync(p.releases)) {
    const dir = path.join(p.releases, name);
    if (!keep.has(fs.realpathSync(dir))) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---- schedule --------------------------------------------------------------------------------------------

/**
 * Wait until nobody plays (looking every pollMs), then announce; at the latest noticeMs before `deadline`.
 * Returns the announced time.
 */
async function announce(c, deadline, cancelled) {
  const latest = deadline - c.noticeMs;
  if (Date.now() > latest) throw new Stop(`too late to give ${c.noticeMs / MIN} minutes of warning, not switching`, 75);
  let at = null;
  let next = 0;
  while (at === null) {
    if (cancelled()) throw new Stop('cancelled', 0);
    const now = Date.now();
    if (now >= latest) at = deadline;
    else if (now >= next) {
      const humans = await onlineHumans(c);
      if (humans === 0) at = Math.min(deadline, Date.now() + c.noticeMs);
      else {
        log(humans === null ? 'the server gives no player count, waiting' : `${humans} playing, waiting`);
        next = Date.now() + c.pollMs;
      }
    }
    if (at === null) await sleep(Math.min(c.watchMs, Math.max(0, latest - Date.now())));
  }
  const standing = readJson(c.maintenanceFile);
  if (standing && Date.parse(standing.scheduledAt) > Date.now()) throw new Stop(`a maintenance notice is already set for ${standing.scheduledAt}`, 75);
  writeAtomic(c.maintenanceFile, `${JSON.stringify({ scheduledAt: beijing(at), message: '' })}\n`);
  log(`maintenance announced for ${beijing(at)}`);
  return at;
}

/** Sleep to the announced time. A removed or broken notice cancels; an edited time moves the switch. */
async function waitForSwitch(c, at, cancelled) {
  let when = at;
  for (;;) {
    const notice = readJson(c.maintenanceFile);
    const time = Date.parse(notice?.scheduledAt);
    if (cancelled() || !Number.isFinite(time)) throw new Stop('cancelled: the maintenance notice was withdrawn', 0);
    if (Math.abs(time - when) >= 1000) { log(`moved to ${beijing(time)}`); when = time; }
    if (Date.now() >= when) return;
    await sleep(Math.min(c.watchMs, when - Date.now()));
  }
}

// ---- commands --------------------------------------------------------------------------------------------

async function deploy(c, { dryRun = false, manual = false, switchAt = null } = {}) {
  const p = paths(c);
  const liveDir = linkTarget(p.current);
  const liveSha = liveDir && releaseRev(liveDir);
  if (!liveSha) throw new Stop(`${p.current} must be a symlink to a release with release.env (docs/MAINTENANCE.md, first use)`);
  const sha = await remoteHead(c);
  const state = readJson(p.state) || {};
  if (sha === liveSha) { log('no new commit'); return; }
  if (sha === state.bad && !manual) { log(`${sha.slice(0, 9)} failed or was rolled back before, waiting for a newer commit`); return; }

  const now = Date.now();
  const deadline = switchAt ?? (manual ? now + 120 * MIN : nightlyDeadline(now));
  if (deadline - now > 130 * MIN || deadline <= now) {
    if (!dryRun) throw new Stop('outside the 02:00–04:00 (Beijing) window; use --manual or --switch-at', 75);
  }
  if (dryRun) {
    log(`would deploy ${liveSha.slice(0, 9)} → ${sha.slice(0, 9)}`);
    log(`players online now: ${await onlineHumans(c) ?? 'unknown'}`);
    log(`would build in ${path.join(p.releases, sha)}, announce by ${beijing(deadline - c.noticeMs)}, switch by ${beijing(deadline)}`);
    return;
  }

  if (now > deadline - c.noticeMs) throw new Stop(`too late to give ${c.noticeMs / MIN} minutes of warning, not building`, 75);

  fs.rmSync(p.cancel, { force: true });
  const cancelled = () => fs.existsSync(p.cancel);
  let announced = false;
  const withdraw = () => { if (announced) fs.rmSync(c.maintenanceFile, { force: true }); };
  const onSignal = () => { withdraw(); fs.rmSync(p.lock, { force: true }); process.exit(130); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    log(`building ${sha.slice(0, 9)}`);
    let candidate;
    try {
      candidate = await buildCandidate(c, sha, liveDir, liveSha);
    } catch (e) {
      fs.rmSync(path.join(p.releases, sha), { recursive: true, force: true });
      fs.rmSync(path.join(p.releases, `${sha}.tar`), { force: true });
      throw e;
    }
    const { dir, entry } = candidate;
    if (cancelled()) throw new Stop('cancelled', 0);
    const at = await announce(c, deadline, cancelled);
    announced = true;
    await waitForSwitch(c, at, cancelled);
    try {
      await switchTo(c, dir, entry, await tracked(c, liveSha, sha));
    } catch (e) {
      writeAtomic(p.state, JSON.stringify({ ...state, bad: sha }));
      throw e;
    }
    prune(c);
    log(`deployed ${sha.slice(0, 9)}`);
  } finally {
    withdraw();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

async function rollback(c) {
  const p = paths(c);
  const from = linkTarget(p.current);
  const to = linkTarget(p.previous);
  if (!to || to === from) throw new Stop('there is no previous release');
  carryOver(from, to, await tracked(c, releaseRev(from), releaseRev(to)).catch(() => new Set()), { missingOnly: true });
  pointAt(p.current, to);
  pointAt(p.previous, from);
  writeAtomic(p.state, JSON.stringify({ ...(readJson(p.state) || {}), bad: releaseRev(from) }));
  if (!await restartAndCheck(c)) throw new Stop('the previous release is not healthy', 2);
  log(`rolled back to ${releaseRev(to)?.slice(0, 9)}`);
}

export async function main(argv) {
  const args = [...argv];
  const take = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
  const value = (name) => { const i = args.indexOf(name); return i < 0 ? null : args.splice(i, 2)[1]; };
  const config = loadConfig(value('--config') || process.env.SP_DEPLOY_CONFIG || '/etc/stronghold/deploy.json');
  const dryRun = take('--dry-run');
  const manual = take('--manual');
  const at = value('--switch-at');
  const switchAt = at === null ? null : Date.parse(at);
  if (at !== null && !Number.isFinite(switchAt)) throw new Stop(`--switch-at: not a time: ${at}`);
  const [command = 'run', arg] = args;
  const p = paths(config);

  if (command === 'status') {
    const humans = await onlineHumans(config);
    console.log(JSON.stringify({ current: releaseRev(p.current), previous: releaseRev(p.previous), onlineHumans: humans,
      maintenance: readJson(config.maintenanceFile), ...readJson(p.state) }, null, 2));
    return;
  }
  if (command === 'cancel') {
    // no lock: this is how a running deployment is told to stop
    fs.writeFileSync(p.cancel, '');
    fs.rmSync(config.maintenanceFile, { force: true });
    log('cancelled');
    return;
  }
  if (command === 'run' && dryRun) { await deploy(config, { dryRun, manual, switchAt }); return; }
  if (!['run', 'rollback', 'adopt'].includes(command)) throw new Stop(`unknown command: ${command}`);
  fs.mkdirSync(p.releases, { recursive: true });
  const release = takeLock(p.lock);
  try {
    if (command === 'rollback') await rollback(config);
    else if (command === 'adopt') {
      const dir = linkTarget(p.current);
      if (!dir || !/^[0-9a-f]{40}$/.test(arg || '')) throw new Stop('adopt <full sha>: current must already be a symlink to the running copy');
      writeAtomic(path.join(dir, 'release.env'), releaseEnv(arg));
      log(`current is ${arg.slice(0, 9)}`);
    } else await deploy(config, { manual, switchAt });
  } finally {
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`[deploy] ${e instanceof Stop ? e.message : e.stack}`);
    process.exitCode = e instanceof Stop ? e.code : 1;
  });
}
