#!/usr/bin/env node
// A transparent tap on an MCP server's stdio, for record-agent-session.ts.
//
//   node scripts/mcp-tap.mjs LOGFILE -- COMMAND [ARGS...]
//
// An MCP host (here `claude -p`) starts this instead of the server. It starts the server
// as its child, passes stdin and stdout through unchanged, and appends every JSON-RPC
// message to LOGFILE as one line { at, dir, message }. It is needed because a host's own
// transcript holds what the model saw of a tool result, which for keel-mcp is the prose
// `content`; the figures the comparison checks are in `structuredContent`, which only the
// protocol messages carry. stderr is passed through. The exit code is the server's.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const sep = process.argv.indexOf('--');
const logFile = process.argv[2];
if (!logFile || sep < 0 || sep === process.argv.length - 1) {
  process.stderr.write('usage: mcp-tap.mjs LOGFILE -- COMMAND [ARGS...]\n');
  process.exit(2);
}
const [command, ...args] = process.argv.slice(sep + 1);
const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });

// stdio MCP messages are newline-delimited JSON. Bytes are forwarded as they arrive; the
// log is built from complete lines only, so a message split across chunks is logged once.
function tap(dir) {
  let pending = '';
  return (chunk) => {
    pending += chunk.toString('utf8');
    let nl;
    while ((nl = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        message = { unparsed: line };
      }
      appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), dir, message })}\n`);
    }
  };
}

const fromHost = tap('host->server');
const fromServer = tap('server->host');
process.stdin.on('data', (chunk) => {
  fromHost(chunk);
  child.stdin.write(chunk);
});
process.stdin.on('end', () => child.stdin.end());
child.stdout.on('data', (chunk) => {
  fromServer(chunk);
  process.stdout.write(chunk);
});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
