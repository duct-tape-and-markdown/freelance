/**
 * The pages a user or agent reads name only flags and verbs the CLI
 * defines. A flag or verb can be removed from the commander program
 * without anyone rereading the prose; this test is what notices.
 */

import fs from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import { program } from "../src/cli/program.js";

const REPO = path.resolve(import.meta.dirname, "..");

const PAGES = ["README.md", "plugins/freelance/README.md", "templates/skills/freelance/SKILL.md"];

// Flags of other tools that the pages mention by name.
const FOREIGN_FLAGS = new Set([
  "--batch", // git cat-file
  "--plugin-dir", // claude
]);

const flags = new Set(["--help", "--version"]);
const verbs = new Set(["help"]);
const helpTexts: string[] = [];
(function visit(command: Command, prefix: string): void {
  helpTexts.push(command.description());
  for (const option of command.options) {
    if (option.long) flags.add(option.long);
    helpTexts.push(option.description);
  }
  for (const sub of command.commands) {
    const name = prefix ? `${prefix} ${sub.name()}` : sub.name();
    verbs.add(name);
    visit(sub, name);
  }
})(program, "");

function unknownFlags(text: string): string[] {
  const named = text.match(/(?<![\w-])--[a-z][a-z-]+/g) ?? [];
  return [...new Set(named)].filter((flag) => !flags.has(flag) && !FOREIGN_FLAGS.has(flag));
}

// A verb mention is `freelance <word> [<word>]` opening a code span or a
// line of a code block. Prose that merely contains the word "freelance"
// is not a mention.
function unknownVerbs(text: string): string[] {
  const unknown = new Set<string>();
  for (const m of text.matchAll(/(?:`|^\s*)freelance ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/gm)) {
    if (!verbs.has(m[1]) && !verbs.has(`${m[1]} ${m[2]}`)) unknown.add(m[0].trim());
  }
  return [...unknown];
}

describe("documented CLI surface", () => {
  it("the program defines flags and verbs to check against", () => {
    expect(flags.size).toBeGreaterThan(20);
    expect(verbs.size).toBeGreaterThan(20);
  });

  it.each(PAGES)("%s names only flags and verbs the CLI defines", (page) => {
    const text = fs.readFileSync(path.join(REPO, page), "utf-8");
    expect(text).toMatch(/freelance [a-z]/);
    expect(unknownFlags(text)).toEqual([]);
    expect(unknownVerbs(text)).toEqual([]);
  });

  it("the CLI's own help text names only flags and verbs it defines", () => {
    const text = helpTexts.join("\n");
    expect(unknownFlags(text)).toEqual([]);
    expect(unknownVerbs(text)).toEqual([]);
  });
});
