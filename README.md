# Freelance

Workflow enforcement and source-checked memory for AI coding agents.

An agent told to follow a multi-step procedure follows it until it doesn't. A step gets skipped, "tests pass" is asserted instead of checked, and after its context is compacted the agent no longer knows where it was. Freelance takes the procedure out of the prompt:

- **You write the procedure as a graph**, in YAML: nodes for the work, edges for the routes between them.
- **The agent walks it one node at a time** through the `freelance` CLI. Each step returns that node's instructions and the edges open from it, so the agent only ever holds the step it is on.
- **Gate nodes refuse to advance** until their conditions hold. A refusal is a structured error with exit code 2, so a skipped step is a failed command and not a silent omission.
- **The position is a file on disk**, so it survives context compaction, a new session, or a different agent picking the work up.

Freelance also keeps a knowledge base the agent builds as it reads your code. Every claim records the files it came from and their hashes, and is marked stale when those files change.

There is no server and no daemon. Every verb is a short-lived process that reads and writes `.freelance/` and prints JSON.

## Try it in two minutes

```bash
npm install -g @dtmd/freelance    # Node 22.12 or newer; the binary is `freelance`
mkdir -p .freelance
```

Save this as `.freelance/my-workflow.workflow.yaml`:

```yaml
id: my-workflow
version: "1.0.0"
name: "My Workflow"
description: "Do a task, then pass a review gate"
startNode: start

context:
  taskDone: false

nodes:
  start:
    type: action
    description: "Do the work"
    instructions: "Complete the task and set context.taskDone = true."
    edges:
      - target: review
        label: done

  review:
    type: gate
    description: "Review the work"
    validations:
      - expr: "context.taskDone == true"
        message: "Task must be completed before review."
    edges:
      - target: complete
        label: approved

  complete:
    type: terminal
    description: "Workflow complete"
```

Then walk it by hand, the way an agent would:

```bash
freelance start my-workflow      # enter the first node
freelance advance done           # take the "done" edge to the review gate
freelance advance approved       # try to pass the gate without doing the work
```

The gate refuses, and the process exits with code 2:

```json
{
  "status": "error",
  "isError": true,
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "Validation failed: Task must be completed before review.",
    "kind": "blocked"
  },
  "currentNode": "review"
}
```

(Trimmed: the full response also carries the traversal id and the valid transitions.) Record the work, and the same edge opens:

```bash
freelance context set taskDone=true
freelance advance approved       # "status": "complete"
```

## Use it with an agent

### Claude Code

```
/plugin marketplace add duct-tape-and-markdown/freelance
/plugin install freelance@freelance-plugins
```

The plugin installs a [Claude Agent Skill](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/overview) that teaches the agent to drive any workflow through the CLI, and two hooks: one shows active workflows at session start, one re-orients the agent after compaction. Then scaffold the project with `freelance init` in a terminal.

The skill activates from its description: when the user names a workflow to run, describes a task matching a loaded workflow, or wants to continue an in-flight traversal. `freelance init --client claude-code` installs the same `SKILL.md` at `.claude/skills/freelance/` (project scope) or `~/.claude/skills/freelance/` (user scope) without the plugin.

The agent drives workflows through shell-out calls (`freelance status`, `freelance start <graphId>`, `freelance advance <edge>`, `freelance context set k=v`, `freelance inspect`) and branches on semantic exit codes: 0 success, 1 internal, 2 blocked, 3 validation, 4 not found, 5 invalid input. Every runtime verb emits a structured JSON response on stdout; breadcrumbs go to stderr. See [`plugins/freelance/skills/freelance/SKILL.md`](plugins/freelance/skills/freelance/SKILL.md) for the driving protocol.

### Other agents (Cursor, Windsurf, Cline)

```bash
npm install -g @dtmd/freelance
cd /path/to/your/project
freelance init
```

`init` scaffolds `.freelance/` with a starter workflow. The driving skill is specific to Claude Code, so nothing teaches these agents the protocol for you: any agent that can run shell commands can drive the same CLI, and you point it there from that client's own rules file.

## Workflows

Workflows are directed graphs defined in YAML, one `.workflow.yaml` file each. The agent calls CLI verbs to traverse them: `freelance start` to begin, `freelance advance` to move between nodes. Gate nodes block advancement until conditions are met. State lives on disk under `.freelance/traversals/`, so it survives context compaction. The graph in [Try it](#try-it-in-two-minutes) is a complete one.

**Node types:** action (do work), decision (pick a route), gate (enforce conditions), wait (pause for external signals), terminal (end state).

**Subgraph composition** — Nodes can push into child workflows with scoped context. `contextMap` passes parent values in, `returnMap` passes child values back. The engine manages a stack, so subgraphs can nest.

**Expression evaluator** — Edge conditions and validations use a safe expression language (`context.x == 'value'`, `context.count > 0`, boolean operators, nested property access). Validated at load time, evaluated at runtime. The grammar is deliberately closed — expressions are predicates, not computations; derive values in an `onEnter` hook and compare the result. See `docs/decisions.md` § "Expression language stop-line" or `freelance guide expressions`.

**onEnter hooks** — Any node can declare `onEnter: [{ call, args }]` hooks that run before the agent sees the node. `call` resolves to either a built-in hook (`memory_status`, `memory_browse`) or a local script path (`./scripts/fetch-context.js`). Hooks receive resolved args, live context, and the memory store, and return a plain object of context updates. Strict-context enforcement still applies. Per-hook timeout defaults to 5000ms, configurable via `hooks.timeoutMs` in `config.yml`. Script hooks are validated at `freelance validate` time (eager import) — syntax errors, missing deps, and non-function default exports surface before the first traversal hits the node.

> **Trust model for hook scripts.** Hook execution sits on an explicit line between two tiers:
>
> - **Built-in hooks** (`memory_status`, `memory_browse`, `meta_set`, …) are curated and ship inside the package. They run against a narrow read interface over memory + a meta collector. Always safe to reference.
> - **Local script hooks** (`./scripts/foo.js`) execute with full Node privileges in the host process — same filesystem, same network, same subprocess spawn, same env vars. There is no sandbox. Treat a workflow file that references a local script like a `package.json` scripts block: trust it at the same level you trust the rest of the repo. Do not load workflow graphs from untrusted sources.
>
> A deployment that can't vet every workflow (shared graph registry, untrusted contributors) can set `FREELANCE_HOOKS_ALLOW_SCRIPTS=0` in the environment; graph load then rejects any `onEnter` entry that points at a local script, leaving built-ins as the only runnable hook surface. Unset or set to any other value means scripts are allowed (default). See `docs/decisions.md` for the architectural rationale and the sandboxing milestone.

## Memory

Freelance includes a persistent knowledge graph backed by SQLite. The agent reads source files, reasons about them, and writes atomic propositions about 1-2 entities. Every proposition records which source files produced it and their content hashes at the time of compilation.

When you query memory, it checks whether the source files on disk still match. Match = valid knowledge. Mismatch = stale. The knowledge base grows with every query but never serves something that's silently out of date.

### How it works

**Compilation** — The agent reads source files, then emits propositions: self-contained claims in natural prose, each about 1-2 named entities. Propositions are deduplicated by content hash. Entity references are resolved by exact match, normalized match, or creation.

**Recollection** — When a new question comes in, the agent searches existing memory, reads the provenance sources, and identifies the delta — what the sources say about the question that existing propositions don't cover. Only that gap gets compiled. Each query makes the knowledge base denser from a different angle, without re-deriving what's already there.

**Source provenance** — Every proposition records the specific source files it was derived from, their content hashes, and their mtime at emit time. Validity is checked per-proposition on read: if any of a prop's source files have drifted, the prop is marked stale. Stale propositions aren't hidden — they're returned with a confidence signal so the agent can decide whether to re-verify.

**Git branching for free** — Switch branches, files change on disk, different propositions light up as valid or stale. Merge the branch, files converge, knowledge converges. No scope model, no branch tracking — just hash checks on read.

### Configuration

Memory is **enabled by default** with zero configuration. The database is stored at `.freelance/memory/memory.db`.

To customize, add memory settings to your `.freelance/config.yml` (see [Configuration](#configuration-1) below).

Two sealed workflows are auto-injected: `memory:compile` (read sources, emit propositions, evaluate coverage) and `memory:recall` (recall, source, compare, fill delta, evaluate). These can be referenced as subgraphs in your own workflows.

The memory verbs are listed in the [CLI reference](#memory-verbs).

## CLI reference

Run `freelance --help` for full details and flags.

### Workflow verbs

| Command | Description |
|---------|-------------|
| `freelance status` | Discover available workflow graphs and active traversals (each with any `meta` tags). Surfaces `loadErrors` when any workflow yaml failed to parse or validate |
| `freelance start <graphId>` | Begin traversing a graph (optional opaque `--meta key=value` tags for later lookup) |
| `freelance advance <edge>` | Move to the next node via a labeled edge. `--minimal` drops the full-context echo + `node` blob and returns `contextDelta` (keys written this turn) for lean hot-path responses |
| `freelance context set <key=value>...` | Update session context without advancing. `--minimal` returns `contextDelta` only |
| `freelance meta set <key=value>...` | Merge opaque `meta` tags onto a traversal (add or overwrite) |
| `freelance inspect [id]` | Read-only introspection. `--detail position\|history`, `--minimal` (strips `node` blob on position detail), `--fields <name>` (repeatable: `currentNode\|neighbors\|contextSchema\|definition`), and on history: `--limit <n>` / `--offset <n>` / `--include-snapshots`. Includes `meta` tags |
| `freelance reset --confirm` | Clear traversal and start over |
| `freelance guide [topic]` | Authoring guidance for writing graphs |
| `freelance distill --mode distill\|refine` | Distill a task into a new workflow, or refine an existing one |
| `freelance validate <dir>` | Validate graph definitions |
| `freelance visualize <file>` | Render a graph as Mermaid or DOT |
| `freelance sources hash <paths...>` | Compute hashes for source binding |
| `freelance sources check <sources...>` | Verify source file hashes |
| `freelance sources validate` | Validate source integrity across loaded graphs |

### Memory verbs

Write:

| Command | Description |
|---------|-------------|
| `freelance memory emit <file>` | Write propositions with required per-file source attribution (use `-` for stdin). Gated: it only succeeds while a workflow traversal is active |
| `freelance memory prune --keep <ref>` | Scope-bounded delete by content-reachability (see [Pruning memory](#pruning-memory)). Previews unless `--confirm` is passed |

Read (available anytime):

| Command | Description |
|---------|-------------|
| `freelance memory browse` | Find entities by name or kind (paginated via `--limit`/`--offset`) |
| `freelance memory inspect <entity>` | Full entity details with propositions, neighbors, and deduped source files. Paginates via `--limit`/`--offset`; `--shape minimal\|full` (default `full`) trims per-proposition source details when size matters |
| `freelance memory by-source <file>` | All propositions derived from a specific source file (paginated via `--limit`/`--offset`) |
| `freelance memory related <entity>` | Entity graph navigation — co-occurring entities with connection strength (paginated via `--limit`/`--offset`) |
| `freelance memory search <query>` | Full-text search across proposition content. FTS5 syntax works (quoted phrases, `prefix*`, AND / OR / NOT, parentheses, NEAR); a term such as `src/a.ts` or `what's` is matched as the text it holds. A query whose operators do not parse is searched as plain words |
| `freelance memory status` | Knowledge graph health: total, valid, stale counts |

Recovery (available anytime):

| Command | Description |
|---------|-------------|
| `freelance memory reset --confirm` | Delete `memory.db` and its sidecars (see [Resetting memory](#resetting-memory)) |

### Setup and tooling

| Command | Description |
|---------|-------------|
| `freelance init` | Interactive project setup: `.freelance/`, a starter workflow, and for Claude Code the driving skill |
| `freelance config show` | Display the resolved configuration and which files contributed |
| `freelance config set-local <key> <value>` | Modify `config.local.yml` |
| `freelance catalog` | Emit the error-code catalog, with each code's exit status and recovery instruction |
| `freelance completion bash\|zsh\|fish` | Shell completion script |

## Configuration

Freelance uses two config files in `.freelance/`, both with the same schema:

| File | Purpose | Committed? |
|------|---------|-----------|
| `config.yml` | Team-shared settings | Yes |
| `config.local.yml` | Machine-specific overrides (plugin hooks) | No (gitignored) |

General precedence: **CLI flags > env vars > config.local.yml > config.yml > defaults**. Only `workflows` (and `sourceRoot`, on the `freelance sources` verbs) has a flag; the other fields are set in the config files. Per-field surface:

| Field | CLI flag | Env var | `config.yml` | Notes |
|---|---|---|---|---|
| `workflows` | `--workflows` (repeatable) | `FREELANCE_WORKFLOWS_DIR` | ✓ (array, concatenates across files) | User/project dirs cascade automatically; the env var replaces the cascade |
| `memory.enabled` | — | — | ✓ | Default: `true` |
| `memory.dir` | — | — | ✓ | Default: `.freelance/memory/` |
| `maxDepth` | — | — | ✓ | Default: `5` |
| `hooks.timeoutMs` | — | — | ✓ | Config-only. Default: `5000` |
| `context.maxValueBytes` | — | — | ✓ | Per-value cap on context writes. Default: `4096` (4 KB) |
| `context.maxTotalBytes` | — | — | ✓ | Total context cap per traversal. Default: `65536` (64 KB) |
| `sourceRoot` | `--source-root` (the `freelance sources` verbs only) | — | — | Parent of the first workflow directory |

```yaml
# .freelance/config.yml
workflows:                          # Additional workflow directories
  - ../shared-workflows/

memory:
  enabled: true                     # Default: true. Set false to disable.
  dir: /path/to/persistent/dir      # Override memory.db location (default: .freelance/memory/)

maxDepth: 5                         # Max subgraph nesting depth. Default 5.

hooks:
  timeoutMs: 5000                   # Per-hook timeout for onEnter hooks. Default 5000.

context:
  maxValueBytes: 4096               # Per-value byte cap on context writes. Default 4 KB.
  maxTotalBytes: 65536              # Total serialized-context cap per traversal. Default 64 KB.
```

Over-cap writes are rejected with `CONTEXT_VALUE_TOO_LARGE` or `CONTEXT_TOTAL_TOO_LARGE` errors at the `freelance context set`, `freelance advance --context …`, and onEnter-hook return boundaries, so a runaway hook or context write never persists.

Merge rules: arrays (`workflows`) concatenate across files. Scalars use highest-precedence value.

Config files fail loud: a missing file falls back to defaults, but malformed YAML, a value that fails validation (`maxDepth: 0`), or an unknown top-level key (`maxDepht: 10`) aborts the command with `INVALID_CONFIG_VALUE` / `UNKNOWN_CONFIG_KEY` rather than being silently ignored. `config set-local` likewise refuses to overwrite an existing-but-invalid `config.local.yml`.

Use `freelance config show` to see the resolved configuration and which files contributed.

Use `freelance config set-local <key> <value>` to modify `config.local.yml` programmatically (used by plugin hooks).

### Workflow directories

Workflows load automatically from these directories (no flags needed):

1. `./.freelance/` — project-level workflows
2. `~/.freelance/` — user-level workflows (shared across projects)
3. Additional directories listed in `config.yml` or `config.local.yml` `workflows:`

Subdirectories are scanned recursively. Later directories shadow earlier ones by graph ID. You can also specify directories explicitly:

```bash
freelance status --workflows ./my-workflows/
```

**Source path resolution in cascades:** relative `sources:` paths in graphs resolve against the **parent of the first graphsDir only** — there is no per-dir source root. In a project + user cascade, a user-level workflow in `~/.freelance/` with `sources: ["docs/notes.md"]` resolves against the project root, not `~/`. User-level workflows with source bindings should use absolute paths. The `freelance sources hash`, `check` and `validate` verbs accept `--source-root <path>` to check bindings against another root; the traversal verbs always use the computed one.

### `.freelance/` directory layout

```
.freelance/
├── config.yml           # team-shared config (committed)
├── config.local.yml     # machine-specific overrides (gitignored)
├── *.workflow.yaml      # source artifacts — your graph definitions
├── .gitignore           # auto-generated; covers runtime dirs below
├── memory/              # runtime (gitignored)
│   ├── memory.db        #   persistent knowledge graph
│   ├── memory.db-shm    #   SQLite shared-memory sidecar
│   └── memory.db-wal    #   SQLite write-ahead log
└── traversals/          # runtime (gitignored)
    └── tr_*.json        #   one file per active traversal
```

Source artifacts and runtime artifacts coexist as peers; the lifecycle distinction is maintained via `.gitignore`, not directory nesting. Freelance auto-generates `.freelance/.gitignore` on first write.

If you're upgrading from a pre-1.3 install that used a `.state/` subdirectory, the layout is migrated automatically on the next run — `memory.db` is moved into `memory/`, `traversals/` moves up one level, the vestigial `state.db` from the earlier architecture is removed, and the empty `.state/` is cleaned up. The migration logs one line to stderr and is best-effort; on failure you'll see an actionable message.

### Pruning memory

Over a long project lifetime, `proposition_sources` accumulates rows from abandoned branches and old file versions. Each row is a `(proposition, file_path, content_hash)` coordinate in corpus-version space — stale entries aren't wrong, they're frames of reference you no longer care about. `freelance memory prune` is the explicit, user-initiated cleanup path; emit-time GC would collapse the multi-frame store (see `docs/memory-intent.md`).

```bash
freelance memory prune --keep main --keep release --confirm
freelance memory prune --keep main --dry-run
```

A row is deleted only when its `content_hash` doesn't match the file at **any** location you declared live: the current working tree, *or* the tip of any `--keep` ref. Ref blobs are read via `git cat-file --batch` directly from the object store, so prune never switches branches or touches your working tree.

The approach is robust to history-rewriting workflows (rebase, squash merge, amend) because it asks about tree content, not commit reachability — a squashed branch's bytes end up in the merge commit's tree and are still found. Unresolvable `--keep` refs hard-error before touching the database. Non-git source roots can't use prune at all.

Config default:

```yaml
memory:
  prune:
    keep: [main]                 # concatenates with --keep flags
```

### Resetting memory

Memory is content-addressable — everything in `memory.db` can be rebuilt on demand from source files. If you hit a schema incompatibility after a version bump, or just want a clean slate:

```bash
freelance memory reset --confirm
```

Deletes `memory.db` and its sidecars without opening the database, so it works even when the current binary refuses to load the old schema. Next run re-initializes a fresh store.

To move the database or turn memory off, set `memory.dir` or `memory.enabled: false` in `config.yml` or `config.local.yml` (`freelance config set-local memory.enabled false` writes the latter).

**Environment variables:**
- `FREELANCE_WORKFLOWS_DIR` — list of workflow directories, colon-separated (semicolon on Windows); bypasses auto-scan

## Design notes

- [`docs/decisions.md`](docs/decisions.md) is the decisions log: each cross-file invariant and the reasoning behind it, including why the agent surface is a CLI and why the MCP server Freelance started with was removed.
- [`docs/memory-intent.md`](docs/memory-intent.md) states what the memory store is for and the designs it rules out.
- [`experiments/FINDINGS.md`](experiments/FINDINGS.md) records the blind A/B ablations run against the memory workflow's prompts. Each one toggled a single piece of prompt guidance and measured the change; several pieces were removed because they had no measurable effect.

## Status

The latest release is 1.5.1. `main` carries fixes that are not yet published, listed under Unreleased in [`CHANGELOG.md`](CHANGELOG.md).

Releases up to 1.5.0 were published as `freelance-mcp`, which is now deprecated. To move an existing install, run `npm uninstall -g freelance-mcp && npm install -g @dtmd/freelance`: both packages provide the `freelance` binary, so npm refuses the new install while the old one is present.

## License

MIT
