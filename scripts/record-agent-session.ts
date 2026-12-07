// Records a session in which a language model, not a script, uses the Keel tools to answer
// a question, and proves byte for byte that the figures the Deliverable 1, 2 and 3 tools
// returned to it are the ones the API sent.
//
//   npm run record:agent -- --out DIR
//   npm run record:agent -- --out DIR --server "npx -y @keel-official/mcp@0.3.0" --model sonnet
//   npm run record:agent -- --out DIR --prompt-file question.txt
//
// The companion of record-session.ts, which calls the tools from a fixed script. Here the
// host is Claude Code in print mode (`claude -p`), with the Keel server as its only MCP
// server and no built-in tools, so every action the model takes is a Keel tool call it
// chose. Three things are recorded at once:
//   - the API side: the same recording proxy as record-session.ts (scripts/recording.ts)
//     keeps every body the API sent, in api/NN.body;
//   - the protocol: the host starts scripts/mcp-tap.mjs instead of the server, which logs
//     every JSON-RPC message to mcp-messages.jsonl. That is where structuredContent is;
//     the host's transcript only holds the prose the model read;
//   - the host: Claude Code's stream-json transcript, transcript.jsonl, with the model id,
//     every tool call and the final answer.
// Each get_exposures, get_collapse_events and get_band_transitions call is then compared
// with the API body that call read (scripts/recording.ts, the same rules as
// record-session.ts): a body of the right path relayed between the call's request and its
// response, and whose bytes match. Calls to other Keel tools are listed and not compared.
//
// Run it outside this checkout when --server names the published package; inside it, npx
// resolves the package to the checkout itself (README, "Recording a session").
//
// The host runs with project settings only (`--setting-sources project`, in an empty
// directory), so the recorder's own hooks, plugins' skills and slash commands stay out of
// the session; without user settings the host's default model is not the user's, so
// --model defaults to opus. `--bare` would be cleaner still and is not used: it also skips
// the keychain, and a host signed in through it then answers nothing.
//
// One edit is made to what is written: the recorder's home directory is replaced by `~` in
// transcript.jsonl, mcp-config.json, report.json and REPORT.md, because the host's metadata names
// local paths (its memory directory, for one). The config written to disk names the tap and
// the server by those paths and carries PATH for npx; the copy kept here says
// `<inherited>` for PATH. Nothing the API sent or the model said contains a local path.
//
// Exits 1 if the host failed, a tool call errored, no compared tool was called, or any
// comparison failed, so a failed run cannot be mistaken for evidence. Ledger numbers in the
// answer are checked against the API bodies and reported, but do not fail the run: a model
// may rightly name a ledger it computed or rounded, and that is for a reader to judge.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_API_URL } from '../src/api/client.js';
import { COMPARED, type Check, type Exchange, stamp, startRecordingProxy } from './recording.js';

const DEFAULT_PROMPT = `You are helping a credit risk analyst who is reviewing Stellar assets as lending collateral. Use the Keel tools to answer, and quote the ledger sequence and methodology version with every figure.

1. Which Blend v2 reserves does Keel currently judge to EXCEED its max safe collateral, and which are WITHIN? Give each asset with its ratio.
2. Has USTRY:GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC been in a collapsed state? List its collapse events with entry and exit ledgers, and say whether any is still ongoing.
3. Which band transitions has Keel's public feed published for that asset? Summarise the latest five.

Answer concisely.`;

function option(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const outArg = option('out');
if (!outArg) {
  process.stderr.write(
    'usage: record-agent-session --out DIR [--api URL] [--server CMD] [--model M] [--prompt-file F] [--claude BIN] [--max-budget-usd N]\n',
  );
  process.exit(2);
}
const outDir = resolve(outArg);
const here = dirname(fileURLToPath(import.meta.url));
const upstream = (option('api', process.env.KEEL_API_URL || DEFAULT_API_URL) as string).replace(/\/+$/, '');
const serverCmd = (option('server', `${process.execPath} ${join(here, '..', 'dist', 'index.js')}`) as string).split(' ').filter(Boolean);
const model = option('model', 'opus') as string;
const claudeBin = option('claude', 'claude') as string;
const budget = option('max-budget-usd', '2') as string;
const promptFile = option('prompt-file');
const prompt = promptFile ? readFileSync(promptFile, 'utf8') : DEFAULT_PROMPT;

mkdirSync(join(outDir, 'api'), { recursive: true });
writeFileSync(join(outDir, 'prompt.txt'), prompt.endsWith('\n') ? prompt : `${prompt}\n`);

// ---- the proxy, the tap and the host -------------------------------------------------

const proxy = await startRecordingProxy(upstream, outDir);
const home = homedir();
const scrub = (text: string) => text.split(home).join('~');
const messagesFile = join(outDir, 'mcp-messages.jsonl');
writeFileSync(messagesFile, '');
const mcpConfig = {
  mcpServers: {
    keel: {
      command: process.execPath,
      args: [join(here, 'mcp-tap.mjs'), messagesFile, '--', ...serverCmd],
      env: { KEEL_API_URL: proxy.url, KEEL_TIMEOUT_MS: '60000', PATH: process.env.PATH ?? '' },
    },
  },
};
// An empty working directory, so no project instructions reach the model. The config the
// host reads lives there; the copy kept with the record has PATH elided.
const cwd = mkdtempSync(join(tmpdir(), 'keel-agent-session-'));
const configFile = join(cwd, 'mcp-config.json');
writeFileSync(configFile, `${JSON.stringify(mcpConfig, null, 2)}\n`);
const kept = structuredClone(mcpConfig);
kept.mcpServers.keel.env.PATH = '<inherited>';
writeFileSync(join(outDir, 'mcp-config.json'), scrub(`${JSON.stringify(kept, null, 2)}\n`));

const claudeArgs = [
  '-p',
  prompt,
  '--mcp-config',
  configFile,
  '--strict-mcp-config',
  // No built-in tools: the model can read nothing and run nothing but the Keel tools.
  '--tools',
  '',
  // Every Keel tool is read only (READ_ONLY annotations in src/tools/result.ts), so all are
  // allowed without a prompt, which print mode could not answer anyway.
  '--allowedTools',
  'mcp__keel',
  '--output-format',
  'stream-json',
  '--verbose',
  '--no-session-persistence',
  '--setting-sources',
  'project',
  '--disable-slash-commands',
  '--max-budget-usd',
  budget,
  '--model',
  model,
];
const startedAt = stamp();
const host = await new Promise<{ code: number | null; stdout: string }>((done) => {
  const child = spawn(claudeBin, claudeArgs, { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk.toString('utf8')));
  child.on('close', (code) => done({ code, stdout }));
});
const finishedAt = stamp();
proxy.close();
writeFileSync(join(outDir, 'transcript.jsonl'), scrub(host.stdout));

// ---- what the host says happened -----------------------------------------------------

const transcript = host.stdout
  .split('\n')
  .filter((line) => line.trim())
  .map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return { unparsed: line };
    }
  });
const init = transcript.find((m) => m.type === 'system' && m.subtype === 'init');
const result = [...transcript].reverse().find((m) => m.type === 'result');
const toolUses = transcript
  .filter((m) => m.type === 'assistant')
  .flatMap((m) => (m.message?.content ?? []).filter((c: any) => c.type === 'tool_use'))
  .map((c: any) => c.name as string);
const answer: string = result?.result ?? '';

// ---- what the protocol says happened -------------------------------------------------

const messages = readFileSync(messagesFile, 'utf8')
  .split('\n')
  .filter((line) => line.trim())
  .map((line) => JSON.parse(line));
const requests = messages.filter((m) => m.dir === 'host->server' && m.message?.method === 'tools/call');

interface CallRecord {
  n: number;
  tool: string;
  args: Record<string, unknown>;
  requestedAt: string;
  answeredAt: string | null;
  isError: boolean;
  compared: boolean;
  apiExchange: number | null;
  checks: Check[];
}
const calls: CallRecord[] = requests.map((req, i) => {
  const response = messages.find((m) => m.dir === 'server->host' && m.message?.id === req.message.id && !m.message?.method);
  const tool = req.message.params?.name as string;
  const res = response?.message?.result ?? {};
  const record: CallRecord = {
    n: i + 1,
    tool,
    args: req.message.params?.arguments ?? {},
    requestedAt: req.at,
    answeredAt: response?.at ?? null,
    isError: !response || Boolean(res.isError) || Boolean(response.message?.error),
    compared: tool in COMPARED,
    apiExchange: null,
    checks: [],
  };
  const rule = COMPARED[tool];
  if (!rule || record.isError) return record;
  // A body this call read: the right path, relayed while the call was open. Calls may
  // overlap, so among those the one whose bytes match is the one it read.
  const candidates = proxy.exchanges.filter(
    (e: Exchange) => rule.path.test(e.path) && e.at >= req.at && (!response || e.at <= response.at),
  );
  let best: { e: Exchange; checks: Check[] } | null = null;
  for (const e of candidates) {
    const checks = rule.compare(res.structuredContent ?? {}, e.body);
    if (!best || (checks.every((k) => k.match) && !best.checks.every((k) => k.match))) best = { e, checks };
    if (checks.every((k) => k.match)) break;
  }
  if (best) {
    record.apiExchange = best.e.n;
    record.checks = best.checks;
  }
  return record;
});

// Ledger sequences named in the answer, looked for in what the API sent.
const bodies = proxy.exchanges.map((e) => e.body).join('\n');
const ledgers = [...new Set(answer.match(/\b6\d{7}\b/g) ?? [])];
const ledgersFound = ledgers.filter((l) => bodies.includes(l));

const compared = calls.filter((c) => c.compared);
const failed =
  host.code !== 0 ||
  Boolean(result?.is_error) ||
  compared.length === 0 ||
  calls.some((c) => c.isError) ||
  compared.some((c) => c.checks.length === 0 || c.checks.some((k) => !k.match));

// ---- the report ----------------------------------------------------------------------

const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: here, encoding: 'utf8' }).stdout.trim() || null;
const report = {
  recordedFrom: startedAt,
  recordedTo: finishedAt,
  api: upstream,
  host: {
    command: [claudeBin, ...claudeArgs.map((a) => (a === prompt ? '<prompt.txt>' : a))].join(' '),
    exitCode: host.code,
    claudeCodeVersion: init?.claude_code_version ?? null,
    model: init?.model ?? null,
    tools: init?.tools ?? null,
    mcpServers: init?.mcp_servers ?? null,
    turns: result?.num_turns ?? null,
    costUsd: result?.total_cost_usd ?? null,
    isError: result?.is_error ?? null,
  },
  server: { command: serverCmd.join(' '), recorderHead: git },
  result: failed ? 'FAIL' : 'PASS',
  toolUsesInTranscript: toolUses,
  calls,
  answer: { ledgersNamed: ledgers, ledgersFoundInApiBodies: ledgersFound },
  api_exchanges: proxy.exchanges.map(({ body: _body, ...e }) => e),
};
writeFileSync(join(outDir, 'report.json'), scrub(`${JSON.stringify(report, null, 2)}\n`));
writeFileSync(join(outDir, 'api', 'index.json'), `${JSON.stringify(report.api_exchanges, null, 2)}\n`);

const md = [
  `# An agent session against ${upstream}`,
  '',
  `Recorded ${startedAt} to ${finishedAt}. Host \`${claudeBin} -p\` (Claude Code ${report.host.claudeCodeVersion ?? '?'}), ` +
    `model \`${report.host.model ?? '?'}\`, ${report.host.turns ?? '?'} turns. MCP server \`${report.server.command}\`. ` +
    `Result: **${report.result}**.`,
  '',
  'The question is `prompt.txt`. The model could call Keel tools only, and chose these:',
  '',
  '| # | Tool | Arguments | API body | Member | Match | Tool SHA-256 | API SHA-256 |',
  '|---|---|---|---|---|---|---|---|',
  ...calls.flatMap((c) =>
    !c.compared || c.checks.length === 0
      ? [
          `| ${c.n} | ${c.tool} | \`${JSON.stringify(c.args)}\` | ${c.apiExchange ?? ''} | (none) | ${
            c.isError ? 'tool error' : c.compared ? '**no API body found**' : 'not compared'
          } | | |`,
        ]
      : c.checks.map(
          (k) =>
            `| ${c.n} | ${c.tool} | \`${JSON.stringify(c.args)}\` | ${c.apiExchange} | ${k.member} | ${k.match ? 'yes' : '**NO**'} | \`${k.toolSha256.slice(0, 16)}\` | \`${k.apiSha256.slice(0, 16)}\` |`,
        ),
  ),
  '',
  `Ledger sequences named in the answer: ${ledgers.length}; found verbatim in the API bodies: ${ledgersFound.length}` +
    (ledgers.length > ledgersFound.length
      ? ` (not found: ${ledgers.filter((l) => !ledgersFound.includes(l)).join(', ')})`
      : '') +
    '.',
  '',
  'API bodies (`api/NN.body`, verbatim):',
  '',
  '| # | Path | Status | Methodology | Bytes | SHA-256 |',
  '|---|---|---|---|---|---|',
  ...report.api_exchanges.map((e) => `| ${e.n} | \`${e.path}\` | ${e.status} | ${e.methodologyVersion ?? ''} | ${e.bytes} | \`${e.sha256}\` |`),
  '',
  '## The answer, as the model gave it',
  '',
  answer,
  '',
];
writeFileSync(join(outDir, 'REPORT.md'), scrub(md.join('\n')));
process.stdout.write(scrub(md.join('\n')));
process.exit(failed ? 1 : 0);
