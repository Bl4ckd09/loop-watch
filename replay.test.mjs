import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const replay = fileURLToPath(new URL('./replay.mjs', import.meta.url));
const cwd = '/private/replay-fixture-working-directory';
const command = 'node --test replay-fixture-secret.test.mjs';
const failure = `AssertionError: replay-fixture-secret ${'x'.repeat(350)}`;
const minute = 60_000;

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'loop-watch-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function session() {
  const rows = [JSON.stringify({ type: 'session', cwd })];
  let time = Date.UTC(2026, 0, 1);
  let id = 0;
  function message(fields) {
    time += minute;
    rows.push(JSON.stringify({ type: 'message', timestamp: new Date(time).toISOString(),
      message: { ...fields, timestamp: time } }));
    return time;
  }
  function tool(toolName, input, text, isError = text !== undefined) {
    const toolCallId = String(++id);
    message({ role: 'assistant', content: [{ type: 'toolCall', id: toolCallId, name: toolName, arguments: input }] });
    return message({ role: 'toolResult', toolName, toolCallId, isError,
      content: text === undefined ? [] : [{ type: 'text', text }] });
  }
  const user = (attribution = 'user') => message({ role: 'user', attribution });
  user();
  return {
    user,
    check: (text, cmd = command) => tool('bash', { command: cmd }, text),
    edit: (name = 'edit', isError = false) => tool(name, {}, undefined, isError),
    wait: (minutes) => { time += minutes * minute; },
    broken: () => rows.push('{broken fixture line'),
    async save(dir, name) {
      const file = join(dir, 'sessions', 'fixture-project', `${name}.jsonl`);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, `${rows.join('\n')}\n`);
      return file;
    },
  };
}

function loop(s, texts, cmd = command) {
  s.check(texts[0], cmd);
  s.edit('write');
  s.check(texts[1], cmd);
  s.edit('ast_edit');
  return s.check(texts[2], cmd);
}

async function run(dir, ...args) {
  execFileSync(process.execPath, [replay, 'sessions', ...args], { cwd: dir });
  const path = args.includes('--out') ? args[args.indexOf('--out') + 1] : 'results/replay.json';
  const json = await readFile(join(dir, path), 'utf8');
  return { json, totals: JSON.parse(json) };
}

test('replays direct sessions and keeps fixture data out of public totals', async (t) => {
  const dir = await sandbox(t);
  const repeated = [failure, failure, failure];
  const trueLoop = session();
  const time = loop(trueLoop, repeated);
  trueLoop.edit();
  trueLoop.user('extension');
  trueLoop.check(failure);
  trueLoop.edit();
  trueLoop.check('SyntaxError: different follow-up');
  const pass = trueLoop.check();
  trueLoop.check(failure);
  const sessionFile = await trueLoop.save(dir, 'alert-fixture');
  const changing = session();
  loop(changing, [failure, 'AssertionError: changed fixture', failure]);
  await changing.save(dir, 'changing');
  const compound = session();
  const compoundCommand = `${command} && echo compound-fixture-secret`;
  loop(compound, repeated, compoundCommand);
  await compound.save(dir, 'compound');
  const healthy = session();
  healthy.check();
  healthy.broken();
  await healthy.save(dir, 'healthy');
  await trueLoop.save(dir, 'subagents/ignored');

  const detailsPath = 'private/alerts.json';
  const minutes = (pass - time) / minute;
  const { json, totals } = await run(dir, '--out', 'results/custom.json', '--details', detailsPath);
  assert.deepEqual(totals, {
    sessions: 4, sessionsWithChecks: 3, recognisedChecks: 11, failedChecks: 9,
    alerts: 1, sessionsWithAlerts: 1, skippedLines: 1, alertsFollowedByPass: 1,
    rawLoops: 3, rawLoopsWithAlert: 1, rawLoopsWithoutAlert: {
      'unrecognised command': 0, 'compound command': 1, 'failure text changed': 1,
      'no recognised failure text': 0, other: 0,
    },
    medianFurtherSameFailures: 2, medianMinutesAfterAlert: minutes,
  });
  for (const secret of [cwd, command, compoundCommand, 'replay-fixture-secret', 'changed fixture',
    'different follow-up', 'alert-fixture', 'fixture-project', 'broken fixture line']) {
    assert.ok(!json.includes(secret), `public results leaked ${secret}`);
  }
  assert.deepEqual(JSON.parse(await readFile(join(dir, detailsPath), 'utf8')), [{
    sessionFile: relative(dir, sessionFile), time, command,
    failures: [failure.slice(0, 300), failure.slice(0, 300), 'SyntaxError: different follow-up', failure.slice(0, 300)],
    furtherSameFailures: 2, passed: true, minutes,
  }]);
});

test('separates raw miss reasons and stops follow-up at a user turn', async (t) => {
  const dir = await sandbox(t);
  const s = session();
  const repeated = [failure, failure, failure];
  loop(s, repeated, 'cd fixture && check-unknown-fixture');
  loop(s, [failure, 'Tool approval not granted', failure]);
  s.user();
  s.check(failure);
  s.edit();
  s.wait(11);
  s.check(failure);
  s.edit();
  s.check(failure);
  s.user();
  const firstAlert = loop(s, repeated);
  s.edit();
  const lastFailure = s.check(failure);
  s.user();
  s.check();
  const secondAlert = loop(s, repeated, `cd fixture && ${command}`);
  s.wait(2);
  const pass = s.check(undefined, `cd fixture && ${command}`);
  await s.save(dir, 'turns');

  const { totals } = await run(dir);
  assert.equal(totals.rawLoops, 5);
  assert.equal(totals.rawLoopsWithAlert, 2);
  assert.deepEqual(totals.rawLoopsWithoutAlert, {
    'unrecognised command': 1, 'compound command': 0, 'failure text changed': 0,
    'no recognised failure text': 1, other: 1,
  });
  assert.equal(totals.alerts, 2);
  assert.equal(totals.sessionsWithAlerts, 1);
  assert.equal(totals.alertsFollowedByPass, 1);
  assert.equal(totals.medianFurtherSameFailures, 0.5);
  assert.equal(totals.medianMinutesAfterAlert, ((lastFailure - firstAlert) + (pass - secondAlert)) / (2 * minute));
});

// Expected alerts are specified independently of the detector and its raw-loop heuristic.
test('labeled replay warns exactly on the third eligible failure', async (t) => {
  const dir = await sandbox(t);
  const expected = new Map();
  const positive = [
    ['pytest', 'pytest', 'FAILED tests/unit.py::test_sum'],
    ['redirect', 'pytest -q 2>&1', 'FAILED tests/unit.py::test_sum'],
    ['rust', 'cargo check', 'error[E0308]: mismatched types'],
    ['node', 'node --test', 'AssertionError [ERR_ASSERTION]: values differ'],
    ['ts', 'npx tsc --noEmit', 'src/app.ts(11,3): error TS2322: wrong type'],
    ['python-lines', 'python -m pytest', 'SyntaxError: invalid syntax (unit.py, line LINE)'],
    ['env', 'PYTHONPATH=. pytest', 'FAILED tests/unit.py::test_sum'],
  ];
  for (const [name, cmd, error] of positive) {
    const s = session();
    const when = loop(s, [10, 12, 14].map(n => error.replace('LINE', n)), cmd);
    s.edit();
    s.check(error.replace('LINE', 16), cmd);
    await s.save(dir, name);
    expected.set(name, when);
  }

  const negative = {
    'changing-error': s => loop(s, [failure, 'SyntaxError: changed', failure]),
    'no-edits': s => { for (let i = 0; i < 3; i++) s.check(failure); },
    'rejected-edit': s => { s.check(failure); s.edit('edit', true); s.check(failure); s.edit(); s.check(failure); },
    'pass-third': s => loop(s, [failure, failure, undefined]),
    'different-tests': s => loop(s, ['FAILED a', 'FAILED b', 'FAILED c'], 'pytest'),
    'new-turn': s => { s.check(failure); s.edit(); s.user(); s.check(failure); s.edit(); s.check(failure); },
    'expired': s => { s.check(failure); s.edit(); s.wait(11); s.check(failure); s.edit(); s.check(failure); },
    'pipeline': s => loop(s, Array(3).fill(failure), 'pytest 2>&1 | tail'),
    'compound': s => loop(s, Array(3).fill(failure), 'pytest 2>&1 && echo done'),
    'rust-code-change': s => loop(s, ['error[E0308]: type', 'error[E0400]: type', 'error[E0308]: type'], 'cargo test'),
    'value-change': s => loop(s, ['AssertionError: got 1', 'AssertionError: got 2', 'AssertionError: got 3']),
  };
  for (const [name, fill] of Object.entries(negative)) {
    const s = session();
    fill(s);
    await s.save(dir, name);
  }

  const { totals } = await run(dir, '--details', 'private/labeled.json');
  assert.equal(totals.sessions, expected.size + Object.keys(negative).length);
  assert.equal(totals.skippedLines, 0);
  const alerts = JSON.parse(await readFile(join(dir, 'private/labeled.json'), 'utf8'));
  const actual = alerts.map(a => [a.sessionFile.split('/').at(-1).slice(0, -6), a.time]);
  assert.deepEqual(actual.sort(), [...expected].sort());
  assert.equal(totals.alerts, expected.size);
});
