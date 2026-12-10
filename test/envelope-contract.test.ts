/**
 * Wire-level contract for the CLI error envelope.
 *
 * Every CLI-surface failure reaches stdout as
 *   { isError: true, error: { code, message, kind, ...context } }
 * where `code` is an `EngineErrorCode` from `src/error-codes.ts`,
 * `kind` is derived via `errorKind`, and the exit code matches
 * `mapEngineErrorToExit(code)`. This test spawns the compiled CLI
 * against args guaranteed to fail, Zod-parses the envelope on
 * stdout, and asserts the contract holds for a diverse slice of
 * codes. One case per reproducible code — novel envelope-shape
 * regressions (missing `kind`, `error.code` drifting to a string,
 * exit code divorced from the catalog) surface here before they
 * reach the downstream skill.
 *
 * Scope clarifications baked into PR B:
 * - `validate` has its own success envelope ({valid, graphs,
 *   errors}) and does not surface GRAPH_STRUCTURE_INVALID through
 *   the isError envelope — that code is asserted by loader unit
 *   tests, not here.
 * - `error.hook` (populated by PR D when a hook throws) and
 *   `AMBIGUOUS_TRAVERSAL.candidates` / `CONFIRM_REQUIRED.commandName`
 *   (PR C) are left as `test.todo` so the contract checks land with
 *   PR B without blocking on peer work.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { EXIT, mapEngineErrorToExit } from "../src/cli/output.js";
import {
  ALL_ENGINE_ERROR_CODES,
  ENGINE_ERROR_CODES,
  type EngineErrorCode,
  RECOVERY,
} from "../src/error-codes.js";

const BIN = path.resolve(import.meta.dirname, "..", "dist", "bin.js");
const FIXTURES = path.resolve(import.meta.dirname, "fixtures");

const BLOCKED_CODES: ReadonlySet<EngineErrorCode> = new Set(ENGINE_ERROR_CODES.BLOCKED);

const envelopeSchema = z
  .object({
    isError: z.literal(true),
    error: z
      .object({
        code: z.enum(ALL_ENGINE_ERROR_CODES),
        message: z.string().min(1),
        kind: z.enum(["blocked", "structural"]),
        recoveryVerb: z.string().nullable(),
        recoveryKind: z.enum(["retry", "fix-context", "report", "clear"]),
        hook: z
          .object({
            name: z.string(),
            nodeId: z.string(),
            index: z.number(),
          })
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], cwd: string, stdin?: string): CliResult {
  const res = spawnSync("node", [BIN, ...args], {
    cwd,
    encoding: "utf-8",
    input: stdin,
    // The CLI resolves `.freelance/` from cwd; spawn each case in a
    // fresh tmp directory so unrelated on-disk state (active
    // traversals, memory.db) can't leak into assertions. HOME points
    // at the same tmp dir so `~/.freelance` doesn't back-door state
    // in either.
    env: { ...process.env, HOME: cwd },
  });
  return {
    exitCode: res.status ?? 0,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

function assertEnvelope(
  result: CliResult,
  expectedCode: EngineErrorCode,
): z.infer<typeof envelopeSchema> {
  expect(result.stdout, `stdout was empty; stderr: ${result.stderr}`).toBeTruthy();
  const parsed = envelopeSchema.safeParse(JSON.parse(result.stdout));
  expect(parsed.success, `envelope failed zod parse: ${JSON.stringify(parsed)}`).toBe(true);
  if (!parsed.success) throw new Error("unreachable");
  expect(parsed.data.error.code).toBe(expectedCode);
  expect(result.exitCode).toBe(mapEngineErrorToExit(expectedCode));
  const expectedKind = BLOCKED_CODES.has(expectedCode) ? "blocked" : "structural";
  expect(parsed.data.error.kind).toBe(expectedKind);
  return parsed.data;
}

describe("CLI error envelope — wire-level contract", () => {
  let tmpDir: string;

  // Build a project-shaped scaffold: `.freelance/` with a minimal
  // graph, so the cases below have a graph to start and memory verbs
  // resolve a source root (they answer MEMORY_UNRESOLVED_SOURCE_ROOT
  // without one, before reaching the code we're trying to probe).
  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "envelope-contract-")));
    const freelanceDir = path.join(tmpDir, ".freelance");
    fs.mkdirSync(freelanceDir, { recursive: true });
    fs.copyFileSync(
      path.join(FIXTURES, "valid-simple.workflow.yaml"),
      path.join(freelanceDir, "valid-simple.workflow.yaml"),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("TOPIC_NOT_FOUND — freelance guide <bogus>", () => {
    const result = runCli(["guide", "bogus-topic"], tmpDir);
    assertEnvelope(result, "TOPIC_NOT_FOUND");
  });

  it("FILE_NOT_FOUND — freelance visualize <missing-file>", () => {
    const result = runCli(["visualize", path.join(tmpDir, "nope.yaml")], tmpDir);
    assertEnvelope(result, "FILE_NOT_FOUND");
  });

  it("NO_TRAVERSAL — freelance inspect with no active traversal", () => {
    const result = runCli(["inspect"], tmpDir);
    assertEnvelope(result, "NO_TRAVERSAL");
  });

  it("TRAVERSAL_NOT_FOUND — advance --traversal <unknown id>", () => {
    // Distinct from NO_TRAVERSAL (none exist) and AMBIGUOUS_TRAVERSAL
    // (multiple exist). recoveryKind: "clear" — skill drops the dead
    // handle. Also covers the putIfVersion deleted-mid-flight path
    // (#192) at the wire level: both produce the same code.
    runCli(["start", "valid-simple"], tmpDir);
    const result = runCli(["advance", "--traversal", "tr_deadbeef", "work-done"], tmpDir);
    const envelope = assertEnvelope(result, "TRAVERSAL_NOT_FOUND");
    expect(envelope.error.recoveryKind).toBe("clear");
  });

  it("GRAPH_NOT_FOUND — freelance start <unknown-graph>", () => {
    const result = runCli(["start", "no-such-graph"], tmpDir);
    assertEnvelope(result, "GRAPH_NOT_FOUND");
  });

  it("TRAVERSAL_ORPHANED — advance after the graph yaml disappears", () => {
    // Start a traversal, then delete the graph yaml so loadEngine's
    // orphan check fires on the next advance. The catalog recoveryVerb
    // is `reset {traversalId} --confirm`; the throw site supplies
    // `traversalId` via envelopeSlots.
    runCli(["start", "valid-simple"], tmpDir);
    fs.rmSync(path.join(tmpDir, ".freelance", "valid-simple.workflow.yaml"));
    const result = runCli(["advance", "work-done"], tmpDir);
    const envelope = assertEnvelope(result, "TRAVERSAL_ORPHANED");
    const root = envelope as Record<string, unknown>;
    expect(typeof root.traversalId).toBe("string");
    expect((root.traversalId as string).startsWith("tr_")).toBe(true);
    expect(envelope.error.recoveryVerb).toBe("reset {traversalId} --confirm");
    expect(envelope.error.recoveryKind).toBe("clear");
  });

  it("INVALID_CONTEXT_JSON — freelance start --context <not-json>", () => {
    const result = runCli(["start", "--context", "not-json", "valid-simple"], tmpDir);
    assertEnvelope(result, "INVALID_CONTEXT_JSON");
  });

  it.each([
    ["an array", "[1,2]"],
    ["a string", '"text"'],
    ["a number", "5"],
    ["null", "null"],
  ])("INVALID_CONTEXT_JSON — start --context given %s", (_label, payload) => {
    // Context is a key/value map: anything else is refused, and no
    // traversal starts.
    const result = runCli(["start", "--context", payload, "valid-simple"], tmpDir);
    assertEnvelope(result, "INVALID_CONTEXT_JSON");
    const status = JSON.parse(runCli(["status"], tmpDir).stdout);
    expect(status.activeTraversals).toEqual([]);
  });

  it("INVALID_CONTEXT_JSON — advance --context given an array", () => {
    runCli(["start", "valid-simple"], tmpDir);
    const result = runCli(["advance", "--context", "[1,2]", "work-done"], tmpDir);
    assertEnvelope(result, "INVALID_CONTEXT_JSON");
  });

  it.each([
    ["a missing file", "nope.md"],
    ["a section of a missing file", "nope.md:Intro"],
    ["a directory", "."],
  ])("FILE_NOT_FOUND — freelance sources hash given %s", (_label, source) => {
    const result = runCli(["sources", "hash", source], tmpDir);
    assertEnvelope(result, "FILE_NOT_FOUND");
  });

  // A command line commander rejects before any handler runs is the
  // caller's invalid input: the envelope on stdout and exit 5, never
  // exit 1 ("internal failure") with stderr prose alone.
  it.each([
    ["unknown option", ["status", "--bogus"]],
    ["option missing its value", ["advance", "--traversal"]],
    ["value outside an option's choices", ["distill", "--mode", "bogus"]],
    ["unknown verb", ["nosuchverb"]],
    ["unknown verb in a group", ["memory", "nosuchverb"]],
    ["missing required argument", ["completion"]],
    ["excess argument on a nested verb", ["memory", "status", "extra"]],
    ["command group with no verb", ["memory"]],
    ["help for an unknown verb", ["help", "nosuchverb"]],
  ])("INVALID_FLAG_VALUE — usage error: %s", (_label, args) => {
    const result = runCli(args, tmpDir);
    assertEnvelope(result, "INVALID_FLAG_VALUE");
    expect(result.exitCode).toBe(EXIT.INVALID_INPUT);
  });

  it.each([
    ["--version"],
    ["--help"],
    ["memory", "--help"],
    ["help", "memory"],
  ])("exit 0 with no envelope — freelance %s", (...args) => {
    const result = runCli(args, tmpDir);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain("isError");
    expect(result.stdout.length).toBeGreaterThan(0);
  });

  it("NO_TRAVERSAL — freelance memory emit outside any traversal", () => {
    const sourceFile = path.join(tmpDir, "notes.md");
    fs.writeFileSync(sourceFile, "Gates refuse to advance until their conditions hold.\n");
    const batch = JSON.stringify([
      { content: "Gates refuse to advance.", entities: ["gates"], sources: ["notes.md"] },
    ]);

    const refused = runCli(["memory", "emit", "-"], tmpDir, batch);
    assertEnvelope(refused, "NO_TRAVERSAL");
    const before = JSON.parse(runCli(["memory", "status"], tmpDir).stdout);
    expect(before.total_propositions).toBe(0);

    // The same payload lands once any traversal is active: the refusal
    // above was the gate, not the batch.
    expect(runCli(["start", "valid-simple"], tmpDir).exitCode).toBe(0);
    const accepted = runCli(["memory", "emit", "-"], tmpDir, batch);
    expect(accepted.exitCode, accepted.stdout).toBe(0);
    const after = JSON.parse(runCli(["memory", "status"], tmpDir).stdout);
    expect(after.total_propositions).toBe(1);
  });

  it("INVALID_EMIT_JSON — freelance memory emit - with bad stdin", () => {
    runCli(["start", "valid-simple"], tmpDir);
    const result = runCli(["memory", "emit", "-"], tmpDir, "not-json\n");
    assertEnvelope(result, "INVALID_EMIT_JSON");
  });

  it("INVALID_FLAG_VALUE — parseIntArg rejects non-numeric --limit", () => {
    const result = runCli(["memory", "browse", "--limit", "abc"], tmpDir);
    assertEnvelope(result, "INVALID_FLAG_VALUE");
  });

  it("INVALID_FLAG_VALUE — assertSafeId rejects --traversal with path traversal", () => {
    // `resolveTraversalId` short-circuits on caller-supplied ids;
    // the storage backend's `assertSafeId` is the boundary that
    // catches `../foo`. Without an EngineError throw the failure
    // collapses to INTERNAL.
    const result = runCli(["advance", "--traversal", "../foo", "anything"], tmpDir);
    assertEnvelope(result, "INVALID_FLAG_VALUE");
  });

  it("AMBIGUOUS_TRAVERSAL carries candidates and a traversalId slot", () => {
    // Two starts → two active traversals → resolveTraversalId throws ambiguous.
    runCli(["start", "valid-simple"], tmpDir);
    runCli(["start", "valid-simple"], tmpDir);
    const result = runCli(["advance", "work-done"], tmpDir);
    const envelope = assertEnvelope(result, "AMBIGUOUS_TRAVERSAL");
    // `candidates` is the structured projection the skill picks from;
    // `traversalId` is the most-recent record's id, supplied so
    // RECOVERY[AMBIGUOUS_TRAVERSAL].verb's `{traversalId}` slot
    // resolves to a runnable command rather than an unsubstituted
    // template.
    const root = envelope as Record<string, unknown>;
    expect(Array.isArray(root.candidates)).toBe(true);
    const candidates = root.candidates as Array<Record<string, unknown>>;
    expect(candidates).toHaveLength(2);
    for (const c of candidates) {
      expect(typeof c.traversalId).toBe("string");
      expect(c.graphId).toBe("valid-simple");
      expect(typeof c.currentNode).toBe("string");
    }
    expect(typeof root.traversalId).toBe("string");
    expect(candidates.some((c) => c.traversalId === root.traversalId)).toBe(true);
    // `recoveryVerb` stays the literal catalog template — the skill
    // interpolates `{traversalId}` against the root-level slot.
    expect(envelope.error.recoveryVerb).toBe("advance --traversal {traversalId}");
  });

  it("CONFIRM_REQUIRED — freelance reset without --confirm carries commandName", () => {
    // Also scaffold a traversal-of-one so `reset` reaches the
    // confirm guard rather than NO_TRAVERSAL / AMBIGUOUS_TRAVERSAL.
    // No traversal active → `store.resolveTraversalId` is never
    // called before the confirm check; the envelope is emitted
    // regardless of traversal state.
    const result = runCli(["reset"], tmpDir);
    const envelope = assertEnvelope(result, "CONFIRM_REQUIRED");
    // `commandName` lives at the envelope root (spread from
    // `context.envelopeSlots`), next to `isError` — not under
    // `error.*`. The recoveryVerb template `{commandName} --confirm`
    // interpolates against this root-level field.
    expect((envelope as Record<string, unknown>).commandName).toBe("reset");
  });

  it("CONFIRM_REQUIRED — freelance memory reset without --confirm carries commandName", () => {
    const result = runCli(["memory", "reset"], tmpDir);
    const envelope = assertEnvelope(result, "CONFIRM_REQUIRED");
    expect((envelope as Record<string, unknown>).commandName).toBe("memory reset");
  });

  // HOOK_* throws only carry `error.hook` once PR D populates
  // `EngineError.context.hook` on the throw sites in the engine
  // hook runner. PR B defines the envelope shape and the
  // `HookErrorContext` type; PR D lights up the assertion.
  it.todo("error.hook present iff code ∈ INTERNAL_HOOK \\ {HOOK_RESOLUTION_MISMATCH} (PR D)");

  // SOURCE_FILE_UNREADABLE surfaces through MemoryStore.emit rather
  // than a CLI verb — covered by a unit test in PR D.
  it.todo("SOURCE_FILE_UNREADABLE covered by direct store.emit() unit test (PR D)");
});

describe("envelope-contract test harness", () => {
  it("every RECOVERY.verb slot is well-formed {camelCase}", () => {
    // Guard: the slot convention is `{camelCase}` matching envelope
    // root field names verbatim. A slot like `{Traversal_Id}` or
    // `{TRAVERSAL}` would silently fail to interpolate at the skill
    // side because the envelope carries no such field. Regex here
    // matches the authored convention; a malformed template fails
    // loudly at test time, not at render time.
    const slotRegex = /^\{[a-z][a-zA-Z0-9]*\}$/;
    const allSlots = /\{[^}]*\}/g;
    for (const code of ALL_ENGINE_ERROR_CODES) {
      const verb = RECOVERY[code].verb;
      if (verb === null) continue;
      const slots = verb.match(allSlots) ?? [];
      for (const slot of slots) {
        expect(slot, `RECOVERY[${code}].verb has malformed slot`).toMatch(slotRegex);
      }
    }
  });

  it("mapEngineErrorToExit resolves every catalog code to a known EXIT value", () => {
    // Guard: if CATEGORY_EXIT gains an entry whose value isn't in
    // EXIT, `mapEngineErrorToExit` would return a code no consumer
    // knows how to branch on.
    const exits = new Set(Object.values(EXIT));
    for (const code of ALL_ENGINE_ERROR_CODES) {
      expect(exits.has(mapEngineErrorToExit(code))).toBe(true);
    }
  });
});
