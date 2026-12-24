/**
 * Repositories the benchmarks run against, with hand-verified ground truth for each.
 *
 *   graphweft — this repository (~200 files, TypeScript). Small: native grep is a strong baseline.
 *   xtools    — golang.org/x/tools at a pinned version (1,300 files, Go plus some JS and shell).
 *
 * Every expected value was read in the cited file at the pinned version. When bumping a
 * version, re-check them.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface AgentTask {
  id: string;
  kind: 'lexical' | 'conceptual';
  question: string;
  /** Substring expected in the answer, matched case/path-separator insensitively. */
  expectedPath: string;
  /**
   * All regexes (case-insensitive) must match the answer text. End a number that can carry a
   * unit with `(?!\d)`, not `\b`: there is no word boundary inside "300ms".
   */
  expectedFacts: string[];
}

export interface QuerySpec {
  query: string;
  /** Any of these workspace-relative paths counts as a correct hit. */
  expected: string[];
  /**
   * Whether the phrasing shares vocabulary with the target code (lexical) or deliberately
   * avoids it (conceptual). Embeddings are expected to help on the conceptual ones.
   */
  kind: 'lexical' | 'conceptual';
}

export type TargetId = 'graphweft' | 'xtools';

export interface BenchmarkTarget {
  id: TargetId;
  tasks: AgentTask[];
  queries: QuerySpec[];
  /** Directory the agents work in. Throws with instructions when it cannot be prepared. */
  resolveRoot(override?: string): string;
}

const XTOOLS_MODULE = 'golang.org/x/tools@v0.50.0';

// ------------------------------------------------------------------------- graphweft

const GRAPHWEFT_TASKS: AgentTask[] = [
  {
    id: 'watch-debounce',
    kind: 'conceptual',
    question: 'How long does the tool wait after a file changes on disk before it reacts and refreshes its data? Which file implements that delay and what is the value in milliseconds?',
    expectedPath: 'src/indexer/fileWatcher.ts',
    expectedFacts: ['\\b300(?!\\d)'],
  },
  {
    id: 'token-budget-clamp',
    kind: 'conceptual',
    question: 'When a caller asks for a context token budget, how is that request limited so it cannot exceed what the model can accept? Which file implements the clamp and what fraction of the model input window is used?',
    expectedPath: 'src/utils/tokenEstimator.ts',
    expectedFacts: ['0\\.6|60\\s?%'],
  },
  {
    id: 'rrf-k',
    kind: 'lexical',
    question: 'What is the value of the constant k used by the reciprocal rank fusion implementation, and which file defines it?',
    expectedPath: 'src/graph/graphRanker.ts',
    expectedFacts: ['\\b60\\b'],
  },
  {
    id: 'chunk-char-cap',
    kind: 'conceptual',
    question: 'When code is split into pieces for the local embedding index, what is the maximum number of characters a single piece may contain? Which file defines it?',
    expectedPath: 'src/semantic/codeChunker.ts',
    expectedFacts: ['\\b1,?500(?!\\d)'],
  },
  {
    id: 'replace-fallbacks',
    kind: 'conceptual',
    question: 'When applying an AI-suggested text edit, if the exact target text is not found, what looser matching strategies are tried, and in which file?',
    expectedPath: 'src/chat/textReplace.ts',
    expectedFacts: ['normalized[- ]?eol|line[- ]?endings?', 'flexible[- ]?whitespace|whitespace'],
  },
  {
    id: 'privacy-modes',
    kind: 'lexical',
    question: 'What privacy modes does the tool support, and which file defines the list?',
    expectedPath: 'src/privacy/privacyManager.ts',
    expectedFacts: ['local[- ]?only', 'preview[- ]?before[- ]?send', 'standard'],
  },
  {
    id: 'vector-prune',
    kind: 'conceptual',
    question: 'Where are embeddings for deleted files or removed symbols cleaned out of the persistent vector database? Name the file and the method.',
    expectedPath: 'src/semantic/sqliteVectorStore.ts',
    expectedFacts: ['\\bretainOnly\\b'],
  },
  {
    id: 'chunks-per-file-cap',
    kind: 'lexical',
    question: 'What is the maximum number of chunks a single file may contribute to the embedding index, and which file defines that limit?',
    expectedPath: 'src/semantic/codeChunker.ts',
    expectedFacts: ['\\b200\\b'],
  },
];

const GRAPHWEFT_QUERIES: QuerySpec[] = [
  // --- lexical: query words appear in the target files ---
  {
    query: 'where is the file watcher debounce implemented',
    expected: ['src/indexer/fileWatcher.ts'],
    kind: 'lexical',
  },
  {
    query: 'reciprocal rank fusion of ranking signals',
    expected: ['src/graph/graphRanker.ts', 'src/graph/graphRetriever.ts'],
    kind: 'lexical',
  },
  {
    query: 'louvain community detection on the import graph',
    expected: ['src/graph/graphAlgorithms.ts'],
    kind: 'lexical',
  },
  {
    query: 'sqlite vector store for embeddings',
    expected: ['src/semantic/sqliteVectorStore.ts'],
    kind: 'lexical',
  },
  {
    query: 'chunk source files per top-level symbol for embedding',
    expected: ['src/semantic/codeChunker.ts'],
    kind: 'lexical',
  },
  // --- conceptual: deliberately no shared identifiers with the target ---
  {
    query: 'coalesce rapid bursts of disk change notifications before rebuilding',
    expected: ['src/indexer/fileWatcher.ts'],
    kind: 'conceptual',
  },
  {
    query: 'make sure the AI endpoint we talk to is running on this machine and not somewhere remote',
    expected: ['src/semantic/embeddingProvider.ts'],
    kind: 'conceptual',
  },
  {
    query: 'keep the prompt small enough to fit what the model can accept',
    expected: ['src/context/contextBudgeter.ts', 'src/utils/tokenEstimator.ts'],
    kind: 'conceptual',
  },
  {
    query: 'blast radius of editing one source file across the project',
    expected: ['src/graph/graphAlgorithms.ts'],
    kind: 'conceptual',
  },
  {
    query: 'suggest a cheaper AI model when the job looks simple',
    expected: ['src/chat/modelRecommender.ts', 'src/chat/complexityClassifier.ts', 'src/chat/modelAdvisor.ts'],
    kind: 'conceptual',
  },
  {
    query: 'apply a code edit even when indentation or line endings differ slightly',
    expected: ['src/chat/textReplace.ts'],
    kind: 'conceptual',
  },
  {
    query: 'user consent gate before anything leaves the machine',
    expected: ['src/privacy/privacyManager.ts'],
    kind: 'conceptual',
  },
];

/**
 * Files that give the answers away. The question list holds the expected facts, the reports
 * quote them, and CLAUDE.md is loaded into Claude's context before it searches at all.
 */
const ANSWER_KEY_FILES = [/^src\/benchmark\//, /^src\/test\/agentBenchmark\.test\.ts$/, /^(AGENT_)?BENCHMARKS\.md$/, /^CLAUDE\.md$/];

export function isAnswerKeyFile(relativePath: string): boolean {
  return ANSWER_KEY_FILES.some((pattern) => pattern.test(relativePath));
}

/**
 * Copy the tracked files, minus the answer key, to a fixed directory. The location is fixed
 * because the embedding index is keyed by absolute path.
 */
function snapshotGraphweft(): string {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const dest = path.join(os.homedir(), '.graphweft', 'bench', 'graphweft');
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\0')
    .filter((file) => file.length > 0 && !isAnswerKeyFile(file) && fs.existsSync(path.join(repoRoot, file)));
  fs.rmSync(dest, { recursive: true, force: true });
  for (const file of tracked) {
    const to = path.join(dest, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, file), to);
  }
  return dest;
}

// ---------------------------------------------------------------------------- xtools

const XTOOLS_TASKS: AgentTask[] = [
  {
    id: 'playground-flood-limit',
    kind: 'conceptual',
    question: 'When a program run from the browser prints a huge amount of output over the live connection, after how many messages does one session get cut off, and for how long is output gathered before it is sent as one message? Which file defines both?',
    expectedPath: 'playground/socket/socket.go',
    expectedFacts: ['\\b1,?000(?!\\d)', '\\b10\\s?(ms|milliseconds?|\\*\\s*time\\.Millisecond)'],
  },
  {
    id: 'go-command-grace',
    kind: 'conceptual',
    question: 'After a running go command is cancelled, how long does the shared helper that runs go commands wait for it to exit by itself before it is killed by force? Which file implements this?',
    expectedPath: 'internal/gocommand/invoke.go',
    expectedFacts: ['\\b5\\s?(s\\b|sec|seconds?|\\*\\s*time\\.Second)'],
  },
  {
    id: 'max-term-count',
    kind: 'lexical',
    question: 'What is the value of the constant maxTermCount, and which file defines it?',
    expectedPath: 'internal/typeparams/normalize.go',
    expectedFacts: ['\\b100\\b'],
  },
  {
    id: 'flaky-file-retry',
    kind: 'conceptual',
    question: 'On some operating systems, renaming or deleting a file fails for a moment and then works. For how long does this codebase keep trying before it gives up, and which file sets that limit?',
    expectedPath: 'internal/robustio/robustio_flaky.go',
    expectedFacts: ['\\b2,?000(?!\\d)|\\b2\\s?(s\\b|sec|seconds?)'],
  },
  {
    id: 'diff-context-lines',
    kind: 'lexical',
    question: 'How many unchanged context lines does a unified diff show by default (DefaultContextLines), and which file defines it?',
    expectedPath: 'internal/diff/unified.go',
    expectedFacts: ['\\b3\\b|\\bthree\\b'],
  },
  {
    id: 'import-candidate-parallelism',
    kind: 'conceptual',
    question: 'When working out which package an unresolved name should come from, how many candidate packages are loaded at the same time at most? Which file sets that?',
    expectedPath: 'internal/imports/fix.go',
    expectedFacts: ['\\b4\\b|\\bfour\\b'],
  },
  {
    id: 'slide-dimensions',
    kind: 'conceptual',
    question: 'When a talk is shown in a browser window that is too small, what width and height in pixels is a slide assumed to have when working out how much to shrink it? Which file does this?',
    expectedPath: 'cmd/present/static/slides.js',
    expectedFacts: ['\\b1,?250(?!\\d)', '\\b750(?!\\d)'],
  },
  {
    id: 'windows-arg-max',
    kind: 'lexical',
    question: 'What are the values of the constants windowsArgMax and maxEnvSize, and which file defines them?',
    expectedPath: 'go/packages/packages.go',
    expectedFacts: ['\\b32,?767\\b', '\\b16,?384\\b'],
  },
];

const XTOOLS_QUERIES: QuerySpec[] = [
  { query: 'unified diff default context lines', expected: ['internal/diff/unified.go'], kind: 'lexical' },
  { query: 'playground socket message limit per session', expected: ['playground/socket/socket.go'], kind: 'lexical' },
  { query: 'compute the term set of a type parameter constraint', expected: ['internal/typeparams/normalize.go'], kind: 'lexical' },
  { query: 'split package patterns into chunks for the go list driver', expected: ['go/packages/packages.go'], kind: 'lexical' },
  { query: 'class hierarchy analysis call graph', expected: ['go/callgraph/cha/cha.go'], kind: 'lexical' },
  {
    query: 'keep trying to rename or delete a file when the operating system reports a temporary failure',
    expected: ['internal/robustio/robustio_flaky.go', 'internal/robustio/robustio.go'],
    kind: 'conceptual',
  },
  {
    query: 'ask a child process to stop politely before killing it',
    expected: ['internal/gocommand/invoke.go', 'cmd/bisect/go120.go', 'internal/testenv/exec.go'],
    kind: 'conceptual',
  },
  { query: 'find functions that can never run starting from main', expected: ['cmd/deadcode/deadcode.go'], kind: 'conceptual' },
  { query: 'shrink a talk page to fit a small browser window', expected: ['cmd/present/static/slides.js'], kind: 'conceptual' },
  {
    query: 'warn when a record wastes memory because of the order of its members',
    expected: ['go/analysis/passes/fieldalignment/fieldalignment.go'],
    kind: 'conceptual',
  },
  {
    query: 'narrow down which individual change makes a test start failing',
    expected: ['cmd/bisect/main.go', 'internal/bisect/bisect.go'],
    kind: 'conceptual',
  },
  { query: 'detect a mutex being duplicated by accident', expected: ['go/analysis/passes/copylock/copylock.go'], kind: 'conceptual' },
];

function resolveXtools(): string {
  let moduleCache = path.join(os.homedir(), 'go', 'pkg', 'mod');
  try {
    moduleCache = execFileSync('go', ['env', 'GOMODCACHE'], { encoding: 'utf8' }).trim() || moduleCache;
  } catch {
    // No go toolchain: the default location may still hold the module.
  }
  return path.join(moduleCache, ...XTOOLS_MODULE.split('/'));
}

// --------------------------------------------------------------------------- targets

function existing(root: string, hint: string): string {
  if (!fs.existsSync(root)) throw new Error(`Benchmark target not found: ${root}\n${hint}`);
  return fs.realpathSync(root);
}

export const TARGETS: Record<TargetId, BenchmarkTarget> = {
  graphweft: {
    id: 'graphweft',
    tasks: GRAPHWEFT_TASKS,
    queries: GRAPHWEFT_QUERIES,
    resolveRoot: (override) => (override ? existing(override, 'Check --root.') : fs.realpathSync(snapshotGraphweft())),
  },
  xtools: {
    id: 'xtools',
    tasks: XTOOLS_TASKS,
    queries: XTOOLS_QUERIES,
    resolveRoot: (override) =>
      existing(override ?? resolveXtools(), `Fetch it with: go mod download ${XTOOLS_MODULE} (or pass --root <checkout>).`),
  },
};

export function parseTargetId(value: string | undefined): TargetId {
  if (value === 'graphweft' || value === 'xtools') return value;
  throw new Error(`Unknown target "${value}". Use graphweft or xtools.`);
}
