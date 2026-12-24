/**
 * Agent-in-the-loop benchmark: real CLI coding agents (Claude Code, GitHub Copilot CLI)
 * answering codebase questions under three arms:
 *
 *   A `baseline` — no graphweft MCP server (agent's native tools only)
 *   B `graph`    — graphweft MCP server, embeddings disabled (empty cache + runtime off)
 *   C `hybrid`   — graphweft MCP server with the prebuilt local embedding index
 *
 * Agents keep their native tools in every arm; we measure the *marginal* value of the
 * graphweft tools. Tasks are objective Q&A with hand-verified ground truth (file + fact),
 * defined per target repository in benchmarkTargets.ts.
 *
 * Every cell (agent × arm × task) runs `--reps` times. Each repetition is one block that holds
 * every cell once, in an order shuffled from `--seed`, so prompt-cache warmth and time of day
 * fall on all arms alike and a run stopped between blocks is still balanced.
 *
 * Usage:
 *   node out/benchmark/agentBenchmark.js [--target graphweft|xtools] [--root <dir>]
 *        [--agent claude|copilot|both] [--arm A|B|C|all] [--task <1-based index>]
 *        [--reps 3] [--seed 1] [--limit <n>] [--out <results.jsonl>] [--resume]
 *        [--nudge] [--dry-run] [--report]
 *
 *   --dry-run  print the schedule and check the setup; starts no agent
 *   --limit    run at most n cells now, to spread a matrix over several sittings
 *   --report   re-score the stored answers in --out and rewrite its report; starts no agent
 *   --resume   continue --out, skipping finished cells (same seed and options)
 *
 * Requires: the chosen agents on PATH, the repo compiled to out/, and for arm C an embedding
 * index of the target root (the error message prints the command).
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cacheRootDir, SqliteVectorStore } from '../semantic/sqliteVectorStore';
import { AgentTask, parseTargetId, TargetId, TARGETS } from './benchmarkTargets';

// ----------------------------------------------------------------------------- arms

export type ArmId = 'A' | 'B' | 'C';

interface ArmSpec {
  id: ArmId;
  label: string;
  /** null = no graphweft MCP server */
  serverEnv: Record<string, string> | null;
}

function armSpecs(workDir: string): ArmSpec[] {
  const emptyCache = path.join(workDir, 'arm-b-cache');
  fs.mkdirSync(emptyCache, { recursive: true });
  return [
    { id: 'A', label: 'baseline (no graphweft)', serverEnv: null },
    { id: 'B', label: 'graphweft graph-only', serverEnv: { GRAPHWEFT_CACHE_DIR: emptyCache, GRAPHWEFT_EMBED_RUNTIME: 'off' } },
    { id: 'C', label: 'graphweft + embeddings', serverEnv: { GRAPHWEFT_CACHE_DIR: cacheRootDir() } },
  ];
}

// --------------------------------------------------------------------------- agents

export type AgentId = 'claude' | 'copilot';

export interface RunResult {
  agent: AgentId;
  arm: ArmId;
  target: TargetId;
  /** 1-based repetition of this cell. */
  rep: number;
  /** 1-based position in the shuffled schedule. */
  seq: number;
  seed: number;
  nudge?: boolean;
  taskId: string;
  kind: string;
  ok: boolean;
  fileHit: boolean;
  factHit: boolean;
  correct: boolean;
  wallMs: number;
  turns?: number;
  /** Fresh + cache-read + cache-write input tokens. */
  inputTokens?: number;
  /** The cache-read part of inputTokens, to show how much cache warmth each arm got. */
  cacheReadTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  credits?: number;
  model?: string;
  graphweftCalls?: number;
  semanticCalls?: number;
  toolCalls?: number;
  answer: string;
  error?: string;
}

function promptFor(task: AgentTask, repoRoot: string, nudge: boolean): string {
  const base = `Answer this question about the codebase at ${repoRoot}: ${task.question} ` +
    'Cite the repository-relative file path and the exact value(s). Be concise.';
  return nudge
    ? base + ' Use the graphweft MCP tools (graphweft_semantic_search, graphweft_context) to locate the code before reading files.'
    : base;
}

interface ExecResult { stdout: string; stderr: string; code: number | null; timedOut: boolean }

/**
 * Environment for the agents. When the benchmark is itself started from a Claude Code session,
 * that session's variables would change how the child behaves, so they are dropped. Sign-in and
 * provider settings are kept.
 */
export function agentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = /^(CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_\w+)$/;
  const drop = /^(CLAUDECODE$|CLAUDE_|MCP_CONNECTION_|MCP_SERVER_CONNECTION_)/;
  return Object.fromEntries(Object.entries(env).filter(([key]) => keep.test(key) || !drop.test(key)));
}

function execCommand(command: string, args: string[], cwd: string, timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    const windows = process.platform === 'win32';
    const env = agentEnv(process.env);
    // npm-installed CLIs are .cmd shims on Windows and need cmd.exe. Elsewhere the agent gets
    // its own process group, so a timeout also stops the MCP server it started.
    const child = windows
      ? spawn('cmd.exe', ['/d', '/s', '/c', [command, ...args.map(quoteArg)].join(' ')], { cwd, env, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid === undefined) return;
      try {
        if (windows) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
        else process.kill(-child.pid, 'SIGKILL');
      } catch { /* already gone */ }
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr, code, timedOut }); });
    child.on('error', (error) => { clearTimeout(timer); resolve({ stdout, stderr: stderr + error.message, code: null, timedOut }); });
  });
}

function quoteArg(value: string): string {
  return '"' + value.replace(/"/g, '\\"') + '"';
}

interface McpFiles {
  claudeConfig: string;
  copilotJson: string | null;
}

/** Write per-arm MCP config files; claude always gets a file (empty for arm A) so --strict-mcp-config isolates user config. */
function writeMcpConfigs(arm: ArmSpec, workDir: string, repoRoot: string): McpFiles {
  // The server under test is this checkout's build, whichever repository it serves.
  const serverJs = path.resolve(__dirname, '..', 'mcp', 'server.js');
  const claudeConfigPath = path.join(workDir, `claude-mcp-${arm.id}.json`);
  if (arm.serverEnv === null) {
    fs.writeFileSync(claudeConfigPath, JSON.stringify({ mcpServers: {} }));
    return { claudeConfig: claudeConfigPath, copilotJson: null };
  }
  const server = {
    command: 'node',
    args: [serverJs, repoRoot],
    env: arm.serverEnv,
  };
  fs.writeFileSync(claudeConfigPath, JSON.stringify({ mcpServers: { graphweft: server } }));
  const copilotConfig = {
    mcpServers: {
      graphweft: { type: 'local', command: 'node', args: [serverJs, repoRoot], env: arm.serverEnv, tools: ['*'] },
    },
  };
  const copilotPath = path.join(workDir, `copilot-mcp-${arm.id}.json`);
  fs.writeFileSync(copilotPath, JSON.stringify(copilotConfig));
  return { claudeConfig: claudeConfigPath, copilotJson: copilotPath };
}

const CLAUDE_MODEL = process.env.AGENT_BENCH_CLAUDE_MODEL ?? 'claude-haiku-4-5';
const RUN_TIMEOUT_MS = 4 * 60 * 1000;
const MAX_TURNS = 15;

interface Cell {
  agent: AgentId;
  arm: ArmId;
  task: AgentTask;
  rep: number;
  seq: number;
}

interface RunContext {
  target: TargetId;
  root: string;
  seed: number;
  nudge: boolean;
}

function identity(cell: Cell, ctx: RunContext) {
  return {
    agent: cell.agent, arm: cell.arm, target: ctx.target, rep: cell.rep, seq: cell.seq, seed: ctx.seed,
    nudge: ctx.nudge || undefined, taskId: cell.task.id, kind: cell.task.kind,
  };
}

async function runClaude(cell: Cell, mcp: McpFiles, ctx: RunContext): Promise<RunResult> {
  const { task } = cell;
  const args = [
    '-p', promptFor(task, ctx.root, ctx.nudge),
    '--output-format', 'stream-json', '--verbose',
    '--model', CLAUDE_MODEL,
    '--max-turns', String(MAX_TURNS),
    // Same flags in every arm. Without the allow rule, print mode denies MCP tools and the
    // graphweft arms would measure denied calls. User settings (hooks, plugins, personal
    // CLAUDE.md) are left out so results do not depend on whose machine this is.
    '--allowedTools', 'mcp__graphweft',
    '--setting-sources', 'project',
    '--no-session-persistence',
    '--strict-mcp-config', '--mcp-config', mcp.claudeConfig,
  ];
  const started = Date.now();
  const res = await execCommand('claude', args, ctx.root, RUN_TIMEOUT_MS);
  const wallMs = Date.now() - started;

  let answer = '';
  let turns: number | undefined;
  let inputTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let outputTokens: number | undefined;
  let costUsd: number | undefined;
  let model: string | undefined;
  let mcpProblem: string | undefined;
  let graphweftCalls = 0;
  let semanticCalls = 0;
  let toolCalls = 0;
  let isError = res.timedOut;
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let evt: any;
    try { evt = JSON.parse(trimmed); } catch { continue; }
    if (evt.type === 'system' && evt.subtype === 'init') {
      model = evt.model;
      const server = (evt.mcp_servers ?? []).find((s: any) => s.name === 'graphweft');
      if (cell.arm !== 'A' && (!server || server.status === 'failed')) {
        mcpProblem = `graphweft MCP server ${server ? server.status : 'missing'}`;
      }
    }
    if (evt.type === 'assistant' && Array.isArray(evt.message?.content)) {
      for (const block of evt.message.content) {
        if (block.type === 'tool_use') {
          toolCalls += 1;
          if (typeof block.name === 'string' && block.name.startsWith('mcp__graphweft__')) graphweftCalls += 1;
          if (block.name === 'mcp__graphweft__graphweft_semantic_search') semanticCalls += 1;
        }
      }
    }
    if (evt.type === 'result') {
      answer = typeof evt.result === 'string' ? evt.result : '';
      turns = evt.num_turns;
      costUsd = evt.total_cost_usd;
      inputTokens = (evt.usage?.input_tokens ?? 0) + (evt.usage?.cache_read_input_tokens ?? 0) + (evt.usage?.cache_creation_input_tokens ?? 0);
      cacheReadTokens = evt.usage?.cache_read_input_tokens;
      outputTokens = evt.usage?.output_tokens;
      if (evt.is_error) isError = true;
    }
  }
  if (mcpProblem) isError = true;
  return finalize({
    ...identity(cell, ctx),
    ok: !isError && answer.length > 0,
    wallMs, turns, inputTokens, cacheReadTokens, outputTokens, costUsd, model, graphweftCalls, semanticCalls, toolCalls,
    answer,
    error: isError || answer.length === 0
      ? (res.timedOut ? 'timeout' : mcpProblem ?? (trimForLog(answer || res.stderr || res.stdout) || `exit ${res.code}`))
      : undefined,
  }, task);
}

async function runCopilot(cell: Cell, mcp: McpFiles, ctx: RunContext): Promise<RunResult> {
  const { task } = cell;
  const args = ['-p', promptFor(task, ctx.root, ctx.nudge), '--allow-all-tools', '--no-color', '--log-level', 'none'];
  if (mcp.copilotJson) {
    args.push('--additional-mcp-config', '@' + mcp.copilotJson);
  }
  const started = Date.now();
  const res = await execCommand('copilot', args, ctx.root, RUN_TIMEOUT_MS);
  const wallMs = Date.now() - started;

  // Answer arrives on stdout; the telemetry footer ("AI Credits 20.1 (29s)",
  // "Tokens ↑ 32.2k ... ↓ 13 ...") is written to stderr.
  const footer = res.stdout + '\n' + res.stderr;
  const creditsMatch = /AI\s+Credits?\s+([0-9.]+)/i.exec(footer);
  const credits = creditsMatch ? Number(creditsMatch[1]) : undefined;
  const tokensMatch = /Tokens\s+\S\s*([0-9.]+)(k?).*?\S\s*([0-9.]+)(k?)/i.exec(footer);
  const scale = (v: string, k: string) => Math.round(Number(v) * (k ? 1000 : 1));
  const inputTokens = tokensMatch ? scale(tokensMatch[1], tokensMatch[2]) : undefined;
  const outputTokens = tokensMatch ? scale(tokensMatch[3], tokensMatch[4]) : undefined;
  const answer = res.stdout
    .split(/\r?\n/)
    .filter((l) => !/^\s*(Changes\b|AI\s+Credits?\b|Tokens\b|Resume\b|●)/i.test(l))
    .join('\n')
    .trim();
  const isError = res.timedOut || (res.code !== 0 && answer.length === 0);
  return finalize({
    ...identity(cell, ctx),
    ok: !isError && answer.length > 0,
    wallMs, credits, inputTokens, outputTokens,
    answer,
    error: isError ? (res.timedOut ? 'timeout' : trimForLog(res.stderr || res.stdout)) : undefined,
  }, task);
}

// -------------------------------------------------------------------------- scoring

function trimForLog(s: string): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, 400);
}

function scoreAnswer(task: AgentTask, answer: string): { fileHit: boolean; factHit: boolean } {
  const normalized = answer.toLowerCase().replace(/\\/g, '/');
  const fileHit = normalized.includes(task.expectedPath.toLowerCase());
  const factHit = task.expectedFacts.every((f) => new RegExp(f, 'i').test(answer));
  return { fileHit, factHit };
}

function finalize(partial: Omit<RunResult, 'fileHit' | 'factHit' | 'correct'>, task: AgentTask): RunResult {
  const { fileHit, factHit } = scoreAnswer(task, partial.answer);
  return { ...partial, fileHit, factHit, correct: partial.ok && fileHit && factHit };
}

// ------------------------------------------------------------------------- schedule

/** Small seeded generator (mulberry32), so a schedule can be reproduced from its seed. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildSchedule(agents: AgentId[], arms: ArmId[], tasks: AgentTask[], reps: number, seed: number): Cell[] {
  const random = seededRandom(seed);
  const schedule: Cell[] = [];
  for (let rep = 1; rep <= reps; rep++) {
    const block = agents.flatMap((agent) => arms.flatMap((arm) => tasks.map((task) => ({ agent, arm, task, rep, seq: 0 }))));
    for (let i = block.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [block[i], block[j]] = [block[j], block[i]];
    }
    schedule.push(...block);
  }
  return schedule.map((cell, index) => ({ ...cell, seq: index + 1 }));
}

function cellKey(agent: AgentId, arm: ArmId, taskId: string, rep: number): string {
  return `${agent}|${arm}|${taskId}|${rep}`;
}

/**
 * A finished cell is an answer, a timeout, or a run that used up its turns. The last two count as
 * wrong: running them again until they succeed would flatter whichever arm gives up most. Other
 * errors (limits, crashes) say nothing about the arm and are run again.
 */
function isFinished(result: RunResult): boolean {
  return result.ok || result.error === 'timeout' || outOfTurns(result);
}

function outOfTurns(result: RunResult): boolean {
  return !result.ok && (result.turns ?? 0) > MAX_TURNS;
}

function isUsageLimit(result: RunResult): boolean {
  return !result.ok && /\b(usage|rate|session|weekly|hourly|quota)\b.{0,20}\b(limit|exceeded|exhausted)|limit reached|hit your limit/i.test(result.error ?? '');
}

// --------------------------------------------------------------------------- report

/** 95% Wilson interval: honest for the small counts here, where ±1.96·SE is not. */
export function wilsonInterval(successes: number, n: number): [number, number] {
  if (n === 0) return [0, 1];
  const z = 1.96;
  const p = successes / n;
  const denominator = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denominator;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

function spread(values: Array<number | undefined>): { mean: number; sd: number } | undefined {
  const known = values.filter((v): v is number => typeof v === 'number');
  if (known.length === 0) return undefined;
  const mean = known.reduce((a, b) => a + b, 0) / known.length;
  const sd = known.length > 1 ? Math.sqrt(known.reduce((a, b) => a + (b - mean) ** 2, 0) / (known.length - 1)) : 0;
  return { mean, sd };
}

export function renderAgentMarkdown(results: RunResult[]): string {
  const lines: string[] = [];
  const agents = [...new Set(results.map((r) => r.agent))];
  const arms: ArmId[] = ['A', 'B', 'C'];
  const armLabel: Record<ArmId, string> = { A: 'A baseline', B: 'B graph-only', C: 'C hybrid' };
  const correct = (rows: RunResult[]) => rows.filter((r) => r.correct).length;
  const ratio = (rows: RunResult[]) => (rows.length ? `${correct(rows)}/${rows.length}` : '—');
  const money = (agent: AgentId, value: number) => (agent === 'claude' ? `$${value.toFixed(3)}` : `${value.toFixed(1)} cr`);
  const cost = (r: RunResult) => (r.agent === 'claude' ? r.costUsd : r.credits);
  const tokens = (r: RunResult) => (r.inputTokens === undefined ? undefined : r.inputTokens + (r.outputTokens ?? 0));
  const groups = agents.flatMap((agent) =>
    arms.map((arm) => ({ agent, arm, rows: results.filter((r) => r.agent === agent && r.arm === arm) })).filter((g) => g.rows.length > 0));

  lines.push('## Agent-in-the-loop results', '');
  const describe = (label: string, values: unknown[]) => `${label} ${[...new Set(values.filter((v) => v !== undefined))].join(', ') || 'unknown'}`;
  lines.push(`_${results.length} runs · ${describe('target', results.map((r) => r.target))} · ${describe('seed', results.map((r) => r.seed))} · ${describe('Claude model', results.map((r) => r.model))}. ± is one standard deviation._`, '');
  lines.push('| Agent | Arm | Correct | 95% interval | Wall s | Turns | Tokens | Cache-read share | Cost/run | Runs using graphweft | Semantic calls |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const { agent, arm, rows } of groups) {
    const [low, high] = wilsonInterval(correct(rows), rows.length);
    const wall = spread(rows.map((r) => r.wallMs / 1000));
    const turns = spread(rows.map((r) => r.turns));
    const tok = spread(rows.map(tokens));
    const cached = spread(rows.map((r) => (r.inputTokens && r.cacheReadTokens !== undefined ? r.cacheReadTokens / r.inputTokens : undefined)));
    const money_ = spread(rows.map(cost));
    const callsKnown = agent === 'claude' && arm !== 'A';
    lines.push(`| ${agent} | ${armLabel[arm]} | ${ratio(rows)} | ${Math.round(low * 100)}–${Math.round(high * 100)}% | ` +
      `${wall ? `${wall.mean.toFixed(1)} ± ${wall.sd.toFixed(1)}` : '—'} | ${turns ? turns.mean.toFixed(1) : '—'} | ` +
      `${tok ? Math.round(tok.mean).toLocaleString('en-US') : '—'} | ${cached ? `${Math.round(cached.mean * 100)}%` : '—'} | ` +
      `${money_ ? `${money(agent, money_.mean)} ± ${money(agent, money_.sd)}` : '—'} | ` +
      `${callsKnown ? `${rows.filter((r) => (r.graphweftCalls ?? 0) > 0).length}/${rows.length}` : '—'} | ` +
      `${callsKnown ? rows.reduce((sum, r) => sum + (r.semanticCalls ?? 0), 0) : '—'} |`);
  }

  lines.push('', '### By task kind (correct)', '', '| Agent | Arm | Lexical | Conceptual |', '|---|---|---|---|');
  for (const { agent, arm, rows } of groups) {
    lines.push(`| ${agent} | ${armLabel[arm]} | ${ratio(rows.filter((r) => r.kind === 'lexical'))} | ${ratio(rows.filter((r) => r.kind === 'conceptual'))} |`);
  }

  lines.push('', '### By task (correct)', '', `| Agent | Task | ${arms.map((arm) => armLabel[arm]).join(' | ')} |`, '|---|---|---|---|---|');
  for (const agent of agents) {
    for (const taskId of [...new Set(results.map((r) => r.taskId))].sort()) {
      const cells = arms.map((arm) => ratio(results.filter((r) => r.agent === agent && r.taskId === taskId && r.arm === arm)));
      lines.push(`| ${agent} | ${taskId} | ${cells.join(' | ')} |`);
    }
  }

  lines.push('', '### Per-run detail (in run order)', '');
  lines.push('| # | Rep | Agent | Arm | Task | Correct | File | Fact | Wall s | Turns | Graphweft calls | Cost |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of [...results].sort((a, b) => a.seq - b.seq)) {
    const value = cost(r);
    lines.push(`| ${r.seq} | ${r.rep} | ${r.agent} | ${r.arm} | ${r.taskId} | ${r.correct ? 'yes' : r.ok ? 'no' : r.error === 'timeout' ? 'timeout' : outOfTurns(r) ? 'out of turns' : 'error'} | ${r.fileHit ? '✓' : '✗'} | ${r.factHit ? '✓' : '✗'} | ${(r.wallMs / 1000).toFixed(0)} | ${r.turns ?? '—'} | ${r.graphweftCalls ?? '—'} | ${value !== undefined ? money(r.agent, value) : '—'} |`);
  }
  return lines.join('\n');
}

// ------------------------------------------------------------------------------ cli

interface CliArgs {
  target: TargetId;
  root?: string;
  agents: AgentId[];
  arms: ArmId[];
  taskIndex?: number;
  reps: number;
  seed: number;
  limit?: number;
  out: string;
  resume: boolean;
  dryRun: boolean;
  report: boolean;
  nudge: boolean;
}

/** Unknown or malformed options stop the run: a typo must not start a full paid matrix. */
export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    target: 'graphweft', agents: ['claude', 'copilot'], arms: ['A', 'B', 'C'], reps: 3, seed: 1,
    out: 'agent-bench-results.jsonl', resume: false, dryRun: false, report: false, nudge: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = (): string => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    const positive = (): number => {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} needs a whole number of 1 or more`);
      return n;
    };
    const oneOf = <T extends string>(all: T[], everything: string): T[] => {
      const v = value();
      if (v === everything) return all;
      if (!all.includes(v as T)) throw new Error(`${flag} must be one of ${all.join(', ')}, ${everything}`);
      return [v as T];
    };
    switch (flag) {
      case '--target': args.target = parseTargetId(value()); break;
      case '--root': args.root = value(); break;
      case '--agent': args.agents = oneOf<AgentId>(['claude', 'copilot'], 'both'); break;
      case '--arm': args.arms = oneOf<ArmId>(['A', 'B', 'C'], 'all'); break;
      case '--task': args.taskIndex = positive(); break;
      case '--reps': args.reps = positive(); break;
      case '--seed': args.seed = positive(); break;
      case '--limit': args.limit = positive(); break;
      case '--out': args.out = value(); break;
      case '--resume': args.resume = true; break;
      case '--dry-run': args.dryRun = true; break;
      case '--report': args.report = true; break;
      case '--nudge': args.nudge = true; break;
      default: throw new Error(`Unknown option ${flag}`);
    }
  }
  if (args.taskIndex !== undefined && args.taskIndex > TARGETS[args.target].tasks.length) {
    throw new Error(`--task must be 1 to ${TARGETS[args.target].tasks.length}`);
  }
  return args;
}

/** Apply the current answer key to a stored answer. */
export function rescore(result: RunResult): RunResult {
  const task = TARGETS[result.target].tasks.find((t) => t.id === result.taskId);
  return task ? finalize(result, task) : result;
}

function writeReport(out: string, results: RunResult[]): string {
  const mdPath = out.replace(/\.jsonl$/, '') + '.md';
  fs.writeFileSync(mdPath, renderAgentMarkdown(results) + '\n');
  return mdPath;
}

function loadPrevious(args: CliArgs): RunResult[] {
  if (!fs.existsSync(args.out)) return [];
  if (!args.resume) throw new Error(`${args.out} already exists. Pass --resume to continue it, or choose another --out.`);
  const rows = fs.readFileSync(args.out, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as RunResult);
  const other = rows.find((r) => r.seed !== args.seed || r.target !== args.target || Boolean(r.nudge) !== args.nudge);
  if (other) throw new Error(`${args.out} was recorded with other options (target ${other.target}, seed ${other.seed}, nudge ${Boolean(other.nudge)}).`);
  return rows.filter(isFinished).map(rescore);
}

const MAX_CONSECUTIVE_ERRORS = 3;

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.report) {
    const stored = loadPrevious({ ...args, resume: true });
    console.log(`${renderAgentMarkdown(stored)}\n\nwrote ${writeReport(args.out, stored)}`);
    return 0;
  }
  const target = TARGETS[args.target];
  const results = args.dryRun ? [] : loadPrevious(args);
  const root = target.resolveRoot(args.root);

  if (args.arms.includes('C')) {
    const chunks = (await SqliteVectorStore.open(root)).stats().chunks;
    if (chunks === 0) {
      throw new Error(`Arm C needs an embedding index of the target. Build it with:\n  node out/node/cli.js embed "${root}"`);
    }
    console.log(`arm C index: ${chunks} chunks`);
  }

  const tasks = args.taskIndex ? [target.tasks[args.taskIndex - 1]] : target.tasks;
  const schedule = buildSchedule(args.agents, args.arms, tasks, args.reps, args.seed);
  const done = new Set(results.map((r) => cellKey(r.agent, r.arm, r.taskId, r.rep)));
  const todo = schedule.filter((c) => !done.has(cellKey(c.agent, c.arm, c.task.id, c.rep))).slice(0, args.limit);

  console.log(`target: ${args.target} at ${root}`);
  console.log(`matrix: ${args.agents.join('+')} × arms ${args.arms.join(',')} × ${tasks.length} tasks × ${args.reps} reps = ${schedule.length} runs (seed ${args.seed})`);
  console.log(`finished: ${done.size} · to run now: ${todo.length} · results: ${args.out}`);
  if (args.dryRun) {
    for (const c of todo) console.log(`${String(c.seq).padStart(4)}  rep ${c.rep}  ${c.agent.padEnd(7)}  ${c.arm}  ${c.task.id}`);
    return 0;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-'));
  const mcpByArm = new Map(armSpecs(workDir).map((arm) => [arm.id, writeMcpConfigs(arm, workDir, root)]));
  const ctx: RunContext = { target: args.target, root, seed: args.seed, nudge: args.nudge };

  let consecutiveErrors = 0;
  let stopped: string | undefined;
  for (const [index, cell] of todo.entries()) {
    process.stdout.write(`[${index + 1}/${todo.length}] #${cell.seq} rep=${cell.rep} ${cell.agent} arm=${cell.arm} task=${cell.task.id} ... `);
    const mcp = mcpByArm.get(cell.arm)!;
    const result = await (cell.agent === 'claude' ? runClaude(cell, mcp, ctx) : runCopilot(cell, mcp, ctx));
    fs.appendFileSync(args.out, JSON.stringify(result) + '\n');
    console.log(`${result.correct ? 'CORRECT' : result.ok ? 'wrong' : outOfTurns(result) ? 'out of turns' : `ERROR ${result.error}`} (${(result.wallMs / 1000).toFixed(0)}s)`);
    if (isFinished(result)) {
      results.push(result);
      consecutiveErrors = 0;
      continue;
    }
    consecutiveErrors += 1;
    if (isUsageLimit(result)) stopped = `${cell.agent} reported a usage limit`;
    else if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) stopped = `${MAX_CONSECUTIVE_ERRORS} errors in a row`;
    if (stopped) break;
  }
  fs.rmSync(workDir, { recursive: true, force: true });

  const mdPath = writeReport(args.out, results);
  console.log(`\n${renderAgentMarkdown(results)}\n\nwrote ${args.out} and ${mdPath}`);
  const left = schedule.length - results.length;
  if (stopped) console.error(`Stopped: ${stopped}.`);
  if (left > 0) console.log(`${left} of ${schedule.length} runs left. Add --resume to the same command to continue.`);
  return stopped ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
