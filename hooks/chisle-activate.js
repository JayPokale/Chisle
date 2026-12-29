#!/usr/bin/env node
// chisle — SessionStart hook
//
// 1. Writes flag at $CLAUDE_CONFIG_DIR/.chisle-active
// 2. Resets session turn counter
// 3. Emits the chisle ruleset as system context
// 4. Nudges user to configure statusline if missing
// 5. Major-version update notice (majors only, cached, fail-silent)

const fs = require('fs');
const path = require('path');
const { getDefaultMode, getClaudeDir, safeWriteFlag, legacySetting, resolveSections, filterSections } = require('./chisle-config');

// ── Update-notice helpers (pure — tested directly) ─────────────────────────
// Minor/patch releases stay quiet: a nudge per major is signal, more is spam.
const UPDATE_CACHE_MS = 3 * 24 * 60 * 60 * 1000;

function majorOf(v) {
  const m = /^(\d+)\./.exec(String(v || ''));
  return m ? parseInt(m[1], 10) : null;
}

// Notice line for a major jump, else null.
function majorUpdateNotice(installed, latest) {
  const i = majorOf(installed), l = majorOf(latest);
  if (i == null || l == null || l <= i) return null;
  return '\n\nCHISLE UPDATE AVAILABLE: v' + latest + ' (major; you run v' + installed + '). ' +
    'Mention this to the user once: update with `claude plugin update chisle@chisle` or `npx chisle`.';
}

function installedVersion() {
  try {
    return JSON.parse(fs.readFileSync(
      path.join(__dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version;
  } catch (e) { return null; } // standalone-hooks install → no manifest → skip
}

// Registry lookup, cached on disk. Network capped at 1.5s inside the 5s hook budget.
async function latestVersion(cachePath) {
  try {
    const c = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (c && Date.now() - c.checkedAt < UPDATE_CACHE_MS) return c.latest;
  } catch (e) {}
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetch('https://registry.npmjs.org/chisle/latest', { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return null;
    const latest = (await res.json()).version;
    try {
      fs.writeFileSync(cachePath, JSON.stringify({ checkedAt: Date.now(), latest }), { mode: 0o600 });
    } catch (e) {}
    return latest;
  } catch (e) { return null; }
}

// SessionStart fires on startup, resume, clear and compact. Only a genuinely
// new session needs the whole ruleset: on the other three the conversation
// already carries it, and the UserPromptSubmit reminder re-states the active
// behaviour every turn anyway. Re-sending the full ruleset each time was the bulk
// of the plugin's own overhead and piled standing instructions on top of what
// the user actually asked for. Measured and reported by @enc0ded (#2).
const FULL_INJECT_SOURCES = new Set(['startup']);

// ── Hook body ───────────────────────────────────────────────────────────────
function run(source) {
  const claudeDir = getClaudeDir();
  const flagPath = path.join(claudeDir, '.chisle-active');
  const settingsPath = path.join(claudeDir, 'settings.json');

  // Earlier outputs have left the context, so a repeat marker (see dedupCheck in
  // chisle-compress-output.js) would point at nothing: forget them.
  if (source === 'compact' || source === 'clear') {
    try { fs.unlinkSync(path.join(claudeDir, '.chisle-compress-last.json')); } catch (e) {}
  }

  const mode = getDefaultMode();

  if (mode === 'off') {
    try { fs.unlinkSync(flagPath); } catch (e) {}
    process.stdout.write('OK');
    process.exit(0);
  }

  // 1. Write flag
  safeWriteFlag(flagPath, mode);

  // 2. Resumed/cleared/compacted session: reactivate, don't re-teach.
  if (!FULL_INJECT_SOURCES.has(source)) {
    process.stdout.write(
      'CHISLE ACTIVE (resumed). ' +
      'Ruleset already in context; see the chisle skill if it is not.'
    );
    return;
  }

  // 3. Read SKILL.md — single source of truth for behaviour. No level
  // filtering any more: there is one mode, so the whole body ships, minus
  // whatever `sections` in config.json opts out of (prose and/or code rules;
  // config-file only, defaults to both enabled — see chisle-config.js).
  let skillContent = '';
  try {
    skillContent = fs.readFileSync(
      path.join(__dirname, '..', 'skills', 'chisle', 'SKILL.md'), 'utf8'
    );
  } catch (e) {}

  // Yields the prose section to an active Claude Code output style, which
  // governs the same thing and would otherwise contradict it (#15/#17).
  // An explicit sections.prose in config.json still wins.
  const sections = resolveSections({ cwd: process.cwd(), claudeDir });
  let output;

  if (skillContent) {
    output = 'CHISLE ACTIVE\n\n' +
      filterSections(skillContent.replace(/^---[\s\S]*?---\s*/, ''), sections);
  } else {
    // Fallback ruleset when SKILL.md not found
    const fallbackBody =
      'Chisle: maximum-efficiency dev mode. Zero-fluff prose. YAGNI-first code.\n\n' +
      '## Persistence\n\n' +
      'ACTIVE EVERY RESPONSE. Off only: "stop chisle" / "normal mode".\n\n' +
      '## Prose\n\n' +
      'Drop articles/filler/pleasantries/hedging. Fragments OK. Technical terms exact.\n\n' +
      '## Code\n\n' +
      'Ladder: YAGNI → reuse → stdlib → native → installed dep → one line → min code.\n' +
      'No unrequested abstractions. Deletion over addition. Shortest diff wins.';
    output = 'CHISLE ACTIVE\n\n' + filterSections(fallbackBody, sections, ['Prose'], ['Code']);
  }

  // 3. Detect missing statusline config
  try {
    let hasStatusline = false;
    if (fs.existsSync(settingsPath)) {
      const raw = fs.readFileSync(settingsPath, 'utf8').replace(/^﻿/, '');
      const settings = JSON.parse(raw);
      if (settings.statusLine) hasStatusline = true;
    }

    if (!hasStatusline) {
      const scriptPath = path.join(__dirname, 'chisle-statusline.sh');
      const command = `bash "${scriptPath}"`;
      const statusLineSnippet =
        '"statusLine": { "type": "command", "command": ' + JSON.stringify(command) + ' }';
      output += '\n\n' +
        'STATUSLINE SETUP NEEDED: The chisle plugin includes a statusline badge ' +
        '([CHISLE]) with token savings. It is not configured yet. ' +
        'To enable, add this to ' + settingsPath + ': ' +
        statusLineSnippet + ' ' +
        'Proactively offer to set this up for the user on first interaction.';
    }
  } catch (e) {}

  // 3b. One-time courtesy for the 3.0.0 upgrade: a lite/full/ultra setting is
  // no longer meaningful. Chisle still runs (the value falls through to the
  // default), but silently ignoring a setting someone chose is worse than
  // saying so once.
  const legacy = legacySetting();
  if (legacy) {
    output += '\n\nCHISLE NOTE: `' + legacy.value + '` came from ' + legacy.source +
      '. Intensity levels were removed in 3.0.0 — there is one mode now, and it is ' +
      'active. Set it to `on` or `off`, or drop it entirely. Mention this once.';
  }

  // 4. Update notice, then emit. CHISLE_UPDATE_CHECK=0 disables.
  (async () => {
    try {
      if (process.env.CHISLE_UPDATE_CHECK !== '0') {
        const installed = installedVersion();
        if (installed) {
          const latest = await latestVersion(path.join(claudeDir, '.chisle-update-check.json'));
          const notice = majorUpdateNotice(installed, latest);
          if (notice) output += notice;
        }
      }
    } catch (e) {}
    process.stdout.write(output);
  })();
}

// Claude Code pipes the hook payload (including `source`) on stdin. If it is
// absent or unparseable, fall back to a full inject — over-teaching once is a
// far cheaper failure than a session that never receives the ruleset at all.
function main() {
  let input = '';
  process.stdin.on('data', chunk => { input += chunk; });
  process.stdin.on('end', () => {
    let source = 'startup';
    try {
      const parsed = JSON.parse(input.replace(/^﻿/, ''));
      if (parsed && typeof parsed.source === 'string') source = parsed.source;
    } catch (e) {}
    run(source);
  });
  // stdin never opened (manual run): behave like a fresh session.
  if (process.stdin.isTTY) run('startup');
}

if (require.main === module) main();

module.exports = { majorOf, majorUpdateNotice };
