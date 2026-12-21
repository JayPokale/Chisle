'use strict';
// Optional: send each agentic-benchmark cell to Sentry Agent Tracing.
//
// run.js loads this file only when SENTRY_DSN (or SENTRY_DRY_RUN) is set, and
// @sentry/node lives in this folder's own package.json, so Chisle itself keeps
// zero dependencies. Install once with `npm install --prefix benchmarks/agentic/sentry`.
//
// Source of truth is the session transcript Claude Code writes for every run
// (CLAUDE_CONFIG_DIR/projects/<cwd>/<session>.jsonl): it timestamps every
// message, which stream-json does not. Each cell becomes one trace:
//   gen_ai.invoke_agent  the whole run, tagged with arm, fixture, seed, pass
//   ├─ gen_ai.chat       one per API request (deduped by message id)
//   └─ gen_ai.execute_tool  one per tool call, from tool_use to its tool_result
// SENTRY_DRY_RUN=file writes the envelopes to that file instead of sending.

const fs = require('fs');
const Sentry = require('@sentry/node');

const CLIP = 4000; // chars of payload text per attribute; sizes are recorded unclipped

// USD per million tokens [input, output]. Cache reads bill at 0.1x input; cache
// writes at 1.25x for a 5-minute entry and 2x for a 1-hour one. Claude Code picks
// the TTL (1 hour on a Claude subscription, 5 minutes on an API key, unless
// CLAUDE_CODE_PROMPT_CACHE_TTL says otherwise) and reports the split in
// usage.cache_creation. Sentry prices every write at the 5-minute rate: on a traced
// 1-hour run it showed $0.0552 against Claude Code's own $0.0696. So the cost is
// set here, per TTL, and checked against total_cost_usd for every cell.
const PRICES = { 'claude-haiku-4-5': [1, 5], 'claude-sonnet-4-5': [3, 15], 'claude-sonnet-4-6': [3, 15], 'claude-opus-4-5': [5, 25], 'claude-opus-4-6': [5, 25] };
// Cache-write tokens by TTL; without a split, treat them as 5-minute writes (the API default).
function ttlSplit(u) {
  const cc = u.cache_creation || {};
  const h1 = cc.ephemeral_1h_input_tokens || 0;
  return { h1, m5: (u.cache_creation_input_tokens || 0) - h1 };
}
function costOf(model, u) {
  const key = Object.keys(PRICES).find((k) => String(model).startsWith(k));
  if (!key) return null; // unknown model: let Sentry price it
  const [i, o] = PRICES[key].map((p) => p / 1e6);
  const { h1, m5 } = ttlSplit(u);
  const c = { input: (u.input_tokens || 0) * i, cache_read: (u.cache_read_input_tokens || 0) * i * 0.1, cache_write: (h1 * 2 + m5 * 1.25) * i, output: (u.output_tokens || 0) * o };
  return { ...c, total: c.input + c.cache_read + c.cache_write + c.output };
}

const clip = (s) => (s.length <= CLIP ? s : `${s.slice(0, CLIP / 2)}\n…[${s.length - CLIP} chars clipped]…\n${s.slice(-CLIP / 2)}`);
const textOf = (c) => (typeof c === 'string' ? c
  : Array.isArray(c) ? c.map((x) => (x.type === 'text' ? x.text : `[${x.type}]`)).join('\n') : '');

// Low-cardinality bucket for the Tool Errors widget.
function errorType(out) {
  if (/^Exit code \d+/.test(out)) return 'nonzero_exit';
  if (/EISDIR/.test(out)) return 'read_directory';
  const m = out.match(/<tool_use_error>([\s\S]*?)<\/tool_use_error>/);
  if (!m) return 'tool_error';
  if (/does not exist|not found|no such file|ENOENT/i.test(m[1])) return 'file_not_found';
  if (/string to replace not found|did not match/i.test(m[1])) return 'edit_no_match';
  if (/not been read|read it first/i.test(m[1])) return 'edit_before_read';
  return 'tool_use_error';
}

// Transcript lines -> plain span records (no Sentry calls, so it is testable).
function spansFromTranscript(lines) {
  const ev = [];
  for (const l of lines) {
    let e; try { e = JSON.parse(l); } catch (_) { continue; }
    if ((e.type === 'user' || e.type === 'assistant') && e.message && e.timestamp && !e.isSidechain) ev.push(e);
  }
  const chats = [];
  const tools = new Map(); // tool_use id -> record, insertion-ordered
  let sentAt = null; // when the next API request went out: the last line before it
  let pending = []; // input messages since the previous request
  let cur = null;
  for (const e of ev) {
    const t = Date.parse(e.timestamp);
    const m = e.message;
    if (e.type === 'assistant') {
      if (!cur || cur.id !== m.id) {
        cur = { id: m.id, model: m.model, start: sentAt ?? t, end: t, usage: {}, out: [], input: pending, stop: null };
        chats.push(cur);
        pending = [];
      }
      cur.end = t;
      // Every content block repeats the usage; output_tokens can grow along the way.
      if (m.usage) cur.usage = { ...m.usage, output_tokens: Math.max(cur.usage.output_tokens || 0, m.usage.output_tokens || 0) };
      if (m.stop_reason) cur.stop = m.stop_reason;
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b.type === 'text' && b.text) cur.out.push({ type: 'text', content: b.text });
        if (b.type === 'tool_use') {
          cur.out.push({ type: 'tool_call', id: b.id, name: b.name, arguments: b.input });
          tools.set(b.id, { id: b.id, name: b.name, input: b.input, start: t, end: null });
        }
      }
    } else if (typeof m.content === 'string') {
      if (!e.isMeta) pending.push({ role: 'user', parts: [{ type: 'text', content: m.content }] });
    } else {
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b.type === 'tool_result') {
          const out = textOf(b.content);
          const tool = tools.get(b.tool_use_id);
          if (tool && tool.end === null) Object.assign(tool, { end: t, output: out, error: !!b.is_error });
          pending.push({ role: 'tool', parts: [{ type: 'tool_call_response', id: b.tool_use_id, response: out }] });
        } else if (b.type === 'text' && !e.isMeta) {
          pending.push({ role: 'user', parts: [{ type: 'text', content: b.text }] });
        }
      }
    }
    sentAt = t;
  }
  const last = ev.length ? Date.parse(ev[ev.length - 1].timestamp) : Date.now();
  for (const tool of tools.values()) if (tool.end === null) Object.assign(tool, { end: last, output: '', error: true, missing: true });
  return {
    sessionId: ev.length ? ev[0].sessionId : undefined,
    start: ev.length ? Date.parse(ev[0].timestamp) : last,
    end: last,
    chats,
    tools: [...tools.values()],
  };
}

let ready = false;
function init() {
  if (ready) return;
  ready = true;
  const dry = process.env.SENTRY_DRY_RUN;
  Sentry.init({
    dsn: dry ? 'https://public@dry-run.invalid/1' : process.env.SENTRY_DSN,
    tracesSampleRate: 1,
    defaultIntegrations: false, // spans below are built by hand; no auto-instrumentation of the runner
    environment: process.env.SENTRY_ENVIRONMENT || 'chisle-bench',
    ...(dry && {
      transport: (o) => Sentry.createTransport(o, async (req) => {
        fs.appendFileSync(dry, (typeof req.body === 'string' ? req.body : Buffer.from(req.body).toString('utf8')) + '\n');
        return { statusCode: 200 };
      }),
    }),
  });
}

// One cell -> one trace. `redact` scrubs every string that leaves the machine.
function exportCell({ transcript, rec, model, redact }) {
  init();
  const run = spansFromTranscript(fs.readFileSync(transcript, 'utf8').split('\n'));
  const msg = (v) => clip(redact(typeof v === 'string' ? v : JSON.stringify(v)));
  const messages = (list) => redact(JSON.stringify(list.map((x) => ({
    ...x,
    parts: x.parts.map((p) => {
      if (p.type === 'text') return { ...p, content: clip(p.content) };
      if (p.type === 'tool_call_response') return { ...p, response: clip(p.response) };
      return { ...p, arguments: clip(JSON.stringify(p.arguments)) };
    }),
  }))));
  const conv = run.sessionId || rec.session_id;
  const bench = {
    'bench.arm': rec.arm, 'bench.fixture': rec.fixture, 'bench.seed': rec.seed,
    ...(process.env.BENCH_EXPERIMENT && { 'bench.experiment': process.env.BENCH_EXPERIMENT }),
    'gen_ai.conversation.id': conv, 'gen_ai.agent.name': 'claude-code', 'gen_ai.provider.name': 'anthropic',
  };
  const sum = (f) => run.chats.reduce((a, c) => a + f(c.usage), 0);
  const cacheRead = sum((u) => u.cache_read_input_tokens || 0);
  const cacheWrite = sum((u) => u.cache_creation_input_tokens || 0);
  const inTok = sum((u) => u.input_tokens || 0) + cacheRead + cacheWrite;
  const toolBytes = run.tools.reduce((a, t) => a + Buffer.byteLength(t.output), 0);
  const costs = run.chats.map((c) => costOf(c.model, c.usage));
  const traced = costs.every(Boolean) ? costs.reduce((a, c) => a + c.total, 0) : null;
  const first = run.chats[0] ? run.chats[0].usage : {};

  Sentry.startNewTrace(() => {
    const root = Sentry.startInactiveSpan({
      name: 'invoke_agent claude-code',
      op: 'gen_ai.invoke_agent',
      startTime: new Date(run.start),
      forceTransaction: true,
      parentSpan: null,
      attributes: {
        ...bench,
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.request.model': model,
        // Run totals live under bench.* so dashboards that sum gen_ai.usage.* over spans don't count them twice.
        'bench.pass': rec.pass === true,
        'bench.cost_usd': rec.cost_usd || 0,
        'bench.turns': rec.turns || 0,
        'bench.model_calls': run.chats.length,
        'bench.tool_calls': run.tools.length,
        'bench.tool_errors': run.tools.filter((t) => t.error && !/^Exit code \d+/.test(t.output)).length,
        'bench.tool_result_bytes': toolBytes,
        'bench.input': inTok,
        'bench.cache_read': cacheRead,
        'bench.cache_write': cacheWrite,
        'bench.cache_write_1h': run.chats.reduce((a, c) => a + ttlSplit(c.usage).h1, 0),
        'bench.output': sum((u) => u.output_tokens || 0),
        'bench.compressed_chars': rec.compressed_chars || 0,
        'bench.first_call_cache_read': first.cache_read_input_tokens || 0,
        'bench.first_call_cache_write': first.cache_creation_input_tokens || 0,
        'bench.loc_delta': rec.loc_delta || 0,
        'bench.files_touched': (rec.files_touched || []).length,
        'bench.test_output': rec.pass ? '' : msg(rec.test_output || ''),
      },
    });
    for (const c of run.chats) {
      const u = c.usage;
      const cr = u.cache_read_input_tokens || 0;
      const cw = u.cache_creation_input_tokens || 0;
      const inp = (u.input_tokens || 0) + cr + cw; // Sentry wants the full prompt, cached parts included
      const span = Sentry.startInactiveSpan({
        name: `chat ${c.model}`,
        op: 'gen_ai.chat',
        startTime: new Date(c.start),
        parentSpan: root,
        attributes: {
          ...bench,
          'gen_ai.operation.name': 'chat',
          'gen_ai.request.model': c.model,
          'gen_ai.response.model': c.model,
          'gen_ai.response.id': c.id,
          'gen_ai.usage.input_tokens': inp,
          'gen_ai.usage.cache_read.input_tokens': cr,
          'gen_ai.usage.cache_creation.input_tokens': cw,
          // Custom keys avoid the word "token": Sentry's default data scrubber
          // drops any attribute named like one (gen_ai.usage.* are exempt).
          'claude.cache_write_1h': ttlSplit(u).h1,
          'claude.cache_write_5m': ttlSplit(u).m5,
          'gen_ai.usage.output_tokens': u.output_tokens || 0,
          'gen_ai.usage.total_tokens': inp + (u.output_tokens || 0),
          'gen_ai.response.finish_reasons': [c.stop || 'unknown'],
          'gen_ai.input.messages': messages(c.input),
          'gen_ai.output.messages': messages([{ role: 'assistant', parts: c.out, finish_reason: c.stop || 'unknown' }]),
        },
      });
      // SENTRY_NO_COST=1 leaves pricing to Sentry, to compare its numbers with Claude Code's bill.
      const cost = process.env.SENTRY_NO_COST === '1' ? null : costOf(c.model, u);
      if (cost) {
        span.setAttribute('gen_ai.cost.input_tokens', cost.input + cost.cache_read + cost.cache_write);
        span.setAttribute('gen_ai.cost.cache_read.input_tokens', cost.cache_read);
        span.setAttribute('gen_ai.cost.cache_creation.input_tokens', cost.cache_write);
        span.setAttribute('gen_ai.cost.output_tokens', cost.output);
        span.setAttribute('gen_ai.cost.total_tokens', cost.total);
      }
      span.end(new Date(c.end));
    }
    for (const t of run.tools) {
      const span = Sentry.startInactiveSpan({
        name: `execute_tool ${t.name}`,
        op: 'gen_ai.execute_tool',
        startTime: new Date(t.start),
        parentSpan: root,
        attributes: {
          ...bench,
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.tool.name': t.name,
          'gen_ai.tool.type': 'function',
          'gen_ai.tool.call.id': t.id,
          'gen_ai.tool.call.arguments': msg(t.input || {}),
          'gen_ai.tool.call.result': msg(t.output),
          'gen_ai.tool.call.result.size': Buffer.byteLength(t.output),
          // The older names, which some Sentry views still read.
          'gen_ai.tool.input': msg(t.input || {}),
          'gen_ai.tool.output': msg(t.output),
        },
      });
      const exit = /^Exit code (\d+)/.exec(t.output);
      if (exit) {
        // Claude Code flags a failing command as a tool error, but the call worked:
        // the tests failed. Kept as an exit code so Tool Errors shows broken calls only.
        span.setAttribute('process.exit.code', Number(exit[1]));
      } else if (t.error) {
        span.setStatus({ code: 2, message: 'internal_error' });
        span.setAttribute('error.type', t.missing ? 'no_result' : errorType(t.output));
      }
      if (/is a directory, which Read cannot open, so Chisle listed it/.test(t.output)) span.setAttribute('chisle.read_dir_listing', true);
      span.end(new Date(t.end));
    }
    if (rec.error) root.setStatus({ code: 2, message: 'internal_error' });
    root.end(new Date(run.end));
  });
  return { sessionId: conv, chats: run.chats.length, tools: run.tools.length, inputTokens: inTok, tracedCost: traced };
}

const flush = () => (ready ? Sentry.flush(15000) : Promise.resolve(true));

module.exports = { spansFromTranscript, exportCell, flush, errorType };

// Re-send saved cells, e.g. once a DSN exists:
//   SENTRY_DSN=... node export.js <raw-dir> <transcript-dir> <model>
// Sentry drops spans older than about five days, so do it soon after the run.
if (require.main === module) {
  const path = require('path');
  const [raw, dir, model] = process.argv.slice(2);
  if (!raw || !dir || !model || !(process.env.SENTRY_DSN || process.env.SENTRY_DRY_RUN)) {
    console.error('usage: SENTRY_DSN=... node export.js <raw-dir> <transcript-dir> <model>');
    process.exit(1);
  }
  const redact = (s) => s.replace(/[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>'); // same as run.js
  let n = 0;
  for (const f of fs.readdirSync(raw).filter((x) => x.endsWith('.json'))) {
    const transcript = path.join(dir, f.replace(/\.json$/, '.jsonl'));
    if (!fs.existsSync(transcript)) continue;
    exportCell({ transcript, rec: JSON.parse(fs.readFileSync(path.join(raw, f), 'utf8')), model, redact });
    n++;
  }
  flush().then((ok) => console.log(`${n} cells ${ok ? 'sent' : 'queued, flush timed out'}`));
}
