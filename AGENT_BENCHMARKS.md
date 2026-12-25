# Agent-in-the-Loop Benchmarks

Real coding agents (Claude Code CLI, GitHub Copilot CLI) answering questions about this
repository, with and without Graphweft's MCP server — measuring the *marginal, end-to-end*
value of the graph tools and the local embedding index for actual agent workflows, not
synthetic retrieval ranks. Complements the retrieval-level benchmark in
[BENCHMARKS.md](BENCHMARKS.md).

> **Correction, 2026-12-24: the `vector-prune` results below are wrong.** The answer key
> expected the word `prune`, but the method has been called `retainOnly` since the file was first
> committed. Agents that gave the right answer were marked wrong, and an answer counted as right
> only if it happened to use the word "prune". So "the one task no agent solved without
> graphweft" is not a finding, and every *Correct* and *Conceptual* count below can be off by one
> per arm. The raw answers were not kept, so the old runs cannot be re-scored. With the key fixed,
> Claude solved it in 9 of 9 new runs, **including all 3 without graphweft**. The December results
> replace the August ones for Claude. Copilot has not been rerun.

## Methodology

_This section describes the harness as it is now, and the December results use it. The August
results further down come from an older version: one repetition per cell, arms in A, B, C order, agents working in the repository itself._

**Matrix: 2 agents × 3 arms × 8 tasks × 3 repetitions = 144 runs per target** (sequential;
72 per agent).
Each repetition is a block holding every cell once, in an order shuffled from a seed. Prompt-cache
warmth then falls on all arms alike, and a run stopped between blocks is still balanced.

### Targets

| Target | Repository | Size |
|---|---|---|
| `graphweft` | this repository | 104 indexed files, mostly TypeScript |
| `xtools` | `golang.org/x/tools@v0.50.0`, from the Go module cache | 1,306 indexed files: 1,286 Go, the rest JS, C, shell and Markdown; 9,092 symbols, 11,594 import edges |

For `graphweft`, agents work in a copy without `src/benchmark/`, the benchmark reports and
`CLAUDE.md`. Those files contain the expected answers, and Claude loads `CLAUDE.md` before it
searches at all. The August runs did not have this protection.

### Agents

| Agent | Version | Invocation | Telemetry source |
|---|---|---|---|
| Claude Code | 2.1.229 (August) | `claude -p … --output-format stream-json --model claude-haiku-4-5 --max-turns 15 --allowedTools mcp__graphweft --setting-sources project` | JSON events: turns, tokens, cost USD, per-tool-call names |
| GitHub Copilot CLI | 1.0.79 | `copilot -p … --allow-all-tools` | stderr footer: AI credits, token counts, duration |

Model is fixed per agent across all arms; all comparisons are **within-agent** (never
Claude-vs-Copilot — different models, different pricing units).

### Arms

| Arm | MCP config | Semantic index |
|---|---|---|
| A — baseline | No graphweft MCP server | — |
| B — graph-only | graphweft MCP, `GRAPHWEFT_CACHE_DIR` → empty dir, `GRAPHWEFT_EMBED_RUNTIME=off` | none |
| C — hybrid | graphweft MCP, default cache with prebuilt `jinaai/jina-embeddings-v2-base-code` index (695 chunks) | graph + embeddings |

Controls:

- Agents keep **all native tools** (grep, file read, shell) in every arm. This answers the
  honest question — "does adding graphweft help a real agent?" — rather than a rigged
  comparison with native tools disabled.
- Claude uses `--strict-mcp-config` with a per-arm config file (arm A = empty server list),
  so user-level MCP servers can never leak in. Copilot's `--additional-mcp-config @file`
  augments the user config, which contains no graphweft server (it does contain unrelated
  servers — figma, playwright — irrelevant to code Q&A; noted as a minor asymmetry).
- Claude gets an allow rule for the graphweft tools, because print mode denies MCP tools that
  have none, and it runs without user settings (hooks, plugins, personal `CLAUDE.md`). Both are
  the same in every arm. Neither was set in August.
- Task prompt text is byte-identical across agents and arms.
- Both graphweft arms build the graph index at server spawn (in-memory); only the persistent
  semantic store differs between B and C.

### Tasks

8 questions per target with ground truth read from the source (exact file + exact fact),
phrased to avoid quoting identifier names where possible. All of them are in
`src/benchmark/benchmarkTargets.ts`. For `graphweft`:

| # | Id | Kind | Expected file | Expected facts |
|---|---|---|---|---|
| 1 | watch-debounce | conceptual | `src/indexer/fileWatcher.ts` | 300 (ms) |
| 2 | token-budget-clamp | conceptual | `src/utils/tokenEstimator.ts` | 0.6 / 60% |
| 3 | rrf-k | lexical | `src/graph/graphRanker.ts` | 60 |
| 4 | chunk-char-cap | conceptual | `src/semantic/codeChunker.ts` | 1500 |
| 5 | replace-fallbacks | conceptual | `src/chat/textReplace.ts` | normalized-eol, flexible-whitespace |
| 6 | privacy-modes | lexical | `src/privacy/privacyManager.ts` | local-only, preview-before-send, standard |
| 7 | vector-prune | conceptual | `src/semantic/sqliteVectorStore.ts` | retainOnly |
| 8 | chunks-per-file-cap | lexical | `src/semantic/codeChunker.ts` | 200 |

**Scoring** (automated, in `src/benchmark/agentBenchmark.ts`): `fileHit` = expected path
appears in the answer (case/separator-insensitive); `factHit` = every expected fact regex
matches; **correct = fileHit ∧ factHit**.

### Reproduce

```bash
npm run compile
node out/benchmark/agentBenchmark.js --dry-run                    # schedule only; prints the embed command if arm C needs it
node out/benchmark/agentBenchmark.js --out self.jsonl             # 144 runs
go mod download golang.org/x/tools@v0.50.0                        # once, for the larger target
node out/benchmark/agentBenchmark.js --target xtools --out xtools.jsonl
```

`--agent`, `--arm` and `--task` run a subset, `--reps` and `--seed` change the schedule, and
`--nudge` adds the guided prompt. `--limit 24` runs the next 24 cells only, and `--resume`
continues a results file, so a matrix can be spread over several sittings. The run stops by
itself when an agent reports a usage limit.

Per-run JSONL and a Markdown report are written to the `--out` path. `--report` re-scores stored
answers after a change to the answer key, without starting an agent. The December answers are in
`src/benchmark/results/`.

## Results, December 2026 (Claude)

144 runs on 2026-12-24: Claude Code 2.1.346 with haiku-4-5, 3 repetitions, shuffled order
(seed 1), new tool descriptions, no hint in the prompt. ± is one standard deviation.

| Target | Arm | Correct | 95% interval | Cost/run | Median cost | Wall s | Runs using graphweft |
|---|---|---|---|---|---|---|---|
| graphweft | A baseline | 23/24 | 80–99% | $0.050 ± 0.054 | $0.032 | 19.6 ± 16.9 | — |
| graphweft | B graph-only | 24/24 | 86–100% | $0.039 ± 0.011 | $0.040 | 15.7 ± 3.4 | 23/24 |
| graphweft | C hybrid | 24/24 | 86–100% | **$0.022 ± 0.006** | **$0.021** | 11.4 ± 2.4 | 24/24 |
| xtools | A baseline | 22/24 | 74–98% | $0.056 ± 0.053 | $0.038 | 21.3 ± 22.2 | — |
| xtools | B graph-only | 23/24 | 80–99% | $0.059 ± 0.046 | $0.040 | 24.1 ± 17.8 | 21/24 |
| xtools | C hybrid | 22/24 | 74–98% | **$0.032 ± 0.016** | **$0.029** | 14.7 ± 4.4 | 21/24 |

**1. With embeddings, graphweft roughly halves the cost of an answer.** C cost 56% less than the
baseline on `graphweft` and 43% less on `xtools`, and was cheaper in 14 of 16 tasks (p < 0.001,
permutation test within tasks, both targets together). Part of that is the baseline's expensive
outliers, up to $0.28 a run, where Claude searched with up to 60 tool calls. The median run, which
ignores them, is 34% and 24% cheaper. Wall time fell too (p = 0.002 for both targets together, not
significant on `xtools` alone).

**2. Without embeddings there is no measurable saving.** B against the baseline: p = 0.63 on cost.
The gain comes from semantic search, so build the index (`graphweft embed`).

**3. Accuracy does not differ.** 45/48, 47/48 and 46/48 for A, B and C. The questions are too easy to
separate the arms, on the large repository as well. This benchmark shows no accuracy benefit.

**4. Claude now uses the tools unprompted:** 89 of 96 runs with the server attached, against 0 of
24 in August.

Six runs were wrong. Three used up their 15 turns, one in each arm. Two (one A, one C) answered
`go-command-grace` from a different file with a similar rule, and one A run did the same for
`watch-debounce`. Sixteen tasks and one small model are a narrow base: read the percentages as
"this setup", not as a general saving.

## Tool adoption after the description change (2026-12-24)

Finding 4 below led to usage guidance in the tool descriptions and in the server's
`instructions`. To check it, Claude (haiku-4-5, Claude Code 2.1.346) answered the same four
questions in arm C with the old and the new server, everything else equal and no hint in the
prompt:

| Server | Runs that used graphweft | Semantic searches | Correct | Avg cost/run |
|---|---|---|---|---|
| old descriptions | **0/4** | 0 | 4/4 | $0.054 |
| new descriptions | **4/4** | 5 | 4/4 | $0.028 |

Adoption changed in every run. Four runs per side are too few to claim the cost difference: one
old run with 20 tool calls ($0.109) accounts for most of it.

## Results, August 2026

> Superseded for Claude by the December results. Read the correction at the top first.

### Main matrix (organic tool choice)

| Agent | Arm | Correct | Avg wall s | Avg turns | Avg tokens | Avg cost/run | CG tool calls |
|---|---|---|---|---|---|---|---|
| claude | A baseline | 7/8 | 35.1 | 3.6 | 93.4k | $0.057 | — |
| claude | B graph-only | 7/8 | 32.7 | 5.6 | 160.3k | $0.053 | 0 |
| claude | C hybrid | 6/8 | 19.3 | 5.5 | 134.4k | $0.028 | 0 |
| copilot | A baseline | 7/8 | 49.1 | — | 165.5k | 11.6 cr | n/a |
| copilot | B graph-only | 8/8 | 35.9 | — | 149.7k | 12.5 cr | n/a |
| copilot | C hybrid | 8/8 | 36.3 | — | 186.9k | 11.7 cr | n/a |

By task kind (correct):

| Agent | Arm | Lexical (3) | Conceptual (5) |
|---|---|---|---|
| claude | baseline | 3/3 | 4/5 |
| claude | graph-only | 3/3 | 4/5 |
| claude | hybrid | 3/3 | 3/5 |
| copilot | baseline | 3/3 | 4/5 |
| copilot | graph-only | 3/3 | **5/5** |
| copilot | hybrid | 3/3 | **5/5** |

### Supplementary run: arm C with a one-line tool nudge

The organic matrix exposed an adoption gap: **Claude never called a graphweft tool
unprompted** (0 calls across all 24 runs) — with `--allow-all-tools`-style freedom it
defaults to its own grep/read loop. A supplementary arm-C run appended one sentence to the
prompt ("Use the graphweft MCP tools … to locate the code before reading files"):

| Agent | Run | Correct | Avg wall s | Total cost | CG calls |
|---|---|---|---|---|---|
| claude | C organic | 6/8 | 19.3 | $0.227 | 0 |
| claude | **C nudged** | 6/8 | 22.8 | $0.318 | **11** |
| copilot | C organic | 8/8 | 36.3 | 93.8 cr | unknown |
| copilot | **C nudged** | 7/8 | 31.7 | **80.7 cr** | unknown |

Per-task highlights from the nudged run (Claude): `vector-prune` — the one task **no agent
solved without graphweft** (0/3 organic Claude arms, 0/1 baseline Copilot) — was solved
correctly with 1 semantic-search call. Conversely, two easy tasks regressed because Claude
accepted a plausible-looking semantic hit without verifying (`token-budget-clamp`,
`chunks-per-file-cap`), answering from the wrong-but-similar chunk.

## Analysis

**1. ~~The hardest conceptual task is where graphweft pays.~~ Withdrawn: this rests on the wrong
answer key described at the top.** Original text: `vector-prune` ("where are
embeddings for deleted files cleaned out?") has no greppable keyword (the code says
`prune`, the question says "cleaned out"). Baseline: both agents failed it — Claude burned
71 s/$0.107 and 27 tool calls before giving a wrong answer. With graphweft MCP attached,
Copilot solved it in both arms (31–33 s), and Claude solved it only when it actually used
the tools (nudged run: 1 semantic call, 38 s). This mirrors the synthetic benchmark, where
conceptual hit@5 went 14% → 43% with embeddings.

**2. Easy tasks are already saturated.** On a ~200-file repo, 7 of 8 tasks are solvable by
a competent grep loop — accuracy headroom is tiny, and the marginal value shows up in
efficiency, not correctness. Expect the accuracy gap to widen with repo size (grep gets
noisier; the graph+vector index does not). _(Not supported so far: on 1,306 files, plain keyword
ranking beat Graphweft's combined ranking. See "Retrieval quality on a larger repository" in
[BENCHMARKS.md](BENCHMARKS.md).)_

**3. Efficiency signal favors graphweft, with a caveat.** Copilot: graphweft arms cut wall
time 27% (49.1 → ~36 s avg) at equal-or-better accuracy, and the nudged run was also the
cheapest (80.7 vs 92.7 credits baseline). Claude: arm C halved wall time and cost vs
baseline ($0.028 vs $0.057/run) — but since it made 0 graphweft calls there, some of that
is likely prompt-cache warmth from arm ordering (A→B→C sequential), so we do not claim it.

**4. Tool adoption is the real bottleneck — and the actionable finding.** _(Acted on: see "Tool
adoption after the description change".)_ Attaching the
MCP server did not make Claude use it; one sentence of prompt guidance did (0 → 11 calls).
Copilot appears to adopt MCP tools organically (its arm-B/C behavior changed measurably).
Practical implication: ship usage guidance in the tool descriptions and/or recommend a
CLAUDE.md / copilot-instructions line like *"prefer graphweft_semantic_search for
'where/how does X work' questions"* — that is where the retrieval quality shown in
BENCHMARKS.md actually converts into agent outcomes.

**5. Semantic hits need verification affordances.** Both nudged regressions came from
trusting a wrong-but-plausible chunk. The `graphweft_semantic_search` output already
includes line-ranged snippets; tool descriptions should tell agents to confirm values in
the cited file before answering (cheap: one targeted read).

### Token economics: counts up, cost down

| Agent | Arm | Avg input tok | Avg output tok | Avg cost/run |
|---|---|---|---|---|
| claude | A baseline | 92.7k | 701 | $0.057 |
| claude | B graph-only | 159.3k | 1,002 | $0.053 |
| claude | C hybrid | 133.3k | 1,020 | **$0.028** |

Attaching 9 MCP tools adds tool schemas to every turn's context, so *raw* input-token
counts rise — but nearly all of that is prompt-cache reads (~10× cheaper than fresh
tokens), so cost falls. This differs from the payload-level measurement in BENCHMARKS.md
(hybrid retrieval −83% tokens vs grep dumps): the agent loop adds fixed schema overhead
per turn, while the payoff arrives as fewer flailing turns on hard tasks (baseline
`vector-prune`: 27 tool calls, $0.107, wrong; nudged arm C: 10 turns, $0.059, correct).
At agent level, the savings unit is **cost and turns, not raw token counts** — and it
compounds with repo size, since grep loops grow with the codebase while retrieval
payloads stay bounded. (Claude's arm-order cache warming inflates part of the arm-C
saving; Copilot's footer exposes only an aggregate ↑ count, so credits are its
trustworthy unit.)

### Relation to the synthetic benchmark (BENCHMARKS.md)

| | Synthetic retrieval | Agent-in-the-loop |
|---|---|---|
| Conceptual queries | hybrid hit@5 43% vs 14% graph-only | hardest conceptual task solved *only* with graphweft |
| Lexical queries | all modes ~equal | all arms 3/3 — saturated |
| Cost | hybrid ≈ graph tokens, 83% less than grep dumps | Copilot −27% wall; Claude −44% cost when nudged vs baseline hard-task spend |

## Caveats

- **n = 1 per cell** in the August results. Agent runs are nondeterministic; single-repetition results are
  directional. Per-kind aggregates (16 runs per arm across both agents) partially mitigate.
- **Arm ordering confound** in the August results: arms ran sequentially (A→B→C) per agent; Claude's prompt cache
  warms across runs, deflating later-arm costs. Within-arm comparisons (nudged vs organic C)
  are cleaner.
- The August results cover a single repository (~200 files, TypeScript) — small enough that native grep is a strong
  baseline; expect larger deltas on bigger codebases.
- Agents can answer from native grep in every arm; several tasks are grep-able by design
  (lexical group) to measure exactly that boundary.
- Some Claude runs report one turn and few tokens next to many tool calls and a high cost, which
  looks like work done in a subagent that the turn and token counts leave out. Compare cost.
- `xtools` is a public repository, so a model may remember parts of it. That helps all arms alike.
- Copilot exposes credits + token counts but not turn/tool-call detail; graphweft tool-call
  counts are only available for Claude. Copilot's user-level MCP config also loads unrelated
  servers (figma/playwright) in all arms — a constant, not a differential.
- Cost figures use each vendor's native unit (USD for Claude, AI credits for Copilot) and are
  not comparable across agents.
