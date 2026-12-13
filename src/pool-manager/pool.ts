// Snapshot pool lifecycle — manages a pool of warm CLH VM slots.
//
// On startup: boots a template VM, pauses it, takes a golden snapshot,
// then copies it to N slot directories.
//
// On each /exec request: picks an idle slot, restores from snapshot,
// resumes, hotplugs vsock + virtiofs (nix store, nix var, fetcher cache),
// runs the command, destroys, and refills the slot from the golden snapshot.

import { mkdir, rm, cp } from "node:fs/promises";
import { log, sleep } from "../shared/kube.js";
import { VmInstance, VmUnavailableError, type VmConfig, type MountSpec, type ExecRequest, type ExecResult } from "./vm.js";

const COMPONENT = "pool-manager";

/** Time between resuming a restored VM and hotplugging its devices. */
const CLOCK_SETTLE_MS = 250;

type SlotState = "idle" | "busy" | "restoring";

interface Slot {
  id: string;
  dir: string;
  state: SlotState;
  vm: VmInstance | null;
}

export interface PoolConfig extends VmConfig {
  poolSize: number;
  /**
   * Testing only: start from the golden snapshot already in workDir instead
   * of booting a new template (reproduces behaviour of hours-old snapshots
   * without waiting hours: copy one from a running pool's state dir).
   */
  reuseGolden?: boolean;
}

export interface PoolStatus {
  idle: number;
  busy: number;
  total: number;
  ready: boolean;
}

export class Pool {
  private goldenDir: string;
  private slots: Slot[] = [];
  private config: PoolConfig;
  private ready = false;
  private waiters: (() => void)[] = [];

  constructor(config: PoolConfig) {
    this.config = config;
    this.goldenDir = `${config.workDir}/golden`;

    for (let i = 0; i < config.poolSize; i++) {
      this.slots.push({
        id: `slot-${i}`,
        dir: `${config.workDir}/slot-${i}`,
        state: "idle",
        vm: null,
      });
    }
  }

  /**
   * Initialize the pool: boot template, snapshot, populate slots.
   */
  async start(): Promise<void> {
    log(COMPONENT, `starting pool (size=${this.config.poolSize})`);

    // Clean previous state
    for (const slot of this.slots) {
      await rm(slot.dir, { recursive: true, force: true });
    }
    if (this.config.reuseGolden) {
      log(COMPONENT, `reusing existing golden snapshot ${this.goldenDir} (SEED_POOL_REUSE_GOLDEN)`);
    } else {
      await this.makeGolden();
    }

    // Copy golden snapshot to each slot
    for (const slot of this.slots) {
      await this.refillSlot(slot);
    }

    this.ready = true;
    log(COMPONENT, `pool ready (${this.config.poolSize} slots)`);

    // Wake any waiters
    for (const resolve of this.waiters) {
      resolve();
    }
    this.waiters = [];
  }

  /** Boot the template VM, pause it, snapshot it to the golden directory. */
  private async makeGolden(): Promise<void> {
    await rm(this.goldenDir, { recursive: true, force: true });

    // 1. Boot template VM (no virtiofs)
    const template = new VmInstance(this.config, "template");
    try {
      await template.bootTemplate();

      // 2. Pause template
      await template.pause();

      // 3. Snapshot to golden directory
      await template.snapshot(this.goldenDir);
    } finally {
      // 4. Kill template VM
      template.destroy();
    }

    // Clean template work directory
    await rm(`${this.config.workDir}/template`, { recursive: true, force: true });
  }

  /**
   * Execute a command in a pool VM with the specified mounts.
   * Picks an idle slot, restores, starts virtiofsd per mount,
   * hotplugs, runs command, destroys, refills.
   */
  async exec(request: ExecRequest, mounts: MountSpec[]): Promise<ExecResult> {
    // Wait for an idle slot
    const slot = await this.acquireSlot();

    try {
      const vm = new VmInstance(this.config, slot.id);
      slot.vm = vm;

      try {
        // 1. Start virtiofsd for each mount
        const fsSockets: { tag: string; socket: string }[] = [];
        for (const mount of mounts) {
          const socket = await vm.startVirtiofsd(mount.tag, mount.hostPath);
          fsSockets.push({ tag: mount.tag, socket });
        }

        // 2. Restore CLH from slot's snapshot copy (VM starts paused)
        await vm.restoreFromSnapshot(slot.dir);

        // 3. Resume first and let the guest absorb its clock jump. The
        //    guest's monotonic clock (TSC) leaps forward by the snapshot's
        //    age at its first timer tick after resume. Devices hotplugged
        //    while paused raise their ACPI event right at resume; when the
        //    leap lands inside the event's AML loop, ACPICA aborts it as a
        //    30 s loop timeout (AE_AML_LOOP_TIMEOUT) and the guest never
        //    sees the devices (~1% of execs on hours-old snapshots,
        //    2026-12-13). The guest init polls every 100 ms, so a tick has
        //    passed well within CLOCK_SETTLE_MS.
        await vm.resume();
        await sleep(CLOCK_SETTLE_MS);

        // 4. Hotplug vsock + virtiofs devices into the running VM (not in
        //    the snapshot: per-slot paths). Guest phase 2 mounts nixstore,
        //    the command agent mounts the rest from request.mounts.
        await vm.addVsock();
        for (const { tag, socket } of fsSockets) {
          await vm.addFs(tag, socket);
        }
      } catch (err) {
        throw new VmUnavailableError(`VM setup failed: ${err instanceof Error ? err.message : err}`, { cause: err });
      }

      // 5. Build mount map for the guest command agent (excludes nixstore,
      //    which is mounted automatically by the init script)
      const guestMounts: Record<string, string> = {};
      for (const mount of mounts) {
        if (mount.tag !== "nixstore") {
          guestMounts[mount.tag] = mount.mountPoint;
        }
      }
      const execRequest: ExecRequest = {
        ...request,
        mounts: Object.keys(guestMounts).length > 0 ? guestMounts : undefined,
      };

      // 6. Execute command via vsock
      const result = await vm.exec(execRequest);

      return result;
    } finally {
      // 7. Destroy VM
      if (slot.vm) {
        slot.vm.destroy();
        slot.vm = null;
      }

      // 8. Refill slot from golden snapshot (async, don't block response)
      this.refillSlotAsync(slot);
    }
  }

  /**
   * Get pool status.
   */
  status(): PoolStatus {
    return {
      idle: this.slots.filter((s) => s.state === "idle").length,
      busy: this.slots.filter((s) => s.state === "busy").length,
      total: this.slots.length,
      ready: this.ready,
    };
  }

  /**
   * Destroy all active VMs and clean up.
   */
  async stop(): Promise<void> {
    log(COMPONENT, "stopping pool");
    for (const slot of this.slots) {
      if (slot.vm) {
        slot.vm.destroy();
        slot.vm = null;
      }
    }
    this.ready = false;
  }

  /** Acquire an idle slot, waiting if necessary. */
  private async acquireSlot(): Promise<Slot> {
    while (true) {
      const slot = this.slots.find((s) => s.state === "idle");
      if (slot) {
        slot.state = "busy";
        log(COMPONENT, `acquired ${slot.id}`, slot.id);
        return slot;
      }

      // Wait for a slot to become available
      log(COMPONENT, "all slots busy, waiting...");
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
  }

  /** Copy golden snapshot to slot directory. */
  private async refillSlot(slot: Slot): Promise<void> {
    slot.state = "restoring";
    await rm(slot.dir, { recursive: true, force: true });
    await cp(this.goldenDir, slot.dir, { recursive: true });
    slot.state = "idle";
    log(COMPONENT, `slot refilled from golden snapshot`, slot.id);

    // Wake any waiters
    const waiter = this.waiters.shift();
    if (waiter) waiter();
  }

  /** Refill a slot asynchronously, logging errors. */
  private refillSlotAsync(slot: Slot): void {
    this.refillSlot(slot).catch((err) => {
      log(COMPONENT, `error refilling ${slot.id}: ${err}`);
      // Mark as idle anyway so the pool doesn't deadlock
      slot.state = "idle";
      const waiter = this.waiters.shift();
      if (waiter) waiter();
    });
  }
}
