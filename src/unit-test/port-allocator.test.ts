import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { allocatePorts, deriveBasePort } from "../port-allocator";
import { StateDirResolver } from "../state-dir";

function listen(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function listenHealthz(port: number, instanceKey: string): Promise<HttpServer> {
  return new Promise((resolve, reject) => {
    const server = createHttpServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ instanceKey }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

function closeHttp(server: HttpServer): Promise<void> {
  return new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
}

describe("PortAllocator", () => {
  let tempDir: string;
  let stateDir: StateDirResolver;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "agentbridge-port-test-"));
    stateDir = new StateDirResolver(tempDir, { workspaceHash: "workspace", slot: "alpha" });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("deriveBasePort is stable and group aligned", () => {
    const first = deriveBasePort("abcdef1234567890", 46000, 47000);
    const second = deriveBasePort("abcdef1234567890", 46000, 47000);

    expect(first).toBe(second);
    expect((first - 46000) % 3).toBe(0);
  });

  test("uses preferred ports when available", async () => {
    const ports = await allocatePorts({
      instanceKey: "abc123",
      slot: "alpha",
      stateDir,
      preferredPorts: { appPort: 15100, proxyPort: 15101, controlPort: 15102 },
    });

    expect(ports).toEqual({ appPort: 15100, proxyPort: 15101, controlPort: 15102 });
    const persisted = JSON.parse(readFileSync(stateDir.portsFile, "utf-8"));
    expect(persisted.instanceKey).toBe("abc123");
  });

  test("reuses persisted ports when available", async () => {
    stateDir.ensure();
    writeFileSync(
      stateDir.portsFile,
      JSON.stringify({ instanceKey: "abc123", appPort: 15110, proxyPort: 15111, controlPort: 15112 }),
      "utf-8",
    );

    const ports = await allocatePorts({ instanceKey: "abc123", slot: "alpha", stateDir });

    expect(ports).toEqual({ appPort: 15110, proxyPort: 15111, controlPort: 15112 });
  });

  test("skips occupied preferred port group", async () => {
    const server = await listen(15120);
    try {
      const ports = await allocatePorts({
        instanceKey: "abcdef1234567890",
        slot: "alpha",
        stateDir,
        preferredPorts: { appPort: 15120, proxyPort: 15121, controlPort: 15122 },
        minPort: 15120,
        maxPort: 15140,
      });

      expect(ports).not.toEqual({ appPort: 15120, proxyPort: 15121, controlPort: 15122 });
      expect((ports.appPort - 15120) % 3).toBe(0);
    } finally {
      await close(server);
    }
  });

  test("prefers healthy status ports over drifted ports.json", async () => {
    stateDir.ensure();
    writeFileSync(
      stateDir.portsFile,
      JSON.stringify({ instanceKey: "abc123", appPort: 15130, proxyPort: 15131, controlPort: 15132 }),
      "utf-8",
    );
    writeFileSync(
      stateDir.statusFile,
      JSON.stringify({ instanceKey: "abc123", appPort: 15133, proxyPort: 15134, controlPort: 15135, pid: 42 }),
      "utf-8",
    );

    const server = await listenHealthz(15135, "abc123");
    try {
      const ports = await allocatePorts({ instanceKey: "abc123", slot: "alpha", stateDir });

      expect(ports).toEqual({ appPort: 15133, proxyPort: 15134, controlPort: 15135 });
      const persisted = JSON.parse(readFileSync(stateDir.portsFile, "utf-8"));
      expect(persisted).toMatchObject({ instanceKey: "abc123", appPort: 15133, proxyPort: 15134, controlPort: 15135 });
    } finally {
      await closeHttp(server);
    }
  });
});
