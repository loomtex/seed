// Tests for DNS name ownership rules (records and SeedDomain claims).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  domainClaimViolations,
  isAtOrUnder,
  recordNameViolation,
  type DomainClaim,
} from "../controller/dns-names.js";

const INST = "seed.loom.farm";
const PLATFORM = "s-gaydazldmnsg";
const TENANT = "s-heytkndeme4t";

describe("isAtOrUnder", () => {
  it("matches the domain itself and subdomains, case- and dot-insensitively", () => {
    assert.equal(isAtOrUnder("loom.farm.", "loom.farm"), true);
    assert.equal(isAtOrUnder("Silo.Loom.Farm", "loom.farm."), true);
    assert.equal(isAtOrUnder("*.loom.farm.", "loom.farm"), true);
  });

  it("doesn't match on a shared suffix that isn't a label boundary", () => {
    assert.equal(isAtOrUnder("evilloom.farm.", "loom.farm"), false);
    assert.equal(isAtOrUnder("loom.farm.", "silo.loom.farm"), false);
  });
});

describe("recordNameViolation", () => {
  it("allows every record live on atl1 as of 2026-11-30", () => {
    const live: [string, string, string | undefined][] = [
      [PLATFORM, "dns.s-gaydazldmnsg.seed.loom.farm.", undefined],
      [PLATFORM, "silo.s-gaydazldmnsg.seed.loom.farm.", undefined],
      [PLATFORM, "seed.loom.farm.", "loom.farm"],
      [PLATFORM, "silo.loom.farm.", "loom.farm"],
      [PLATFORM, "loom.farm.", "loom.farm"],
      [PLATFORM, "*.loom.farm.", "loom.farm"],
      [PLATFORM, "id.loom.farm.", "loom.farm"],
      ["s-gi2wizddgm3w", "shoot-demo.s-gi2wizddgm3w.seed.loom.farm.", undefined],
      [TENANT, "hello.s-heytkndeme4t.seed.loom.farm.", undefined],
      [TENANT, "seed-demo.online.", "seed-demo.online"],
      [TENANT, "*.seed-demo.online.", "seed-demo.online"],
    ];
    for (const [ns, name, ref] of live) {
      assert.equal(recordNameViolation(name, ns, ref, INST), null, `${ns} ${name}`);
    }
  });

  it("rejects a name without a domainRef outside the namespace's subtree", () => {
    assert.match(recordNameViolation("silo.loom.farm.", TENANT, undefined, INST)!, /needs a domainRef/);
    assert.match(recordNameViolation("example.com.", TENANT, undefined, INST)!, /needs a domainRef/);
  });

  it("rejects another namespace's instance subtree", () => {
    assert.match(
      recordNameViolation("silo.s-gaydazldmnsg.seed.loom.farm.", TENANT, undefined, INST)!,
      /outside this namespace's s-heytkndeme4t\.seed\.loom\.farm\./,
    );
    assert.match(recordNameViolation("*.seed.loom.farm.", TENANT, undefined, INST)!, /outside/);
  });

  it("rejects a domainRef on an instance-subtree name", () => {
    assert.match(
      recordNameViolation("hello.s-heytkndeme4t.seed.loom.farm.", TENANT, "seed-demo.online", INST)!,
      /must not set a domainRef/,
    );
  });

  it("rejects a name outside its domainRef", () => {
    assert.match(recordNameViolation("silo.loom.farm.", TENANT, "seed-demo.online", INST)!, /not in domain seed-demo\.online\./);
  });
});

describe("domainClaimViolations", () => {
  const claim = (ns: string, domain: string, created: string): DomainClaim =>
    ({ key: `${ns}/domain-${domain}`, namespace: ns, domain, created });

  const live = [
    claim(PLATFORM, "loom.farm", "2026-03-30T03:10:00Z"),
    claim(TENANT, "seed-demo.online", "2026-03-30T04:00:00Z"),
  ];

  it("allows the live claims", () => {
    assert.equal(domainClaimViolations(live, INST).size, 0);
  });

  it("rejects an exact duplicate from another namespace", () => {
    const dup = claim(TENANT, "loom.farm", "2026-11-30T00:00:00Z");
    assert.match(domainClaimViolations([...live, dup], INST).get(dup.key)!, /claimed by namespace s-gaydazldmnsg/);
  });

  it("rejects a subdomain of another namespace's domain", () => {
    const sub = claim(TENANT, "silo.loom.farm", "2026-11-30T00:00:00Z");
    assert.match(domainClaimViolations([...live, sub], INST).get(sub.key)!, /overlaps loom\.farm\./);
  });

  it("rejects a parent of another namespace's older domain", () => {
    const parent = claim("s-other", "online", "2026-11-30T00:00:00Z");
    assert.match(domainClaimViolations([...live, parent], INST).get(parent.key)!, /overlaps seed-demo\.online\./);
  });

  it("lets one namespace hold nested domains", () => {
    const sub = claim(PLATFORM, "lab.loom.farm", "2026-11-30T00:00:00Z");
    assert.equal(domainClaimViolations([...live, sub], INST).size, 0);
  });

  it("reserves the instance domain and everything under it", () => {
    const apex = claim(TENANT, "seed.loom.farm", "2026-11-30T00:00:00Z");
    const ns = claim(TENANT, "s-heytkndeme4t.seed.loom.farm", "2026-11-30T00:00:00Z");
    const v = domainClaimViolations([...live, apex, ns], INST);
    assert.match(v.get(apex.key)!, /reserved/);
    assert.match(v.get(ns.key)!, /reserved/);
  });

  it("isn't blocked by a reserved claim, even an older one", () => {
    const squat = claim("s-early", "x.seed.loom.farm", "2026-01-01T00:00:00Z");
    const legit = claim(PLATFORM, "loom.farm", "2026-03-30T03:10:00Z");
    const v = domainClaimViolations([squat, legit], INST);
    assert.equal(v.has(legit.key), false);
    assert.equal(v.has(squat.key), true);
  });

  it("breaks creation-time ties deterministically", () => {
    const a = claim("s-a", "example.com", "2026-11-30T00:00:00Z");
    const b = claim("s-b", "example.com", "2026-11-30T00:00:00Z");
    const v = domainClaimViolations([b, a], INST);
    assert.equal(v.has(a.key), false);
    assert.equal(v.has(b.key), true);
  });
});
