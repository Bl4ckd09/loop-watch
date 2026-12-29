import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import loopWatch from './loop-watch.mjs';

function session() {
  const hooks = new Map();
  const notices = [], pending = [];
  const ctx = {
    agent: { kind: 'main' }, cwd: '/private/test-project', hasUI: true,
    ui: { notify: (message) => notices.push(message) },
    setTimeout: (callback) => pending.push(callback),
  };
  loopWatch({ on: (name, fn) => hooks.set(name, fn) });
  const emit = (name, data) => hooks.get(name)(data, ctx);
  const start = () => emit('agent_start', {});
  let id = 0;
  const edit = (isError = false) => emit('tool_result', { toolName: 'edit', toolCallId: `edit-${++id}`, isError });
  const check = (command, text) => {
    const event = { toolName: 'bash', toolCallId: `check-${++id}`, input: { command } };
    emit('tool_call', event);
    emit('tool_result', { ...event, isError: text !== undefined, content: text === undefined ? [] : [{ type: 'text', text }] });
  };
  start();
  return { check, edit, start, ctx, notices, pending };
}

const pythonFailure = 'FAILED tests/test_layout.py::test_reflow - AssertionError: actual differs';

test('warns on the third identical failed check across two edits and suppresses repeats', () => {
  const s = session();
  s.check('uv run pytest', pythonFailure);
  s.edit(); s.check('uv run pytest', pythonFailure);
  assert.equal(s.notices.length, 0);
  s.edit(); s.check('uv run pytest', pythonFailure);
  assert.match(s.notices[0], /pytest returned the same failure after two edits/);
  s.edit(); s.check('uv run pytest', pythonFailure);
  assert.equal(s.notices.length, 1);
  s.check('uv run pytest');
  s.check('uv run pytest', pythonFailure);
  s.edit(); s.check('uv run pytest', pythonFailure);
  s.edit(); s.check('uv run pytest', pythonFailure);
  assert.equal(s.notices.length, 2);
});

test('separate checks, changing failures, and healthy retries stay quiet', () => {
  const s = session();
  s.check('arduino-cli compile receiver', 'toolchain.h:297:40: error: macro "max"');
  s.edit(); s.check('arduino-cli compile receiver');
  s.check('uv run pytest', 'smoke.cpp:120:33: error: undeclared identifier max');
  s.edit(); s.check('uv run pytest', pythonFailure);
  s.edit(); s.check('uv run pytest', pythonFailure);
  s.check('uv run pytest');
  s.check('arduino-cli compile receiver');
  assert.deepEqual(s.notices, []);
});

test('rejected edits, unrecognized output, compound commands and subagents do not trigger a loop alert', () => {
  const s = session();
  for (let i = 0; i < 4; i++) {
    s.check('pytest', pythonFailure); s.edit(true);
  }
  for (let i = 0; i < 4; i++) {
    s.edit(); s.check('pytest', 'Tool approval not granted');
    s.check('pytest && echo done', pythonFailure);
  }
  s.ctx.agent.kind = 'sub';
  for (let i = 0; i < 4; i++) { s.edit(); s.check('pytest', pythonFailure); }
  assert.deepEqual(s.notices, []);
});

test('the warning is immediate, and the optional OTLP link selects the flagged check', async (t) => {
  let request;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    request = { path: req.url, body: Buffer.concat(chunks).toString() };
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const host = `http://127.0.0.1:${server.address().port}`;
  const env = { LANGFUSE_BASE_URL: host, LANGFUSE_PROJECT_ID: 'demo-project', LANGFUSE_PUBLIC_KEY: 'test-public', LANGFUSE_SECRET_KEY: 'test-secret' };
  const originals = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const s = session();
  for (let i = 0; i < 3; i++) { s.edit(); s.check('pytest private_test.py', pythonFailure); }
  assert.equal(s.notices.length, 1);
  assert.equal(request, undefined);
  await s.pending.shift()();
  const spans = JSON.parse(request.body).resourceSpans[0].scopeSpans[0].spans;
  const flagged = spans.at(-1);
  assert.equal(request.path, '/api/public/otel/v1/traces');
  assert.equal(spans.length, 4);
  assert.equal(flagged.name, 'pytest / attempt 3');
  assert.equal(s.notices.at(-1), `Loop watch evidence: ${host}/project/demo-project/traces/${flagged.traceId}?observation=${flagged.spanId}`);
  assert.doesNotMatch(request.body, /test_layout|private_test|test-project|actual differs|test-secret/);
});

test('assignment values stay out of warnings and remain part of the command identity', () => {
  const s = session();
  for (const value of ['first', 'second', 'first', 'first']) {
    s.check(`PYTHONPATH=${value} pytest -q 2>&1`, pythonFailure);
    s.edit();
  }
  assert.deepEqual(s.notices, []);
  s.check('PYTHONPATH=first pytest -q 2>&1', pythonFailure);
  assert.equal(s.notices.length, 1);
  assert.match(s.notices[0], /pytest returned/);
  assert.doesNotMatch(s.notices[0], /PYTHONPATH|first|2>&1/);
});
