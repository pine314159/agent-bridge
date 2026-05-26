import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import type { StateDirResolver } from "./state-dir";

export interface PortGroup {
  appPort: number;
  proxyPort: number;
  controlPort: number;
}

export interface PersistedPortGroup extends PortGroup {
  instanceKey?: string;
}

interface PersistedStatusPorts extends PersistedPortGroup {
  pid?: number;
}

export interface PortAllocatorOptions {
  instanceKey: string;
  slot: string;
  stateDir: StateDirResolver;
  preferredPorts?: PortGroup;
  minPort?: number;
  maxPort?: number;
}

const DEFAULT_MIN_PORT = 46_000;
const DEFAULT_MAX_PORT = 59_999;
const PORT_GROUP_SIZE = 3;

export async function allocatePorts(options: PortAllocatorOptions): Promise<PortGroup> {
  const statusPorts = readStatusPorts(options.stateDir);
  if (statusPorts && statusPorts.instanceKey === options.instanceKey) {
    if (await isInstanceHealthy(statusPorts.controlPort, options.instanceKey)) {
      persistPorts(options.stateDir, options.instanceKey, statusPorts);
      return statusPorts;
    }
  }

  const persisted = readPersistedPorts(options.stateDir);
  if (persisted && persisted.instanceKey === options.instanceKey) {
    if (await canUsePortGroup(persisted, options.instanceKey)) {
      return persisted;
    }
  }

  const preferred = options.preferredPorts;
  if (preferred && await arePortsAvailable(preferred)) {
    persistPorts(options.stateDir, options.instanceKey, preferred);
    return preferred;
  }

  const allocated = await probePortGroups(options);
  persistPorts(options.stateDir, options.instanceKey, allocated);
  return allocated;
}

export function deriveBasePort(instanceKey: string, minPort = DEFAULT_MIN_PORT, maxPort = DEFAULT_MAX_PORT): number {
  const groupCount = Math.floor((maxPort - minPort + 1) / PORT_GROUP_SIZE);
  const hashPrefix = instanceKey.replace(/[^a-fA-F0-9]/g, "").slice(0, 8) || "0";
  const offset = Number.parseInt(hashPrefix, 16) % groupCount;
  return minPort + offset * PORT_GROUP_SIZE;
}

function readPersistedPorts(stateDir: StateDirResolver): PersistedPortGroup | null {
  try {
    if (!existsSync(stateDir.portsFile)) return null;
    const raw = JSON.parse(readFileSync(stateDir.portsFile, "utf-8"));
    if (!isValidPort(raw.appPort) || !isValidPort(raw.proxyPort) || !isValidPort(raw.controlPort)) {
      return null;
    }
    return {
      instanceKey: typeof raw.instanceKey === "string" ? raw.instanceKey : undefined,
      appPort: raw.appPort,
      proxyPort: raw.proxyPort,
      controlPort: raw.controlPort,
    };
  } catch {
    return null;
  }
}

function persistPorts(stateDir: StateDirResolver, instanceKey: string, ports: PortGroup): void {
  stateDir.ensure();
  writeFileSync(
    stateDir.portsFile,
    JSON.stringify({ instanceKey, ...ports }, null, 2) + "\n",
    "utf-8",
  );
}

async function canUsePortGroup(ports: PortGroup, instanceKey: string): Promise<boolean> {
  if (await isInstanceHealthy(ports.controlPort, instanceKey)) return true;
  return arePortsAvailable(ports);
}

async function probePortGroups(options: PortAllocatorOptions): Promise<PortGroup> {
  const minPort = options.minPort ?? DEFAULT_MIN_PORT;
  const maxPort = options.maxPort ?? DEFAULT_MAX_PORT;
  const groupCount = Math.floor((maxPort - minPort + 1) / PORT_GROUP_SIZE);
  const start = deriveBasePort(options.instanceKey, minPort, maxPort);

  for (let i = 0; i < groupCount; i++) {
    const base = minPort + ((((start - minPort) / PORT_GROUP_SIZE) + i) % groupCount) * PORT_GROUP_SIZE;
    const ports = { appPort: base, proxyPort: base + 1, controlPort: base + 2 };
    if (await arePortsAvailable(ports)) {
      return ports;
    }
  }

  throw new Error(
    `No available AgentBridge port group for slot "${options.slot}" in range ${minPort}-${maxPort}`,
  );
}

async function arePortsAvailable(ports: PortGroup): Promise<boolean> {
  const checks = await Promise.all([
    isPortAvailable(ports.appPort),
    isPortAvailable(ports.proxyPort),
    isPortAvailable(ports.controlPort),
  ]);
  return checks.every(Boolean);
}

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, "127.0.0.1");
  });
}

async function isInstanceHealthy(controlPort: number, instanceKey: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request({
      hostname: "127.0.0.1",
      port: controlPort,
      path: "/healthz",
      method: "GET",
      timeout: 500,
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(false);
        return;
      }

      let body = "";
      res.setEncoding("utf-8");
      res.on("data", (chunk) => {
        body += chunk;
        if (body.length > 16_384) {
          req.destroy();
          resolve(false);
        }
      });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body) as { instanceKey?: unknown };
          resolve(parsed.instanceKey === instanceKey);
        } catch {
          resolve(false);
        }
      });
    });

    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
    req.end();
  });
}

function isValidPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65_535;
}

function readStatusPorts(stateDir: StateDirResolver): PersistedStatusPorts | null {
  try {
    if (!existsSync(stateDir.statusFile)) return null;
    const raw = JSON.parse(readFileSync(stateDir.statusFile, "utf-8"));
    if (!isValidPort(raw.appPort) || !isValidPort(raw.proxyPort) || !isValidPort(raw.controlPort)) {
      return null;
    }
    return {
      instanceKey: typeof raw.instanceKey === "string" ? raw.instanceKey : undefined,
      appPort: raw.appPort,
      proxyPort: raw.proxyPort,
      controlPort: raw.controlPort,
      pid: typeof raw.pid === "number" ? raw.pid : undefined,
    };
  } catch {
    return null;
  }
}