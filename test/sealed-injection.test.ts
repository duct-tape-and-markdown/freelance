/**
 * The sealed memory workflows reach the CLI runtime: they are listed,
 * startable, and resolvable as subgraphs exactly when memory is enabled.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTraversalStore, loadGraphSetup } from "../src/cli/setup.js";
import { COMPILE_KNOWLEDGE_ID, RECOLLECTION_ID } from "../src/memory/sealed.js";
import { tmpFreelanceDir } from "./helpers.js";

const FIXTURES = path.resolve(import.meta.dirname, "fixtures");

describe("sealed memory workflows in the CLI runtime", () => {
  let dir: string;

  beforeEach(() => {
    dir = tmpFreelanceDir("sealed-injection-");
  });

  afterEach(() => {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });

  it("loads both sealed workflows when memory is enabled", () => {
    const { graphs } = loadGraphSetup({ workflows: [dir] });
    expect([...graphs.keys()].sort()).toEqual([COMPILE_KNOWLEDGE_ID, RECOLLECTION_ID]);
  });

  it("leaves them out when memory is disabled", () => {
    fs.writeFileSync(path.join(dir, "config.yml"), "memory:\n  enabled: false\n");
    const { graphs } = loadGraphSetup({ workflows: [dir] });
    expect(graphs.size).toBe(0);
  });

  it("resolves a user workflow that subgraphs into a sealed workflow", () => {
    const fixture = "parent-with-sealed-subgraph.workflow.yaml";
    fs.copyFileSync(path.join(FIXTURES, fixture), path.join(dir, fixture));
    const { graphs, loadErrors } = loadGraphSetup({ workflows: [dir] });
    expect(loadErrors).toEqual([]);
    expect(graphs.has("parent-with-sealed")).toBe(true);
  });

  it("starts memory:compile through the composed runtime", async () => {
    const { store, runtime } = createTraversalStore({ workflows: [dir] });
    try {
      const started = await store.createTraversal(COMPILE_KNOWLEDGE_ID);
      expect(started.status).toBe("started");
      expect(started.graphId).toBe(COMPILE_KNOWLEDGE_ID);
    } finally {
      runtime.close();
    }
  });
});
