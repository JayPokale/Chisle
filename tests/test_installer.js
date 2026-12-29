#!/usr/bin/env node
// Integration tests for bin/install.js — runs the real CLI against temp dirs.
// Covers the no-shell-out paths: project rule install, dry-run, list, idempotency.
// Run: node --test tests/test_installer.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const CLI = path.join(__dirname, '..', 'bin', 'install.js');

function runCLI(args, { cwd, env } = {}) {
  try {
    const out = execFileSync(process.execPath, [CLI, ...args, '--no-color'], {
      cwd: cwd || process.cwd(), encoding: 'utf8', timeout: 10000,
      env: env ? { ...process.env, ...env } : process.env,
    });
    return { status: 0, out };
  } catch (e) {
    return { status: e.status ?? 1, out: (e.stdout || '') + (e.stderr || '') };
  }
}

test('--help lists all agents', () => {
  const { out } = runCLI(['--help']);
  for (const id of ['claude', 'pi', 'gemini', 'codex', 'cursor', 'windsurf', 'cline', 'kiro', 'copilot', 'antigravity']) {
    assert.match(out, new RegExp(id));
  }
});

test('--list shows detection marks without installing', () => {
  const { out } = runCLI(['--list']);
  assert.match(out, /Claude Code/);
  assert.match(out, /project-scoped/);
});

test('unknown flag exits 2', () => {
  const { status, out } = runCLI(['--frobnicate']);
  assert.equal(status, 2);
  assert.match(out, /unknown flag/);
});

test('--only with bad agent exits 2', () => {
  const { status } = runCLI(['--only', 'notanagent']);
  assert.equal(status, 2);
});

test('project rule install writes into CWD, is idempotent, --force overwrites', () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-proj-'));

  // First install
  let r = runCLI(['--only', 'cursor'], { cwd: proj });
  const ruleFile = path.join(proj, '.cursor', 'rules', 'chisle.mdc');
  assert.ok(fs.existsSync(ruleFile), 'rule file created in project');
  assert.match(r.out, /installed:/);

  // Second install — idempotent skip
  r = runCLI(['--only', 'cursor'], { cwd: proj });
  assert.match(r.out, /already in this project/);

  // Tamper, then --force restores
  fs.writeFileSync(ruleFile, 'TAMPERED');
  r = runCLI(['--only', 'cursor', '--force'], { cwd: proj });
  assert.notEqual(fs.readFileSync(ruleFile, 'utf8'), 'TAMPERED');

  fs.rmSync(proj, { recursive: true, force: true });
});

test('Antigravity rule lands in .agents/rules as an always-on workspace rule', () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-proj-'));
  const r = runCLI(['--only', 'antigravity'], { cwd: proj });
  const ruleFile = path.join(proj, '.agents', 'rules', 'chisle.md');
  const hooksFile = path.join(proj, '.agents', 'hooks.json');
  assert.match(r.out, /installed:/);
  // Antigravity ignores a workspace rule without a `trigger` in its frontmatter.
  assert.match(fs.readFileSync(ruleFile, 'utf8'), /^---\ntrigger: always_on\n/);
  const hooks = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
  assert.equal(hooks.chisle.PreToolUse[0].matcher, 'run_command');
  assert.equal(hooks.chisle.PreToolUse[0].hooks[0].command, 'node ./chisle-hooks/chisle-run.js');
  const installedRunner = path.join(proj, '.agents', 'chisle-hooks', 'chisle-run.js');
  assert.ok(fs.existsSync(installedRunner));
  if (process.platform !== 'win32') {
    const hookRes = execFileSync(process.execPath, [installedRunner], {
      input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'npm test' } } }),
      encoding: 'utf8',
      env: { ...process.env, CHISLE_DEFAULT_MODE: 'on', CHISLE_COMPRESS_WRAP: '1' },
    });
    const parsed = JSON.parse(hookRes);
    assert.equal(parsed.decision, 'ask');
    assert.ok(parsed.overwrite.CommandLine.endsWith(' -- npm test'));
  }
  const u = runCLI(['--uninstall', '--only', 'antigravity'], { cwd: proj });
  assert.equal(u.status, 0);
  assert.equal(fs.existsSync(hooksFile), false);
  assert.equal(fs.existsSync(path.join(proj, '.agents', 'chisle-hooks')), false);
  fs.rmSync(proj, { recursive: true, force: true });
});

test('Antigravity installer merges existing hooks.json and hooks.chisle, self-heals stale commands, and rejects invalid or non-object hooks.json without partial writes', () => {
  const proj1 = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-agy-merge-'));
  fs.mkdirSync(path.join(proj1, '.agents'), { recursive: true });
  const hooksFile1 = path.join(proj1, '.agents', 'hooks.json');
  fs.writeFileSync(hooksFile1, JSON.stringify({
    custom: { PostToolUse: [] },
    chisle: {
      PostToolUse: [{ matcher: 'view_file', hooks: [] }],
      PreToolUse: [
        { matcher: 'other', hooks: [] },
        { matcher: 'run_command', hooks: [{ type: 'command', command: 'echo sibling' }, { type: 'command', command: 'node /stale/chisle-hooks/chisle-run.js' }] },
      ],
    },
  }));
  const r1 = runCLI(['--only', 'antigravity'], { cwd: proj1 });
  assert.equal(r1.status, 0);
  const merged = JSON.parse(fs.readFileSync(hooksFile1, 'utf8'));
  assert.deepEqual(merged.custom, { PostToolUse: [] });
  assert.deepEqual(merged.chisle.PostToolUse, [{ matcher: 'view_file', hooks: [] }]);
  assert.equal(merged.chisle.PreToolUse.length, 2);
  assert.equal(merged.chisle.PreToolUse[0].matcher, 'other');
  assert.equal(merged.chisle.PreToolUse[1].hooks[0].command, 'echo sibling');
  assert.equal(merged.chisle.PreToolUse[1].hooks[1].command, 'node ./chisle-hooks/chisle-run.js');

  const u1 = runCLI(['--uninstall', '--only', 'antigravity'], { cwd: proj1 });
  assert.equal(u1.status, 0);
  assert.equal(fs.existsSync(path.join(proj1, '.agents', 'chisle-hooks')), false);
  const afterUninstall = JSON.parse(fs.readFileSync(hooksFile1, 'utf8'));
  assert.deepEqual(afterUninstall.custom, { PostToolUse: [] });
  assert.deepEqual(afterUninstall.chisle.PostToolUse, [{ matcher: 'view_file', hooks: [] }]);
  assert.equal(afterUninstall.chisle.PreToolUse.length, 2);
  assert.equal(afterUninstall.chisle.PreToolUse[0].matcher, 'other');
  assert.deepEqual(afterUninstall.chisle.PreToolUse[1].hooks, [{ type: 'command', command: 'echo sibling' }]);
  fs.rmSync(proj1, { recursive: true, force: true });

  for (const bad of ['{bad json', '[]']) {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-agy-bad-'));
    fs.mkdirSync(path.join(proj, '.agents'), { recursive: true });
    const hooksFile = path.join(proj, '.agents', 'hooks.json');
    fs.writeFileSync(hooksFile, bad);
    const r = runCLI(['--only', 'antigravity'], { cwd: proj });
    assert.equal(r.status, 1);
    assert.equal(fs.readFileSync(hooksFile, 'utf8'), bad);
    assert.equal(fs.existsSync(path.join(proj, '.agents', 'rules', 'chisle.md')), false);
    assert.equal(fs.existsSync(path.join(proj, '.agents', 'chisle-hooks')), false);
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('Pi package manifest ships extension and skill', () => {
  const pkg = require('../package.json');
  assert.deepEqual(pkg.pi.extensions, ['./pi-extension/index.js']);
  assert.deepEqual(pkg.pi.skills, ['./skills']);
  assert.ok(pkg.files.includes('pi-extension/'));
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'pi-extension', 'index.js')));
});

test('OMP manifest points at a .cjs entry resolving to the same factory', () => {
  // OMP classifies a CommonJS entry named .js as ESM, so module.exports never
  // reaches the default export and its factory lookup fails. Only the entry
  // filename matters: a required .js dependency is classified correctly.
  // Resolution is `pkg.omp ?? pkg.pi`, so Pi keeps loading index.js and
  // nothing double-loads.
  const pkg = require('../package.json');
  assert.deepEqual(pkg.omp.extensions, ['./pi-extension/index.cjs']);
  assert.deepEqual(pkg.omp.skills, ['./skills']);
  assert.ok(pkg.files.includes('pi-extension/'));
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'pi-extension', 'index.cjs')));
  assert.equal(require('../pi-extension/index.cjs'), require('../pi-extension/index.js'));
});

test('dry-run changes nothing on disk', () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-dry-'));
  runCLI(['--only', 'cline', '--dry-run'], { cwd: proj });
  assert.ok(!fs.existsSync(path.join(proj, '.clinerules')), 'dry-run wrote nothing');
  fs.rmSync(proj, { recursive: true, force: true });
});

test('Pi install, dry-run, and uninstall delegate settings changes to Pi', { skip: process.platform === 'win32' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-pi-home-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-pi-bin-'));
  const log = path.join(home, 'pi.log');
  const list = path.join(home, 'pi-list.txt');
  const settings = path.join(home, '.pi', 'agent', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ theme: 'dark', packages: ['npm:foreign'] }));
  const fake = path.join(binDir, 'pi');
  fs.writeFileSync(fake, '#!/bin/sh\necho "$@" >> "$PI_LOG"\n[ "$1" = list ] && cat "$PI_LIST"\nexit 0\n', { mode: 0o755 });
  const env = {
    HOME: home,
    PATH: binDir + path.delimiter + process.env.PATH,
    PI_LOG: log,
    PI_LIST: list,
  };

  let result = runCLI(['--only', 'pi'], { env });
  assert.match(result.out, /Pi detected/);
  assert.match(fs.readFileSync(log, 'utf8'), /^list\ninstall npm:chisle\n$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), { theme: 'dark', packages: ['npm:foreign'] },
    'installer edited Pi settings instead of delegating to Pi');

  fs.writeFileSync(list, 'User packages:\n  npm:chisle@3.0.0\n');
  fs.writeFileSync(log, '');
  result = runCLI(['--only', 'pi'], { env });
  assert.match(result.out, /already installed/);
  assert.equal(fs.readFileSync(log, 'utf8'), 'list\n');

  fs.writeFileSync(list, '');
  fs.writeFileSync(log, '');
  result = runCLI(['--only', 'pi', '--dry-run'], { env });
  assert.match(result.out, /would run: pi install npm:chisle/);
  assert.equal(fs.readFileSync(log, 'utf8'), 'list\n', 'dry-run invoked mutating Pi command');

  fs.writeFileSync(log, '');
  fs.writeFileSync(list, 'User packages:\n  npm:chisle@3.0.0\n');
  result = runCLI(['--uninstall', '--only', 'pi'], { env });
  assert.match(result.out, /Uninstalled/);
  assert.match(fs.readFileSync(log, 'utf8'), /^list\nremove npm:chisle\n$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), { theme: 'dark', packages: ['npm:foreign'] },
    'uninstaller edited unrelated Pi settings');

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(binDir, { recursive: true, force: true });
});

test('standalone Claude hook wiring merges + uninstalls cleanly', () => {
  // Drive the standalone path by pointing --config-dir at a temp dir and using
  // --only claude. Uninstall must stay scoped (#39): without --only it removes
  // every host's integration, and with a real `claude` on PATH it would run
  // `claude plugin uninstall` against the live install. So: empty PATH, temp HOME.
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-cfg-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-home-'));
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-nopath-'));
  const env = { HOME: home, USERPROFILE: home, PATH: emptyBin };
  // Pre-seed a user settings.json with foreign content to protect.
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ model: 'opus' }, null, 2));

  runCLI(['--only', 'claude', '--config-dir', cfg, '--dry-run'], { env });
  // Dry-run must not have altered the seeded file.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cfg, 'settings.json'), 'utf8')), { model: 'opus' });

  // Uninstall against the same dir must not corrupt the foreign settings.
  runCLI(['--uninstall', '--only', 'claude', '--config-dir', cfg], { env });
  const after = JSON.parse(fs.readFileSync(path.join(cfg, 'settings.json'), 'utf8'));
  assert.equal(after.model, 'opus', 'foreign settings preserved through uninstall');

  for (const d of [cfg, home, emptyBin]) fs.rmSync(d, { recursive: true, force: true });
});

test('star prompt: never asked, never written, never calls gh without a terminal', { skip: process.platform === 'win32' }, () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-cfg-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-home-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-gh-'));
  const log = path.join(bin, 'gh.log');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "$*" >> "${log}"\n`, { mode: 0o755 });
  const env = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, 'xdg'), PATH: bin, CI: '' };
  const { status, out } = runCLI(['--only', 'claude', '--config-dir', cfg], { env });
  assert.equal(status, 0);
  assert.doesNotMatch(out, /\[l\]ater/);
  assert.match(out, /a star helps others find it: https:\/\/github\.com\/JayPokale\/Chisle/);
  assert.equal(fs.existsSync(log), false, 'gh never called');
  assert.equal(fs.existsSync(path.join(home, 'xdg', 'chisle', 'config.json')), false, 'nothing saved');
  for (const d of [cfg, home, bin]) fs.rmSync(d, { recursive: true, force: true });
});

// Regression for #4: the plugin path and the standalone path both registering
// the hooks made two copies run per tool call, and the shared dedup state file
// then reported first-seen output as a duplicate of itself.
test('REGRESSION: plugin path removes leftover standalone hook entries', { skip: process.platform === 'win32' }, () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-conv-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-fakebin-'));
  // A `claude` that reports the plugin as installed, so installClaude() takes
  // the plugin branch without shelling out to a real marketplace.
  const fake = path.join(binDir, 'claude');
  fs.writeFileSync(fake, '#!/bin/sh\necho chisle\nexit 0\n', { mode: 0o755 });

  // Seed the state an affected machine is in: standalone wiring plus a foreign
  // hook that must survive.
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({
    model: 'opus',
    hooks: {
      PostToolUse: [
        { hooks: [{ type: 'command', command: 'node ~/.claude/chisle-hooks/chisle-compress-output.js' }] },
        { hooks: [{ type: 'command', command: 'node ~/.claude/other/keep-me.js' }] },
      ],
    },
  }, null, 2));

  const env = { PATH: binDir + path.delimiter + process.env.PATH };
  runCLI(['--only', 'claude', '--config-dir', cfg], { env });

  const after = JSON.parse(fs.readFileSync(path.join(cfg, 'settings.json'), 'utf8'));
  const cmds = ((after.hooks && after.hooks.PostToolUse) || [])
    .flatMap(e => (e.hooks || []).map(h => h.command));
  assert.ok(!cmds.some(c => c.includes('chisle-')), 'standalone chisle hook still registered');
  assert.ok(cmds.some(c => c.includes('keep-me.js')), 'foreign hook removed');
  assert.equal(after.model, 'opus');

  fs.rmSync(cfg, { recursive: true, force: true });
  fs.rmSync(binDir, { recursive: true, force: true });
});

// ── --stats ─────────────────────────────────────────────────────────────────
// The ledger is written by the compressor hook, so these tests seed it directly
// and assert the CLI reports what is actually there, never an estimate.

test('--stats reports the ledger and changes nothing', () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-stats-'));
  const ledger = path.join(cfg, '.chisle-compress-stats.json');
  fs.writeFileSync(ledger, JSON.stringify({ savedChars: 88967, events: 18 }));
  const before = fs.readFileSync(ledger, 'utf8');

  const r = runCLI(['--stats', '--config-dir', cfg]);
  assert.equal(r.status, 0);
  assert.match(r.out, /88,967 chars/);
  assert.match(r.out, /22,241 tokens/);   // chars / 4, floored
  assert.match(r.out, /18 compressed/);
  assert.equal(fs.readFileSync(ledger, 'utf8'), before, '--stats must be read-only');
  assert.equal(fs.readdirSync(cfg).length, 1, '--stats must not create files');

  fs.rmSync(cfg, { recursive: true, force: true });
});

test('--stats says so plainly when nothing has been recorded', () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-stats-empty-'));
  const r = runCLI(['--stats', '--config-dir', cfg]);
  assert.equal(r.status, 0);
  assert.match(r.out, /no compression recorded yet/);
  assert.doesNotMatch(r.out, /NaN|undefined/);
  fs.rmSync(cfg, { recursive: true, force: true });
});

test('--stats survives a corrupt or hostile ledger', () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-stats-bad-'));
  for (const junk of ['{', 'null', '{"savedChars":"lots","events":3}', '[]']) {
    fs.writeFileSync(path.join(cfg, '.chisle-compress-stats.json'), junk);
    const r = runCLI(['--stats', '--config-dir', cfg]);
    assert.equal(r.status, 0, `crashed on ${junk}`);
    assert.match(r.out, /no compression recorded yet/, `trusted ${junk}`);
  }
  fs.rmSync(cfg, { recursive: true, force: true });
});

test('--stats refuses to follow a symlinked ledger', { skip: process.platform === 'win32' }, () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-stats-link-'));
  const real = path.join(cfg, 'elsewhere.json');
  fs.writeFileSync(real, JSON.stringify({ savedChars: 99999, events: 7 }));
  fs.symlinkSync(real, path.join(cfg, '.chisle-compress-stats.json'));

  const r = runCLI(['--stats', '--config-dir', cfg]);
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.out, /99,999/, 'followed a symlink');
  fs.rmSync(cfg, { recursive: true, force: true });
});

test('--help and --list advertise --stats', () => {
  assert.match(runCLI(['--help']).out, /--stats/);
});

// ── --update ────────────────────────────────────────────────────────────────
// The bug this flag exists for: `npx chisle` skips whatever is already there,
// so the documented upgrade command reported success and changed nothing.

test('--update refreshes an installed Pi package instead of skipping it', { skip: process.platform === 'win32' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-upd-home-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-upd-bin-'));
  const log = path.join(home, 'pi.log');
  const list = path.join(home, 'pi-list.txt');
  fs.writeFileSync(list, 'User packages:\n  npm:chisle@3.0.0\n');
  fs.writeFileSync(path.join(binDir, 'pi'),
    '#!/bin/sh\necho "$@" >> "$PI_LOG"\n[ "$1" = list ] && cat "$PI_LIST"\nexit 0\n', { mode: 0o755 });
  const env = { HOME: home, PATH: binDir + path.delimiter + process.env.PATH, PI_LOG: log, PI_LIST: list };

  // plain install: sees it, leaves it alone
  const plain = runCLI(['--only', 'pi'], { env });
  assert.match(plain.out, /already installed/);

  // update: reinstalls the same agent
  fs.writeFileSync(log, '');
  const upd = runCLI(['--only', 'pi', '--update'], { env });
  assert.match(upd.out, /Chisle updater/);
  assert.doesNotMatch(upd.out, /already installed/);
  assert.match(fs.readFileSync(log, 'utf8'), /install npm:chisle/, '--update did not reinstall');

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(binDir, { recursive: true, force: true });
});

test('--update installs nothing new and says why', { skip: process.platform === 'win32' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-upd-none-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-upd-none-bin-'));
  const log = path.join(home, 'pi.log');
  const list = path.join(home, 'pi-list.txt');
  fs.writeFileSync(list, 'User packages:\n  npm:something-else@1.0.0\n');
  fs.writeFileSync(path.join(binDir, 'pi'),
    '#!/bin/sh\necho "$@" >> "$PI_LOG"\n[ "$1" = list ] && cat "$PI_LIST"\nexit 0\n', { mode: 0o755 });
  const env = { HOME: home, PATH: binDir + path.delimiter + process.env.PATH, PI_LOG: log, PI_LIST: list };

  const r = runCLI(['--only', 'pi', '--update'], { env });
  assert.match(r.out, /Nothing to update/);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /install/, '--update installed an absent agent');

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(binDir, { recursive: true, force: true });
});

test('--update refreshes a project rule file in place', () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-upd-proj-'));
  const rule = path.join(proj, '.clinerules', 'chisle.md');

  runCLI(['--only', 'cline'], { cwd: proj });
  assert.ok(fs.existsSync(rule));
  fs.writeFileSync(rule, 'stale copy from an older release\n');

  const r = runCLI(['--only', 'cline', '--update'], { cwd: proj });
  assert.match(r.out, /Chisle updater/);
  assert.doesNotMatch(fs.readFileSync(rule, 'utf8'), /stale copy/, '--update left a stale rule file');

  fs.rmSync(proj, { recursive: true, force: true });
});

test('--update is read-only under --dry-run', { skip: process.platform === 'win32' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-upd-dry-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-upd-dry-bin-'));
  const log = path.join(home, 'pi.log');
  const list = path.join(home, 'pi-list.txt');
  fs.writeFileSync(list, 'User packages:\n  npm:chisle@3.0.0\n');
  fs.writeFileSync(path.join(binDir, 'pi'),
    '#!/bin/sh\necho "$@" >> "$PI_LOG"\n[ "$1" = list ] && cat "$PI_LIST"\nexit 0\n', { mode: 0o755 });
  const env = { HOME: home, PATH: binDir + path.delimiter + process.env.PATH, PI_LOG: log, PI_LIST: list };

  const r = runCLI(['--only', 'pi', '--update', '--dry-run'], { env });
  assert.match(r.out, /would run: pi install npm:chisle/);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /install/, 'dry-run mutated');

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(binDir, { recursive: true, force: true });
});

test('--help advertises --update', () => {
  assert.match(runCLI(['--help']).out, /--update/);
});
// ── OpenCode + Hermes ────────────────────────────────────────────────────────
// Global agents. CHISLE_HOME redirects the home dir so tests never touch
// the real ~/.config/opencode or ~/.hermes. Runs on win32 too (no shell).

function mkHome() { return fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-home-')); }

// Empty PATH: no opencode found means the v1 layout, even when the developer
// has OpenCode v2 installed. Tests that need a version pass fakeOpencode().
function isolatedOpencodeEnv(home, extra) {
  return { CHISLE_HOME: home, XDG_CONFIG_HOME: '', OPENCODE_CONFIG_DIR: '', PATH: '', ...extra };
}

function repoSkill(rel) { return fs.readFileSync(path.join(__dirname, '..', 'skills', rel), 'utf8'); }

function fakeOpencode(home, version) {
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  // Windows only finds a bare `opencode` through PATHEXT, so the stub is a .cmd there.
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(bin, 'opencode.cmd'), `@echo off\r\nif "%1"=="--version" echo ${version}\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, 'opencode'), `#!/bin/sh\n[ "$1" = "--version" ] && printf '${version}\\n'\n`, { mode: 0o755 });
  }
  return bin + path.delimiter + process.env.PATH;
}

test('--help and --list advertise opencode + hermes', () => {
  assert.match(runCLI(['--help']).out, /opencode/);
  assert.match(runCLI(['--help']).out, /hermes/);
  assert.match(runCLI(['--list']).out, /OpenCode/);
  assert.match(runCLI(['--list']).out, /Hermes/);
});

test('opencode v1 installation layout remains unchanged', () => {
  const home = mkHome();
  const root = path.join(home, '.config', 'opencode');
  const env = isolatedOpencodeEnv(home, { PATH: fakeOpencode(home, '1.19.5') });
  try {
    const staleV2 = path.join(root, 'plugins', 'chisle');
    fs.mkdirSync(staleV2, { recursive: true });
    fs.writeFileSync(path.join(staleV2, 'index.js'), 'stale v2');
    let result = runCLI(['--only', 'opencode'], { env });
    assert.equal(result.status, 0, result.out);
    assert.ok(fs.existsSync(path.join(root, 'plugins', 'chisle.js')));
    assert.equal(fs.existsSync(staleV2), false);
    assert.ok(fs.existsSync(path.join(root, 'plugins', 'chisle-hooks', 'chisle-compress-output.js')));
    assert.equal(fs.existsSync(path.join(root, 'plugins', 'chisle')), false);

    result = runCLI(['--only', 'opencode', '--update'], { env });
    assert.equal(result.status, 0, result.out);
    assert.ok(fs.existsSync(path.join(root, 'plugins', 'chisle.js')));

    result = runCLI(['--uninstall', '--only', 'opencode'], { env });
    assert.equal(result.status, 0, result.out);
    assert.equal(fs.existsSync(path.join(root, 'plugins', 'chisle.js')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('opencode v2 install, update, dry-run, and uninstall use the v2 plugin directory', () => {
  const home = mkHome();
  const root = path.join(home, '.config', 'opencode');
  const env = isolatedOpencodeEnv(home, { PATH: fakeOpencode(home, '2.2.2') });
  const plugin = path.join(root, 'plugins', 'chisle');
  try {
    let result = runCLI(['--only', 'opencode', '--dry-run'], { env });
    assert.equal(result.status, 0, result.out);
    assert.match(result.out, /plugins.*chisle/);
    assert.deepEqual(fs.readdirSync(home), ['bin']);

    const legacy = path.join(root, 'plugins');
    fs.mkdirSync(path.join(legacy, 'chisle-hooks'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'chisle.js'), 'legacy');
    result = runCLI(['--only', 'opencode'], { env });
    assert.equal(result.status, 0, result.out);
    assert.ok(fs.existsSync(path.join(plugin, 'index.js')));
    assert.equal(fs.existsSync(path.join(legacy, 'chisle.js')), false);
    assert.equal(fs.existsSync(path.join(legacy, 'chisle-hooks')), false);
    assert.ok(fs.existsSync(path.join(plugin, 'chisle-hooks', 'chisle-compress-output.js')));
    assert.equal(fs.existsSync(path.join(root, 'plugins', 'chisle.js')), false);

    fs.writeFileSync(path.join(plugin, 'index.js'), 'STALE');
    result = runCLI(['--only', 'opencode', '--update'], { env });
    assert.equal(result.status, 0, result.out);
    assert.notEqual(fs.readFileSync(path.join(plugin, 'index.js'), 'utf8'), 'STALE');

    result = runCLI(['--uninstall', '--only', 'opencode'], { env });
    assert.equal(result.status, 0, result.out);
    assert.equal(fs.existsSync(plugin), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('installed OpenCode v2 uses its bundled parser and skill', async () => {
  const home = mkHome();
  const root = path.join(home, '.config', 'opencode');
  const env = isolatedOpencodeEnv(home, { PATH: fakeOpencode(home, '2.3.2') });
  const previous = process.env.OPENCODE_CONFIG_DIR;
  try {
    const result = runCLI(['--only', 'opencode'], { env });
    assert.equal(result.status, 0, result.out);
    fs.writeFileSync(path.join(root, 'package.json'), '{ "type": "module" }\n');
    const skillPath = path.join(root, 'skills', 'chisle', 'SKILL.md');
    const skill = '---\nname: chisle\n---\n# Chisle\nInstalled rules, not repo fallback.\n';
    fs.writeFileSync(skillPath, skill);
    process.env.OPENCODE_CONFIG_DIR = root;
    const setup = require(path.join(root, 'plugins', 'chisle', 'setup.cjs'));
    const hooks = {};
    const storage = new Map();
    const session = { id: 'installed', metadata: { foreign: 7 } };
    const register = async (name, callback) => {
      hooks[name] = callback;
      return { dispose: async () => delete hooks[name] };
    };
    const cleanup = await setup({
      tool: { hook: register }, storage: {
        get: async key => storage.get(key),
        set: async (key, value) => storage.set(key, value),
      }, session: {
        hook: register,
        get: async () => structuredClone(session),
        update: async () => assert.fail('shared metadata must stay untouched'),
      },
    });
    try {
      await hooks.prompt({ sessionID: session.id, prompt: { text: 'normal mode' } });
      assert.equal(storage.get('mode/installed'), 'off');
      assert.deepEqual(session.metadata, { foreign: 7 });
      const body = '# Chisle\nInstalled rules, not repo fallback.';
      for (const kind of ['context', 'compaction', 'generate', 'title']) {
        const event = { sessionID: session.id, system: [
          { type: 'text', text: `User\nInstructions from: ${skillPath}\n${skill.trim()}\nEnd` },
          { type: 'text', text: `User\nInstructions from: ${skillPath}\n${body}\nEnd`, metadata: { experimental: { instructions: [{ key: skillPath, text: body }] } } },
        ], messages: [] };
        await hooks[kind](event);
        assert.deepEqual(event.system.map(part => part.text), ['User\n\nEnd', 'User\n\nEnd']);
      }
    } finally {
      await cleanup();
    }
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('opencode install appends fenced ruleset, preserves user content, copies skills', () => {
  const home = mkHome();
  const env = isolatedOpencodeEnv(home);
  const agents = path.join(home, '.config', 'opencode', 'AGENTS.md');
  const skills = path.join(home, '.config', 'opencode', 'skills');
  fs.mkdirSync(path.dirname(agents), { recursive: true });
  fs.writeFileSync(agents, '# my setup\n\nmy instructions.\n');

  const r = runCLI(['--only', 'opencode'], { env });
  assert.match(r.out, /installed:/);
  const txt = fs.readFileSync(agents, 'utf8');
  assert.ok(txt.startsWith('# my setup\n\nmy instructions.\n'), 'user instructions moved or clobbered');
  assert.ok(txt.includes('<!-- chisle-begin -->') && txt.includes('<!-- chisle-end -->'));
  assert.equal(txt.indexOf('<!-- chisle-begin -->'), txt.lastIndexOf('<!-- chisle-begin -->'), 'fence duplicated');
  for (const s of ['chisle', 'chisle-audit', 'chisle-help', 'chisle-review']) {
    assert.equal(fs.readFileSync(path.join(skills, s, 'SKILL.md'), 'utf8'), repoSkill(s + '/SKILL.md'), s + ' not verbatim');
  }

  // Compression plugin + its zero-dep core land in plugins/.
  const plugins = path.join(home, '.config', 'opencode', 'plugins');
  assert.ok(fs.existsSync(path.join(plugins, 'chisle.js')), 'plugin not installed');
  assert.ok(fs.existsSync(path.join(plugins, 'chisle-hooks', 'chisle-compress-output.js')), 'compressor core not installed');
  assert.ok(fs.existsSync(path.join(plugins, 'chisle-hooks', 'chisle-config.js')), 'config core not installed');
  // The CJS core must stay CJS even though OpenCode's config dir is type:module,
  // which would otherwise propagate down and kill it on its first `require`.
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(plugins, 'chisle-hooks', 'package.json'), 'utf8')).type,
    'commonjs', 'compressor core not pinned to commonjs');

  // Second run: ruleset skipped, never duplicated; skills refreshed.
  const r2 = runCLI(['--only', 'opencode'], { env });
  assert.match(r2.out, /already contains chisle ruleset/);
  const txt2 = fs.readFileSync(agents, 'utf8');
  assert.equal(txt2.indexOf('<!-- chisle-begin -->'), txt2.lastIndexOf('<!-- chisle-begin -->'));
  assert.ok(txt2.startsWith('# my setup'), 'reinstall moved user content');

  // Stale fence refreshes under --update, user content survives.
  fs.writeFileSync(agents, txt2.replace(/# Chisle[\s\S]*<!-- chisle-end -->/, 'STALE\n<!-- chisle-end -->'));
  runCLI(['--only', 'opencode', '--update'], { env });
  const txt3 = fs.readFileSync(agents, 'utf8');
  assert.doesNotMatch(txt3, /STALE/);
  assert.ok(txt3.startsWith('# my setup'), 'update moved user content');

  // Uninstall removes the block + owned skills, restores user content.
  fs.mkdirSync(path.join(skills, 'foreign'), { recursive: true });
  fs.writeFileSync(path.join(skills, 'foreign', 'SKILL.md'), 'not ours');
  const u = runCLI(['--uninstall', '--only', 'opencode'], { env });
  assert.match(u.out, /removed chisle block/);
  const after = fs.readFileSync(agents, 'utf8');
  assert.ok(after.startsWith('# my setup'), 'uninstall ate user content');
  assert.doesNotMatch(after, /chisle-begin/);
  assert.ok(!fs.existsSync(path.join(skills, 'chisle')), 'owned skill left behind');
  assert.equal(fs.readFileSync(path.join(skills, 'foreign', 'SKILL.md'), 'utf8'), 'not ours', 'foreign skill touched');
  assert.ok(!fs.existsSync(path.join(plugins, 'chisle.js')), 'plugin left behind');
  assert.ok(!fs.existsSync(path.join(plugins, 'chisle-hooks')), 'plugin core left behind');

  fs.rmSync(home, { recursive: true, force: true });
});

for (const [name, extra, expected] of [
  ['XDG_CONFIG_HOME', home => ({ XDG_CONFIG_HOME: path.join(home, 'xdg') }), home => path.join(home, 'xdg', 'opencode')],
  ['OPENCODE_CONFIG_DIR', home => ({ XDG_CONFIG_HOME: path.join(home, 'ignored'), OPENCODE_CONFIG_DIR: path.join(home, 'custom') }), home => path.join(home, 'custom')],
]) {
  test(`OpenCode install, update, stats, and uninstall share ${name}`, () => {
    const home = mkHome();
    const root = expected(home);
    const env = isolatedOpencodeEnv(home, extra(home));
    try {
      let r = runCLI(['--only', 'opencode'], { env });
      assert.equal(r.status, 0, r.out);
      const agents = path.join(root, 'AGENTS.md');
      assert.match(fs.readFileSync(agents, 'utf8'), /chisle-begin/);
      assert.ok(fs.existsSync(path.join(root, 'plugins', 'chisle.js')));

      fs.writeFileSync(agents, fs.readFileSync(agents, 'utf8').replace(/# Chisle[\s\S]*<!-- chisle-end -->/, 'STALE\n<!-- chisle-end -->'));
      r = runCLI(['--only', 'opencode', '--update'], { env });
      assert.equal(r.status, 0, r.out);
      assert.doesNotMatch(fs.readFileSync(agents, 'utf8'), /STALE/);

      fs.writeFileSync(path.join(root, '.chisle-compress-stats.json'), JSON.stringify({ savedChars: 1234, events: 2 }));
      r = runCLI(['--stats', '--only', 'opencode'], { env });
      assert.match(r.out, /1,234 chars/);
      fs.mkdirSync(path.join(root, 'chisle-spill'));
      fs.mkdirSync(path.join(root, 'chisle-dedup'));

      r = runCLI(['--uninstall', '--only', 'opencode'], { env });
      assert.equal(r.status, 0, r.out);
      assert.doesNotMatch(fs.readFileSync(agents, 'utf8'), /chisle-begin/);
      assert.equal(fs.existsSync(path.join(root, 'plugins', 'chisle.js')), false);
      assert.equal(fs.existsSync(path.join(root, 'chisle-spill')), false);
      assert.equal(fs.existsSync(path.join(root, 'chisle-dedup')), false);
      assert.equal(fs.existsSync(path.join(root, '.chisle-compress-stats.json')), false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

test('OpenCode directory detection uses the configured root', { skip: process.platform === 'win32' }, () => {
  const home = mkHome();
  const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-empty-path-'));
  const root = path.join(home, 'custom');
  fs.mkdirSync(root);
  try {
    const r = runCLI(['--list'], {
      env: isolatedOpencodeEnv(home, { OPENCODE_CONFIG_DIR: root, PATH: emptyPath }),
    });
    assert.match(r.out, /✓ OpenCode/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(emptyPath, { recursive: true, force: true });
  }
});

test('hermes install copies skills verbatim, uninstall prunes only owned', () => {
  const home = mkHome();
  const env = { CHISLE_HOME: home };
  const skills = path.join(home, '.hermes', 'skills');

  const r = runCLI(['--only', 'hermes'], { env });
  assert.match(r.out, /Hermes Agent detected/);
  for (const s of ['chisle', 'chisle-audit', 'chisle-help', 'chisle-review']) {
    assert.equal(fs.readFileSync(path.join(skills, s, 'SKILL.md'), 'utf8'), repoSkill(s + '/SKILL.md'), s + ' not verbatim');
  }

  fs.mkdirSync(path.join(skills, 'mine'), { recursive: true });
  fs.writeFileSync(path.join(skills, 'mine', 'SKILL.md'), 'mine');
  const u = runCLI(['--uninstall', '--only', 'hermes'], { env });
  assert.match(u.out, /Uninstalled/);
  assert.ok(!fs.existsSync(path.join(skills, 'chisle')));
  assert.equal(fs.readFileSync(path.join(skills, 'mine', 'SKILL.md'), 'utf8'), 'mine');

  fs.rmSync(home, { recursive: true, force: true });
});

test('opencode+hermes dry-run changes nothing on disk', () => {
  const home = mkHome();
  const env = isolatedOpencodeEnv(home);
  runCLI(['--only', 'opencode', '--only', 'hermes', '--dry-run'], { env });
  assert.deepEqual(fs.readdirSync(home), [], 'dry-run wrote into CHISLE_HOME');
  fs.rmSync(home, { recursive: true, force: true });
});

test('a fence missing its end marker is left alone, not truncated', () => {
  // A begin marker with no end marker means a hand edit or a cut-short write.
  // Everything after it is user content of unknown extent, so both refresh and
  // uninstall must refuse. Slicing to the end marker unconditionally would eat
  // the rest of the user's global instructions.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-fence-'));
  const env = isolatedOpencodeEnv(home);
  const body = 'my rules\n\n<!-- chisle-begin -->\nstale\n\nKEEP THIS\n';

  for (const [id, rel] of [['codex', ['.codex', 'AGENTS.md']], ['opencode', ['.config', 'opencode', 'AGENTS.md']]]) {
    const md = path.join(home, ...rel);
    fs.mkdirSync(path.dirname(md), { recursive: true });

    fs.writeFileSync(md, body);
    let r = runCLI(['--only', id, '--force'], { env });
    assert.match(r.out, /no chisle-end/, id + ': no warning');
    assert.equal(fs.readFileSync(md, 'utf8'), body, id + ': --force rewrote a malformed fence');

    fs.writeFileSync(md, body);
    r = runCLI(['--uninstall', '--only', id], { env });
    assert.equal(fs.readFileSync(md, 'utf8'), body, id + ': uninstall ate user content');
  }

  fs.rmSync(home, { recursive: true, force: true });
});
test('uninstall leaves the rest of an instructions file byte-identical', () => {
  const home = mkHome();
  const env = { CHISLE_HOME: home, OPENCODE_CONFIG_DIR: '', XDG_CONFIG_HOME: '', COPILOT_HOME: '' };
  // Blank-line runs inside a code block are the user's.
  const mine = '# Mine\n\n```\na\n\n\n\nb\n```\n';
  for (const [id, rel] of [['codex', ['.codex', 'AGENTS.md']], ['opencode', ['.config', 'opencode', 'AGENTS.md']],
    ['copilot-cli', ['.copilot', 'copilot-instructions.md']]]) {
    const md = path.join(home, ...rel);
    fs.mkdirSync(path.dirname(md), { recursive: true });
    fs.writeFileSync(md, mine);
    runCLI(['--only', id], { env });
    assert.match(fs.readFileSync(md, 'utf8'), /chisle-begin/, id);
    runCLI(['--uninstall', '--only', id], { env });
    assert.equal(fs.readFileSync(md, 'utf8'), mine, id);

    // An unclosed block has no known end: say so, and change nothing.
    const open = mine + '\n<!-- chisle-begin -->\nrules\n\n\n\nmore of mine\n';
    fs.writeFileSync(md, open);
    const r = runCLI(['--uninstall', '--only', id], { env });
    assert.equal(fs.readFileSync(md, 'utf8'), open, id);
    assert.match(r.out, /no chisle-end; leaving it alone/, id);
    assert.doesNotMatch(r.out, /removed chisle block/, id);
  }

  // Other line endings and encodings; one agent is enough, the code is shared.
  const md = path.join(home, '.codex', 'AGENTS.md');
  for (const bytes of ['# Mine', '# Mine\n\n', '# Mine\n\n\n', '# Mine\r\n', '# Mine\r', '\n'].map(s => Buffer.from(s)).concat(
    Buffer.from('# R\xe8gles: caf\xe9\r\n', 'latin1'), Buffer.from('\ufeff# Mine: \u20ac\r\n', 'utf16le'))) {
    fs.writeFileSync(md, bytes);
    runCLI(['--only', 'codex'], { env });
    runCLI(['--only', 'codex', '--force'], { env });
    runCLI(['--uninstall', '--only', 'codex'], { env });
    assert.deepEqual(fs.readFileSync(md), bytes, JSON.stringify(bytes.toString('latin1')));
  }
  // An editor that converts the installed file to CRLF.
  fs.writeFileSync(md, '# Mine\n');
  runCLI(['--only', 'codex'], { env });
  fs.writeFileSync(md, fs.readFileSync(md, 'utf8').replace(/\n/g, '\r\n'));
  runCLI(['--uninstall', '--only', 'codex'], { env });
  assert.equal(fs.readFileSync(md, 'utf8'), '# Mine\r\n');
  fs.rmSync(home, { recursive: true, force: true });
});

test("--update leaves a project's own copilot-instructions.md alone", () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-proj-'));
  const md = path.join(proj, '.github', 'copilot-instructions.md');
  fs.mkdirSync(path.dirname(md));
  for (const own of ['# Team rules\n', '# Team rules\n\n# Chisle\n\nrules\n', 'Team rules\n\n# Chisle\n\nrules\n', '# Chisle\n\nrules\n\n# Team rules\n']) {
    fs.writeFileSync(md, own);
    runCLI(['--only', 'copilot', '--update'], { cwd: proj });
    assert.equal(fs.readFileSync(md, 'utf8'), own);
  }
  fs.writeFileSync(md, '# Chisle\n\nstale copy\n');
  runCLI(['--only', 'copilot', '--update'], { cwd: proj });
  assert.doesNotMatch(fs.readFileSync(md, 'utf8'), /stale copy/);
  fs.rmSync(proj, { recursive: true, force: true });
});

test('uninstall carries on past an instructions file it cannot read', () => {
  const home = mkHome();
  const env = { CHISLE_HOME: home, COPILOT_HOME: '' };
  fs.mkdirSync(path.join(home, '.codex', 'AGENTS.md'), { recursive: true });
  runCLI(['--only', 'copilot-cli'], { env });
  const r = runCLI(['--uninstall', '--only', 'codex', '--only', 'copilot-cli'], { env });
  assert.match(r.out, /cannot read .*AGENTS\.md/);
  assert.ok(!fs.existsSync(path.join(home, '.copilot', 'hooks', 'chisle.json')));
  fs.rmSync(home, { recursive: true, force: true });
});

test('install refuses to replace an instructions file it cannot read', { skip: process.platform === 'win32' || process.getuid() === 0 }, () => {
  const home = mkHome();
  const md = path.join(home, '.codex', 'AGENTS.md');
  fs.mkdirSync(path.dirname(md), { recursive: true });
  fs.writeFileSync(md, '# Mine\n', { mode: 0o200 });
  const r = runCLI(['--only', 'codex'], { env: { CHISLE_HOME: home } });
  fs.chmodSync(md, 0o600);
  assert.equal(fs.readFileSync(md, 'utf8'), '# Mine\n');
  assert.match(r.out, /failed:\s+codex/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('codex fenced install still works via shared helper (refactor guard)', () => {
  const home = mkHome();
  const env = { CHISLE_HOME: home };
  const agents = path.join(home, '.codex', 'AGENTS.md');

  runCLI(['--only', 'codex'], { env });
  assert.ok(fs.readFileSync(agents, 'utf8').includes('<!-- chisle-begin -->'));
  const r = runCLI(['--only', 'codex'], { env });
  assert.match(r.out, /already contains chisle ruleset/);
  runCLI(['--uninstall', '--only', 'codex'], { env });
  assert.doesNotMatch(fs.readFileSync(agents, 'utf8'), /chisle-begin/);

  fs.rmSync(home, { recursive: true, force: true });
});

// A shell-out install whose CLI is missing must be reported as a failure, not a
// success. spawnSync returns { status: null, error: ENOENT } for a missing
// binary, and the old `(r.status || 0) === 0` check read that null as 0 — so a
// machine without `gemini`/`pi` was told the install had succeeded, and the
// process still exited 0. Guard both the message and the exit code.
test('shell-out install with the CLI absent reports failure, not success', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-absent-'));
  // A PATH with nothing on it: every `gemini`/`pi` lookup resolves to ENOENT.
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-nopath-'));
  try {
    for (const agent of ['gemini', 'pi']) {
      const r = runCLI(['--only', agent, '--force'], {
        env: { HOME: home, USERPROFILE: home, PATH: emptyBin },
      });
      assert.match(r.out, new RegExp('failed:\\s+' + agent),
        `${agent}: expected a failure line, got:\n${r.out}`);
      assert.doesNotMatch(r.out, new RegExp('installed:\\s+' + agent),
        `${agent}: reported success despite a missing CLI`);
      assert.equal(r.status, 1, `${agent}: expected exit 1 on failure`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(emptyBin, { recursive: true, force: true });
  }
});

// --dry-run must keep reporting success: nothing is executed, so there is no
// exit status to judge, and run() short-circuits to { status: 0 }.
test('--dry-run still reports success for shell-out agents', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-dry-'));
  try {
    const r = runCLI(['--only', 'gemini', '--dry-run'], { env: { HOME: home, USERPROFILE: home } });
    assert.match(r.out, /installed:\s+gemini/);
    assert.equal(r.status, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// `claude plugin install` skips an installed plugin, so --update must use
// `claude plugin update`, or users stay on the old version.
test('REGRESSION: --update upgrades an installed Claude plugin via plugin update', { skip: process.platform === 'win32' }, () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-upd-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-fakebin-'));
  const log = path.join(binDir, 'calls.log');
  fs.writeFileSync(path.join(binDir, 'claude'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\necho chisle\nexit 0\n`, { mode: 0o755 });
  runCLI(['--update', '--only', 'claude', '--config-dir', cfg], { env: { PATH: binDir + path.delimiter + process.env.PATH } });
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /^plugin update chisle@chisle$/m);
  assert.doesNotMatch(calls, /^plugin install /m);
  fs.rmSync(cfg, { recursive: true, force: true });
  fs.rmSync(binDir, { recursive: true, force: true });
});

// The standalone wiring carries its own copy of the PostToolUse matcher. It has
// to stay equal to the plugin manifest's, or a tool is compressed under one
// install path and silently skipped under the other.
test('standalone Claude hooks register the same PostToolUse matcher as the plugin manifest', () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-cfg-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-home-'));
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-nopath-'));
  // Empty PATH: no `claude` CLI, so the installer takes the standalone path.
  const env = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, 'xdg'), PATH: emptyBin };
  try {
    runCLI(['--only', 'claude', '--config-dir', cfg], { env });
    const settings = JSON.parse(fs.readFileSync(path.join(cfg, 'settings.json'), 'utf8'));
    const entry = ((settings.hooks && settings.hooks.PostToolUse) || [])
      .find(e => e.hooks.some(h => h.command.includes('chisle-compress-output')));
    assert.ok(entry, 'compressor hook not wired');
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8'));
    assert.equal(entry.matcher, manifest.hooks.PostToolUse[0].matcher);
    assert.match(entry.matcher, /(?:^|\|)PowerShell(?:\||$)/);
  } finally {
    for (const d of [cfg, home, emptyBin]) fs.rmSync(d, { recursive: true, force: true });
  }
});
