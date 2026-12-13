// CLH (Cloud Hypervisor) VM process management and API client.
//
// Manages CLH processes and virtiofsd for nix store / daemon sharing.
// Provides pause/resume/snapshot/restore/add-fs via CLH's HTTP API.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, rm, access, constants } from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import { log, waitFor, sleep } from "../shared/kube.js";

const COMPONENT = "pool-manager";

/** CID counter — monotonically increasing, unique per host. */
let nextCid = 100;

/** Configuration for a CLH VM. */
export interface VmConfig {
  kernelPath: string;
  initramfsPath: string;
  clhBinary: string;
  virtiofsdBinary: string;
  vcpus: number;
  memory: string; // e.g. "2G"
  workDir: string; // directory for sockets and state
}

/** Result of executing a command in a VM. */
export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Specification for a virtiofs mount in a pool VM. */
export interface MountSpec {
  tag: string;        // virtiofs tag
  hostPath: string;   // path on host
  mountPoint: string; // path inside VM
}

/** Request sent to the guest command agent via vsock. */
export interface ExecRequest {
  command: string[];
  env?: Record<string, string>;
  timeout?: number;
  mounts?: Record<string, string>; // tag → mountPoint (for guest-side mounting)
}

/** The VM never became usable, so nothing ran in it: safe to retry. */
export class VmUnavailableError extends Error {}

const CLH_TIMEOUT_MS = 30_000;

/**
 * How long a resumed guest gets to answer CONNECT on the command port. Its
 * init needs ~1.5 s after resume; one that hasn't answered in 30 s isn't
 * going to (2026-12: the old 50 x 5 s retry held a reconcile for 4m20s).
 */
export const VSOCK_CONNECT_DEADLINE_MS = 30_000;
/** One CONNECT attempt; a live guest without a listener refuses at once. */
export const VSOCK_ATTEMPT_TIMEOUT_MS = 5_000;
const VSOCK_RETRY_DELAY_MS = 200;
/** Serial console bytes kept per VM for failure reports. */
const CONSOLE_TAIL_BYTES = 8192;

/**
 * Connect to a guest vsock port via CLH's hybrid vsock CONNECT protocol:
 * connect to the main vsock unix socket, send "CONNECT <port>\n", wait for
 * "OK <local_port>\n"; the connection is then bridged to the guest port.
 */
export function vsockConnect(vsockSocket: string, port: number, timeoutMs = VSOCK_ATTEMPT_TIMEOUT_MS): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection({ path: vsockSocket });
    let response = "";
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      reject(err);
    };

    const timer = setTimeout(() => fail(new Error(`vsock CONNECT ${port} timed out`)), timeoutMs);

    conn.on("connect", () => {
      conn.write(`CONNECT ${port}\n`);
    });

    const onData = (chunk: Buffer) => {
      response += chunk.toString();
      const newlineIdx = response.indexOf("\n");
      if (newlineIdx === -1) return;
      const line = response.slice(0, newlineIdx).trim();
      if (!line.startsWith("OK")) {
        fail(new Error(`vsock CONNECT ${port} rejected: ${line}`));
        return;
      }
      settled = true;
      clearTimeout(timer);
      conn.removeListener("data", onData);
      conn.removeAllListeners("error");
      conn.removeAllListeners("close");
      conn.pause();
      // Bytes after the OK line belong to the caller: hand them back.
      const remaining = response.slice(newlineIdx + 1);
      if (remaining) conn.unshift(Buffer.from(remaining));
      resolve(conn);
    };
    conn.on("data", onData);
    conn.on("error", (err) => fail(new Error(`vsock CONNECT ${port} error: ${err.message}`)));
    conn.on("close", () => fail(new Error(`vsock CONNECT ${port} closed before OK`)));
  });
}

/**
 * CONNECT with retries until the guest listener answers or the deadline
 * passes. Past the deadline nothing ran in the VM: VmUnavailableError.
 */
export async function connectGuest(
  vsockSocket: string,
  port: number,
  deadlineMs = VSOCK_CONNECT_DEADLINE_MS,
  attemptMs = VSOCK_ATTEMPT_TIMEOUT_MS,
): Promise<net.Socket> {
  const end = Date.now() + deadlineMs;
  let attempts = 0;
  let last = "";
  for (;;) {
    const left = end - Date.now();
    if (left <= 0) {
      throw new VmUnavailableError(
        `guest command port ${port} not answering after ${deadlineMs}ms (${attempts} CONNECT attempts, last: ${last})`,
      );
    }
    attempts++;
    try {
      return await vsockConnect(vsockSocket, port, Math.min(attemptMs, left));
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await sleep(Math.min(VSOCK_RETRY_DELAY_MS, Math.max(0, end - Date.now())));
  }
}

/**
 * Send the request over a connected command channel and read the one-line
 * JSON result. Settles exactly once: a result, a timeout, a socket error,
 * or the guest closing the connection without a result (the command agent
 * died; whether the command ran is unknown, so this is not a
 * VmUnavailableError).
 */
export function runOnChannel(conn: net.Socket, request: ExecRequest, timeoutMs: number): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve, reject) => {
    let data = "";
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      fn();
    };

    const timer = setTimeout(
      () => settle(() => reject(new Error(`exec timed out after ${timeoutMs}ms`))),
      timeoutMs,
    );

    conn.on("data", (chunk) => {
      data += chunk.toString();
      const newlineIdx = data.indexOf("\n");
      if (newlineIdx === -1) return;
      const line = data.slice(0, newlineIdx);
      settle(() => {
        try {
          resolve(JSON.parse(line) as ExecResult);
        } catch {
          reject(new Error(`invalid JSON from guest: ${line.slice(0, 500)}`));
        }
      });
    });

    conn.on("error", (err) => settle(() => reject(new Error(`vsock connection error: ${err.message}`))));

    conn.on("close", () => settle(() => {
      const rest = data.trim();
      if (!rest) {
        reject(new Error("guest closed the command channel without a result"));
        return;
      }
      try {
        resolve(JSON.parse(rest) as ExecResult);
      } catch {
        reject(new Error(`incomplete response from guest: ${rest.slice(0, 500)}`));
      }
    }));

    conn.write(JSON.stringify(request) + "\n");
    conn.resume();
  });
}

/**
 * Make an HTTP request to CLH's unix socket API.
 * CLH exposes its API on a unix socket at <workDir>/clh-api.sock.
 * A CLH that stops answering (seen on vm.resume) must fail the request:
 * without a timeout the slot and its caller wait forever.
 */
export function clhRequest(
  socketPath: string,
  method: string,
  path: string,
  body?: object,
  timeoutMs = CLH_TIMEOUT_MS,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const encoded = body ? JSON.stringify(body) : undefined;
    const headers: Record<string, string> = {};
    if (encoded) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(encoded).toString();
    }

    const opts: http.RequestOptions = {
      socketPath,
      method,
      path,
      // CLH uses micro-http (from Firecracker) which doesn't support
      // chunked transfer encoding or HTTP/1.1 keep-alive.
      agent: false,
      headers,
    };

    const req = http.request(opts, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk as Buffer));
      res.on("end", () => {
        resolve({
          status: res.statusCode || 0,
          body: Buffer.concat(chunks).toString(),
        });
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`CLH ${method} ${path} timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (encoded) req.write(encoded);
    req.end();
  });
}

/** Managed child process with cleanup. */
interface ManagedProcess {
  process: ChildProcess;
  label: string;
}

/**
 * VmInstance manages the lifecycle of a single CLH VM:
 * - CLH process
 * - virtiofsd instances (nix store + nix-daemon socket sharing)
 */
export class VmInstance {
  private cid: number;
  private processes: ManagedProcess[] = [];
  private clhApiSocket: string;
  private vsockSocket: string;
  private destroyed = false;
  /** Last CONSOLE_TAIL_BYTES of CLH stdout (the guest serial console). */
  private console: Buffer[] = [];
  private consoleBytes = 0;

  constructor(
    private config: VmConfig,
    private slotId: string,
  ) {
    this.cid = nextCid++;
    this.clhApiSocket = `${config.workDir}/${slotId}/clh-api.sock`;
    this.vsockSocket = `${config.workDir}/${slotId}/vsock.sock`;
  }

  get apiSocket(): string {
    return this.clhApiSocket;
  }

  get vsock(): string {
    return this.vsockSocket;
  }

  /**
   * Boot a template VM (no virtiofs, no vsock). Used once to create the
   * golden snapshot. Guest init mounts proc/sys/dev and then sleeps.
   * vsock is hotplugged per-slot after restore (snapshot can't contain
   * vsock because the socket path is baked in and must differ per slot).
   */
  async bootTemplate(): Promise<void> {
    const slotDir = `${this.config.workDir}/${this.slotId}`;
    await mkdir(slotDir, { recursive: true });

    // Clean stale sockets
    await this.cleanSockets();

    // Start CLH with kernel + initramfs only — NO --fs, NO --vsock.
    // vsock is hotplugged per-slot after restore because the socket path
    // is embedded in the snapshot and must be unique per concurrent VM.
    this.spawnProcess(this.config.clhBinary, [
      "--kernel", this.config.kernelPath,
      "--initramfs", this.config.initramfsPath,
      "--cpus", `boot=${this.config.vcpus}`,
      "--memory", `size=${this.config.memory},shared=on`,
      "--cmdline", "console=ttyS0 quiet",
      "--console", "null",
      "--serial", "tty",
      "--api-socket", this.clhApiSocket,
    ], "clh-template");

    // Wait for CLH API to be ready
    const apiReady = await waitFor(
      () => this.isApiReady(),
      200,
      15_000,
    );
    if (!apiReady) {
      throw new Error("CLH API not ready after 15s");
    }

    // Wait for guest init to complete basic mounts.
    // The guest mounts proc/sys/dev/tmpfs then enters a sleep loop.
    // This takes <500ms but we give it 3s to be safe.
    await waitFor(
      () => this.isVmRunning(),
      200,
      5_000,
    );
    // Extra delay for init script to finish mounting
    await sleep(2000);

    log(COMPONENT, `template VM booted (cid=${this.cid})`, this.slotId);
  }

  /**
   * Pause the VM via CLH API.
   */
  async pause(): Promise<void> {
    const resp = await clhRequest(this.clhApiSocket, "PUT", "/api/v1/vm.pause");
    if (resp.status !== 204 && resp.status !== 200) {
      throw new Error(`pause failed: ${resp.status} ${resp.body}`);
    }

    // Wait for VM to reach Paused state (CLH processes pause asynchronously)
    const paused = await waitFor(
      () => this.isVmInState("Paused"),
      100,
      10_000,
    );
    if (!paused) {
      throw new Error("VM did not reach Paused state after 10s");
    }
    log(COMPONENT, "VM paused", this.slotId);
  }

  /**
   * Snapshot the VM to a directory.
   */
  async snapshot(destDir: string): Promise<void> {
    await mkdir(destDir, { recursive: true });
    const resp = await clhRequest(this.clhApiSocket, "PUT", "/api/v1/vm.snapshot", {
      destination_url: `file://${destDir}`,
    });
    if (resp.status !== 204 && resp.status !== 200) {
      throw new Error(`snapshot failed: ${resp.status} ${resp.body}`);
    }
    log(COMPONENT, `VM snapshot saved to ${destDir}`, this.slotId);
  }

  /**
   * Restore a VM from a snapshot directory.
   * Starts a new CLH process with --restore.
   */
  async restoreFromSnapshot(snapshotDir: string): Promise<void> {
    const slotDir = `${this.config.workDir}/${this.slotId}`;
    await mkdir(slotDir, { recursive: true });
    await this.cleanSockets();

    this.spawnProcess(this.config.clhBinary, [
      "--api-socket", this.clhApiSocket,
      "--restore", `source_url=file://${snapshotDir}`,
    ], "clh-restore");

    // Wait for CLH API
    const apiReady = await waitFor(
      () => this.isApiReady(),
      200,
      15_000,
    );
    if (!apiReady) {
      throw new Error("CLH API not ready after restore (15s)");
    }

    log(COMPONENT, `VM restored from snapshot (cid=${this.cid})`, this.slotId);
  }

  /**
   * Start virtiofsd for sharing /nix/store (read-only).
   * Must be called before hotplugging the virtiofs device.
   */
  async startVirtiofsd(tag: string, sharedDir: string): Promise<string> {
    const slotDir = `${this.config.workDir}/${this.slotId}`;
    const virtiofsdSocket = `${slotDir}/virtiofsd-${tag}.sock`;

    // Clean stale socket
    try { await rm(virtiofsdSocket, { force: true }); } catch {}

    this.spawnProcess(this.config.virtiofsdBinary, [
      `--socket-path=${virtiofsdSocket}`,
      `--shared-dir=${sharedDir}`,
      "--cache=auto",
      "--sandbox=none",
    ], `virtiofsd-${tag}`);

    // Wait for socket
    const ready = await waitFor(
      async () => {
        try {
          await access(virtiofsdSocket, constants.F_OK);
          return true;
        } catch { return false; }
      },
      200,
      10_000,
    );
    if (!ready) {
      throw new Error(`virtiofsd socket not ready after 10s: ${virtiofsdSocket}`);
    }

    log(COMPONENT, `virtiofsd started (tag=${tag}, dir=${sharedDir})`, this.slotId);
    return virtiofsdSocket;
  }

  /**
   * Hotplug a virtiofs device into the running VM.
   */
  async addFs(tag: string, virtiofsdSocket: string): Promise<void> {
    const resp = await clhRequest(this.clhApiSocket, "PUT", "/api/v1/vm.add-fs", {
      tag,
      socket: virtiofsdSocket,
      num_queues: 1,
      queue_size: 1024,
    });
    if (resp.status !== 204 && resp.status !== 200) {
      throw new Error(`add-fs failed: ${resp.status} ${resp.body}`);
    }
    log(COMPONENT, `virtiofs hotplugged (tag=${tag})`, this.slotId);
  }

  /**
   * Hotplug a vsock device into the running/paused VM.
   * Must be called after restore — vsock is not part of the template snapshot.
   */
  async addVsock(): Promise<void> {
    const resp = await clhRequest(this.clhApiSocket, "PUT", "/api/v1/vm.add-vsock", {
      cid: this.cid,
      socket: this.vsockSocket,
    });
    if (resp.status !== 204 && resp.status !== 200) {
      throw new Error(`add-vsock failed: ${resp.status} ${resp.body}`);
    }
    log(COMPONENT, `vsock hotplugged (cid=${this.cid})`, this.slotId);
  }

  /**
   * Resume a paused VM.
   */
  async resume(): Promise<void> {
    const resp = await clhRequest(this.clhApiSocket, "PUT", "/api/v1/vm.resume");
    if (resp.status !== 204 && resp.status !== 200) {
      throw new Error(`resume failed: ${resp.status} ${resp.body}`);
    }
    log(COMPONENT, "VM resumed", this.slotId);
  }

  /**
   * Execute a command in the guest via vsock command channel (port 6001).
   *
   * CLH's hybrid vsock uses a CONNECT protocol for host→guest connections:
   * 1. Connect to the main vsock unix socket
   * 2. Send "CONNECT <port>\n"
   * 3. Receive "OK <local_port>\n"
   * 4. Connection is now bridged to the guest's vsock port
   */
  async exec(request: ExecRequest): Promise<ExecResult> {
    // Wait for the main vsock socket to be available
    const socketReady = await waitFor(
      async () => {
        try {
          await access(this.vsockSocket, constants.F_OK);
          return true;
        } catch { return false; }
      },
      200,
      5_000,
    );
    if (!socketReady) {
      throw new VmUnavailableError(`vsock socket not ready: ${this.vsockSocket}`);
    }

    let conn: net.Socket;
    try {
      conn = await connectGuest(this.vsockSocket, 6001);
    } catch (err) {
      this.reportConsole("guest never answered on the command port");
      throw err;
    }
    log(COMPONENT, "vsock CONNECT 6001 succeeded", this.slotId);

    try {
      const result = await runOnChannel(conn, request, (request.timeout ?? 120_000) + 5_000);
      // The guest init notes recoveries (PCI rescans for lost hotplugs).
      const notes = this.consoleTail().split("\n").filter((l) => l.includes("pool-init:"));
      if (notes.length > 0) log(COMPONENT, `guest init: ${notes.map((l) => l.trim()).join(" / ")}`, this.slotId);
      return result;
    } catch (err) {
      this.reportConsole(err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  /** The tail of the guest's serial console (kernel messages: oopses, panics). */
  consoleTail(): string {
    return Buffer.concat(this.console).toString("utf-8");
  }

  private reportConsole(why: string): void {
    const tail = this.consoleTail().trim();
    log(COMPONENT, `${why}; guest console tail: ${tail ? `\n${tail}` : "(empty)"}`, this.slotId);
  }

  /**
   * Destroy the VM and all associated processes.
   */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    for (const { process: proc, label } of this.processes) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Already dead
      }
    }
    this.processes = [];

    log(COMPONENT, "VM destroyed", this.slotId);
  }

  /** Check if the CLH API socket is responding. */
  private async isApiReady(): Promise<boolean> {
    try {
      const resp = await clhRequest(this.clhApiSocket, "GET", "/api/v1/vmm.ping");
      return resp.status === 200;
    } catch {
      return false;
    }
  }

  /** Check if the VM is in a specific state via CLH API. */
  private async isVmInState(state: string): Promise<boolean> {
    try {
      const resp = await clhRequest(this.clhApiSocket, "GET", "/api/v1/vm.info");
      if (resp.status === 200) {
        const info = JSON.parse(resp.body);
        return info.state === state;
      }
      return false;
    } catch {
      return false;
    }
  }

  /** Check if the VM is in Running state via CLH API. */
  private async isVmRunning(): Promise<boolean> {
    return this.isVmInState("Running");
  }

  /** Clean stale socket files. */
  private async cleanSockets(): Promise<void> {
    try { await rm(this.clhApiSocket, { force: true }); } catch {}
    try { await rm(this.vsockSocket, { force: true }); } catch {}
  }

  /** Spawn a child process and track it for cleanup. */
  private spawnProcess(command: string, args: string[], label: string): ChildProcess {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached: false,
    });

    // stdout is the guest serial console (--serial tty). Always drain it:
    // an unread pipe fills up and blocks CLH, and with it the guest.
    if (label.startsWith("clh")) {
      child.stdout?.on("data", (data: Buffer) => {
        this.console.push(data);
        this.consoleBytes += data.length;
        while (this.consoleBytes > CONSOLE_TAIL_BYTES && this.console.length > 1) {
          this.consoleBytes -= this.console.shift()!.length;
        }
      });
    } else {
      child.stdout?.resume();
    }

    child.stderr?.on("data", (data: Buffer) => {
      const msg = data.toString().trim();
      if (msg) log(COMPONENT, `${label} stderr: ${msg}`, this.slotId);
    });

    child.on("error", (err) => {
      log(COMPONENT, `${label} error: ${err.message}`, this.slotId);
    });

    child.on("exit", (code, signal) => {
      if (!this.destroyed) {
        log(COMPONENT, `${label} exited (code=${code} signal=${signal})`, this.slotId);
      }
    });

    this.processes.push({ process: child, label });
    return child;
  }
}
