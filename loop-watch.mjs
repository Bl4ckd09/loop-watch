import { randomBytes } from 'node:crypto';

const CHECK = /^(?:(?:uv run |(?:\S*\/)?python[\d.]* -m )?pytest|(?:npm|pnpm|bun) (?:run )?(?:test|typecheck|build)|node --test|(?:npx )?(?:vitest(?: run)?|tsc)|cargo (?:test|check|build)|go test|arduino-cli compile)(?=\s|$)/;
const EDITS = new Set(['edit', 'write', 'ast_edit']);
const THRESHOLD = 3;

function checkFor(input) {
  if (typeof input?.command !== 'string') return;
  const command = input.command.trim();
  if (/[\n`]|\$\(/.test(command)) return;
  // Strip only simple assignment prefixes and a final stderr redirect for matching.
  // The original command remains the key. Neither assignments nor arguments go into the label.
  const check = command.replace(/^cd [^\n;&|]+ &&\s*/, '')
    .replace(/^(?:[A-Za-z_]\w*=[\w./:+-]*[ \t]+)+/, '')
    .replace(/[ \t]+2>&1$/, '');
  // Inspect only one check per shell call.
  if (/[\n;&|`]/.test(check)) return;
  const match = CHECK.exec(check);
  if (match) return { command, label: match[0].replace(/^.*\bpytest$/, 'pytest') };
}

function failure(content) {
  for (const block of content ?? []) {
    if (block.type !== 'text') continue;
    const text = block.text.replace(/\x1b\[[0-9;]*m/g, '');
    const match = text.match(/^\s*(?:FAILED\s+\S[^\n]*|--- FAIL:\s+\S+|(?:\S[^\n]*?[ \t])?error(?: TS\d+|\[E\d+\])?:\s*\S[^\n]*|(?:AssertionError(?: \[ERR_ASSERTION\])?|ModuleNotFoundError|SyntaxError):\s*\S[^\n]*)/im);
    if (match) return match[0].trim()
      .replace(/:\d+(?=[:),])/g, ':#')
      .replace(/(\.[a-z0-9]+):\d+$/i, '$1:#')
      .replace(/\bline \d+\b/gi, 'line #')
      .replace(/\(\d+,\d+\)(?=: error TS)/g, '(#,#)');
  }
}

function detector() {
  let recent = [];
  let lastEnd = 0;
  return ({ key, signature, revision, start, end }) => {
    const prior = recent.at(-1);
    if (!signature || (prior && (prior.key !== key || prior.signature !== signature || start - lastEnd > 600_000))) recent = [];
    lastEnd = Math.max(lastEnd, end);
    if (!signature || recent.at(-1)?.revision >= revision || recent.length === THRESHOLD) return;
    recent.push({ key, signature, revision, start, end });
    if (recent.length === THRESHOLD) return recent.map(({ start, end }) => ({ start, end }));
  };
}

async function publish(label, attempts, env) {
  const { LANGFUSE_BASE_URL = 'https://cloud.langfuse.com', LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, LANGFUSE_PROJECT_ID } = env;
  if (!LANGFUSE_PUBLIC_KEY || !LANGFUSE_SECRET_KEY || !LANGFUSE_PROJECT_ID) return;
  const host = new URL(LANGFUSE_BASE_URL);
  if (host.protocol !== 'https:' && !(host.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(host.hostname))) {
    throw new Error('Langfuse requires HTTPS outside localhost');
  }
  const traceId = randomBytes(16).toString('hex');
  const attrs = (values) => Object.entries(values).map(([key, stringValue]) => ({ key, value: { stringValue } }));
  const span = (name, start, end, values) => ({
    name, traceId, spanId: randomBytes(8).toString('hex'), kind: 1,
    startTimeUnixNano: String(BigInt(start) * 1_000_000n), endTimeUnixNano: String(BigInt(end) * 1_000_000n),
    attributes: attrs({ 'langfuse.environment': 'local-loop-watch', ...values }),
  });
  const name = `Loop watch / ${label}`;
  const root = span(name, attempts[0].start, attempts.at(-1).end, {
    'langfuse.trace.name': name,
    'langfuse.observation.output': 'Same check and failure after two intervening edits. Advisory only.',
  });
  const checks = attempts.map(({ start, end }, i) => ({
    ...span(`${label} / attempt ${i + 1}`, start, end, {
      'langfuse.observation.level': 'ERROR',
      'langfuse.observation.output': i === attempts.length - 1 ? 'Local watcher flagged the repeated failure here.' : 'Same failure signature.',
    }), parentSpanId: root.spanId, status: { code: 2 },
  }));
  const res = await fetch(new URL('/api/public/otel/v1/traces', host), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3_000),
    headers: { 'Content-Type': 'application/json', 'x-langfuse-ingestion-version': '4', Authorization: `Basic ${Buffer.from(`${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}`).toString('base64')}` },
    body: JSON.stringify({ resourceSpans: [{ resource: { attributes: attrs({ 'service.name': 'omp-loop-watch' }) }, scopeSpans: [{ scope: { name: 'omp-loop-watch' }, spans: [root, ...checks] }] }] }),
  });
  const body = await res.text();
  if (!res.ok || (body && Number(JSON.parse(body).partialSuccess?.rejectedSpans))) throw new Error('OTLP import rejected');
  return new URL(`/project/${encodeURIComponent(LANGFUSE_PROJECT_ID)}/traces/${traceId}?observation=${checks.at(-1).spanId}`, host).href;
}

export default function loopWatch(pi) {
  let revision = 0;
  let observe = detector();
  const active = new Map();
  const main = (ctx) => ctx.agent.kind === 'main';
  const notify = (ctx, message) => {
    if (ctx.hasUI) ctx.ui.notify(message, 'warning');
    else process.stderr.write(`${message}\n`);
  };
  pi.on('session_start', (_event, ctx) => {
    if (main(ctx) && ctx.hasUI) ctx.ui.notify('Loop watch active. Checks stay local unless Langfuse export is configured.', 'info');
  });
  pi.on('agent_start', (_event, ctx) => {
    if (!main(ctx)) return;
    active.clear();
    revision = 0;
    observe = detector();
  });
  pi.on('tool_call', (event, ctx) => {
    if (!main(ctx) || event.toolName !== 'bash') return;
    const check = checkFor(event.input);
    if (check) active.set(event.toolCallId, { ...check, revision, start: Date.now() });
  });
  pi.on('tool_result', (event, ctx) => {
    if (!main(ctx)) return;
    if (EDITS.has(event.toolName) && !event.isError) revision++;
    const check = active.get(event.toolCallId);
    if (!check) return;
    active.delete(event.toolCallId);
    const signature = event.isError && failure(event.content);
    const attempts = observe({ ...check, key: `${ctx.cwd}\0${check.command}`, signature, end: Date.now() });
    if (!attempts) return;
    notify(ctx, `Loop watch: ${check.label} returned the same failure after two edits. This is an advisory, not a stop.`);
    ctx.setTimeout(async () => {
      let url;
      try {
        url = await publish(check.label, attempts, process.env);
      } catch {
        notify(ctx, 'Loop watch: Langfuse upload failed. The local alert still applies.');
        return;
      }
      if (url) notify(ctx, `Loop watch evidence: ${url}`);
    }, 0);
  });
}
