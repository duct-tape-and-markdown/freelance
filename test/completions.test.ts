/**
 * The shell completion scripts are static files, so nothing but this test
 * ties them to the commander program: each script offers exactly the
 * commands and subcommands the program defines, and no flag it lacks.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import { program } from "../src/cli/program.js";

const REPO = path.resolve(import.meta.dirname, "..");
const COMPLETIONS = path.join(REPO, "templates", "completions");

/** Completion words keyed by the command they follow; "" is the top level. */
type Tree = Record<string, string[]>;

const sorted = (words: Iterable<string>): string[] => [...words].sort();

function programTree(): Tree {
  const tree: Tree = { "": sorted(program.commands.map((c) => c.name())) };
  for (const command of program.commands) {
    if (command.commands.length > 0) {
      tree[command.name()] = sorted(command.commands.map((c) => c.name()));
    }
  }
  // `completion` takes its shell as an argument, not a subcommand.
  tree.completion = ["bash", "fish", "zsh"];
  return tree;
}

function programFlags(): Set<string> {
  const flags = new Set(["--help", "--version"]);
  const visit = (command: Command): void => {
    for (const option of command.options) {
      if (option.long) flags.add(option.long);
    }
    command.commands.forEach(visit);
  };
  visit(program);
  return flags;
}

// zsh spells each entry 'name:description'.
const zshNames = (entries: string): string[] =>
  [...entries.matchAll(/'([a-z-]+):[^']*'/g)].map((m) => m[1]);

const PARSERS: Record<string, (script: string) => { tree: Tree; flags: string[] }> = {
  bash(script) {
    const tree: Tree = { "": sorted(script.match(/commands="([^"]+)"/)?.[1].split(" ") ?? []) };
    for (const m of script.matchAll(
      /^ {4}([a-z-]+)\)\n\s+COMPREPLY=\( \$\(compgen -W "([^"]+)"/gm,
    )) {
      const words = m[2].split(" ");
      if (!words[0].startsWith("--")) tree[m[1]] = sorted(words);
    }
    return { tree, flags: script.match(/--[a-z-]+/g) ?? [] };
  },
  zsh(script) {
    const tree: Tree = {
      "": sorted(zshNames(script.match(/commands=\(\n([\s\S]*?)\n {2}\)/)?.[1] ?? "")),
    };
    for (const m of script.matchAll(
      /^ {8}([a-z-]+)\)\n\s+local -a subcmds\n\s+subcmds=\((.+)\)$/gm,
    )) {
      tree[m[1]] = sorted(zshNames(m[2]));
    }
    return { tree, flags: script.match(/--[a-z-]+/g) ?? [] };
  },
  fish(script) {
    const tree: Tree = {
      "": sorted([...script.matchAll(/-n "__fish_use_subcommand" -a (\S+)/g)].map((m) => m[1])),
    };
    for (const m of script.matchAll(/__fish_seen_subcommand_from (\S+)" -a "([^"]+)"/g)) {
      tree[m[1]] = sorted(m[2].split(" "));
    }
    return { tree, flags: [...script.matchAll(/ -l (\S+)/g)].map((m) => `--${m[1]}`) };
  },
};

describe.each(Object.keys(PARSERS))("%s completion script", (shell) => {
  const script = fs.readFileSync(path.join(COMPLETIONS, `freelance.${shell}`), "utf-8");
  const { tree, flags } = PARSERS[shell](script);

  it("offers exactly the program's commands and subcommands", () => {
    expect(tree).toEqual(programTree());
  });

  it("offers only flags the program defines", () => {
    expect(flags.length).toBeGreaterThan(0);
    const known = programFlags();
    expect(flags.filter((flag) => !known.has(flag))).toEqual([]);
  });
});

describe("freelance completion from an install path with a space", () => {
  it("finds its script", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "completion path-"));
    try {
      for (const entry of ["dist", "templates", "package.json"]) {
        fs.cpSync(path.join(REPO, entry), path.join(root, entry), { recursive: true });
      }
      fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
      const res = spawnSync("node", [path.join(root, "dist", "bin.js"), "completion", "bash"], {
        encoding: "utf-8",
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toBe(fs.readFileSync(path.join(COMPLETIONS, "freelance.bash"), "utf-8"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
