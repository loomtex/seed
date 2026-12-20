// Tests for instance architecture selection.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clusterSystem, planInstanceSystems, systemMismatches } from "../controller/system.js";

describe("clusterSystem", () => {
  it("maps Node architectures to Nix systems", () => {
    assert.equal(clusterSystem("x64"), "x86_64-linux");
    assert.equal(clusterSystem("arm64"), "aarch64-linux");
  });

  it("refuses architectures seed doesn't run on", () => {
    assert.throws(() => clusterSystem("ppc64"), /unsupported controller architecture ppc64/);
  });
});

describe("planInstanceSystems", () => {
  it("builds the cluster's variant, or the top level for older seed libs", () => {
    const plan = planInstanceSystems(
      { web: ["aarch64-linux", "x86_64-linux"], old: null }, "aarch64-linux");
    assert.deepEqual([...plan.attrPaths], [
      ["web", "seeds.web.systems.aarch64-linux"],
      ["old", "seeds.old"],
    ]);
    assert.deepEqual(plan.errors, []);
  });

  it("rejects an instance pinned to the other system", () => {
    const plan = planInstanceSystems(
      { web: ["x86_64-linux"], api: ["aarch64-linux", "x86_64-linux"] }, "aarch64-linux");
    assert.deepEqual([...plan.attrPaths.keys()], ["api"]);
    assert.equal(plan.errors.length, 1);
    assert.match(plan.errors[0], /instance web is pinned to x86_64-linux .* this cluster runs aarch64-linux/);
  });
});

describe("systemMismatches", () => {
  it("accepts the cluster's system and unknown ones", () => {
    assert.deepEqual(
      systemMismatches({ web: "aarch64-linux", odd: undefined }, "aarch64-linux"), []);
  });

  it("names each instance built for another system", () => {
    const msgs = systemMismatches({ web: "x86_64-linux", api: "aarch64-linux" }, "aarch64-linux");
    assert.equal(msgs.length, 1);
    assert.match(msgs[0], /instance web was built for x86_64-linux but this cluster runs aarch64-linux/);
  });
});
