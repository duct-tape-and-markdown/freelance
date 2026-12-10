import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readBlobsAtRefs } from "../src/memory/git.js";

function git(cwd: string, ...args: string[]): void {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
}

describe("readBlobsAtRefs", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-")));
    git(dir, "init", "--initial-branch=main", "-q");
    fs.mkdirSync(path.join(dir, "docs"));
    fs.writeFileSync(path.join(dir, "docs", "x.md"), "nested");
    fs.writeFileSync(path.join(dir, "a.txt"), "alpha");
    fs.writeFileSync(path.join(dir, "b.txt"), "beta\nwith a newline\n");
    git(dir, "add", "-A");
    git(
      dir,
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=T",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "init",
    );
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads each blob, and answers null for a directory or a missing path without losing its place", () => {
    const blobs = readBlobsAtRefs(dir, ["main:docs", "main:a.txt", "main:nope", "main:b.txt"]);

    expect(blobs.get("main:docs")).toBeNull();
    expect(blobs.get("main:a.txt")?.toString()).toBe("alpha");
    expect(blobs.get("main:nope")).toBeNull();
    expect(blobs.get("main:b.txt")?.toString()).toBe("beta\nwith a newline\n");
  });
});
