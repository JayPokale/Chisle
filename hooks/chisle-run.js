#!/usr/bin/env node
// chisle — run a command and filter its output before Claude Code sees it.
//
// Claude Code hands a failed Bash call (exit != 0) to PostToolUseFailure,
// which cannot rewrite output, so chisle-compress-output.js only ever filters
// successful runs. This file closes that gap the way RTK
// (https://github.com/rtk-ai/rtk) does, rewriting the command in a PreToolUse
// hook, but with no binary:
//
//   PreToolUse hook (no args, payload on stdin): rewrites test/build/install
//     segments of a Bash command to run through this file:
//       cd app && npm test  →  cd app && node .../chisle-run.js -- npm test
//   Runner (`-- cmd args...`): runs the command, buffers stdout and stderr,
//     filters each like the PostToolUse hook would, writes them back and
//     exits with the command's own status.
//
// Claude Code checks permission rules against the rewritten command, so a
// rewrite could dodge a deny rule or trip a prompt an allow rule used to
// skip. Hence: only in bypassPermissions mode (CHISLE_COMPRESS_WRAP=1 opts in
// for every mode, =0 turns it off), and never for a program any deny/ask Bash
// rule names. Not on Windows. Anything it cannot parse is left as written.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { wrappable } = require('./chisle-command-filters');

const SKIP_FIRST = new Set(['sudo', 'doas', 'time', 'command', 'exec', 'nice', 'nohup', 'timeout', 'builtin',
  'noglob', 'stdbuf', 'eval', 'source', '.', '!']);
const ENV_PREFIX = /^\s*(?:[A-Za-z_]\w*=(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s'"\\])*\s+)*/;

const quote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

// Top-level segments of a command as [start, end) offsets, split on && || ;
// and newlines. null for anything we will not rewrite safely: command
// substitution, subshells, groups, heredocs, background jobs, comments.
function segments(cmd) {
  const segs = [];
  let start = 0;
  let q = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q === "'") { if (c === "'") q = null; continue; }
    if (c === '\\') { i++; continue; }
    if (c === '$' && cmd[i + 1] === '{') { const e = cmd.indexOf('}', i); if (e < 0) return null; i = e; continue; }
    if (c === '`' || (c === '$' && cmd[i + 1] === '(')) return null;
    if (q === '"') { if (c === '"') q = null; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if ('(){}'.includes(c) || (c === '<' && cmd[i + 1] === '<') || (c === '#' && (i === 0 || /\s/.test(cmd[i - 1])))) return null;
    let op = 0;
    if ((c === '&' && cmd[i + 1] === '&') || (c === '|' && cmd[i + 1] === '|')) op = 2;
    else if (c === ';' || c === '\n') op = 1;
    else if (c === '&') { if (cmd[i - 1] === '>' || cmd[i + 1] === '>') continue; return null; }
    else if (c === '|' && cmd[i + 1] === '&') return null;
    if (op) { segs.push([start, i]); start = i + op; i += op - 1; }
  }
  if (q) return null;
  segs.push([start, cmd.length]);
  return segs;
}

// Prefix every wrappable segment with the runner; null when nothing changes.
// `guarded` holds programs named by deny/ask rules ('*' = all of them).
function rewriteCommand(cmd, prefix, guarded = new Set()) {
  if (typeof cmd !== 'string' || !cmd.trim() || guarded.has('*') || cmd.includes(prefix.trim())) return null;
  const segs = segments(cmd);
  if (!segs) return null;
  let out = '';
  let last = -1;
  for (const [a, b] of segs) {
    const text = cmd.slice(a, b);
    const at = text.match(ENV_PREFIX)[0].length;
    const words = text.slice(at).split(/\s+/);
    if (SKIP_FIRST.has(words[0]) || words.some(w => guarded.has(w)) || !wrappable(text)) continue;
    out += cmd.slice(Math.max(last, 0), a + at) + prefix;
    last = a + at;
  }
  return last < 0 ? null : out + cmd.slice(last);
}

// Deny/ask rules from every settings file Claude Code might read for this cwd.
function permissionRules(cwd, claudeDir) {
  const files = [path.join(claudeDir, 'settings.json'), '/etc/claude-code/managed-settings.json',
    '/Library/Application Support/ClaudeCode/managed-settings.json'];
  for (let d = cwd ? path.resolve(cwd) : null; d; d = path.dirname(d) === d ? null : path.dirname(d)) {
    files.push(path.join(d, '.claude', 'settings.json'), path.join(d, '.claude', 'settings.local.json'));
  }
  const rules = [];
  for (const f of files) {
    let perms;
    try { perms = JSON.parse(fs.readFileSync(f, 'utf8')).permissions; } catch (_) { continue; }
    for (const rule of [].concat((perms && perms.deny) || [], (perms && perms.ask) || [])) {
      if (typeof rule === 'string') rules.push(rule);
    }
  }
  return rules;
}

// Programs named by deny/ask Bash rules. Over-matching only means we wrap less.
function guardedPrograms(cwd, claudeDir) {
  const out = new Set();
  for (const rule of permissionRules(cwd, claudeDir)) {
    const m = rule.match(/^Bash(?:\((.*)\))?$/);
    if (!m) continue;
    const word = (m[1] || '').trim().split(/[\s:]/)[0];
    out.add(!word || word.includes('*') ? '*' : word);
  }
  return out;
}

// Read on a directory fails with EISDIR, and the agent's next move is an
// `ls`: one wasted round trip. Traced agentic runs hit it in 7 of 36 cells,
// in every arm. So Read gets a one-level listing, spilled next to the other
// Chisle spills, instead. Skipped when any deny/ask rule names Read: a
// listing must not reveal what such a rule hides.
const LIST_MAX = 200;
function listDirectory(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return null; }
  const names = entries.map((e) => e.name + (e.isDirectory() ? '/' : '')).sort();
  return `${dir} is a directory, which Read cannot open, so Chisle listed it (one level, directories end in /):\n`
    + names.slice(0, LIST_MAX).join('\n') + (names.length > LIST_MAX ? `\n… ${names.length - LIST_MAX} more` : '') + '\n';
}

function readDirectory(toolInput, cwd, claudeDir) {
  if (typeof toolInput.file_path !== 'string') return null;
  const target = path.resolve(cwd || '.', toolInput.file_path);
  let st;
  try { st = fs.statSync(target); } catch (_) { return null; }
  if (!st.isDirectory() || permissionRules(cwd, claudeDir).some((r) => /^Read(\(|$)/.test(r))) return null;
  const text = listDirectory(target);
  return text && require('./chisle-compress-output').spill(text, 'Read-dir', claudeDir);
}

// Programs named by deny/ask rules in Antigravity CLI settings.json.
// https://antigravity.google/docs/permissions
function readAntigravitySettings() {
  const cliDir = process.env.AGY_CLI_DIR || path.join(process.env.CHISLE_HOME || os.homedir(), '.gemini', 'antigravity-cli');
  try { return JSON.parse(fs.readFileSync(path.join(cliDir, 'settings.json'), 'utf8')) || {}; }
  catch (_) { return {}; }
}

function guardedAntigravityPrograms(settings) {
  const out = new Set();
  const perms = settings && settings.permissions;
  if (!perms || typeof perms !== 'object') return out;
  for (const rule of [].concat(perms.deny || [], perms.ask || [])) {
    if (typeof rule !== 'string') continue;
    const m = rule.match(/^(?:command|unsandboxed)\((.*)\)$/);
    if (!m) continue;
    const target = (m[1] || '').trim();
    if (!target || target.includes('*') || target.startsWith('regex:')) { out.add('*'); continue; }
    out.add(target.split(/\s+/)[0]);
  }
  return out;
}

function hook(input) {
  const payload = JSON.parse(input.replace(/^\uFEFF/, ''));
  const env = process.env;
  if (process.platform === 'win32' || env.CHISLE_COMPRESS === '0' || env.CHISLE_COMPRESS_FILTERS === '0' ||
      env.CHISLE_COMPRESS_WRAP === '0') return;
  const prefix = `${quote(process.execPath)} ${quote(__filename)} -- `;

  // Antigravity (agy) PreToolUse payload: { toolCall: { name: "run_command", args: { CommandLine } } }
  // https://antigravity.google/docs/hooks
  if (payload.toolCall) {
    const tc = payload.toolCall;
    if (tc.name !== 'run_command' || !tc.args || typeof tc.args.CommandLine !== 'string') return;
    if (tc.args.CommandLine.includes('chisle-run.js')) return;
    const agySettings = readAntigravitySettings();
    if (agySettings.toolPermission !== 'always-proceed' && env.CHISLE_COMPRESS_WRAP !== '1') return;
    const { getDefaultMode, getAntigravityDir, readFlag } = require('./chisle-config');
    const agyDir = getAntigravityDir();
    const mode = readFlag(path.join(agyDir, '.chisle-active')) || getDefaultMode();
    if (mode === 'off') return;
    const agyPrefix = `${quote(process.execPath)} ${quote(__filename)} --state-dir ${quote(agyDir)} -- `;
    const next = rewriteCommand(tc.args.CommandLine, agyPrefix, guardedAntigravityPrograms(agySettings));
    if (!next) return;
    // Emit 'ask' (never 'allow') so rewritten compound/install commands still go
    // through Antigravity's permission gate.
    process.stdout.write(JSON.stringify({ decision: 'ask', overwrite: { CommandLine: next } }));
    return;
  }

  if (payload.tool_name !== 'Bash' && payload.tool_name !== 'Read') return;
  if (payload.permission_mode !== 'bypassPermissions' && env.CHISLE_COMPRESS_WRAP !== '1') return;
  const { getClaudeDir, readFlag } = require('./chisle-config');
  const mode = readFlag(path.join(getClaudeDir(), '.chisle-active'));
  if (!mode || mode === 'off') return;
  const toolInput = payload.tool_input || {};
  if (payload.tool_name === 'Read') {
    const listing = readDirectory(toolInput, payload.cwd, getClaudeDir());
    if (listing) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { file_path: listing } },
      }));
    }
    return;
  }
  const next = rewriteCommand(toolInput.command, prefix, guardedPrograms(payload.cwd, getClaudeDir()));
  if (!next) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...toolInput, command: next } },
  }));
}

function run(argv, stateDirOverride) {
  const command = argv.map(quote).join(' ');
  const child = spawn(argv[0], argv.slice(1), { stdio: ['inherit', 'pipe', 'pipe'] });
  // With `2>&1` (or Claude Code capturing both into one file) stdout and
  // stderr share a destination: keep them in one buffer, in arrival order,
  // so an error line stays where it happened instead of trailing the output.
  let merged = false;
  try { const a = fs.fstatSync(1), b = fs.fstatSync(2); merged = a.dev === b.dev && a.ino === b.ino; } catch (_) {}
  const out = [];
  const err = merged ? out : [];
  let failed = false;
  child.stdout.on('data', d => out.push(d));
  child.stderr.on('data', d => err.push(d));
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { try { child.kill(sig); } catch (_) {} });
  child.on('error', (e) => {
    failed = true;
    process.stderr.write(`${argv[0]}: ${e.code === 'ENOENT' ? 'command not found' : e.message}\n`);
    process.exitCode = e.code === 'ENOENT' ? 127 : 126;
  });
  child.on('close', (code, signal) => {
    if (failed) return;
    const raw = merged ? [Buffer.concat(out), Buffer.alloc(0)] : [Buffer.concat(out), Buffer.concat(err)];
    let res = raw;
    try {
      const { transform, limitsFor, recordSavings } = require('./chisle-compress-output');
      const { getClaudeDir } = require('./chisle-config');
      const stateDir = stateDirOverride || process.env.CHISLE_STATE_DIR || getClaudeDir();
      let saved = 0;
      res = raw.map((buf) => {
        const text = buf.toString('utf8');
        const t = text && transform(text, limitsFor(), 'Bash', stateDir, command);
        if (t == null) return buf;
        saved += text.length - t.length;
        return t.endsWith('\n') || !text.endsWith('\n') ? t : t + '\n';
      });
      if (saved > 0) recordSavings(saved, stateDir);
    } catch (_) { res = raw; } // filtering must never eat output
    process.stdout.write(res[0]);
    process.stderr.write(res[1]);
    process.exitCode = code != null ? code : 128 + (os.constants.signals[signal] || 0);
  });
}

if (require.main === module) {
  const dash = process.argv.indexOf('--');
  if (dash > 1 && process.argv.length > dash + 1) {
    let stateDir = null;
    for (let i = 2; i < dash; i++) {
      if (process.argv[i] === '--state-dir' && i + 1 < dash && process.argv[i + 1]) stateDir = process.argv[++i];
    }
    run(process.argv.slice(dash + 1), stateDir);
  } else {
    let input = '';
    process.stdin.on('data', c => { input += c; });
    process.stdin.on('end', () => { try { hook(input); } catch (_) {} });
  }
}

module.exports = { segments, rewriteCommand, guardedPrograms, listDirectory };
