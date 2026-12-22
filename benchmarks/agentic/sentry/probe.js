#!/usr/bin/env node
// Ask Sentry what it charges: send one gen_ai.chat span per Claude model, with known token counts and
// no cost attributes, to the project's OTLP endpoint. Sentry fills in gen_ai.cost.* from its own price
// table. Also sends twin attributes with and without a "token" in the name, to show which ones the
// default data scrubbing deletes.
//
//   SENTRY_DSN=... node benchmarks/agentic/sentry/probe.js
//
// Then, in Explore → Traces, query `trace:<printed id>` and add the columns gen_ai.response.model,
// gen_ai.cost.cache_creation.input_tokens, gen_ai.cost.cache_read.input_tokens and
// gen_ai.cost.output_tokens. Each span has 300,000 cache-write, 600,000 cache-read and 100,000 fresh
// input tokens, and 50,000 output tokens, so cost / 0.3 is Sentry's price per million cache-write tokens.

const crypto = require('crypto');

const MODELS = [
  'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5',
  'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-opus-4-1',
  'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-haiku-4-5',
];

const dsn = new URL(process.env.SENTRY_DSN || '');
const project = dsn.pathname.split('/').filter(Boolean).pop();
const url = `${dsn.protocol}//${dsn.host}/api/${project}/integration/otlp/v1/traces`;
const hex = (n) => crypto.randomBytes(n).toString('hex');
const str = (key, v) => ({ key, value: { stringValue: v } });
const int = (key, v) => ({ key, value: { intValue: String(v) } });

const traceId = hex(16);
const now = BigInt(Date.now()) * 1_000_000n;
const span = (name, i, attributes) => ({
  traceId, spanId: hex(8), name, kind: 1, attributes, status: { code: 1 },
  startTimeUnixNano: String(now - BigInt(MODELS.length + 2 - i) * 1_000_000_000n),
  endTimeUnixNano: String(now - BigInt(MODELS.length + 1 - i) * 1_000_000_000n),
});

const spans = MODELS.map((m, i) => span(`chat ${m}`, i, [
  str('sentry.op', 'gen_ai.chat'), str('gen_ai.operation.name', 'chat'),
  str('gen_ai.request.model', m), str('gen_ai.response.model', m),
  int('gen_ai.usage.input_tokens', 1_000_000),               // includes the cache reads and writes
  int('gen_ai.usage.cache_read.input_tokens', 600_000),
  int('gen_ai.usage.cache_creation.input_tokens', 300_000),
  int('gen_ai.usage.output_tokens', 50_000),
]));
spans.push(span('scrubbing twins', MODELS.length, [
  str('sentry.op', 'probe.twins'),
  int('agent.call.uncached_input_tokens', 111), int('agent.call.uncached_input', 111),
  int('agent.turn.cache_write_tokens', 555), int('agent.turn.cache_write', 555),
]));

fetch(url, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-sentry-auth': `sentry sentry_key=${dsn.username}, sentry_version=7, sentry_client=chisle-probe/1`,
  },
  body: JSON.stringify({
    resourceSpans: [{
      resource: { attributes: [str('service.name', 'sentry-price-probe'), str('deployment.environment', 'probe-otlp')] },
      scopeSpans: [{ scope: { name: 'probe' }, spans }],
    }],
  }),
}).then((r) => console.log(r.status, `trace:${traceId}`));
