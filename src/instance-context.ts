import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { platform } from "node:os";
import { ConfigService } from "./config-service";
import { allocatePorts, type PortGroup } from "./port-allocator";
import { StateDirResolver } from "./state-dir";

export interface ParsedSlotArgs {
  slot: string;
  restArgs: string[];
}

export interface InstanceContext {
  workspaceKey: string;
  workspaceHash: string;
  slot: string;
  instanceKey: string;
  stateDir: StateDirResolver;
  appPort: number;
  proxyPort: number;
  controlPort: number;
  logPrefix: string;
  env: NodeJS.ProcessEnv;
  usedLegacyPorts: boolean;
}

export interface ResolveInstanceContextOptions {
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_SLOT = "default";
const SLOT_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const GLOBAL_SLOT_NAMESPACE = "global";

export async function resolveInstanceContext(options: ResolveInstanceContextOptions = {}): Promise<InstanceContext> {
  const env = options.env ?? process.env;
  const cwd = resolve(options.cwd ?? process.cwd());
  const parsed = parseSlotArg(options.args ?? []);
  const slot = env.AGENTBRIDGE_SLOT ?? parsed.slot;
  validateSlot(slot);

  const workspaceKey = normalizeWorkspaceKey(env.AGENTBRIDGE_WORKSPACE_KEY ?? resolveWorkspace(cwd));
  const workspaceHash = env.AGENTBRIDGE_WORKSPACE_HASH ?? resolveSlotNamespaceHash();
  const instanceKey = env.AGENTBRIDGE_INSTANCE_KEY ?? stableHash(slot);
  const stateDir = new StateDirResolver(env.AGENTBRIDGE_STATE_DIR, { workspaceHash, slot });
  const config = new ConfigService(workspaceKey).loadOrDefault();
  const preferredPorts = getPreferredPorts(env, slot, config.codex);
  const ports = await allocatePorts({ instanceKey, slot, stateDir, preferredPorts });
  const usedLegacyPorts = slot === DEFAULT_SLOT
    && !hasExplicitPorts(env)
    && !!preferredPorts
    && ports.appPort === preferredPorts.appPort
    && ports.proxyPort === preferredPorts.proxyPort
    && ports.controlPort === preferredPorts.controlPort;

  return {
    workspaceKey,
    workspaceHash,
    slot,
    instanceKey,
    stateDir,
    appPort: ports.appPort,
    proxyPort: ports.proxyPort,
    controlPort: ports.controlPort,
    logPrefix: `[agentbridge:${slot}]`,
    usedLegacyPorts,
    env: {
      ...env,
      AGENTBRIDGE_SLOT: slot,
      AGENTBRIDGE_WORKSPACE_KEY: workspaceKey,
      AGENTBRIDGE_WORKSPACE_HASH: workspaceHash,
      AGENTBRIDGE_INSTANCE_KEY: instanceKey,
      AGENTBRIDGE_STATE_DIR: stateDir.rootDir,
      CODEX_WS_PORT: String(ports.appPort),
      CODEX_PROXY_PORT: String(ports.proxyPort),
      AGENTBRIDGE_CONTROL_PORT: String(ports.controlPort),
    },
  };
}

export function parseSlotArg(args: string[]): ParsedSlotArgs {
  const restArgs: string[] = [];
  let slot = DEFAULT_SLOT;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--slot") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(slotError("Slot value is required after --slot."));
      }
      validateSlot(value);
      slot = value;
      i += 1;
      continue;
    }

    if (arg.startsWith("--slot=")) {
      const value = arg.slice("--slot=".length);
      validateSlot(value);
      slot = value;
      continue;
    }

    restArgs.push(arg);
  }

  return { slot, restArgs };
}

export function validateSlot(slot: string): void {
  if (!SLOT_PATTERN.test(slot)) {
    throw new Error(slotError(`Invalid slot "${slot}".`));
  }
}

export function resolveWorkspace(cwd: string): string {
  let current = normalizeWorkspaceKey(cwd);
  while (true) {
    if (existsSync(resolve(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return normalizeWorkspaceKey(cwd);
    }
    current = parent;
  }
}

export function normalizeWorkspaceKey(workspacePath: string): string {
  const normalized = resolve(workspacePath);
  if (platform() !== "win32") {
    return normalized;
  }
  return normalized.replaceAll("/", "\\").toLowerCase();
}

export function stableHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function getPreferredPorts(
  env: NodeJS.ProcessEnv,
  slot: string,
  codexConfig: { appPort: number; proxyPort: number },
): PortGroup | undefined {
  if (hasExplicitPorts(env)) {
    return {
      appPort: parsePort(env.CODEX_WS_PORT, "CODEX_WS_PORT"),
      proxyPort: parsePort(env.CODEX_PROXY_PORT, "CODEX_PROXY_PORT"),
      controlPort: parsePort(env.AGENTBRIDGE_CONTROL_PORT, "AGENTBRIDGE_CONTROL_PORT"),
    };
  }

  if (slot === DEFAULT_SLOT) {
    return {
      appPort: codexConfig.appPort,
      proxyPort: codexConfig.proxyPort,
      controlPort: 4502,
    };
  }

  return undefined;
}

function hasExplicitPorts(env: NodeJS.ProcessEnv): boolean {
  return !!(env.CODEX_WS_PORT && env.CODEX_PROXY_PORT && env.AGENTBRIDGE_CONTROL_PORT);
}

function parsePort(value: string | undefined, name: string): number {
  const port = Number.parseInt(value ?? "", 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error(`Invalid ${name}: ${value}`);
  }
  return port;
}

function slotError(message: string): string {
  return `${message} Slot names must be 1-64 characters and may only contain letters, numbers, '.', '_' and '-'.`;
}

export function resolveSlotNamespaceHash(): string {
  return GLOBAL_SLOT_NAMESPACE;
}