import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir, platform } from "node:os";

export interface StateDirInstanceScope {
  workspaceHash: string;
  slot: string;
}

/**
 * Resolves the shared runtime state directory for AgentBridge.
 *
 * macOS:  ~/Library/Application Support/AgentBridge
 * Linux:  ${XDG_STATE_HOME:-~/.local/state}/agentbridge
 * Override: AGENTBRIDGE_STATE_DIR env var
 *
 * This directory stores daemon pid, managed TUI pid, lock, status, ports, and logs.
 * It is NOT for project-level config (that lives in .agentbridge/).
 */
export class StateDirResolver {
  readonly rootDir: string;
  readonly workspaceHash?: string;
  readonly slot?: string;
  private readonly stateDir: string;

  constructor(envOverride?: string, instanceScope?: StateDirInstanceScope) {
    const override = envOverride ?? process.env.AGENTBRIDGE_STATE_DIR;
    if (override) {
      this.rootDir = override;
    } else if (platform() === "darwin") {
      this.rootDir = join(homedir(), "Library", "Application Support", "AgentBridge");
    } else {
      const xdgState = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
      this.rootDir = join(xdgState, "agentbridge");
    }

    this.workspaceHash = instanceScope?.workspaceHash;
    this.slot = instanceScope?.slot;
    if (instanceScope) {
      this.stateDir = join(this.rootDir, "instances", instanceScope.workspaceHash, instanceScope.slot);
    } else {
      this.stateDir = this.rootDir;
    }
  }

  /** Ensure the state directory exists. */
  ensure(): void {
    if (!existsSync(this.stateDir)) {
      mkdirSync(this.stateDir, { recursive: true });
    }
  }

  get dir(): string {
    return this.stateDir;
  }

  get pidFile(): string {
    return join(this.stateDir, "daemon.pid");
  }

  get tuiPidFile(): string {
    return join(this.stateDir, "codex-tui.pid");
  }

  get lockFile(): string {
    return join(this.stateDir, "daemon.lock");
  }

  get statusFile(): string {
    return join(this.stateDir, "status.json");
  }

  get portsFile(): string {
    return join(this.stateDir, "ports.json");
  }

  get logFile(): string {
    return join(this.stateDir, "agentbridge.log");
  }

  /**
   * Dedicated log for `agentbridge codex` wrapper.
   *
   * Separate from agentbridge.log so we can see the child codex TUI's
   * exit code, signal, runtime, args, and the last 64KB of its stderr
   * without it being drowned in daemon noise. Critical for diagnosing
   * silent exits (FatalExitRequest / ThreadClosed) where the TUI's
   * "ERROR:" line on stderr is normally lost to stdio inherit.
   */
  get codexWrapperLogFile(): string {
    return join(this.stateDir, "codex-wrapper.log");
  }

  get killedFile(): string {
    return join(this.stateDir, "killed");
  }
}
