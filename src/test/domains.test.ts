// Tests for the SeedDomain failure/backoff state logic.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { failedStatus, isDue, retryDelayMs, zoneReadyStatus } from "../controller/domains.js";
import type { SeedDomainStatus } from "../shared/types.js";

const NOW = new Date("2026-11-30T12:00:00.000Z");

function makeStatus(overrides?: Partial<SeedDomainStatus>): SeedDomainStatus {
  return {
    phase: "Pending",
    registered: false,
    nsConfigured: false,
    zoneReady: false,
    message: "",
    lastSyncedAt: NOW.toISOString(),
    ...overrides,
  };
}

describe("retryDelayMs", () => {
  it("starts at 30s and doubles", () => {
    assert.equal(retryDelayMs(1), 30_000);
    assert.equal(retryDelayMs(2), 60_000);
    assert.equal(retryDelayMs(3), 120_000);
  });

  it("caps at 1h", () => {
    assert.equal(retryDelayMs(8), 3_600_000);
    assert.equal(retryDelayMs(100), 3_600_000);
  });
});

describe("failedStatus", () => {
  it("waits at least a registrar's Retry-After", () => {
    const s = failedStatus(makeStatus({ phase: "Registered" }), "rate limited", NOW, 600_000);
    assert.equal(s.retryAt, new Date(NOW.getTime() + 600_000).toISOString());
    const t = failedStatus(makeStatus({ phase: "Registered" }), "rate limited", NOW, 1_000);
    assert.equal(t.retryAt, new Date(NOW.getTime() + 30_000).toISOString(), "backoff wins when longer");
  });

  it("is Error for a domain that never reached ZoneReady", () => {
    const s = failedStatus(makeStatus({ phase: "Registered" }), "boom", NOW);
    assert.equal(s.phase, "Error");
    assert.equal(s.zoneReady, false);
    assert.equal(s.message, "boom");
  });

  it("is Degraded for a provisioned domain and keeps zoneReady", () => {
    const s = failedStatus(makeStatus({
      phase: "ZoneReady",
      zoneReady: true,
      provisionedAt: "2026-03-30T00:00:00.000Z",
    }), "zone check failed", NOW);
    assert.equal(s.phase, "Degraded");
    assert.equal(s.zoneReady, true);
    assert.equal(s.provisionedAt, "2026-03-30T00:00:00.000Z");
  });

  it("stays Degraded on repeated failures with growing backoff", () => {
    const first = failedStatus(makeStatus({ phase: "ZoneReady", zoneReady: true, provisionedAt: "x" }), "a", NOW);
    const second = failedStatus(first, "b", NOW);
    assert.equal(second.phase, "Degraded");
    assert.equal(first.failures, 1);
    assert.equal(second.failures, 2);
    assert.equal(first.retryAt, new Date(NOW.getTime() + 30_000).toISOString());
    assert.equal(second.retryAt, new Date(NOW.getTime() + 60_000).toISOString());
  });
});

describe("zoneReadyStatus", () => {
  it("sets provisionedAt once and clears failure tracking", () => {
    const s = zoneReadyStatus(makeStatus({ phase: "Delegated", failures: 4, retryAt: "x", message: "old" }), NOW);
    assert.equal(s.phase, "ZoneReady");
    assert.equal(s.zoneReady, true);
    assert.equal(s.provisionedAt, NOW.toISOString());
    assert.equal(s.failures, 0);
    assert.equal(s.retryAt, undefined);
    assert.equal(s.message, "");
  });

  it("keeps the original provisionedAt on recovery", () => {
    const s = zoneReadyStatus(makeStatus({ phase: "Degraded", provisionedAt: "2026-03-30T00:00:00.000Z" }), NOW);
    assert.equal(s.provisionedAt, "2026-03-30T00:00:00.000Z");
  });
});

describe("isDue", () => {
  it("runs new and in-progress domains", () => {
    assert.equal(isDue(undefined, NOW), true);
    assert.equal(isDue(makeStatus({ phase: "Registered" }), NOW), true);
  });

  it("refreshes ZoneReady domains once a day", () => {
    const fresh = makeStatus({ phase: "ZoneReady", zoneReady: true, lastSyncedAt: new Date(NOW.getTime() - 3_600_000).toISOString() });
    const stale = makeStatus({ phase: "ZoneReady", zoneReady: true, lastSyncedAt: new Date(NOW.getTime() - 86_400_000).toISOString() });
    assert.equal(isDue(fresh, NOW), false);
    assert.equal(isDue(stale, NOW), true);
  });

  it("waits for retryAt on Error and Degraded", () => {
    const later = new Date(NOW.getTime() + 1000).toISOString();
    const earlier = new Date(NOW.getTime() - 1000).toISOString();
    for (const phase of ["Error", "Degraded"] as const) {
      assert.equal(isDue(makeStatus({ phase, retryAt: later }), NOW), false);
      assert.equal(isDue(makeStatus({ phase, retryAt: earlier }), NOW), true);
      assert.equal(isDue(makeStatus({ phase }), NOW), true);
    }
  });
});
