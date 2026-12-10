import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCatFileBatch, readBlobsAtRefs } from "../src/memory/git.js";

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
    const blobs = readBlobsAtRefs(dir, [
      "main:docs",
      "main",
      "main:a.txt",
      "main:nope",
      "main:b.txt",
    ]);

    expect(blobs.get("main:docs")).toBeNull();
    expect(blobs.get("main")).toBeNull();
    expect(blobs.get("main:a.txt")?.toString()).toBe("alpha");
    expect(blobs.get("main:nope")).toBeNull();
    expect(blobs.get("main:b.txt")?.toString()).toBe("beta\nwith a newline\n");
  });

  it("refuses a path holding a line break instead of reading it as absent", () => {
    expect(() => readBlobsAtRefs(dir, ["main:new\nline", "main:a.txt"])).toThrow(/line break/);
  });
});

describe("parseCatFileBatch", () => {
  const oid = "1234567890123456789012345678901234567890";
  const parse = (specs: string[], text: string) => parseCatFileBatch(specs, Buffer.from(text));

  it("reads a gitlink whose commit is absent as null and stays in step", () => {
    const out = parse(["r:vendor", "r:a.ts"], `${oid} submodule\n${oid} blob 2\nv1\n`);
    expect(out.get("r:vendor")).toBeNull();
    expect(out.get("r:a.ts")?.toString()).toBe("v1");
  });

  it("keeps an empty blob as empty bytes", () => {
    expect(parse(["r:e"], `${oid} blob 0\n\n`).get("r:e")?.length).toBe(0);
  });

  it.each([
    ["answers that end early", ["r:a", "r:b"], `${oid} blob 1\nx\n`],
    ["an object cut short", ["r:a"], `${oid} blob 5\nab`],
    ["more answers than specs", ["r:a"], `${oid} blob 1\nx\nr:b missing\n`],
    ["an unreadable header", ["r:a"], "something else entirely\n"],
    ["a header with no size", ["r:a"], `${oid} blob \n\n`],
  ])("throws on %s", (_label, specs, text) => {
    expect(() => parse(specs, text)).toThrow(/git cat-file --batch/);
  });
});
