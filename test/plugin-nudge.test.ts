import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const NUDGE = path.resolve(__dirname, "..", "plugins", "freelance", "hooks", "nudge.mjs");

// Runs the SessionStart nudge with a plugin at `pluginVersion` and a fake
// `freelance` on PATH that reports `cliVersion`.
function sessionStartMessage(pluginVersion: string, cliVersion: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nudge-test-"));
  const pluginRoot = path.join(dir, "plugin");
  fs.mkdirSync(path.join(pluginRoot, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(
    path.join(pluginRoot, ".claude-plugin", "plugin.json"),
    JSON.stringify({ version: pluginVersion }),
  );
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "freelance"), `#!/bin/sh\necho ${cliVersion}\n`, {
    mode: 0o755,
  });
  const out = execFileSync(process.execPath, [NUDGE, "session-start"], {
    encoding: "utf-8",
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    },
  });
  return (JSON.parse(out) as { systemMessage: string }).systemMessage;
}

describe.skipIf(process.platform === "win32")("plugin SessionStart nudge", () => {
  it("tells a freelance-mcp install to uninstall it before installing @dtmd/freelance", () => {
    const message = sessionStartMessage("1.5.1", "1.5.0");
    expect(message).toContain(
      "`npm uninstall -g freelance-mcp && npm install -g @dtmd/freelance@1.5.1`",
    );
  });

  it("tells an older @dtmd/freelance install only to install the plugin's version", () => {
    const message = sessionStartMessage("1.6.0", "1.5.1");
    expect(message).toContain("`npm install -g @dtmd/freelance@1.6.0`");
    expect(message).not.toContain("uninstall");
  });
});
