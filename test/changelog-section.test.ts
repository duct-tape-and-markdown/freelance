import { describe, expect, it } from "vitest";
import { changelogSection } from "../scripts/changelog-section.mjs";

const changelog = `# Changelog

## [Unreleased]

## [1.2.0] - 2026-01-02

### Fixed

- one

## [1.1.0] - 2026-01-01

- older

[#7]: https://example.com/7
`;

describe("changelogSection", () => {
  it("returns the version's section without its heading or the next one", () => {
    expect(changelogSection(changelog, "1.2.0")).toBe("### Fixed\n\n- one");
  });

  it("stops at the link references under the last section", () => {
    expect(changelogSection(changelog, "1.1.0")).toBe("- older");
  });

  it("answers null for a version with no section, or an empty one", () => {
    expect(changelogSection(changelog, "1.3.0")).toBeNull();
    expect(changelogSection(changelog, "Unreleased")).toBeNull();
  });
});
