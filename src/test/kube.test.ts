// Tests for shared/kube.ts — namespace derivation, generation hashing, waitFor.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { deriveNamespace, deriveNamespaceFromIdentity, computeGeneration, waitFor, retryAfterMs, withApiRetry, TransientApiError, singlePass } from "../shared/kube.js";
import { ipnsCidFromSshPubkey } from "../shared/identity.js";

describe("deriveNamespace", () => {
  it("matches bash implementation for github:loomtex/seed", () => {
    // Known test vector from production: verified on seed-dfw-1
    const ns = deriveNamespace("github:loomtex/seed");
    assert.equal(ns, "s-gaydazldmnsg");
  });

  it("produces valid k8s namespace names", () => {
    const ns = deriveNamespace("github:example/repo");
    // k8s namespace: lowercase alphanumeric + hyphens, max 63 chars
    assert.match(ns, /^s-[a-z2-7]{12}$/);
  });

  it("is deterministic", () => {
    const a = deriveNamespace("github:foo/bar");
    const b = deriveNamespace("github:foo/bar");
    assert.equal(a, b);
  });

  it("produces different namespaces for different URIs", () => {
    const a = deriveNamespace("github:foo/bar");
    const b = deriveNamespace("github:foo/baz");
    assert.notEqual(a, b);
  });

  it("handles URIs with paths", () => {
    const ns = deriveNamespace("github:org/repo/subdir");
    assert.match(ns, /^s-[a-z2-7]{12}$/);
  });

  it("handles empty string (edge case)", () => {
    const ns = deriveNamespace("");
    assert.match(ns, /^s-[a-z2-7]{12}$/);
  });
});

describe("deriveNamespaceFromIdentity", () => {
  it("produces valid k8s namespace names", () => {
    const cid = ipnsCidFromSshPubkey(
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHqBMzJB3voP6acB2DdfTb+n3vL8yCvD2A1u+9v6rUHQ test",
    );
    const ns = deriveNamespaceFromIdentity(cid);
    assert.match(ns, /^s-[a-z2-7]{12}$/);
  });

  it("is deterministic", () => {
    const cid = "k51qzi5uqu5dlvj2bv6iu53wsol2iy5hdaltiiyr0gcpn8ogz5syi3ubtz8lka";
    const a = deriveNamespaceFromIdentity(cid);
    const b = deriveNamespaceFromIdentity(cid);
    assert.equal(a, b);
  });

  it("produces different namespace than URI-based derivation", () => {
    // The identity-derived namespace should differ from URI-derived
    const cid = ipnsCidFromSshPubkey(
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHqBMzJB3voP6acB2DdfTb+n3vL8yCvD2A1u+9v6rUHQ test",
    );
    const identityNs = deriveNamespaceFromIdentity(cid);
    const uriNs = deriveNamespace("github:loomtex/seed");
    assert.notEqual(identityNs, uriNs);
  });

  it("different CIDs produce different namespaces", () => {
    const cid1 = "k51qzi5uqu5dlvj2bv6iu53wsol2iy5hdaltiiyr0gcpn8ogz5syi3ubtz8lka";
    const cid2 = "k51qzi5uqu5dggpc3lnx10r5pgfohlbzrkj5p49q7dqevbvoeyyimhqt1dq8qa";
    assert.notEqual(
      deriveNamespaceFromIdentity(cid1),
      deriveNamespaceFromIdentity(cid2),
    );
  });
});

describe("computeGeneration", () => {
  it("produces a 12-char hex hash", () => {
    const gen = computeGeneration(
      new Map([["web", "/nix/store/abc-seed-web"]]),
    );
    assert.match(gen, /^[0-9a-f]{12}$/);
  });

  it("is deterministic", () => {
    const instances = new Map([
      ["dns", "/nix/store/dns-image"],
      ["web", "/nix/store/web-image"],
    ]);
    const a = computeGeneration(instances);
    const b = computeGeneration(instances);
    assert.equal(a, b);
  });

  it("sorts by instance name", () => {
    // Order of insertion shouldn't matter
    const a = computeGeneration(
      new Map([
        ["web", "/nix/store/web"],
        ["dns", "/nix/store/dns"],
      ]),
    );
    const b = computeGeneration(
      new Map([
        ["dns", "/nix/store/dns"],
        ["web", "/nix/store/web"],
      ]),
    );
    assert.equal(a, b);
  });

  it("changes when an image path changes", () => {
    const a = computeGeneration(
      new Map([["web", "/nix/store/old-image"]]),
    );
    const b = computeGeneration(
      new Map([["web", "/nix/store/new-image"]]),
    );
    assert.notEqual(a, b);
  });

  it("changes when an instance is added", () => {
    const a = computeGeneration(
      new Map([["web", "/nix/store/web"]]),
    );
    const b = computeGeneration(
      new Map([
        ["web", "/nix/store/web"],
        ["dns", "/nix/store/dns"],
      ]),
    );
    assert.notEqual(a, b);
  });

  it("handles empty map", () => {
    const gen = computeGeneration(new Map());
    assert.match(gen, /^[0-9a-f]{12}$/);
  });
});

describe("waitFor", () => {
  it("returns true when condition is immediately met", async () => {
    const result = await waitFor(async () => true, 10, 100);
    assert.equal(result, true);
  });

  it("returns false on timeout", async () => {
    const result = await waitFor(async () => false, 10, 50);
    assert.equal(result, false);
  });

  it("polls until condition is met", async () => {
    let count = 0;
    const result = await waitFor(
      async () => {
        count++;
        return count >= 3;
      },
      10,
      1000,
    );
    assert.equal(result, true);
    assert.ok(count >= 3, `expected at least 3 calls, got ${count}`);
  });

  it("respects timeout even with slow condition", async () => {
    const start = Date.now();
    const result = await waitFor(
      async () => {
        await new Promise((r) => setTimeout(r, 20));
        return false;
      },
      10,
      80,
    );
    const elapsed = Date.now() - start;
    assert.equal(result, false);
    assert.ok(elapsed < 500, `took too long: ${elapsed}ms`);
  });
});

describe("retryAfterMs", () => {
  // Shape of the apiserver's 429 as @kubernetes/client-node reports it.
  const reinit = {
    code: 429,
    body: JSON.stringify({ kind: "Status", status: "Failure", message: "storage is (re)initializing",
      reason: "TooManyRequests", details: { retryAfterSeconds: 1 }, code: 429 }),
    headers: { "retry-after": "1" },
  };

  it("reads the Retry-After header", () => {
    assert.equal(retryAfterMs({ ...reinit, headers: { "retry-after": "3" } }), 3000);
  });

  it("falls back to the Status body's retryAfterSeconds", () => {
    assert.equal(retryAfterMs({ ...reinit, headers: {} }), 1000);
  });

  it("is undefined when the server said nothing", () => {
    assert.equal(retryAfterMs({ code: 500, body: "oops" }), undefined);
    assert.equal(retryAfterMs(new Error("x")), undefined);
  });
});

describe("withApiRetry", () => {
  it("retries a 429 and returns the eventual result", async () => {
    let n = 0;
    const out = await withApiRetry("test", async () => {
      if (n++ === 0) throw { code: 429, headers: { "retry-after": "0" } };
      return "ok";
    });
    assert.equal(out, "ok");
    assert.equal(n, 2);
  });

  it("waits for a Retry-After longer than its backoff step, within the budget", async () => {
    let n = 0;
    await assert.rejects(withApiRetry("test", async () => {
      n++;
      throw { code: 429, headers: { "retry-after": "5" } };
    }, 3_000), TransientApiError);
    assert.equal(n, 1, "a 5 s Retry-After doesn't fit a 3 s budget, so no blind retry");
  });

  it("does not retry a non-retryable error", async () => {
    let n = 0;
    await assert.rejects(withApiRetry("test", async () => { n++; throw { code: 422 }; }), (e: { code?: number }) => e.code === 422);
    assert.equal(n, 1);
  });
});

describe("singlePass", () => {
  /** A pass that blocks until released, recording when passes start and end. */
  function gatedPass() {
    const events: string[] = [];
    const gates: Array<() => void> = [];
    let n = 0;
    const pass = async () => {
      const id = ++n;
      events.push(`start ${id}`);
      await new Promise<void>((resolve) => gates.push(resolve));
      events.push(`end ${id}`);
    };
    const release = async () => {
      // let the pass reach its gate, then open the oldest one
      for (let i = 0; i < 5 && gates.length === 0; i++) await new Promise((r) => setImmediate(r));
      gates.shift()?.();
      await new Promise((r) => setImmediate(r));
    };
    return { pass, events, release };
  }

  it("never runs two passes at once; calls during a pass coalesce into one rerun", async () => {
    const { pass, events, release } = gatedPass();
    const run = singlePass(pass);
    const first = run();
    run(); run(); run(); // three triggers mid-pass
    await release();     // pass 1 ends, the one queued rerun starts
    assert.deepEqual(events, ["start 1", "end 1", "start 2"]);
    await release();
    await first;
    assert.deepEqual(events, ["start 1", "end 1", "start 2", "end 2"]);
  });

  it("runs a fresh pass for a call after the previous one finished", async () => {
    const { pass, events, release } = gatedPass();
    const run = singlePass(pass);
    const a = run(); await release(); await a;
    const b = run(); await release(); await b;
    assert.deepEqual(events, ["start 1", "end 1", "start 2", "end 2"]);
  });

  it("a pass that throws doesn't drop the queued rerun or leave it stuck", async () => {
    let n = 0;
    let release!: () => void;
    const run = singlePass(async () => {
      n++;
      if (n === 1) {
        await new Promise<void>((r) => { release = r; });
        throw new Error("boom");
      }
    });
    const p = run();
    await new Promise((r) => setImmediate(r));
    run();               // queued during pass 1
    release();
    await p;             // settles (doesn't reject) after the rerun
    assert.equal(n, 2);
    await run();         // not stuck in "running"
    assert.equal(n, 3);
  });
});
