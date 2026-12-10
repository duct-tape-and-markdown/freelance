#!/usr/bin/env node
/**
 * Print one version's CHANGELOG.md section, without its heading, for the
 * GitHub Release the release workflow creates.
 *
 *   node scripts/changelog-section.mjs <version> [changelog-path]
 *
 * Exits 1 when the changelog has no `## [<version>]` heading or the section
 * is empty, so a cut whose changelog was never graduated stops before the
 * release page is written.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function changelogSection(text, version) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## ") || /^\[[^\]]+\]: /.test(line));
  const body = (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
  return body === "" ? null : body;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [version, file] = process.argv.slice(2);
  if (!version) {
    console.error("usage: changelog-section.mjs <version> [changelog-path]");
    process.exit(1);
  }
  const changelogPath =
    file ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "CHANGELOG.md");
  const section = changelogSection(fs.readFileSync(changelogPath, "utf-8"), version);
  if (section === null) {
    console.error(`${changelogPath} has no section for ${version}`);
    process.exit(1);
  }
  process.stdout.write(`${section}\n`);
}
