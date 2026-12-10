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
import { getGuide, getGuideTopics } from "../src/guide.js";

const REPO = path.resolve(import.meta.dirname, "..");

const PAGES = ["README.md", "plugins/freelance/README.md", "templates/skills/freelance/SKILL.md"];

// Flags of other tools that the pages mention by name.
const FOREIGN_FLAGS = new Set([
  "--batch", // git cat-file
  "--plugin-dir", // claude
]);

const flags = new Set(["--help", "--version"]);
const helpTexts: string[] = [];
(function visit(command: Command): void {
  helpTexts.push(command.description());
  for (const option of command.options) {
    if (option.long) flags.add(option.long);
    helpTexts.push(option.description);
  }
  for (const sub of command.commands) visit(sub);
})(program);

const FLAG = /(?<![\w-])--[a-z][a-z-]+/g;

function unknownFlags(text: string): string[] {
  const named = text.match(FLAG) ?? [];
  return [...new Set(named)].filter((flag) => !flags.has(flag) && !FOREIGN_FLAGS.has(flag));
}

// A command line on a page: `freelance ...` in a code span, or a line of
// a code block that runs freelance. Prose that merely contains the word
// "freelance" is not one.
function commandLines(text: string): string[] {
  const spans = [...text.matchAll(/`(freelance [^`]+)`/g)].map((m) => m[1]);
  const blockLines = [...text.matchAll(/^\s*(?:\$\s+)?(freelance [^\n#`]*)/gm)].map((m) => m[1]);
  return [...spans, ...blockLines];
}

/**
 * The problems with one command line: a word where a verb is required
 * that names no verb, or a flag that neither the verb reached nor any
 * command above it defines.
 */
function problems(line: string): string[] {
  let command: Command = program;
  const reached: Command[] = [program];
  const found: string[] = [];
  for (const word of line.split(/\s+/).slice(1)) {
    if (!/^[a-z][a-z-]*$/.test(word)) break;
    const sub = command.commands.find((c) => c.name() === word);
    if (sub) {
      command = sub;
      reached.push(sub);
      continue;
    }
    // A group needs one of its verbs next; any other command takes args.
    if (command.commands.length > 0 && word !== "help") found.push(`unknown verb in: ${line}`);
    break;
  }
  const accepted = new Set(["--help", "--version"]);
  for (const c of reached) for (const o of c.options) if (o.long) accepted.add(o.long);
  for (const flag of line.match(FLAG) ?? []) {
    if (!accepted.has(flag) && !FOREIGN_FLAGS.has(flag)) found.push(`${flag} in: ${line}`);
  }
  return found;
}

function surfaceProblems(text: string): string[] {
  return [
    ...new Set([
      ...unknownFlags(text).map((f) => `unknown flag ${f}`),
      ...commandLines(text).flatMap(problems),
    ]),
  ];
}

describe("documented CLI surface", () => {
  it("the program defines flags and verbs to check against", () => {
    expect(flags.size).toBeGreaterThan(20);
    expect(program.commands.length).toBeGreaterThan(10);
  });

  it.each(PAGES)("%s names only flags and verbs the CLI defines", (page) => {
    const text = fs.readFileSync(path.join(REPO, page), "utf-8");
    expect(commandLines(text).length).toBeGreaterThan(3);
    expect(surfaceProblems(text)).toEqual([]);
  });

  it("every guide topic names only flags and verbs the CLI defines", () => {
    const text = getGuideTopics()
      .map((topic) => getGuide(topic).content)
      .join("\n");
    expect(commandLines(text).length).toBeGreaterThan(3);
    expect(surfaceProblems(text)).toEqual([]);
  });

  it("the CLI's own help text names only flags and verbs it defines", () => {
    expect(surfaceProblems(helpTexts.join("\n"))).toEqual([]);
  });

  it.each([
    ["a flag on a verb that lacks it", "`freelance start my-graph --source-root ./x`"],
    ["an unknown verb in a group", "`freelance memory frobnicate`"],
    ["an unknown top-level verb", "`freelance traversals find`"],
    ["a flag no command has", "`freelance status --bogus`"],
  ])("catches %s", (_label, line) => {
    expect(surfaceProblems(line)).not.toEqual([]);
  });
});
