'use strict';
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { writeBsConfig, findNodeSpecs, toEngineDeviceInfo } = require('./config');
const { resolveBin } = require('./tools');
const { engineBin, enginePackageMain, printBanner } = require('./engines');

const ENGINE_RUN = path.join(__dirname, 'engine-run.js');
const DRIVER = path.join(__dirname, '..', 'brs', 'headless_runner.brs');

function listBrs(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listBrs(p));
    else if (e.name.endsWith('.brs')) out.push(p);
  }
  return out;
}

// Files that declare their own Main would collide with the driver's Main. They are still loaded (they may define
// helpers the specs call), so the Main declaration is renamed in the STAGED copy; the project file is untouched.
const MAIN_DECL_RE = /(^|\n)(\s*(?:sub|function)\s+)main(\s*\()/i;
function neutralizeMain(file) {
  const src = fs.readFileSync(file, 'utf8');
  if (!MAIN_DECL_RE.test(src)) return;
  fs.writeFileSync(file, src.replace(new RegExp(MAIN_DECL_RE.source, 'gi'), '$1$2__bt_app_main$3'));
}

function xmlEscape(s) {
  return String(s).replace(/[<>&"']/g, (c) => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]
  ));
}

// Async stand-in for spawnSync(..., { encoding, timeout, killSignal: 'SIGKILL' }): the event loop stays free
// (an in-process instrument hub must be able to answer the child). Resolves { stdout, stderr, status,
// signal, error } with the same shape and the same timeout reporting (error.code 'ETIMEDOUT', signal SIGKILL).
function spawnCapture(cmd, args, { timeout } = {}) {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', timedOut = false, settled = false, timer = null;
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const done = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ stdout, stderr, ...r });
    };
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    child.on('error', (error) => done({ status: null, signal: null, error }));
    child.on('close', (status, signal) => {
      if (timedOut) return done({ status: null, signal: 'SIGKILL', error: Object.assign(new Error('spawn ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
      done({ status, signal });
    });
    if (timeout) {
      timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch (e) { /* gone */ } }, timeout);
    }
  });
}

// With `-r` the engine reads the staged manifest, and its splash_min_time default is 1600 ms (the built-in
// manifest used without a root has 0). Force 0 in the STAGED copy only; the user's project is never touched.
function forceSplashZero(stagingBuild) {
  const mf = path.join(stagingBuild, 'manifest');
  let src = fs.existsSync(mf) ? fs.readFileSync(mf, 'utf8') : '';
  if (/^\s*splash_min_time\s*=/m.test(src)) src = src.replace(/^(\s*)splash_min_time\s*=.*$/m, '$1splash_min_time=0');
  else src += (src && !src.endsWith('\n') ? '\n' : '') + 'splash_min_time=0\n';
  fs.writeFileSync(mf, src);
}

// Engine args with the package root: ['-r', root, ...root-relative files + the driver copied into the root].
function rootedRunArgs(stagingBuild, files) {
  forceSplashZero(stagingBuild);
  const driverCopy = path.join(stagingBuild, '__bt_driver.brs');
  fs.copyFileSync(DRIVER, driverCopy);
  return ['-r', stagingBuild, ...[...files, driverCopy].map((f) => path.relative(stagingBuild, f))];
}

// Pure parse of the SceneGraph-off driver's output. Works on partial output (a run cut off before __RESULT__):
// returns what was seen, with sawResult=false. `entries` keeps PASS/FAIL/SKIP lines in order for printing.
function parseDriverOutput(stdout) {
  const entries = [];
  const cases = [];
  let passed = 0, failed = 0, skipped = 0, sawResult = false;
  for (const raw of String(stdout || '').split(/\r\n|\r|\n/)) {
    // brs-node colorizes printed values (incl. the numbers in the __RESULT__ line); strip ANSI so the
    // strict `passed=(\d+)` / PASS|FAIL regexes below match.
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '');
    let m = line.match(/^\s*PASS\s+(.+)$/);
    if (m) { cases.push({ name: m[1].trim(), ok: true }); entries.push({ kind: 'pass', name: m[1].trim() }); continue; }
    m = line.match(/^\s*FAIL\s+(.+?)\s+--\s+(.*)$/);
    if (m) { cases.push({ name: m[1].trim(), ok: false, msg: m[2] }); entries.push({ kind: 'fail', name: m[1].trim(), msg: m[2] }); continue; }
    m = line.match(/^\s*SKIP\s+(.+)$/);
    if (m) { entries.push({ kind: 'skip', name: m[1].trim() }); continue; }
    m = line.match(/^__RESULT__ .*passed=(\d+) failed=(\d+)(?: skipped=(\d+))?/);
    if (m) { sawResult = true; passed = +m[1]; failed = +m[2]; skipped = m[3] ? +m[3] : 0; }
  }
  return { entries, cases, passed, failed, skipped, sawResult };
}

async function runSuite(cfg, opts, ctx) {
  const netCtx = ctx;
  // @SGNode node suites need a real SceneGraph scene, which the fast SceneGraph-off driver below can't
  // host. When a project has @SGNode specs (and the user hasn't opted out with --no-sgnode), run the
  // whole suite through the stock Rooibos scene runner headless — no device, no coverage instrumentation.
  // Projects with no node specs (or --no-sgnode) keep the faster SceneGraph-off path below.
  // An instrumented run with the state agent (ctx.state) also takes the scene lane (runWithNet refuses --no-sgnode up front).
  if ((ctx && ctx.state) || (!opts.noSgnode && findNodeSpecs(cfg).length > 0)) {
    return require('./coverage-headless').run(cfg, { ...opts, coverage: false, _instrument: netCtx || undefined });
  }

  printBanner(cfg);
  require('./task-detect').warnTaskUsage(cfg.rootDir);
  const { bsconfigPath, stagingBuild } = writeBsConfig(cfg, 'headless', netCtx ? (netCtx.net === undefined && netCtx.state === undefined ? { net: netCtx } : { instrument: netCtx }) : {});

  // 1. Build (transpile + inject Rooibos runtime; coverage off).
  const bsc = resolveBin('brighterscript', 'bsc');
  const build = spawnSync(process.execPath, [bsc, '--project', bsconfigPath], { encoding: 'utf8' });
  if (build.status !== 0) {
    process.stdout.write(build.stdout || '');
    process.stderr.write(build.stderr || '');
    console.error('\n[brighttest] build failed');
    return 1;
  }

  // 2. Collect compiled source .brs (skip components/ — SG-only). A file declaring Main keeps its helpers; only its Main is renamed.
  const srcDir = path.join(stagingBuild, 'source');
  const files = listBrs(srcDir);
  for (const f of files) neutralizeMain(f);
  if (files.length === 0) {
    console.error('[brighttest] no compiled source found — is your test project set up? (source/, specs)');
    return 1;
  }

  // 3. Run headlessly on the brs-node simulator (its parser handles the Rooibos runtime).
  //    Watchdog: an infinite loop in a test would otherwise hang CI forever.
  const timeoutMs = (opts.timeout || 300) * 1000; // default 5 min (headless is fast)
  const brsCli = engineBin('brsNode', cfg);
  // The engine always gets the staged build as its package root (`-r`), so `pkg:/` files (e.g. csfake/*.xml store
  // fixtures) resolve and the staged manifest (`bs_const=BT_AGENT=true`, which the generated BT_config.brs needs)
  // is read. Root-relative file paths are then required, so the driver is copied into the staging root.
  // The engine's CLI has no device-identity flag. With a `deviceInfo` block (COV-02) the run goes through
  // lib/engine-run.js (the engine API); without one it uses `brs-cli -n`. Both get the package root via runArgs.
  const engineCmd = cfg.deviceInfo
    ? [ENGINE_RUN, enginePackageMain('brsNode', cfg), JSON.stringify(toEngineDeviceInfo(cfg.deviceInfo))]
    : [brsCli, '-n'];
  const runArgs = rootedRunArgs(stagingBuild, files);
  const res = await spawnCapture(process.execPath, [...engineCmd, ...runArgs], { timeout: timeoutMs });
  if ((res.error && res.error.code === 'ETIMEDOUT') || res.signal === 'SIGKILL') {
    console.error(`\n[brighttest] headless run timed out after ${opts.timeout || 300}s (possible infinite loop in a test).`);
    return 1;
  }
  const stdout = (res.stdout || '') + (res.stderr || '');

  // 4. Parse driver output.
  const parsed = parseDriverOutput(stdout);
  for (const e of parsed.entries) {
    if (e.kind === 'pass') console.log('  ✓ ' + e.name);
    else if (e.kind === 'fail') console.log('  ✗ ' + e.name + '  — ' + e.msg);
    else console.log('  ○ ' + e.name);
  }
  const { cases, passed, failed, skipped, sawResult } = parsed;

  if (!sawResult) {
    console.error('\n[brighttest] headless run produced no result. Interpreter output tail:');
    console.error(stdout.split('\n').slice(-20).join('\n'));
    return 1;
  }

  // 5. JUnit report.
  if (opts.junit) {
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="brighttest" tests="${cases.length}" failures="${failed}">\n` +
      `    <properties><property name="brighttest.lane" value="headless"/></properties>\n` +
      cases.map((c) => c.ok
        ? `    <testcase name="${xmlEscape(c.name)}"/>\n`
        : `    <testcase name="${xmlEscape(c.name)}">\n      <failure>${xmlEscape(c.msg || '')}</failure>\n    </testcase>\n`
      ).join('') +
      `  </testsuite>\n</testsuites>\n`;
    fs.mkdirSync(path.dirname(path.resolve(opts.junit)), { recursive: true });
    fs.writeFileSync(path.resolve(opts.junit), xml);
    console.log(`\nJUnit report: ${opts.junit}`);
  }

  // Failure summary — list each failed test with its reason so it's not buried in the pass list.
  const on = !!process.stdout.isTTY;
  const col = (a, b) => (s) => (on ? `\x1b[${a}m${s}\x1b[${b}m` : String(s));
  const red = col(31, 39), bold = col(1, 22), yellow = col(33, 39), dim = col(2, 22);
  const fails = cases.filter((t) => !t.ok);
  if (fails.length) {
    console.log('\n' + red(bold(`  Failures (${fails.length})`)));
    for (const f of fails) {
      console.log('\n  ' + red('✗ ') + bold(f.name));
      if (f.msg) console.log('    ' + yellow(f.msg));
    }
  }

  const skipNote = skipped > 0 ? dim(` · ${skipped} @SGNode skipped (--no-sgnode)`) : '';
  console.log('\n' + '─'.repeat(52));
  console.log(`  brighttest (headless): ${passed} passed, ${failed} failed${skipNote}`);
  console.log('─'.repeat(52));
  return failed > 0 ? 1 : 0;
}

// The instrument hub (ADR 0016) runs in-process for the whole headless run under localLease() (always held).
// It starts before the run's first request and stops afterwards on success, failure and thrown error. A hub
// that cannot start (e.g. no loopback listener) warns and never changes the run's inputs or result.
// `net` (optional, NET-N-T5): { token, proxy } from instrument/net-headless.js; the hub then mounts the proxy.
async function withHub(fn, { startHub, localLease } = require('./instrument/hub'), net = null) {
  let hub = null;
  try {
    hub = await startHub({
      host: '127.0.0.1', port: 0, mode: 'headless', lease: localLease(),
      tokens: [net ? net.token : require('crypto').randomBytes(16).toString('hex')],
      ...(net && net.proxy ? { netProxy: net.proxy } : {}),
    });
  } catch (e) {
    console.error(`[brighttest] instrument hub not started: ${e.message}`);
  }
  try {
    return await fn(hub);
  } finally {
    if (hub) await hub.stop();
  }
}

// Resolves the headless instrument block for this run. null when the run ignores it (opts._noInstrument: the
// cross-check headless leg) or when it is not enabled. Throws InstrumentConfigError on a bad block.
const warned = new Set();
function resolveInstrument(cfg, opts, warn = false) {
  if (opts._noInstrument) return null;
  const r = require('./config').resolveHeadlessInstrument(cfg, opts);
  if (r.warning && warn && !warned.has(r.warning)) {
    warned.add(r.warning);
    console.error(`[brighttest] instrument: ${r.warning} (ignored: instrument is not enabled for this run)`);
  }
  return r.enabled ? r : null;
}

// True when a headless run needs the hub (net, or instrument.enabled). A bad block counts as wanted so that
// runWithNet reports it.
function instrumentWanted(cfg, opts) {
  if (require('./instrument/net-headless').isActive(cfg, opts)) return true;
  try { return !!resolveInstrument(cfg, opts); } catch (e) { return true; }
}

// Runs `inner(ctx)` under the hub. When the run uses `net` (flags, config fixtures or BTNet_ specs) the hub also
// serves the net proxy and ctx = { token, host, port } feeds the build; the run NDJSON / HAR are written after.
// With instrument.enabled the ctx also carries { net, state } and the build adds the state agent.
async function runWithNet(cfg, opts, deps, inner) {
  const netHeadless = require('./instrument/net-headless');
  const { InstrumentConfigError } = require('./config');
  let inst = null;
  try { inst = resolveInstrument(cfg, opts, true); } catch (e) {
    if (e instanceof InstrumentConfigError) { console.error(`[brighttest] instrument: ${e.message}`); return 2; }
    throw e;
  }
  // The default lane runs no SceneGraph with --no-sgnode, so the state agent has nowhere to live: refuse before the hub starts.
  if (inst && inst.state && opts.noSgnode && !opts.coverage) {
    console.error('[brighttest] --no-sgnode runs no SceneGraph; the instrument state agent needs a scene lane (drop --no-sgnode or set instrument.state to false)');
    return 2;
  }
  let net = null;
  try { net = netHeadless.prepare(cfg, opts); } catch (e) {
    if (e && e.name === 'NetRuleError') { console.error(`[brighttest] net: ${e.message}`); return 2; }
    throw e;
  }
  // Instrumented run: the token is the net token when net is active, else a fresh one that is both hub token and baked token.
  const token = net ? net.token : require('crypto').randomBytes(16).toString('hex');
  try {
    return await withHub(async (hub) => {
      if (net && !hub) { console.error('[brighttest] net: the instrument hub could not start; network fixtures need it'); return 1; }
      if (inst && !hub) { console.error('[brighttest] instrument: the instrument hub could not start; the instrumented build needs it'); return 1; }
      if (inst) return inner({ token, host: hub.host, port: hub.port, net: !!net, state: inst.state });
      return inner(net ? net.ctx(hub) : undefined);
    }, deps, net || (inst ? { token } : null));
  } finally {
    if (net) net.finish();
  }
}

function run(cfg, opts, deps) {
  return runWithNet(cfg, opts, deps, (netCtx) => runSuite(cfg, opts, netCtx));
}

module.exports = { parseDriverOutput, rootedRunArgs, forceSplashZero, run, runSuite, withHub, instrumentWanted, runWithNet, spawnCapture };
