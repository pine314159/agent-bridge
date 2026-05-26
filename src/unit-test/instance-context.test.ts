import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import {
  normalizeWorkspaceKey,
  parseSlotArg,
  resolveInstanceContext,
  resolveSlotNamespaceHash,
  resolveWorkspace,
  stableHash,
  validateSlot,
} from "../instance-context";

function testEnv(stateDir: string): NodeJS.ProcessEnv {
  return {
    AGENTBRIDGE_STATE_DIR: stateDir,
    CODEX_WS_PORT: "15400",
    CODEX_PROXY_PORT: "15401",
    AGENTBRIDGE_CONTROL_PORT: "15402",
  };
}

describe("parseSlotArg", () => {
  test("defaults to default slot", () => {
    expect(parseSlotArg(["--resume"])).toEqual({ slot: "default", restArgs: ["--resume"] });
  });

  test("parses --slot value and removes it from rest args", () => {
    expect(parseSlotArg(["--slot", "alpha", "--resume"])).toEqual({ slot: "alpha", restArgs: ["--resume"] });
  });

  test("parses --slot=value", () => {
    expect(parseSlotArg(["--model", "o3", "--slot=task_1"])).toEqual({ slot: "task_1", restArgs: ["--model", "o3"] });
  });

  test("rejects missing slot value", () => {
    expect(() => parseSlotArg(["--slot"])).toThrow(/Slot value is required/);
  });

  test("rejects invalid slot names", () => {
    expect(() => validateSlot("bad slot")).toThrow(/Slot names must be/);
    expect(() => validateSlot("a".repeat(65))).toThrow(/Slot names must be/);
  });
});

describe("workspace and instance context", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "agentbridge-instance-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("resolveWorkspace finds parent git root", () => {
    const project = join(tempDir, "project");
    const nested = join(project, "a", "b");
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });

    expect(resolveWorkspace(nested)).toBe(normalizeWorkspaceKey(project));
  });

  test("resolveWorkspace falls back to cwd when no git root exists", () => {
    const project = join(tempDir, "project");
    mkdirSync(project, { recursive: true });

    expect(resolveWorkspace(project)).toBe(normalizeWorkspaceKey(project));
  });

  test("normalizeWorkspaceKey keeps one Windows workspace hash per directory", () => {
    if (process.platform !== "win32") {
      return;
    }

    const upper = `${tempDir[0].toUpperCase()}${tempDir.slice(1)}`;
    const lower = `${tempDir[0].toLowerCase()}${tempDir.slice(1)}`.replaceAll("\\", "/");

    expect(normalizeWorkspaceKey(upper)).toBe(normalizeWorkspaceKey(lower));
    expect(stableHash(normalizeWorkspaceKey(upper))).toBe(stableHash(normalizeWorkspaceKey(lower)));
  });

  test("resolveInstanceContext scopes state dir by global slot namespace and slot", async () => {
    const project = join(tempDir, "project");
    const stateRoot = join(tempDir, "state");
    mkdirSync(join(project, ".git"), { recursive: true });

    const context = await resolveInstanceContext({
      args: ["--slot", "alpha", "--resume"],
      cwd: project,
      env: testEnv(stateRoot),
    });

    expect(context.slot).toBe("alpha");
    const workspaceKey = normalizeWorkspaceKey(project);
    expect(context.workspaceKey).toBe(workspaceKey);
    expect(context.workspaceHash).toBe(resolveSlotNamespaceHash());
    expect(context.instanceKey).toBe(stableHash("alpha"));
    expect(context.stateDir.dir).toBe(join(stateRoot, "instances", context.workspaceHash, "alpha"));
    expect(context.env.AGENTBRIDGE_SLOT).toBe("alpha");
    expect(context.env.AGENTBRIDGE_STATE_DIR).toBe(stateRoot);
    expect(context.logPrefix).toBe("[agentbridge:alpha]");
  });

  test("different slots in one workspace use different instance keys", async () => {
    const project = join(tempDir, "project");
    const stateRoot = join(tempDir, "state");
    mkdirSync(join(project, ".git"), { recursive: true });

    const first = await resolveInstanceContext({ args: ["--slot", "alpha"], cwd: project, env: testEnv(stateRoot) });
    const second = await resolveInstanceContext({ args: ["--slot", "beta"], cwd: project, env: testEnv(stateRoot) });

    expect(first.instanceKey).not.toBe(second.instanceKey);
    expect(first.stateDir.dir).not.toBe(second.stateDir.dir);
    expect(existsSync(first.stateDir.portsFile)).toBe(true);
    expect(existsSync(second.stateDir.portsFile)).toBe(true);
  });

  test("same slot in different workspaces reuses one instance identity", async () => {
    const projectA = join(tempDir, "project-a");
    const projectB = join(tempDir, "project-b");
    const stateRoot = join(tempDir, "state");
    mkdirSync(join(projectA, ".git"), { recursive: true });
    mkdirSync(join(projectB, ".git"), { recursive: true });

    const first = await resolveInstanceContext({ args: ["--slot", "alpha"], cwd: projectA, env: testEnv(stateRoot) });
    const second = await resolveInstanceContext({ args: ["--slot", "alpha"], cwd: projectB, env: testEnv(stateRoot) });

    expect(first.workspaceKey).not.toBe(second.workspaceKey);
    expect(first.workspaceHash).toBe(second.workspaceHash);
    expect(first.instanceKey).toBe(second.instanceKey);
    expect(first.stateDir.dir).toBe(second.stateDir.dir);
  });
});
