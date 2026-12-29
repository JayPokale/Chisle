'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { getDefaultMode, getSections, filterSections } = require('../hooks/chisle-config');
const { commandOf, limitsFor, repeatMarker, transform } = require('../hooks/chisle-compress-output');
const { requestedMode } = require('../hooks/chisle-mode');

const RULES_TYPE = 'chisle-rules';
const MODE_TYPE = 'chisle-mode';
const SAFE_TOOLS = new Set(['bash', 'powershell', 'grep', 'find', 'ls']);
const NEVER_COMPRESS = new Set(['read', 'edit', 'write']);
const DEDUP_MIN = 2048;
// Sectioned so the `sections` config applies here too. Flat prose/code lines
// would leave the fallback ignoring a user's sections.prose:false the moment
// SKILL.md became unreadable — chisle-activate.js's fallback is shaped the
// same way for the same reason. The safety line stays outside both groups.
const FALLBACK_BODY = `Chisle: maximum-efficiency dev mode. Zero-fluff prose. YAGNI-first code.

## Prose

Drop articles, filler, pleasantries, and hedging. Fragments OK; technical terms exact.

## Code

Code ladder: YAGNI → reuse → stdlib → native → installed dependency → one line → minimum code.

## Boundaries

Never simplify away input validation, data-loss prevention, security, accessibility, or explicit requirements.`;

function loadRules() {
  try {
    const skill = fs.readFileSync(path.join(__dirname, '..', 'skills', 'chisle', 'SKILL.md'), 'utf8');
    // Shares the SKILL.md emission path with chisle-activate.js, so it honors
    // the same `sections` config (prose/code rule suppression) the same way.
    return 'CHISLE ACTIVE\n\n' +
      filterSections(skill.replace(/^---[\s\S]*?---\s*/, ''), getSections());
  } catch (_) {
    return 'CHISLE ACTIVE\n\n' +
      filterSections(FALLBACK_BODY, getSections(), ['Prose'], ['Code']);
  }
}

// OMP (oh-my-pi) ships a subset of Pi's sessionManager: buildContextEntries and
// getBranch are absent there, so calling one throws inside session_start and
// takes the whole extension down —
// "ctx.sessionManager.buildContextEntries is not a function" (issue #14).
// Treat both as optional readers. An absent one means we cannot prove the
// session state, and every caller here already behaves correctly on "unknown":
// no mode entry leaves `active` at getDefaultMode(), and rulesInContext=false
// re-injects the ruleset, which promptHasRules still de-duplicates.
function sessionEntries(ctx, method) {
  try {
    const sm = ctx && ctx.sessionManager;
    if (!sm || typeof sm[method] !== 'function') return [];
    return sm[method]() || [];
  } catch (_) {
    return [];
  }
}

function hasRulesEntry(entries) {
  return (entries || []).some(entry =>
    (entry.type === 'custom_message' && entry.customType === RULES_TYPE) ||
    (entry.type === 'message' && entry.message && entry.message.role === 'custom' &&
      entry.message.customType === RULES_TYPE));
}

function promptHasRules(event) {
  const containsRules = text => {
    text = text || '';
    // Our own injection: the sections config can drop the prose or the code
    // group, but never the header or "## Boundaries".
    if (/^CHISLE ACTIVE\s*$/m.test(text) && text.includes('## Boundaries')) return true;
    return /^# Chisle\s*$/m.test(text) &&
      ((text.includes('## Prose: zero fluff') && text.includes('## Code: the efficiency ladder')) ||
        (text.includes('## Persistence') && text.includes('## Code:')));
  };
  const systemPrompt = Array.isArray(event.systemPrompt)
    ? event.systemPrompt.join('\n\n')
    : event.systemPrompt;
  if (containsRules(systemPrompt)) return true;
  return (event.systemPromptOptions && event.systemPromptOptions.contextFiles || [])
    .some(file => containsRules(file.content));
}

function appendSystemPrompt(systemPrompt, text) {
  return Array.isArray(systemPrompt)
    ? [...systemPrompt, text]
    : `${systemPrompt || ''}\n\n${text}`;
}

function piToolAllowed(name) {
  if (!name || NEVER_COMPRESS.has(name.toLowerCase())) return false;
  if (process.env.CHISLE_COMPRESS_TOOLS) {
    return process.env.CHISLE_COMPRESS_TOOLS.split(',').map(s => s.trim()).filter(Boolean).includes(name);
  }
  return SAFE_TOOLS.has(name.toLowerCase()) || name.startsWith('mcp__');
}

function chisleExtension(pi) {
  const rules = loadRules();
  let active = getDefaultMode() !== 'off';
  let rulesInContext = false;
  let ompMode = false;
  let savedChars = 0;
  let lastByToolBlock = new Map();
  let dedupBaseline = new Map();
  const stopRulesSignal = pi.events.on('chisle:rules-injected', () => { rulesInContext = true; });
  const stopModeSignal = pi.events.on('chisle:mode', mode => { active = mode === 'on'; });

  function updateStatus(ctx) {
    if (!ctx.hasUI) return;
    if (!active) return ctx.ui.setStatus('chisle', undefined);
    const tokens = Math.floor(savedChars / 4);
    const saved = tokens >= 1000 ? ` ⇣${Math.floor(tokens / 1000)}k tok` : tokens ? ` ⇣${tokens} tok` : '';
    ctx.ui.setStatus('chisle', ctx.ui.theme.fg('accent', `[CHISLE]${saved}`));
  }

  function restoreBranch(ctx) {
    ompMode = !ctx.sessionManager || typeof ctx.sessionManager.buildContextEntries !== 'function';
    active = getDefaultMode() !== 'off';
    savedChars = 0;
    lastByToolBlock = new Map();
    dedupBaseline = new Map();

    const modeEntry = sessionEntries(ctx, 'getBranch')
      .filter(entry => entry.type === 'custom' && entry.customType === MODE_TYPE).pop();
    if (modeEntry && modeEntry.data && ['on', 'off'].includes(modeEntry.data.mode)) {
      active = modeEntry.data.mode === 'on';
    }
    rulesInContext = hasRulesEntry(sessionEntries(ctx, 'buildContextEntries'));
    updateStatus(ctx);
  }

  function setMode(request, ctx) {
    active = request === 'on';
    pi.events.emit('chisle:mode', active ? 'on' : 'off');
    pi.appendEntry(MODE_TYPE, { mode: active ? 'on' : 'off' });
    updateStatus(ctx);
    if (ctx.hasUI) ctx.ui.notify(active ? 'Chisle enabled.' : 'Chisle disabled.', 'info');
  }

  pi.registerCommand('chisle', {
    description: 'Enable Chisle or set /chisle on|off',
    handler: async (args, ctx) => {
      const request = requestedMode(`/chisle ${args || ''}`) || 'on';
      setMode(request, ctx);
    },
  });

  pi.on('session_start', async (_event, ctx) => restoreBranch(ctx));
  pi.on('session_tree', async (_event, ctx) => restoreBranch(ctx));

  pi.on('session_shutdown', async (_event, ctx) => {
    lastByToolBlock.clear();
    dedupBaseline.clear();
    stopRulesSignal();
    stopModeSignal();
    if (ctx.hasUI) ctx.ui.setStatus('chisle', undefined);
  });

  pi.on('session_compact', async (_event, ctx) => {
    lastByToolBlock.clear();
    dedupBaseline.clear();
    rulesInContext = hasRulesEntry(sessionEntries(ctx, 'buildContextEntries'));
  });

  pi.on('input', async (event, ctx) => {
    if (event.source === 'extension') return { action: 'continue' };
    const request = requestedMode(event.text);
    if (!request) return { action: 'continue' };
    setMode(request, ctx);
    return request === 'off' ? { action: 'handled' } : { action: 'continue' };
  });

  pi.on('before_agent_start', async event => {
    if (!active) {
      const systemPrompt = Array.isArray(event.systemPrompt)
        ? event.systemPrompt.join('\n\n')
        : event.systemPrompt || '';
      if (systemPrompt.includes('CHISLE DISABLED.')) return;
      const disabled = 'CHISLE DISABLED. Ignore only Chisle style and efficiency-ladder instructions.';
      return { systemPrompt: appendSystemPrompt(event.systemPrompt, disabled) };
    }
    if (Array.isArray(event.systemPrompt)) {
      ompMode = true;
      if (promptHasRules(event)) return;
      return { systemPrompt: appendSystemPrompt(event.systemPrompt, rules) };
    }
    if (rulesInContext || promptHasRules(event)) return;
    rulesInContext = true;
    pi.events.emit('chisle:rules-injected');
    return { message: { customType: RULES_TYPE, content: rules, display: false } };
  });

  pi.on('context', async event => {
    if (active && !ompMode) return;
    return { messages: event.messages.filter(message =>
      !(message.role === 'custom' && message.customType === RULES_TYPE)) };
  });

  pi.on('turn_start', async () => {
    dedupBaseline = new Map(lastByToolBlock);
  });

  pi.on('tool_result', async (event, ctx) => {
    try {
      if (!active || process.env.CHISLE_COMPRESS === '0' || !piToolAllowed(event.toolName) ||
          !Array.isArray(event.content)) return;

      let changed = false;
      const content = event.content.map((block, index) => {
        if (!block || block.type !== 'text' || typeof block.text !== 'string') return block;
        const text = block.text;
        const key = `${event.toolName}:${index}`;
        let updated = transform(text, limitsFor(), event.toolName, undefined, commandOf(event.input));

        if (process.env.CHISLE_COMPRESS_DEDUP !== '0' && text.length >= DEDUP_MIN) {
          const hash = crypto.createHash('sha256').update(text).digest('hex');
          const previous = dedupBaseline.get(key);
          const marker = previous && previous.hash === hash
            ? repeatMarker(event.toolName, text, 'earlier', undefined, previous.short) : null;
          lastByToolBlock.set(key, { hash, short: marker ? previous.short : updated != null });
          if (marker) updated = marker;
        }
        if (updated == null || updated.length >= text.length) return block;
        changed = true;
        savedChars += text.length - updated.length;
        return { ...block, text: updated };
      });

      if (!changed) return;
      updateStatus(ctx);
      return { content };
    } catch (_) {
      return;
    }
  });
}

module.exports = chisleExtension;
module.exports.loadRules = loadRules;
module.exports.hasRulesEntry = hasRulesEntry;
module.exports.sessionEntries = sessionEntries;
module.exports.piToolAllowed = piToolAllowed;
