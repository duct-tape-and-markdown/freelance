import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type InitOptions, init } from "../src/cli/init.js";
import { setCli } from "../src/cli/output.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cli-init-test-"));
}

function defaults(overrides: Partial<InitOptions> = {}): InitOptions {
  return {
    scope: "project",
    client: "claude-code",
    starter: "blank",
    hooks: false,
    dryRun: false,
    ...overrides,
  };
}

describe("CLI init", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let originalCwd: string;
  let workDir: string;

  beforeEach(() => {
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit");
    }) as never);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    setCli({ quiet: false, verbose: false });

    originalCwd = process.cwd();
    workDir = tmpDir();
    process.chdir(workDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
  });

  it("creates graphs directory", async () => {
    await init(defaults());
    expect(fs.existsSync(path.join(workDir, ".freelance"))).toBe(true);
  });

  it("copies starter template", async () => {
    await init(defaults());
    const graphFile = path.join(workDir, ".freelance", "blank.workflow.yaml");
    expect(fs.existsSync(graphFile)).toBe(true);
    const content = fs.readFileSync(graphFile, "utf-8");
    expect(content).toContain("my-workflow");
  });

  it("appends CLAUDE.md with Freelance instructions", async () => {
    await init(defaults());
    const claudeMd = path.join(workDir, "CLAUDE.md");
    expect(fs.existsSync(claudeMd)).toBe(true);
    const content = fs.readFileSync(claudeMd, "utf-8");
    expect(content).toContain("Freelance");
    expect(content).toContain("freelance status");
  });

  it("appends to existing CLAUDE.md without duplicating", async () => {
    fs.writeFileSync(path.join(workDir, "CLAUDE.md"), "# My Project\n\nExisting content.\n");
    await init(defaults());

    const content = fs.readFileSync(path.join(workDir, "CLAUDE.md"), "utf-8");
    expect(content).toContain("# My Project");
    expect(content).toContain("Existing content.");
    expect(content).toContain("Freelance");

    await init(defaults());
    const content2 = fs.readFileSync(path.join(workDir, "CLAUDE.md"), "utf-8");
    const matches = content2.match(/## Freelance/g);
    expect(matches).toHaveLength(1);
  });

  it("skips starter when starter=none", async () => {
    await init(defaults({ starter: "none" }));
    const entries = fs.readdirSync(path.join(workDir, ".freelance")).sort();
    // config.yml is a schema reference for memory.collections;
    // .gitignore + .gitattributes are dropped by ensureFreelanceDir.
    // "starter=none" only skips the workflow graph file itself.
    expect(entries).toEqual([".gitattributes", ".gitignore", "config.yml"]);
    expect(entries.some((e) => e.endsWith(".workflow.yaml"))).toBe(false);
  });

  it("skips CLAUDE.md for non-claude-code clients", async () => {
    await init(defaults({ client: "cursor" }));
    expect(fs.existsSync(path.join(workDir, "CLAUDE.md"))).toBe(false);
  });

  it("dry-run creates no files", async () => {
    await init(defaults({ dryRun: true }));
    expect(fs.existsSync(path.join(workDir, ".freelance"))).toBe(false);
    expect(fs.existsSync(path.join(workDir, "CLAUDE.md"))).toBe(false);
  });

  it("dry-run output describes planned actions", async () => {
    await init(defaults({ dryRun: true }));
    const output = stdoutSpy.mock.calls.map((c) => c[0] as string).join("");
    const result = JSON.parse(output);
    expect(result.dryRun).toBe(true);
    expect(result.actions.length).toBeGreaterThan(0);
  });

  it("output lists created files", async () => {
    await init(defaults());
    const output = stdoutSpy.mock.calls.map((c) => c[0] as string).join("");
    const result = JSON.parse(output);
    expect(result.files.length).toBeGreaterThan(0);
    expect(result.scope).toBe("project");
    expect(result.client).toBe("claude-code");
  });

  it("each starter template copies correctly", async () => {
    for (const starter of ["blank", "tagged"] as const) {
      const dir = tmpDir();
      process.chdir(dir);
      await init(defaults({ starter, client: "manual" }));
      const graphFile = path.join(dir, ".freelance", `${starter}.workflow.yaml`);
      expect(fs.existsSync(graphFile), `${starter} template missing`).toBe(true);
    }
  });

  it("custom --workflows path creates directory at specified location", async () => {
    const customDir = path.join(workDir, "custom", "workflows");
    await init(defaults({ workflows: customDir, client: "manual" }));
    expect(fs.existsSync(customDir)).toBe(true);
    expect(fs.existsSync(path.join(customDir, "blank.workflow.yaml"))).toBe(true);
  });

  it("does not overwrite existing graph file", async () => {
    const graphsDir = path.join(workDir, ".freelance");
    fs.mkdirSync(graphsDir, { recursive: true });
    const graphFile = path.join(graphsDir, "blank.workflow.yaml");
    fs.writeFileSync(graphFile, "# custom content\nid: blank\n");

    await init(defaults({ client: "manual" }));
    const content = fs.readFileSync(graphFile, "utf-8");
    expect(content).toContain("# custom content");
  });

  it("throws on invalid JSON in existing settings.json", async () => {
    const settingsDir = path.join(workDir, ".claude");
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(path.join(settingsDir, "settings.json"), "{ broken json !!!");
    await expect(init(defaults({ hooks: true }))).rejects.toThrow(/invalid JSON/);
  });

  it("user scope default graphs dir is ~/.freelance", async () => {
    const fakeHome = tmpDir();
    const origHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      await init(defaults({ scope: "user", client: "claude-code", starter: "none" }));
      const expectedGraphsDir = path.join(fakeHome, ".freelance");
      expect(fs.existsSync(expectedGraphsDir)).toBe(true);
    } finally {
      process.env.HOME = origHome;
    }
  });

  it("CLAUDE.md skipped when existing content contains 'Freelance'", async () => {
    fs.writeFileSync(
      path.join(workDir, "CLAUDE.md"),
      "# My Project\n\nThis project uses Freelance for workflow enforcement.\n",
    );
    await init(defaults());
    const content = fs.readFileSync(path.join(workDir, "CLAUDE.md"), "utf-8");
    // Should NOT have appended the workflow instructions section
    expect(content).not.toContain("freelance status");
  });

  it("dry-run JSON response includes planned actions with their verbs", async () => {
    await init(defaults({ dryRun: true }));
    const stdout = stdoutSpy.mock.calls.map((c) => c[0] as string).join("");
    const parsed = JSON.parse(stdout) as {
      dryRun: boolean;
      actions: Array<{ verb: string; target: string }>;
    };
    expect(parsed.dryRun).toBe(true);
    expect(parsed.actions.some((a) => a.verb === "create")).toBe(true);
  });

  it("dry-run with existing graph includes a 'skip' action", async () => {
    const graphsDir = path.join(workDir, ".freelance");
    fs.mkdirSync(graphsDir, { recursive: true });
    fs.writeFileSync(path.join(graphsDir, "blank.workflow.yaml"), "id: cr\n");
    await init(defaults({ dryRun: true }));
    const stdout = stdoutSpy.mock.calls.map((c) => c[0] as string).join("");
    const parsed = JSON.parse(stdout) as { actions: Array<{ verb: string; target: string }> };
    expect(parsed.actions.some((a) => a.verb === "skip")).toBe(true);
  });

  it("success response shape includes scope / client / starter / files", async () => {
    await init(defaults());
    const stdout = stdoutSpy.mock.calls.map((c) => c[0] as string).join("");
    const parsed = JSON.parse(stdout) as {
      scope: string;
      client: string;
      starter: string;
      files: string[];
    };
    expect(parsed.scope).toBe("project");
    expect(parsed.client).toBe("claude-code");
    expect(parsed.starter).toBe("blank");
    expect(parsed.files.length).toBeGreaterThan(0);
  });

  it("writes hooks when --hooks is passed", async () => {
    await init(defaults({ hooks: true }));
    const settingsPath = path.join(workDir, ".claude", "settings.json");
    expect(fs.existsSync(settingsPath)).toBe(true);
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
    expect(settings.hooks?.SessionStart).toHaveLength(1);
    expect(settings.hooks?.UserPromptSubmit).toHaveLength(1);
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain("status");
    expect(settings.hooks.UserPromptSubmit[0].hooks[0].command).toContain("freelance start");
  });

  it("does not write hooks by default", async () => {
    await init(defaults());
    const settingsPath = path.join(workDir, ".claude", "settings.json");
    expect(fs.existsSync(settingsPath)).toBe(false);
  });

  it("does not duplicate hooks on re-init", async () => {
    await init(defaults({ hooks: true }));
    await init(defaults({ hooks: true }));
    const settingsPath = path.join(workDir, ".claude", "settings.json");
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
    expect(settings.hooks.SessionStart).toHaveLength(1);
    expect(settings.hooks.UserPromptSubmit).toHaveLength(1);
  });

  it("does not add a SessionStart hook beside one written under the old package name", async () => {
    const settingsDir = path.join(workDir, ".claude");
    fs.mkdirSync(settingsDir, { recursive: true });
    const legacy = {
      hooks: {
        SessionStart: [
          {
            matcher: "",
            hooks: [
              { type: "command", command: "npx -y freelance-mcp@latest status", timeout: 10 },
            ],
          },
        ],
      },
    };
    fs.writeFileSync(path.join(settingsDir, "settings.json"), JSON.stringify(legacy, null, 2));
    await init(defaults({ hooks: true }));
    const settings = JSON.parse(fs.readFileSync(path.join(settingsDir, "settings.json"), "utf-8"));
    expect(settings.hooks.SessionStart).toHaveLength(1);
    expect(settings.hooks.UserPromptSubmit).toHaveLength(1);
  });

  it("names the @dtmd/freelance package in the SessionStart hook", async () => {
    await init(defaults({ hooks: true }));
    const settings = JSON.parse(
      fs.readFileSync(path.join(workDir, ".claude", "settings.json"), "utf-8"),
    );
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe(
      "npx -y @dtmd/freelance@latest status",
    );
  });

  it("preserves existing settings when adding hooks", async () => {
    const settingsDir = path.join(workDir, ".claude");
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(
      path.join(settingsDir, "settings.json"),
      JSON.stringify({ customSetting: true }, null, 2),
    );
    await init(defaults({ hooks: true }));
    const settings = JSON.parse(fs.readFileSync(path.join(settingsDir, "settings.json"), "utf-8"));
    expect(settings.customSetting).toBe(true);
    expect(settings.hooks?.SessionStart).toHaveLength(1);
  });

  it("skips SessionStart hook for non-claude-code clients", async () => {
    await init(defaults({ client: "cursor" }));
    const settingsPath = path.join(workDir, ".claude", "settings.json");
    expect(fs.existsSync(settingsPath)).toBe(false);
  });

  it("dry-run includes an 'append' action for existing CLAUDE.md", async () => {
    fs.writeFileSync(path.join(workDir, "CLAUDE.md"), "# Existing\n\nSome content.\n");
    await init(defaults({ dryRun: true }));
    const stdout = stdoutSpy.mock.calls.map((c) => c[0] as string).join("");
    const parsed = JSON.parse(stdout) as {
      actions: Array<{ verb: string; target: string }>;
    };
    expect(parsed.actions.some((a) => a.verb === "append" && a.target === "CLAUDE.md")).toBe(true);
  });

  it("claude-code project scope installs driving skill at .claude/skills/freelance/SKILL.md", async () => {
    await init(defaults());
    const skillPath = path.join(workDir, ".claude", "skills", "freelance", "SKILL.md");
    expect(fs.existsSync(skillPath)).toBe(true);
    const content = fs.readFileSync(skillPath, "utf-8");
    expect(content).toContain("name: Freelance");
    expect(content).toContain("freelance advance");
  });

  it("claude-code user scope installs driving skill at ~/.claude/skills/freelance/SKILL.md", async () => {
    const fakeHome = tmpDir();
    const origHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      await init(defaults({ scope: "user", client: "claude-code" }));
      const skillPath = path.join(fakeHome, ".claude", "skills", "freelance", "SKILL.md");
      expect(fs.existsSync(skillPath)).toBe(true);
    } finally {
      process.env.HOME = origHome;
    }
  });

  it("non-claude-code clients skip skill installation", async () => {
    await init(defaults({ client: "cursor" }));
    expect(fs.existsSync(path.join(workDir, ".claude", "skills", "freelance", "SKILL.md"))).toBe(
      false,
    );
  });

  it("existing SKILL.md is preserved on re-init", async () => {
    const skillDir = path.join(workDir, ".claude", "skills", "freelance");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# locally customized\n");
    await init(defaults());
    const content = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf-8");
    expect(content).toBe("# locally customized\n");
  });
});

// detectClients tests live in test/clients.test.ts (canonical location)

const mockSelectState = vi.hoisted(() => ({
  callCount: 0,
  responses: [] as string[],
}));

vi.mock("@inquirer/prompts", () => ({
  select: async () => {
    return mockSelectState.responses[mockSelectState.callCount++] ?? "blank";
  },
  confirm: async () => false,
}));

describe("initInteractive", () => {
  let originalCwd: string;
  let workDir: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "init-interactive-"));
    process.chdir(workDir);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit");
    }) as never);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    setCli({ quiet: false, verbose: false });
    mockSelectState.callCount = 0;
    mockSelectState.responses.length = 0;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
  });

  it("runs interactive flow with mocked prompts", async () => {
    mockSelectState.responses.push("project", "manual", "blank");

    const { initInteractive } = await import("../src/cli/init.js");
    await initInteractive();

    expect(fs.existsSync(path.join(workDir, ".freelance", "blank.workflow.yaml"))).toBe(true);
  });

  it("runs with detected single client (shows detected label)", async () => {
    const binDir = path.join(workDir, "bin");
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, "claude"), "");
    const origPath = process.env.PATH;
    process.env.PATH = binDir + path.delimiter + (origPath ?? "");

    mockSelectState.responses.push("project", "claude-code", "none");

    const { initInteractive } = await import("../src/cli/init.js");
    await initInteractive({ dryRun: true });

    process.env.PATH = origPath;
  });
});
