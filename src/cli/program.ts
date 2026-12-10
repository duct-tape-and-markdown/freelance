/**
 * Commander program for the `freelance` CLI. Importing this module has no
 * side effects beyond constructing the program — `src/bin.ts` is what calls
 * `program.parseAsync`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command, Option } from "commander";
import { EC, EngineError } from "../errors.js";
import { INSPECT_FIELDS } from "../types.js";
import { VERSION } from "../version.js";
import { catalog } from "./catalog.js";
import { configSetLocal, configShow } from "./config.js";
import {
  memoryBrowse,
  memoryBySource,
  memoryEmit,
  memoryInspect,
  memoryPrune,
  memoryRelated,
  memoryReset,
  memorySearch,
  memoryStatus,
  SHAPES,
} from "./memory.js";
import {
  enumArg,
  enumOption,
  fatal,
  intOption,
  NO_DISPOSABLE,
  outputJson,
  runCliHandler,
  runMemoryVerb,
  runTraversalVerb,
  setCli,
} from "./output.js";
import {
  createMemoryStore,
  loadGraphSetup,
  loadMemorySetup,
  requireActiveTraversal,
  resolveMemoryConfig,
} from "./setup.js";
import { distillRun, guideShow, sourcesCheck, sourcesHash, sourcesValidate } from "./stateless.js";
import {
  traversalAdvance,
  traversalContextSet,
  traversalInspect,
  traversalInspectActive,
  traversalMetaSet,
  traversalReset,
  traversalStart,
  traversalStatus,
} from "./traversals.js";
import { validate } from "./validate.js";
import { visualize } from "./visualize.js";

// Commander repeatable-option collector: appends each occurrence into
// an accumulating array. Shared by `--workflows`, `--filter`, `--meta`,
// `--keep` so every repeatable flag goes through one code path.
const collectRepeatable = (value: string, previous?: string[]): string[] =>
  previous ? [...previous, value] : [value];

// --- Program setup ---

export const program = new Command();

program
  .name("freelance")
  .description("Graph-based workflow enforcement for AI coding agents")
  .version(VERSION)
  .showSuggestionAfterError()
  // A command line commander rejects (unknown option, missing argument,
  // invalid choice, unknown verb) is invalid input from the caller. Left
  // to commander it exits 1, the code that means "internal failure,
  // report and stop". Rethrow it so `bin.ts` answers the error envelope
  // and exit 5 like every other malformed invocation. `--help` and
  // `--version` arrive here with exit code 0 and fall through to the exit.
  .exitOverride((err) => {
    if (err.exitCode === 0) return;
    // `commander.help`: no verb ran (a group with no verb, `help
    // <unknown>`), and commander has printed help to stderr instead.
    const message =
      err.code === "commander.help"
        ? "No verb ran; commander printed the help for the command given."
        : err.message.replace(/^error: /, "");
    throw new EngineError(message, EC.INVALID_FLAG_VALUE);
  })
  .configureHelp({
    sortSubcommands: false,
    sortOptions: false,
  })
  .addHelpText(
    "before",
    `freelance v${VERSION} \u2014 Graph-based workflow enforcement for AI coding agents\n`,
  )
  .option("--verbose", "Show detailed progress and debug information on stderr")
  .option("-q, --quiet", "Suppress stderr breadcrumbs")
  .hook("preAction", (_thisCommand, actionCommand) => {
    const root = actionCommand.optsWithGlobals();
    setCli({
      quiet: root.quiet ?? false,
      verbose: root.verbose ?? false,
    });
  });

// --- init ---

program
  .command("init")
  .description("Set up Freelance for a project or user")
  .addOption(
    new Option("--scope <scope>", "Where to install")
      .choices(["project", "user"])
      .default("project"),
  )
  .addOption(
    new Option("--client <client>", "Target agent client").choices([
      "claude-code",
      "cursor",
      "windsurf",
      "cline",
      "manual",
    ]),
  )
  .option("--workflows <path>", "Where to put workflow definitions")
  .addOption(
    new Option("--starter <template>", "Starter graph to scaffold").choices([
      "blank",
      "tagged",
      "none",
    ]),
  )
  .option("--hooks", "Enable workflow enforcement hooks (Claude Code only)")
  .option("--yes", "Skip all prompts, use defaults")
  .option("--dry-run", "Show what would be created without writing anything")
  .action(async (opts) => {
    const { init, initInteractive, INIT_DEFAULTS } = await import("./init.js");

    if (opts.dryRun || opts.yes || opts.client) {
      await init({
        scope: opts.scope,
        client: opts.client ?? "claude-code",
        workflows: opts.workflows,
        starter: opts.starter ?? INIT_DEFAULTS.starter,
        hooks: opts.hooks ?? INIT_DEFAULTS.hooks,
        dryRun: opts.dryRun ?? INIT_DEFAULTS.dryRun,
      });
    } else {
      await initInteractive({ dryRun: opts.dryRun });
    }
  });

// --- validate ---

program
  .command("validate <directory>")
  .description("Validate graph definitions")
  .option("--sources", "Also validate source bindings for drift")
  .option("--fix", "Update drifted source hashes in-place (requires --sources)")
  .option(
    "--base-path <path>",
    "Base path for resolving source references (default: parent of graph directory)",
  )
  // `validate` is async; the action must await it so an unexpected
  // mid-execution throw (findGraphFiles, validateHookImports,
  // collectGraphDrift, fs.writeFileSync under --fix) rejects parseAsync's
  // promise and routes through bin.ts's `handleRuntimeError` as a proper
  // error envelope — instead of floating as an unhandled rejection that
  // bypasses the JSON contract (#229). Expected per-file failures stay in
  // the `ValidateResult.errors` report; only exceptional throws envelope.
  .action(async (directory, opts) => {
    await validate(directory, {
      checkSources: opts.sources || opts.fix,
      fix: opts.fix,
      basePath: opts.basePath,
    });
  });

// --- visualize ---

program
  .command("visualize <file>")
  .description("Export graph as Mermaid or DOT diagram (JSON response)")
  .addOption(
    new Option("--format <format>", "Output format").choices(["mermaid", "dot"]).default("mermaid"),
  )
  .option("--output <file>", "Write diagram to file (response still JSON)")
  .action((file, opts) => {
    visualize(file, {
      format: opts.format,
      output: opts.output,
    });
  });

// --- Traversal commands ---

function addWorkflowsOpt(cmd: Command): Command {
  return cmd.option(
    "--workflows <directory>",
    "Workflow definitions directory (repeatable for layering)",
    collectRepeatable,
  );
}

addWorkflowsOpt(
  program
    .command("status")
    .description("Show loaded graphs and active traversals")
    .option(
      "--filter <pair>",
      "Show only traversals whose meta tags match key=value (repeatable; all must match)",
      collectRepeatable,
    ),
).action((opts) =>
  runTraversalVerb(opts, (store) => traversalStatus(store, { filter: opts.filter })),
);

addWorkflowsOpt(
  program
    .command("start <graphId>")
    .description("Begin traversing a workflow graph")
    .option("--context <json>", "Initial context as JSON")
    .option(
      "--meta <pair>",
      "Opaque key=value tag for later lookup, e.g. `freelance status --filter key=value` (repeatable)",
      collectRepeatable,
    ),
).action((graphId, opts) =>
  runTraversalVerb(opts, (store) =>
    traversalStart(store, graphId, opts.context, { meta: opts.meta }),
  ),
);

addWorkflowsOpt(
  program
    .command("advance [edge]")
    .description("Move to the next node by taking a labeled edge")
    .option("--context <json>", "Context updates as JSON")
    .option("--traversal <id>", "Traversal ID (auto-resolved if only one active)")
    .option(
      "--minimal",
      "Lean response: drop full context + node instructions, keep currentNode/validTransitions/contextDelta",
    ),
).action((edge, opts) => runTraversalVerb(opts, (store) => traversalAdvance(store, edge, opts)));

const contextCmd = program.command("context").description("Update traversal context");

addWorkflowsOpt(
  contextCmd
    .command("set <updates...>")
    .description("Set context key=value pairs (e.g. foo=1 bar=true)")
    .option("--traversal <id>", "Traversal ID (auto-resolved if only one active)")
    .option(
      "--minimal",
      "Lean response: drop full context echo, keep contextDelta/validTransitions/turnCount",
    ),
).action((updates, opts) =>
  runTraversalVerb(opts, (store) => traversalContextSet(store, updates, opts)),
);

const metaCmd = program.command("meta").description("Update traversal meta tags");

addWorkflowsOpt(
  metaCmd
    .command("set <updates...>")
    .description("Merge meta key=value tags (e.g. prUrl=https://… branch=feature/x)")
    .option("--traversal <id>", "Traversal ID (auto-resolved if only one active)"),
).action((updates, opts) =>
  runTraversalVerb(opts, (store) => traversalMetaSet(store, updates, opts)),
);

addWorkflowsOpt(
  program
    .command("inspect [traversalId]")
    .description("Read-only introspection of current graph state")
    .addOption(
      new Option("--detail <level>", "Detail level")
        .choices(["position", "history"])
        .default("position"),
    )
    .option("--active", "List every active traversal (ignores [traversalId])")
    .option("--waits", "With --active, include only traversals at a wait node")
    .option("--minimal", "Lean response: drop NodeInfo + full context echo (position detail only)")
    .option(
      "--fields <name>",
      `Additive projections (repeatable; choices: ${INSPECT_FIELDS.join(", ")}). Works with --detail position or history.`,
      (value: string, previous?: string[]) => {
        // commander's `.choices()` is bypassed by a custom argParser;
        // call enumArg for the throw-on-invalid side effect (the
        // coerced return is unused — the accumulator stores the raw
        // string).
        enumArg(value, INSPECT_FIELDS, "--fields");
        return previous ? [...previous, value] : [value];
      },
    )
    .option(
      "--limit <n>",
      "Max history entries (default 50, max 200). --detail history only.",
      intOption("--limit"),
    )
    .option(
      "--offset <n>",
      "Skip first N history entries. --detail history only.",
      intOption("--offset"),
    )
    .option(
      "--include-snapshots",
      "Include per-step contextSnapshot in history entries (opt-in: quadratic size). --detail history only.",
    ),
).action((traversalId, opts) =>
  runTraversalVerb(opts, (store) => {
    if (opts.active) {
      traversalInspectActive(store, { waitsOnly: opts.waits });
    } else {
      traversalInspect(store, traversalId, opts.detail, {
        minimal: opts.minimal,
        fields: opts.fields,
        limit: opts.limit,
        offset: opts.offset,
        includeSnapshots: opts.includeSnapshots,
      });
    }
  }),
);

addWorkflowsOpt(
  program
    .command("reset [traversalId]")
    .description("Clear a traversal")
    .option("--confirm", "Required safety check"),
).action((traversalId, opts) =>
  runTraversalVerb(opts, (store) => traversalReset(store, traversalId, opts)),
);

// --- Memory commands ---

const memoryCmd = program
  .command("memory")
  .description("Query and manage the persistent knowledge graph");

addWorkflowsOpt(
  memoryCmd.command("status").description("Show proposition and entity counts"),
).action((opts) => runMemoryVerb(opts, (store) => memoryStatus(store)));

addWorkflowsOpt(
  memoryCmd
    .command("browse")
    .description("Find entities by name, kind, or partial match")
    .option("--name <pattern>", "Partial name match (case-insensitive)")
    .option("--kind <kind>", "Filter by entity kind")
    .option("--limit <n>", "Maximum results", intOption("--limit"))
    .option("--offset <n>", "Skip first N results", intOption("--offset"))
    .option(
      "--include-orphans",
      "Include entities whose valid_proposition_count is 0 (hidden by default)",
    ),
).action((opts) => runMemoryVerb(opts, (store) => memoryBrowse(store, opts)));

addWorkflowsOpt(
  memoryCmd
    .command("inspect <entity>")
    .description("Full entity details — propositions, neighbors, sources")
    .option("--limit <n>", "Maximum propositions (default 50, max 200)", intOption("--limit"))
    .option("--offset <n>", "Skip first N propositions", intOption("--offset"))
    .option(
      "--shape <shape>",
      'Proposition shape: "full" (default) or "minimal"',
      enumOption("--shape", SHAPES),
    ),
).action((entity, opts) => runMemoryVerb(opts, (store) => memoryInspect(store, entity, opts)));

addWorkflowsOpt(
  memoryCmd
    .command("search <query>")
    .description("Full-text search across proposition content")
    .option("--limit <n>", "Maximum results (default 50, max 200)", intOption("--limit"))
    .option(
      "--shape <shape>",
      'Proposition shape: "full" (default) or "minimal"',
      enumOption("--shape", SHAPES),
    )
    .option(
      "--include-orphans",
      "Include propositions whose source bytes no longer match disk/any live ref (hidden by default)",
    ),
).action((query, opts) => runMemoryVerb(opts, (store) => memorySearch(store, query, opts)));

addWorkflowsOpt(
  memoryCmd
    .command("related <entity>")
    .description("Show entities related via shared propositions")
    .option("--limit <n>", "Maximum neighbors (default 50, max 200)", intOption("--limit"))
    .option("--offset <n>", "Skip first N neighbors", intOption("--offset")),
).action((entity, opts) => runMemoryVerb(opts, (store) => memoryRelated(store, entity, opts)));

addWorkflowsOpt(
  memoryCmd
    .command("by-source <file>")
    .description("All propositions derived from a source file")
    .option("--limit <n>", "Maximum propositions (default 50, max 200)", intOption("--limit"))
    .option("--offset <n>", "Skip first N propositions", intOption("--offset"))
    .option(
      "--shape <shape>",
      'Proposition shape: "full" (default) or "minimal"',
      enumOption("--shape", SHAPES),
    )
    .option(
      "--include-orphans",
      "Include propositions whose source bytes no longer match disk/any live ref (hidden by default)",
    ),
).action((file, opts) => runMemoryVerb(opts, (store) => memoryBySource(store, file, opts)));

addWorkflowsOpt(
  memoryCmd
    .command("emit <file>")
    .description(
      "Write propositions from JSON file (use - for stdin); requires an active traversal",
    ),
).action((file, opts) => {
  // Stays inline (not runMemoryVerb): the traversal gate needs
  // `setup.graphsDirs` to find the traversal records.
  const { store, setup } = createMemoryStore({ workflows: opts.workflows });
  return runCliHandler(store, () => {
    requireActiveTraversal(setup.graphsDirs);
    memoryEmit(store, file);
  });
});

addWorkflowsOpt(
  memoryCmd
    .command("prune")
    .description("Delete source rows whose content isn't live at any --keep ref or disk")
    .option(
      "--keep <ref>",
      "Preserve ref (repeatable; required). Concatenates with memory.prune.keep in config.",
      collectRepeatable,
    )
    .option("--dry-run", "Show what would be pruned without deleting")
    .option("--confirm", "Execute the prune (required unless --dry-run)"),
).action((opts) => {
  // Stays inline (not runMemoryVerb): needs `setup.config` to merge the
  // CLI --keep on top of memory.prune.keep before invoking the handler.
  const { store, setup } = createMemoryStore({ workflows: opts.workflows });
  const mergedKeep = [...(setup.config.memory.prune?.keep ?? []), ...(opts.keep ?? [])];
  runCliHandler(store, () =>
    memoryPrune(store, { keep: mergedKeep, dryRun: opts.dryRun, confirm: opts.confirm }),
  );
});

addWorkflowsOpt(
  memoryCmd
    .command("reset")
    .description("Delete memory.db + sidecars (re-created on next run)")
    .option("--confirm", "Required safety check"),
).action((opts) => {
  // Deliberate exception to `runMemoryVerb` (#266): this is the
  // schema-incompat recovery path. It must NOT open the db —
  // `createMemoryStore`/`composeRuntime` would block or throw against an
  // incompatible memory.db, which is exactly the file the operator is
  // trying to reset. So it open-codes `loadMemorySetup` +
  // `resolveMemoryConfig`, resolves the path from config, and unlinks
  // the files directly. There is no live store to dispose, but the call
  // still routes through `runCliHandler(NO_DISPOSABLE, …)` so the
  // `--confirm` refusal (`CliExit`) and any unlink `EngineError` share
  // the standard exit plumbing.
  const setup = loadMemorySetup({ workflows: opts.workflows });
  const memConfig = resolveMemoryConfig(setup.graphsDirs, {}, setup.config);
  if (!memConfig) {
    outputJson({ status: "noop", reason: "memory disabled in config" });
    return;
  }
  runCliHandler(NO_DISPOSABLE, () => memoryReset(memConfig.db, { confirm: opts.confirm }));
});

// --- Stateless commands ---

program
  .command("catalog")
  .description("Emit the error-code catalog with per-code exit + recovery instruction")
  .action(() => {
    catalog();
  });

program
  .command("guide [topic]")
  .description("Get help with authoring workflow graphs")
  .action((topic) => {
    guideShow(topic);
  });

program
  .command("distill")
  .description("Get a prompt for distilling a task into a workflow graph")
  .addOption(
    new Option("--mode <mode>", "Distill mode").choices(["distill", "refine"]).default("distill"),
  )
  .action((opts) => {
    distillRun(opts);
  });

const sourcesCmd = program.command("sources").description("Manage source bindings and provenance");

addWorkflowsOpt(
  sourcesCmd
    .command("hash <paths...>")
    .description("Hash source files for provenance stamping (path or path:section)")
    .option("--source-root <path>", "Base path for resolving source references"),
).action((paths, opts) => {
  const setup = loadGraphSetup({ workflows: opts.workflows, sourceRoot: opts.sourceRoot });
  // Stateless: no store to dispose. The handler throws on failure;
  // `runCliHandler` routes that through the shared exit plumbing (#230).
  runCliHandler(NO_DISPOSABLE, () => sourcesHash(setup.sourceOpts, paths));
});

addWorkflowsOpt(
  sourcesCmd
    .command("check <sources...>")
    .description("Validate source hashes (path:hash or path:section:hash)")
    .option("--source-root <path>", "Base path for resolving source references"),
).action((sources, opts) => {
  const setup = loadGraphSetup({ workflows: opts.workflows, sourceRoot: opts.sourceRoot });
  runCliHandler(NO_DISPOSABLE, () => sourcesCheck(setup.sourceOpts, sources));
});

addWorkflowsOpt(
  sourcesCmd
    .command("validate")
    .description("Validate all source bindings across loaded graphs")
    .option("--graph <id>", "Check a single graph by ID")
    .option("--source-root <path>", "Base path for resolving source references"),
).action((opts) => {
  const setup = loadGraphSetup({ workflows: opts.workflows, sourceRoot: opts.sourceRoot });
  runCliHandler(NO_DISPOSABLE, () =>
    sourcesValidate(setup.graphsDirs, setup.sourceOpts, opts.graph),
  );
});

// --- config ---

const configCmd = program.command("config").description("View and manage Freelance configuration");

addWorkflowsOpt(
  configCmd.command("show").description("Display resolved configuration with sources"),
).action((opts) => {
  configShow({ workflows: opts.workflows });
});

addWorkflowsOpt(
  configCmd
    .command("set-local <key> <value>")
    .description("Set a value in config.local.yml (for plugin hooks)"),
).action((key, value, opts) => {
  configSetLocal(key, value, { workflows: opts.workflows });
});

// --- completion ---

program
  .command("completion <shell>")
  .description("Output shell completion script (bash, zsh, fish)")
  .action((shell) => {
    const supported = ["bash", "zsh", "fish"];
    if (!supported.includes(shell)) {
      fatal(`Unknown shell: ${shell}. Supported: ${supported.join(", ")}`, EC.UNKNOWN_SHELL);
    }
    const completionFile = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "templates",
      "completions",
      `freelance.${shell}`,
    );
    if (!fs.existsSync(completionFile)) {
      fatal(`Completion file not found: ${completionFile}`, EC.COMPLETION_NOT_FOUND);
    }
    process.stdout.write(fs.readFileSync(completionFile, "utf-8"));
  });
