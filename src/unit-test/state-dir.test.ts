import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StateDirResolver } from "../state-dir";

describe("StateDirResolver", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "agentbridge-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("uses env override when provided", () => {
    const resolver = new StateDirResolver(tempDir);
    expect(resolver.dir).toBe(tempDir);
  });

  test("returns correct file paths under state dir", () => {
    const resolver = new StateDirResolver(tempDir);
    expect(resolver.pidFile).toBe(join(tempDir, "daemon.pid"));
    expect(resolver.tuiPidFile).toBe(join(tempDir, "codex-tui.pid"));
    expect(resolver.lockFile).toBe(join(tempDir, "daemon.lock"));
    expect(resolver.statusFile).toBe(join(tempDir, "status.json"));
    expect(resolver.portsFile).toBe(join(tempDir, "ports.json"));
    expect(resolver.logFile).toBe(join(tempDir, "agentbridge.log"));
  });

  test("scopes file paths under instance directory when instance scope is provided", () => {
    const resolver = new StateDirResolver(tempDir, { workspaceHash: "workspace123", slot: "alpha" });
    const instanceDir = join(tempDir, "instances", "workspace123", "alpha");

    expect(resolver.rootDir).toBe(tempDir);
    expect(resolver.dir).toBe(instanceDir);
    expect(resolver.pidFile).toBe(join(instanceDir, "daemon.pid"));
    expect(resolver.statusFile).toBe(join(instanceDir, "status.json"));
    expect(resolver.killedFile).toBe(join(instanceDir, "killed"));
  });

  test("ensure() creates directory if it does not exist", () => {
    const nested = join(tempDir, "nested", "state");
    const resolver = new StateDirResolver(nested);
    resolver.ensure();
    expect(Bun.file(nested).size).toBeUndefined; // directory exists
    // Verify by writing a file
    const { writeFileSync, existsSync } = require("node:fs");
    writeFileSync(join(nested, "test.txt"), "ok");
    expect(existsSync(join(nested, "test.txt"))).toBe(true);
  });

  test("ensure() is idempotent", () => {
    const resolver = new StateDirResolver(tempDir);
    resolver.ensure();
    resolver.ensure(); // should not throw
    expect(resolver.dir).toBe(tempDir);
  });

  test("uses platform default when no override", () => {
    // Just verify it doesn't throw and returns a non-empty string
    const resolver = new StateDirResolver();
    expect(resolver.dir.length).toBeGreaterThan(0);
  });
});
