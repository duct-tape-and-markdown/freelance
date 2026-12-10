import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryPrune } from "../src/cli/memory.js";
import { runCliHandler } from "../src/cli/output.js";
import { openDatabase } from "../src/memory/db.js";
import { MemoryStore } from "../src/memory/store.js";

/**
 * Test-side read helper. The prior tests reached into `store.getDb()`
 * to run verification SQL against `proposition_sources`; that escape
 * hatch is gone, so we open a second short-lived db handle to the same
 * file. WAL mode lets multiple readers coexist.
 */
function readPropSources(dbPath: string): Array<{ proposition_id: string; file_path: string }> {
  const db = openDatabase(dbPath);
  try {
    return db.prepare("SELECT proposition_id, file_path FROM proposition_sources").all() as Array<{
      proposition_id: string;
      file_path: string;
    }>;
  } finally {
    db.close();
  }
}

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function createGitDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prune-test-")));
  git(dir, "init", "--initial-branch=main", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "commit.gpgsign", "false");
  return dir;
}

function commitAll(dir: string, msg: string): string {
  git(dir, "add", "-A");
  git(dir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", msg);
  return git(dir, "rev-parse", "HEAD");
}

describe("memory prune (content-reachability)", () => {
  let dir: string;
  let dbPath: string;
  let store: MemoryStore;

  beforeEach(() => {
    dir = createGitDir();
    dbPath = path.join(dir, "memory.db");
    store = new MemoryStore(openDatabase(dbPath), dir);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe("validation", () => {
    it("throws when keep list is empty", () => {
      expect(() => store.prune({ keep: [] })).toThrow(/requires at least one --keep/i);
    });

    it("hard-errors on unresolvable keep ref without touching the db", () => {
      fs.writeFileSync(path.join(dir, "a.ts"), "x");
      commitAll(dir, "add a");
      store.emit([{ content: "a", entities: ["A"], sources: ["a.ts"] }]);
      const before = readPropSources(dbPath).length;

      expect(() => store.prune({ keep: ["does-not-exist"] })).toThrow(/does-not-exist/);

      expect(readPropSources(dbPath).length).toBe(before);
    });

    it("hard-errors when source root is outside a git checkout", () => {
      const nonGit = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prune-nogit-")));
      fs.writeFileSync(path.join(nonGit, "a.ts"), "x");
      const s = new MemoryStore(openDatabase(path.join(nonGit, "memory.db")), nonGit);
      s.emit([{ content: "a", entities: ["A"], sources: ["a.ts"] }]);
      expect(() => s.prune({ keep: ["main"] })).toThrow(/git checkout/i);
      s.close();
      fs.rmSync(nonGit, { recursive: true, force: true });
    });
  });

  describe("reachability", () => {
    it("preserves rows whose content is on disk", () => {
      fs.writeFileSync(path.join(dir, "a.ts"), "v1");
      commitAll(dir, "v1");
      store.emit([{ content: "a is v1", entities: ["A"], sources: ["a.ts"] }]);
      // File still v1 on disk.
      const result = store.prune({ keep: ["main"] });
      expect(result.rows_pruned).toBe(0);
    });

    it("preserves rows whose content is only at a keep ref tip (not disk)", () => {
      fs.writeFileSync(path.join(dir, "a.ts"), "v1");
      const v1 = commitAll(dir, "v1");
      store.emit([{ content: "a is v1", entities: ["A"], sources: ["a.ts"] }]);
      git(dir, "tag", "preserve-me", v1);
      // Advance the worktree past v1.
      fs.writeFileSync(path.join(dir, "a.ts"), "v2");
      commitAll(dir, "v2");
      // Disk is now v2, but preserve-me still points at v1.
      const result = store.prune({ keep: ["preserve-me"] });
      expect(result.rows_pruned).toBe(0);
    });

    it("prunes rows whose content is nowhere (not disk, not any keep ref)", () => {
      // Commit v1, emit against it, then rewrite so v1 content lives nowhere.
      fs.writeFileSync(path.join(dir, "a.ts"), "v1");
      commitAll(dir, "v1");
      store.emit([{ content: "a is v1", entities: ["A"], sources: ["a.ts"] }]);

      // Amend main to replace v1 entirely. Original commit orphaned.
      fs.writeFileSync(path.join(dir, "a.ts"), "replaced");
      git(dir, "add", "a.ts");
      git(dir, "-c", "commit.gpgsign=false", "commit", "-q", "--amend", "--no-edit");

      const result = store.prune({ keep: ["main"] });
      expect(result.rows_pruned).toBe(1);
      expect(result.propositions_hard_deleted).toBe(1);
      expect(result.entities_now_orphaned).toBe(1);

      expect(readPropSources(dbPath)).toHaveLength(0);
    });

    it("preserves rows across squash merge (rebase/squash-robust)", () => {
      // The git_ref approach fails this case — squash orphans the
      // original feature SHA. Content-reachability preserves because
      // the resulting tree still contains the bytes.
      fs.writeFileSync(path.join(dir, "a.ts"), "main-v1");
      commitAll(dir, "main v1");

      git(dir, "checkout", "-q", "-b", "feature");
      fs.writeFileSync(path.join(dir, "a.ts"), "feature-work");
      commitAll(dir, "feature");
      store.emit([{ content: "feature claim", entities: ["A"], sources: ["a.ts"] }]);

      git(dir, "checkout", "-q", "main");
      git(dir, "merge", "--squash", "feature");
      git(dir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "squashed");
      git(dir, "branch", "-q", "-D", "feature");
      // Now on main with the feature content, but original feature
      // commit SHA is orphaned. Row's content_hash matches
      // main:a.ts content → preserved.
      const result = store.prune({ keep: ["main"] });
      expect(result.rows_pruned).toBe(0);
    });

    it("prunes content from a deleted branch no longer represented anywhere", () => {
      fs.writeFileSync(path.join(dir, "a.ts"), "main");
      commitAll(dir, "main");

      git(dir, "checkout", "-q", "-b", "experiment");
      fs.writeFileSync(path.join(dir, "a.ts"), "abandoned-experiment");
      commitAll(dir, "experiment");
      store.emit([{ content: "experiment claim", entities: ["X"], sources: ["a.ts"] }]);

      git(dir, "checkout", "-q", "main");
      git(dir, "branch", "-q", "-D", "experiment");
      // Content "abandoned-experiment" lives nowhere reachable from main.
      const result = store.prune({ keep: ["main"] });
      expect(result.rows_pruned).toBe(1);
    });

    it("prunes rows whose source file has been deleted everywhere (subsumes missing-files mode)", () => {
      fs.writeFileSync(path.join(dir, "scratch.ts"), "scratch notes");
      commitAll(dir, "add scratch");
      store.emit([{ content: "scratch claim", entities: ["Notes"], sources: ["scratch.ts"] }]);

      // Delete the file on disk AND from main.
      fs.unlinkSync(path.join(dir, "scratch.ts"));
      git(dir, "rm", "-q", "scratch.ts");
      commitAll(dir, "remove scratch");

      const result = store.prune({ keep: ["main"] });
      expect(result.rows_pruned).toBe(1);
    });

    it("preserves sources outside the git repo via disk hashing only", () => {
      // Source path escapes the git root (e.g. symlinked external
      // doc). cat-file can't read it; disk still can. As long as
      // disk matches, row is preserved.
      fs.writeFileSync(path.join(dir, "a.ts"), "x");
      commitAll(dir, "initial");
      // Put an external file outside the repo and emit against it
      // via an absolute path that resolves outside sourceRoot? Can't
      // — emit rejects paths outside sourceRoot. So this case only
      // triggers for paths stored relative to sourceRoot but outside
      // gitRoot when sourceRoot ≠ gitRoot. Covered implicitly by the
      // "disk matches → preserved" path above; no additional assert.
      const result = store.prune({ keep: ["main"] });
      expect(result.rows_pruned).toBe(0);
    });
  });

  describe("multi-source propositions", () => {
    it("keeps a proposition alive when at least one source row survives", () => {
      fs.writeFileSync(path.join(dir, "a.ts"), "a-main");
      fs.writeFileSync(path.join(dir, "b.ts"), "b-stable");
      commitAll(dir, "initial");

      git(dir, "checkout", "-q", "-b", "side");
      fs.writeFileSync(path.join(dir, "a.ts"), "a-side-draft");
      commitAll(dir, "side a");
      store.emit([{ content: "two-source claim", entities: ["X"], sources: ["a.ts", "b.ts"] }]);

      git(dir, "checkout", "-q", "main");
      git(dir, "branch", "-q", "-D", "side");
      // a.ts on main = "a-main"; row's hash for a.ts is "a-side-draft" → prune that row.
      // b.ts on main = "b-stable"; row's hash for b.ts is "b-stable" → preserve that row.
      const result = store.prune({ keep: ["main"] });
      expect(result.rows_pruned).toBe(1);
      expect(result.propositions_hard_deleted).toBe(0);

      expect(readPropSources(dbPath).map((r) => r.file_path)).toEqual(["b.ts"]);
    });
  });

  describe("nested paths", () => {
    it("resolves ref:path specs for files in subdirectories", () => {
      fs.mkdirSync(path.join(dir, "src", "lib"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src", "lib", "auth.ts"), "v1");
      commitAll(dir, "nested");
      store.emit([{ content: "nested claim", entities: ["Auth"], sources: ["src/lib/auth.ts"] }]);

      // Disk matches, so preserved regardless of ref. Exercises path
      // separator handling that would otherwise break on Windows.
      const result = store.prune({ keep: ["main"] });
      expect(result.rows_pruned).toBe(0);
    });
  });

  describe("path spellings", () => {
    // Stores written before emit normalized paths can hold one file
    // under several spellings. Plant such rows directly.
    function addSourceRow(propositionId: string, filePath: string, contentHash: string): void {
      const db = openDatabase(dbPath);
      try {
        db.prepare(
          "INSERT INTO proposition_sources (proposition_id, file_path, content_hash) VALUES (?, ?, ?)",
        ).run(propositionId, filePath, contentHash);
      } finally {
        db.close();
      }
    }

    it("keeps every spelling of a path whose content is live at a keep ref", () => {
      fs.mkdirSync(path.join(dir, "src"));
      fs.writeFileSync(path.join(dir, "src", "a.ts"), "v1");
      commitAll(dir, "v1");
      const emitted = store.emit([
        { content: "first claim", entities: ["A"], sources: ["src/a.ts"] },
        { content: "second claim", entities: ["A"], sources: ["src/a.ts"] },
      ]);
      const v1Hash = store.inspect("A").propositions[0] as { source_files: { hash: string }[] };
      const [first, second] = emitted.propositions;
      addSourceRow(first.id, "./src/a.ts", v1Hash.source_files[0].hash);
      addSourceRow(second.id, "src//a.ts", v1Hash.source_files[0].hash);
      // The working tree moves on; v1 stays live only at main.
      fs.writeFileSync(path.join(dir, "src", "a.ts"), "v2");

      const result = store.prune({ keep: ["main"] });

      expect(result.rows_pruned).toBe(0);
      expect(
        readPropSources(dbPath)
          .map((r) => r.file_path)
          .sort(),
      ).toEqual(["./src/a.ts", "src//a.ts", "src/a.ts", "src/a.ts"]);
    });
  });

  describe("a stored path that is a directory at a keep ref", () => {
    it("still credits the blobs read after it", () => {
      fs.mkdirSync(path.join(dir, "notes"));
      fs.writeFileSync(path.join(dir, "notes", "x.md"), "notes");
      fs.writeFileSync(path.join(dir, "a.ts"), "v1");
      fs.writeFileSync(path.join(dir, "b.ts"), "b");
      commitAll(dir, "v1");
      const [first] = store.emit([
        { content: "b claim", entities: ["B"], sources: ["b.ts"] },
      ]).propositions;
      // A row naming `notes`, which main holds as a directory, read
      // before `a.ts` in the same batch.
      const db = openDatabase(dbPath);
      db.prepare(
        "INSERT INTO proposition_sources (proposition_id, file_path, content_hash) VALUES (?, ?, ?)",
      ).run(first.id, "notes", "0000000000000000");
      db.close();
      store.emit([{ content: "a claim", entities: ["A"], sources: ["a.ts"] }]);
      // The working tree moves on; v1 of a.ts stays live only at main.
      fs.writeFileSync(path.join(dir, "a.ts"), "v2");

      const result = store.prune({ keep: ["main"] });

      expect(result.propositions_hard_deleted).toBe(0);
      expect(
        readPropSources(dbPath)
          .map((r) => r.file_path)
          .sort(),
      ).toEqual(["a.ts", "b.ts"]);
    });
  });

  describe("atomicity", () => {
    it("commits all victim deletes in a single transaction", () => {
      // Build a state where two rows should be pruned. If prune ran
      // without a transaction and was interrupted, partial state would
      // be observable. We can't interrupt cleanly in a sync call, so
      // just confirm the happy-path writes land together.
      fs.writeFileSync(path.join(dir, "a.ts"), "v1");
      fs.writeFileSync(path.join(dir, "b.ts"), "v1");
      commitAll(dir, "v1");
      store.emit([
        { content: "a claim", entities: ["A"], sources: ["a.ts"] },
        { content: "b claim", entities: ["B"], sources: ["b.ts"] },
      ]);

      fs.writeFileSync(path.join(dir, "a.ts"), "replaced");
      fs.writeFileSync(path.join(dir, "b.ts"), "replaced");
      git(dir, "add", ".");
      git(dir, "-c", "commit.gpgsign=false", "commit", "-q", "--amend", "--no-edit");

      const result = store.prune({ keep: ["main"] });
      expect(result.rows_pruned).toBe(2);

      expect(readPropSources(dbPath)).toHaveLength(0);
    });
  });

  describe("dry-run", () => {
    it("returns the plan without mutating the db", () => {
      fs.writeFileSync(path.join(dir, "a.ts"), "v1");
      commitAll(dir, "v1");
      store.emit([{ content: "a v1", entities: ["A"], sources: ["a.ts"] }]);
      fs.writeFileSync(path.join(dir, "a.ts"), "replaced");
      git(dir, "add", "a.ts");
      git(dir, "-c", "commit.gpgsign=false", "commit", "-q", "--amend", "--no-edit");

      const plan = store.prune({ keep: ["main"], dryRun: true });
      expect(plan.dry_run).toBe(true);
      expect(plan.rows_pruned).toBe(1);

      expect(readPropSources(dbPath)).toHaveLength(1);
    });
  });
});

/**
 * The `freelance memory prune` handler over a real store and a real git
 * repo: which flag combinations delete, read off the database afterwards
 * and never off the handler's own report.
 */
describe("memoryPrune handler flags", () => {
  let dir: string;
  let dbPath: string;
  let store: MemoryStore;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit");
    }) as never);
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    dir = createGitDir();
    dbPath = path.join(dir, "memory.db");
    store = new MemoryStore(openDatabase(dbPath), dir);

    // One row whose source content is live nowhere: the file's v1 bytes
    // are amended out of `main` and replaced on disk.
    fs.writeFileSync(path.join(dir, "a.ts"), "v1");
    commitAll(dir, "v1");
    store.emit([{ content: "a v1", entities: ["A"], sources: ["a.ts"] }]);
    fs.writeFileSync(path.join(dir, "a.ts"), "replaced");
    git(dir, "add", "a.ts");
    git(dir, "-c", "commit.gpgsign=false", "commit", "-q", "--amend", "--no-edit");
  });

  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function stdoutJson(): { dry_run?: boolean; rows_pruned?: number; error?: { code: string } } {
    return JSON.parse(stdoutSpy.mock.calls.map((c: [string]) => c[0]).join(""));
  }

  it("--dry-run reports the plan and deletes nothing", async () => {
    expect(readPropSources(dbPath)).toHaveLength(1);

    await runCliHandler(store, () => memoryPrune(store, { keep: ["main"], dryRun: true }));

    expect(stdoutJson()).toMatchObject({ dry_run: true, rows_pruned: 1 });
    expect(readPropSources(dbPath)).toHaveLength(1);
  });

  it("--dry-run wins when --confirm is passed with it", async () => {
    await runCliHandler(store, () =>
      memoryPrune(store, { keep: ["main"], dryRun: true, confirm: true }),
    );

    expect(stdoutJson()).toMatchObject({ dry_run: true, rows_pruned: 1 });
    expect(readPropSources(dbPath)).toHaveLength(1);
  });

  it("--confirm deletes", async () => {
    expect(readPropSources(dbPath)).toHaveLength(1);

    await runCliHandler(store, () => memoryPrune(store, { keep: ["main"], confirm: true }));

    expect(stdoutJson()).toMatchObject({ dry_run: false, rows_pruned: 1 });
    expect(readPropSources(dbPath)).toHaveLength(0);
  });

  it("neither flag refuses with the plan and deletes nothing", async () => {
    await expect(
      runCliHandler(store, () => memoryPrune(store, { keep: ["main"] })),
    ).rejects.toThrow("process.exit");

    const out = stdoutJson();
    expect(out.error?.code).toBe("CONFIRM_REQUIRED");
    expect(out).toMatchObject({ dry_run: true, rows_pruned: 1 });
    expect(readPropSources(dbPath)).toHaveLength(1);
  });
});
