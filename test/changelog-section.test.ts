import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { changelogSection } from "../scripts/changelog-section.mjs";

const changelog = `# Changelog

## [Unreleased]

## [1.2.0] - 2026-01-02

### Fixed

- one, see [#7]

[#7]: https://example.com/7

### Changed

- two

## [1.1.0] - 2026-01-01

- older
`;

describe("changelogSection", () => {
  it("returns the whole section, link definitions included, up to the next heading", () => {
    expect(changelogSection(changelog, "1.2.0")).toBe(
      "### Fixed\n\n- one, see [#7]\n\n[#7]: https://example.com/7\n\n### Changed\n\n- two",
    );
  });

  it("returns the last section to the end of the file", () => {
    expect(changelogSection(changelog, "1.1.0")).toBe("- older");
  });

  it("keeps a real section whole past the link definitions inside it", () => {
    const real = fs.readFileSync(path.join(import.meta.dirname, "..", "CHANGELOG.md"), "utf-8");
    const section = changelogSection(real, "1.3.3");
    expect(section).toContain("[#7838]: https://github.com/npm/cli/issues/7838");
    expect(section).toContain("### User action");
    expect(section).not.toContain("## [1.3.2]");
  });

  it("answers null for a version with no section, or an empty one", () => {
    expect(changelogSection(changelog, "1.3.0")).toBeNull();
    expect(changelogSection(changelog, "Unreleased")).toBeNull();
  });
});
