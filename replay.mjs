import { createReadStream } from 'node:fs';
import { mkdir, opendir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import loopWatch from './loop-watch.mjs';

const edits = new Set(['edit', 'write', 'ast_edit']);
const probeCommand = 'node --test';

function hooks(ctx) {
  const handlers = new Map();
  loopWatch({ on: (name, handler) => handlers.set(name, handler) });
  return (name, event, time) => {
    const now = Date.now;
    let readClock = false;
    Date.now = () => {
      readClock = true;
      return time;
    };
    try {
      handlers.get(name)(event, ctx);
    } finally {
      Date.now = now;
    }
    // The bash call hook reads the clock only after its matcher accepts the command.
    return readClock;
  };
}

function context(notify) {
  return { agent: { kind: 'main' }, cwd: '', hasUI: true, ui: { notify }, setTimeout() {} };
}

function probes() {
  let alerted;
  const emit = hooks(context(() => { alerted = true; }));
  const check = (command) => emit('tool_call', {
    toolName: 'bash', toolCallId: 'probe', input: { command },
  }, 0);

  function matches(first, second = first, third = second) {
    // Replay a controlled loop to compare the extension's own failure signatures.
    emit('agent_start', {}, 0);
    alerted = false;
    for (const content of [first, second, third]) {
      check(probeCommand);
      emit('tool_result', { toolName: 'bash', toolCallId: 'probe', isError: true, content }, 0);
      emit('tool_result', { toolName: 'edit', isError: false }, 0);
    }
    return alerted;
  }

  function compound(command) {
    let body = command.trim();
    const separator = body.indexOf('&&');
    if (separator !== -1 && check(`${body.slice(0, separator + 2)} ${probeCommand}`)) {
      body = body.slice(separator + 2);
    }
    // A known check prefix leaves only the extension's shell syntax filter to reject it.
    return !check(`${probeCommand} ${body}`);
  }

  return { matches, compound };
}

function median(values) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  if (!values.length) return 0;
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function excerpt(content) {
  let text = '';
  for (const block of content) {
    if (block.type !== 'text') continue;
    if (text) text += '\n';
    text += block.text.slice(0, 300 - text.length);
    if (text.length === 300) break;
  }
  return text;
}

async function replaySession(file, totals, samples, details, probe) {
  let alerted = false;
  const ctx = context((_message, level) => { alerted = level === 'warning'; });
  const emit = hooks(ctx);
  const calls = new Map();
  const streaks = new Map();
  const following = new Map();
  let revision = 0;
  let inSegment = false;
  let checked = false;
  let hadAlert = false;

  function finishStreak(streak) {
    if (!streak || streak.length < 3) return;
    totals.rawLoops++;
    if (streak.alerted) totals.rawLoopsWithAlert++;
    else totals.rawLoopsWithoutAlert[streak.reason]++;
  }

  function finishAlert(alert) {
    const passed = alert.passTime !== undefined;
    const minutes = ((alert.passTime ?? alert.lastTime) - alert.time) / 60_000;
    if (passed) totals.alertsFollowedByPass++;
    samples.failures.push(alert.sameFailures);
    samples.minutes.push(minutes);
    if (details) details.push({
      sessionFile: file, time: alert.time, command: alert.command, failures: alert.failures,
      furtherSameFailures: alert.sameFailures, passed, minutes,
    });
  }

  function finishSegment() {
    for (const streak of streaks.values()) finishStreak(streak);
    for (const alerts of following.values()) for (const alert of alerts) finishAlert(alert);
    streaks.clear();
    following.clear();
  }

  function trackRaw(call, isError, content) {
    const prior = streaks.get(call.command);
    if (!isError || (prior && call.revision <= prior.revision)) finishStreak(prior);
    if (!isError) {
      streaks.delete(call.command);
      return;
    }
    const streak = prior && call.revision > prior.revision ? prior : { length: 0, failures: [] };
    streak.length++;
    streak.revision = revision;
    streak.alerted ||= alerted;
    if (streak.length < 3 && call.recognised && !streak.alerted) streak.failures.push(content);
    if (streak.length === 3) {
      if (!streak.alerted) {
        if (!call.recognised) {
          streak.reason = probe.compound(call.command) ? 'compound command' : 'unrecognised command';
        } else {
          const [first, second] = streak.failures;
          if (probe.matches(first, second, content)) streak.reason = 'other';
          else if ([first, second, content].some((failure) => !probe.matches(failure))) {
            streak.reason = 'no recognised failure text';
          } else streak.reason = 'failure text changed';
        }
      }
      delete streak.failures;
    }
    streaks.set(call.command, streak);
  }

  function trackAlerts(command, isError, content, time) {
    const key = command.trim();
    let alerts = following.get(key);
    if (alerts) {
      for (const alert of alerts) {
        alert.lastTime = time;
        if (isError) {
          if (probe.matches(alert.content, content)) alert.sameFailures++;
          if (details) alert.failures.push(excerpt(content));
        } else alert.passTime ??= time;
      }
    }
    if (!alerted) return;
    totals.alerts++;
    hadAlert = true;
    if (!alerts) following.set(key, alerts = []);
    alerts.push({ command, content, time, lastTime: time, sameFailures: 0,
      failures: details ? [excerpt(content)] : undefined });
  }

  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      totals.skippedLines++;
      continue;
    }
    if (record?.type === 'session') {
      ctx.cwd = record.cwd;
      emit('session_start', {}, Date.parse(record.timestamp) || 0);
      continue;
    }
    if (record?.type !== 'message' || !record.message) continue;
    const message = record.message;
    const time = message.timestamp ?? (Date.parse(record.timestamp) || 0);
    if (message.role === 'user' && message.attribution === 'user') {
      finishSegment();
      calls.clear();
      revision = 0;
      inSegment = true;
      emit('agent_start', {}, time);
    } else if (message.role === 'assistant') {
      for (const block of message.content ?? []) {
        if (block.type !== 'toolCall') continue;
        const { name: toolName, id: toolCallId, arguments: input } = block;
        const recognised = emit('tool_call', { toolName, toolCallId, input }, time);
        if (toolName !== 'bash' || typeof input?.command !== 'string') continue;
        if (recognised) {
          totals.recognisedChecks++;
          checked = true;
        }
        calls.set(toolCallId, { command: input.command, recognised, revision });
      }
    } else if (message.role === 'toolResult') {
      const { toolName, toolCallId, isError, content = [] } = message;
      const call = calls.get(toolCallId);
      calls.delete(toolCallId);
      alerted = false;
      emit('tool_result', { toolName, toolCallId, isError, content }, time);
      if (edits.has(toolName) && !isError) revision++;
      if (!call) continue;
      if (call.recognised && isError) totals.failedChecks++;
      if (inSegment) trackRaw(call, isError, content);
      if (call.recognised) trackAlerts(call.command, isError, content, time);
    }
  }
  finishSegment();
  totals.sessions++;
  if (checked) totals.sessionsWithChecks++;
  if (hadAlert) totals.sessionsWithAlerts++;
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    out: { type: 'string', default: 'results/replay.json' }, details: { type: 'string' },
  } });
  if (positionals.length !== 1) throw new Error('Usage: node replay.mjs <sessions-dir> [--out results/replay.json] [--details private/alerts.json]');
  if (values.details && resolve(values.details) === resolve(values.out)) {
    throw new Error('Results and details require separate files');
  }
  for (const key of Object.keys(process.env)) if (key.startsWith('LANGFUSE_')) delete process.env[key];

  const totals = {
    sessions: 0, sessionsWithChecks: 0, recognisedChecks: 0, failedChecks: 0,
    alerts: 0, sessionsWithAlerts: 0, skippedLines: 0, alertsFollowedByPass: 0,
    rawLoops: 0, rawLoopsWithAlert: 0, rawLoopsWithoutAlert: {
      'unrecognised command': 0, 'compound command': 0, 'failure text changed': 0,
      'no recognised failure text': 0, other: 0,
    },
  };
  const samples = { failures: [], minutes: [] };
  const details = values.details ? [] : undefined;
  const probe = probes();
  for await (const project of await opendir(positionals[0])) {
    if (!project.isDirectory()) continue;
    const dir = join(positionals[0], project.name);
    for await (const session of await opendir(dir)) {
      if (session.isFile() && session.name.endsWith('.jsonl')) {
        await replaySession(join(dir, session.name), totals, samples, details, probe);
      }
    }
  }

  totals.medianFurtherSameFailures = median(samples.failures);
  totals.medianMinutesAfterAlert = median(samples.minutes);
  await mkdir(dirname(values.out), { recursive: true });
  await writeFile(values.out, `${JSON.stringify(totals, null, 2)}\n`);
  if (details) {
    await mkdir(dirname(values.details), { recursive: true, mode: 0o700 });
    await writeFile(values.details, `${JSON.stringify(details, null, 2)}\n`, { mode: 0o600 });
  }
}

await main();
