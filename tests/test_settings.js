#!/usr/bin/env node
// Tests for bin/lib/settings.js — the settings.json mutation logic.
// This touches real user config in production, so the merge/uninstall round
// trip must be airtight.
// Run: node --test tests/test_settings.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const S = require('../bin/lib/settings.js');
const { symlinkSkip } = require('./fixtures/symlinks.js');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'chisle-set-')); }

// ── stripJsonComments ────────────────────────────────────────────────────────

test('stripJsonComments removes // and /* */ but spares strings', () => {
  const src = '{\n  "a": 1, // line\n  /* block */ "b": "http://x", \n}';
  const out = S.stripJsonComments(src);
  const parsed = JSON.parse(out);
  assert.equal(parsed.a, 1);
  assert.equal(parsed.b, 'http://x'); // // inside string survived
});

test('readSettings parses JSONC with trailing commas', () => {
  const dir = tmp();
  const p = path.join(dir, 'settings.json');
  fs.writeFileSync(p, '{ "x": 1, /* c */ "y": 2, }');
  assert.deepEqual(S.readSettings(p), { x: 1, y: 2 });
  fs.rmSync(dir, { recursive: true });
});

test('the trailing-comma sweep leaves string values alone', () => {
  const rules = ['Bash(grep -E "[0-9]{1,}" *)', 'Bash(echo [a,])', 'a, }'];
  const src = '{\n  // c\n  "allow": ' + JSON.stringify(rules) + ',\n}';
  assert.deepEqual(JSON.parse(S.stripJsonComments(src)), { allow: rules });
});

test('the trailing-comma sweep copes with escapes and comments around the comma', () => {
  const src = '{ "a\\\\": "\\",]", "b": [1, /* c */ ], // d\n}';
  assert.deepEqual(JSON.parse(S.stripJsonComments(src)), { 'a\\': '",]', b: [1] });
});

test('readSettings returns {} for missing, null for garbage', () => {
  assert.deepEqual(S.readSettings('/tmp/chisle-nope-xyz.json'), {});
  const dir = tmp();
  const p = path.join(dir, 's.json');
  fs.writeFileSync(p, '{ this is not json at all ::: }');
  assert.equal(S.readSettings(p), null);
  fs.rmSync(dir, { recursive: true });
});

// ── addCommandHook idempotency ───────────────────────────────────────────────

test('addCommandHook adds once, second call is a no-op', () => {
  const s = {};
  const a = S.addCommandHook(s, 'SessionStart', { command: 'node /x/chisle-activate.js', marker: 'chisle-activate' });
  const b = S.addCommandHook(s, 'SessionStart', { command: 'node /x/chisle-activate.js', marker: 'chisle-activate' });
  assert.equal(a, true);
  assert.equal(b, false);
  assert.equal(s.hooks.SessionStart.length, 1);
});

test('addCommandHook preserves a foreign hook already present', () => {
  const s = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node /other/thing.js' }] }] } };
  S.addCommandHook(s, 'SessionStart', { command: 'node /x/chisle-activate.js', marker: 'chisle-activate' });
  assert.equal(s.hooks.SessionStart.length, 2); // foreign one untouched
});

// ── removeHooks (uninstall) ──────────────────────────────────────────────────

test('removeHooks strips only chisle entries, leaves foreign ones', () => {
  const s = { hooks: { SessionStart: [
    { hooks: [{ type: 'command', command: 'node /x/chisle-activate.js' }] },
    { hooks: [{ type: 'command', command: 'node /other/keep.js' }] },
  ] } };
  const removed = S.removeHooks(s, 'chisle-');
  assert.equal(removed, 1);
  assert.equal(s.hooks.SessionStart.length, 1);
  assert.match(s.hooks.SessionStart[0].hooks[0].command, /keep\.js/);
});

test('install then uninstall round-trips to original', () => {
  const original = { model: 'opus', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node /foo/bar.js' }] }] } };
  const s = JSON.parse(JSON.stringify(original));
  S.addCommandHook(s, 'SessionStart', { command: 'node /x/chisle-activate.js', marker: 'chisle-activate' });
  S.addCommandHook(s, 'UserPromptSubmit', { command: 'node /x/chisle-mode-tracker.js', marker: 'chisle-mode-tracker' });
  S.removeHooks(s, 'chisle-');
  assert.deepEqual(s, original); // user's original config restored exactly
});

// ── validateHookFields ───────────────────────────────────────────────────────

test('validateHookFields drops malformed entries before write', () => {
  const s = { hooks: { SessionStart: [
    { hooks: [{ type: 'command', command: 'ok' }] },
    { hooks: [{ type: 'command' }] },          // missing command → drop
    { nope: true },                            // no hooks array → drop
  ] } };
  S.validateHookFields(s);
  assert.equal(s.hooks.SessionStart.length, 1);
});

// ── atomic write ─────────────────────────────────────────────────────────────

test('writeSettings produces valid JSON with trailing newline', () => {
  const dir = tmp();
  const p = path.join(dir, 'settings.json');
  S.writeSettings(p, { a: 1 });
  const raw = fs.readFileSync(p, 'utf8');
  assert.ok(raw.endsWith('\n'));
  assert.deepEqual(JSON.parse(raw), { a: 1 });
  fs.rmSync(dir, { recursive: true });
});

test('writeSettings writes through a symlink and leaves it in place', { skip: symlinkSkip }, () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'claude'));
  fs.mkdirSync(path.join(dir, 'dotfiles'));
  const real = path.join(dir, 'dotfiles', 'settings.json');
  const link = path.join(dir, 'claude', 'settings.json');
  fs.writeFileSync(real, '{}');
  fs.chmodSync(real, 0o664);
  const mode = fs.statSync(real).mode;
  fs.symlinkSync(path.join('..', 'dotfiles', 'settings.json'), link);
  S.writeSettings(link, { a: 1 });
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.deepEqual(JSON.parse(fs.readFileSync(real, 'utf8')), { a: 1 });
  assert.equal(fs.statSync(real).mode, mode);
  fs.rmSync(dir, { recursive: true });
});

test('writeSettings creates the target of a dangling chain of symlinks', { skip: symlinkSkip }, () => {
  const dir = tmp();
  const real = path.join(dir, 'dotfiles', 'settings.json');
  const link = path.join(dir, 'settings.json');
  fs.symlinkSync(real, path.join(dir, 'middle.json'));
  fs.symlinkSync('middle.json', link);
  S.writeSettings(link, { a: 1 });
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.deepEqual(JSON.parse(fs.readFileSync(real, 'utf8')), { a: 1 });
  fs.rmSync(dir, { recursive: true });
});

test('writeSettings refuses a symlink loop', { skip: symlinkSkip }, () => {
  const dir = tmp();
  const link = path.join(dir, 'settings.json');
  fs.symlinkSync('settings.json', link);
  assert.throws(() => S.writeSettings(link, { a: 1 }), /symbolic links/);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  fs.rmSync(dir, { recursive: true });
});

test('writeSettings resolves a relative link from the real folder it sits in', { skip: symlinkSkip }, () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'dotfiles', 'claude'), { recursive: true });
  const real = path.join(dir, 'dotfiles', 'shared.json');
  fs.writeFileSync(real, '{}');
  fs.symlinkSync(path.join('..', 'shared.json'), path.join(dir, 'dotfiles', 'claude', 'settings.json'));
  fs.symlinkSync(path.join(dir, 'dotfiles', 'claude'), path.join(dir, '.claude'), 'junction');
  S.writeSettings(path.join(dir, '.claude', 'settings.json'), { a: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(real, 'utf8')), { a: 1 });
  fs.rmSync(dir, { recursive: true });
});

test('writeSettings removes its temp file when the write fails', () => {
  const dir = tmp();
  const p = path.join(dir, 'settings.json');
  fs.mkdirSync(p);  // a folder cannot be renamed over
  assert.throws(() => S.writeSettings(p, { a: 1 }));
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  fs.rmSync(dir, { recursive: true });
});
