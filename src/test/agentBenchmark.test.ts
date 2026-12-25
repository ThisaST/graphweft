import * as assert from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { agentEnv, buildSchedule, parseArgs, renderAgentMarkdown, rescore, RunResult, wilsonInterval } from '../benchmark/agentBenchmark';
import { isAnswerKeyFile, TARGETS } from '../benchmark/benchmarkTargets';

const tasks = TARGETS.xtools.tasks;

function testSchedule(): void {
  const schedule = buildSchedule(['claude', 'copilot'], ['A', 'B', 'C'], tasks, 3, 7);
  const block = 2 * 3 * tasks.length;
  assert.strictEqual(schedule.length, block * 3, 'every cell runs once per repetition');
  for (let rep = 0; rep < 3; rep++) {
    const cells = schedule.slice(rep * block, (rep + 1) * block);
    assert.ok(cells.every((c) => c.rep === rep + 1), 'a repetition is finished before the next starts');
    assert.strictEqual(new Set(cells.map((c) => `${c.agent}${c.arm}${c.task.id}`)).size, block, 'each block holds every cell once');
  }
  const order = (s: typeof schedule) => s.map((c) => `${c.agent}${c.arm}${c.task.id}`).join();
  assert.strictEqual(order(schedule), order(buildSchedule(['claude', 'copilot'], ['A', 'B', 'C'], tasks, 3, 7)), 'same seed, same order');
  assert.notStrictEqual(order(schedule), order(buildSchedule(['claude', 'copilot'], ['A', 'B', 'C'], tasks, 3, 8)), 'another seed, another order');

  // The confound this replaces: all of A, then all of B, then all of C. After shuffling, each
  // arm's average position must sit near the middle of the run.
  const positions = (arm: string) => schedule.filter((c) => c.arm === arm).map((c) => c.seq);
  for (const arm of ['A', 'B', 'C']) {
    const mean = positions(arm).reduce((a, b) => a + b, 0) / positions(arm).length;
    assert.ok(Math.abs(mean - schedule.length / 2) < schedule.length * 0.15, `arm ${arm} is spread over the run (mean position ${mean})`);
  }
}

function testHelpers(): void {
  assert.throws(() => parseArgs(['--rep', '3']), /Unknown option/, 'a typo does not start a full matrix');
  assert.throws(() => parseArgs(['--arm', 'D']), /must be one of/);
  assert.throws(() => parseArgs(['--task', '99']), /--task must be/);
  assert.strictEqual(parseArgs([]).reps, 3);

  const [low, high] = wilsonInterval(24, 24);
  assert.ok(low > 0.85 && low < 0.88 && high === 1, 'a perfect score still has a lower bound');

  const env = agentEnv({ PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'x', CLAUDE_CONFIG_DIR: '/c' });
  assert.deepStrictEqual(env, { PATH: '/bin', CLAUDE_CONFIG_DIR: '/c' }, 'parent session variables are dropped');

  for (const file of ['src/benchmark/benchmarkTargets.ts', 'AGENT_BENCHMARKS.md', 'CLAUDE.md', 'src/test/agentBenchmark.test.ts']) {
    assert.ok(isAnswerKeyFile(file), `${file} would leak answers`);
  }
  assert.ok(!isAnswerKeyFile('src/graph/graphRanker.ts'));

  for (const target of Object.values(TARGETS)) {
    assert.strictEqual(new Set(target.tasks.map((t) => t.id)).size, target.tasks.length, 'task ids are unique');
    for (const task of target.tasks) for (const fact of task.expectedFacts) new RegExp(fact, 'i');
  }
}

function testScoring(): void {
  const score = (taskId: string, answer: string, target: 'graphweft' | 'xtools' = 'graphweft') =>
    rescore({ agent: 'claude', arm: 'A', target, rep: 1, seq: 1, seed: 1, taskId, kind: 'conceptual', ok: true, fileHit: false, factHit: false, correct: false, wallMs: 1, answer }).correct;
  // Scored wrong in the first full run: no word boundary between a number and its unit.
  assert.ok(score('watch-debounce', '**300ms in src/indexer/fileWatcher.ts**'));
  assert.ok(score('slide-dimensions', '1250px by 750px, cmd/present/static/slides.js', 'xtools'));
  assert.ok(!score('watch-debounce', '3000 ms in src/indexer/fileWatcher.ts'));
  assert.ok(!score('watch-debounce', '500 ms in src/graph/sqliteGraphStore.ts'));
  assert.ok(score('vector-prune', '`retainOnly` in src/semantic/sqliteVectorStore.ts'));
}

/** Fake `claude` and `copilot` on PATH: proves scheduling, scoring, resume and limit handling. */
function testEndToEnd(): void {
  if (process.platform === 'win32') return; // the fakes are shebang scripts
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graphweft-agent-bench-'));
  const bin = path.join(dir, 'bin');
  const root = path.join(dir, 'repo');
  fs.mkdirSync(bin);
  fs.mkdirSync(root);
  const answer = 'It is 100, defined in internal/typeparams/normalize.go';
  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs = require('fs');
const limited = fs.existsSync(${JSON.stringify(path.join(dir, 'limited'))});
const config = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--mcp-config') + 1], 'utf8'));
const servers = Object.keys(config.mcpServers).map((name) => ({ name, status: 'connected' }));
const out = (e) => console.log(JSON.stringify(e));
out({ type: 'system', subtype: 'init', model: 'fake', mcp_servers: servers });
if (servers.length) out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__graphweft__graphweft_semantic_search' }] } });
out(limited
  ? { type: 'result', is_error: true, result: "You've hit your limit" }
  : { type: 'result', result: ${JSON.stringify(answer)}, num_turns: 2, total_cost_usd: 0.01, usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 } });
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'copilot'), `#!${process.execPath}
console.log(${JSON.stringify(answer)});
console.error('AI Credits 2.5 (3s)\\nTokens \\u2191 32.2k \\u2022 \\u2193 13');
`, { mode: 0o755 });

  const out = path.join(dir, 'results.jsonl');
  const run = (...extra: string[]) => spawnSync(
    process.execPath,
    [path.join(__dirname, '..', 'benchmark', 'agentBenchmark.js'), '--target', 'xtools', '--root', root, '--task', '3', '--reps', '2', '--out', out, ...extra],
    { encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GRAPHWEFT_CACHE_DIR: path.join(dir, 'cache') } },
  );
  const rows = () => fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as RunResult);

  try {
    const noIndex = run('--dry-run');
    assert.ok(noIndex.status === 1 && /needs an embedding index/.test(noIndex.stderr), `arm C without an index is refused: ${noIndex.stderr}`);

    const dry = run('--arm', 'B', '--dry-run');
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.ok(!fs.existsSync(out), 'a dry run starts nothing');

    const first = run('--arm', 'B', '--limit', '1');
    assert.strictEqual(first.status, 0, first.stderr);
    assert.ok(/3 of 4 runs left/.test(first.stdout), first.stdout);
    assert.ok(/already exists/.test(run('--arm', 'B').stderr), 'results are not mixed by accident');

    fs.writeFileSync(path.join(dir, 'limited'), '');
    const limited = run('--arm', 'B', '--resume');
    assert.strictEqual(limited.status, 1, 'a usage limit stops the run');
    assert.ok(/usage limit/.test(limited.stderr), limited.stderr);

    fs.rmSync(path.join(dir, 'limited'));
    const resumed = run('--arm', 'B', '--resume');
    assert.strictEqual(resumed.status, 0, resumed.stderr);
    const finished = rows().filter((r) => r.ok);
    assert.strictEqual(finished.length, 4, 'resume fills the gaps and repeats nothing');
    assert.ok(finished.every((r) => r.correct), 'answers are scored');
    const claude = finished.find((r) => r.agent === 'claude')!;
    assert.deepStrictEqual([claude.inputTokens, claude.cacheReadTokens, claude.semanticCalls], [100, 90, 1]);
    const copilot = finished.find((r) => r.agent === 'copilot')!;
    assert.deepStrictEqual([copilot.credits, copilot.inputTokens], [2.5, 32200]);

    const report = renderAgentMarkdown(finished);
    assert.ok(/\| claude \| B graph-only \| 2\/2 \|/.test(report), report);
    assert.ok(/\| 2\/2 \| 2 \|/.test(report), 'report counts runs that used graphweft');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

testSchedule();
testHelpers();
testScoring();
testEndToEnd();
console.log('agentBenchmark.test.ts passed');
