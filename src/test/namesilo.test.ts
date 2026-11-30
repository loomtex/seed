// Tests for NameSilo reply parsing.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseNameservers } from "../controller/namesilo.js";

describe("parseNameservers", () => {
  it("handles { nameserver: string[] } (current getDomainInfo shape)", () => {
    assert.deepEqual(
      parseNameservers({ nameserver: ["NS1.LOOM.FARM", "NS2.LOOM.FARM"] }),
      ["NS1.LOOM.FARM", "NS2.LOOM.FARM"],
    );
  });

  it("handles an array of { nameserver, position }", () => {
    assert.deepEqual(
      parseNameservers([
        { nameserver: "ns1.loom.farm", position: 1 },
        { nameserver: "ns2.loom.farm", position: 2 },
      ]),
      ["ns1.loom.farm", "ns2.loom.farm"],
    );
  });

  it("handles a single { nameserver, position }", () => {
    assert.deepEqual(parseNameservers({ nameserver: "ns1.loom.farm", position: 1 }), ["ns1.loom.farm"]);
  });

  it("handles bare strings and missing values", () => {
    assert.deepEqual(parseNameservers(["a", "b"]), ["a", "b"]);
    assert.deepEqual(parseNameservers("a"), ["a"]);
    assert.deepEqual(parseNameservers(undefined), []);
    assert.deepEqual(parseNameservers({}), []);
  });
});
