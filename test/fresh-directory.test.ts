/**
 * Traversal verbs in a directory with no project: no `.freelance/` here
 * and none in the home directory. Reads answer as an empty project and
 * leave the directory untouched; the first write creates what it needs.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStateStore, type TraversalRecord } from "../src/state/db.js";

const BIN = path.resolve(import.meta.dirname, "..", "dist", "bin.js");

describe("traversal verbs with no project directory", () => {
  let root: string;
  let cwd: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fresh-directory-")));
    cwd = path.join(root, "project");
    fs.mkdirSync(cwd);
    fs.mkdirSync(path.join(root, "home"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function runCli(...args: string[]): { exitCode: number | null; json: Record<string, unknown> } {
    const res = spawnSync("node", [BIN, ...args], {
      cwd,
      encoding: "utf-8",
      env: { ...process.env, HOME: path.join(root, "home"), USERPROFILE: path.join(root, "home") },
    });
    return { exitCode: res.status, json: JSON.parse(res.stdout) };
  }

  it("status answers an empty project and creates nothing", () => {
    const { exitCode, json } = runCli("status");
    expect(exitCode).toBe(0);
    expect(json.activeTraversals).toEqual([]);
    expect(Array.isArray(json.graphs)).toBe(true);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  it("inspect --active answers an empty list and creates nothing", () => {
    const { exitCode, json } = runCli("inspect", "--active");
    expect(exitCode).toBe(0);
    expect(json).toEqual({ traversals: [] });
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  it("start on an unknown graph answers GRAPH_NOT_FOUND and creates nothing", () => {
    const { exitCode, json } = runCli("start", "no-such-graph");
    expect(exitCode).toBe(4);
    expect((json.error as { code: string }).code).toBe("GRAPH_NOT_FOUND");
    expect(fs.readdirSync(cwd)).toEqual([]);
  });
});

describe("openStateStore on a missing directory", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "state-lazy-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const record: TraversalRecord = {
    id: "tr_00000001",
    stack: [],
    graphId: "g",
    currentNode: "start",
    stackDepth: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("reads as empty without creating the directory", () => {
    const dir = path.join(root, "traversals");
    const store = openStateStore(dir);
    expect(store.listIds()).toEqual([]);
    expect(store.list()).toEqual([]);
    expect(store.get(record.id)).toBeUndefined();
    store.delete(record.id);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("creates the directory on the first write", () => {
    const dir = path.join(root, "nested", "traversals");
    const store = openStateStore(dir);
    store.put(record);
    expect(store.listIds()).toEqual([record.id]);
  });
});
