// Tests for the NameSilo client: reply parsing, pacing, 429/Retry-After, budget, key scrubbing, cache.

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  parseNameservers, getDomainInfo, changeNameServers, checkAvailability, resetNameSiloClient,
  parseRetryAfter, NameSiloError, HOURLY_BUDGET,
} from "../controller/namesilo.js";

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

describe("NameSilo client", () => {
  const config = { apiKey: "SECRETKEY123" };
  const realFetch = globalThis.fetch;
  let calls: string[] = [];
  let respond: (url: string) => Response | Promise<Response> = () => new Response("{}");

  beforeEach(() => {
    resetNameSiloClient({ minGapMs: 5 });
    calls = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      return respond(url);
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  const info = (ns = ["NS1.LOOM.FARM", "NS2.LOOM.FARM"]) => new Response(JSON.stringify({
    reply: { code: 300, detail: "success", nameservers: { nameserver: ns }, expires: "2027-01-01", status: "Active" },
  }));

  it("caches getDomainInfo, and drops the cache on changeNameServers", async () => {
    respond = (url) => url.includes("changeNameServers")
      ? new Response(JSON.stringify({ reply: { code: 300, detail: "success" } }))
      : info();
    assert.equal((await getDomainInfo(config, "loom.farm"))?.expires, "2027-01-01");
    await getDomainInfo(config, "LOOM.farm");
    assert.equal(calls.length, 1);
    await changeNameServers(config, "loom.farm", ["ns1.loom.farm"]);
    await getDomainInfo(config, "loom.farm");
    assert.equal(calls.length, 3);
  });

  it("serializes calls with a gap between them", async () => {
    resetNameSiloClient({ minGapMs: 60 });
    const stamps: number[] = [];
    respond = () => { stamps.push(Date.now()); return info(); };
    await Promise.all([getDomainInfo(config, "a.test"), getDomainInfo(config, "b.test"), getDomainInfo(config, "c.test")]);
    assert.equal(stamps.length, 3);
    assert.ok(stamps[1] - stamps[0] >= 55 && stamps[2] - stamps[1] >= 55, `gaps ${stamps[1] - stamps[0]}, ${stamps[2] - stamps[1]}`);
  });

  it("honors a 429 Retry-After and pauses every call until then", async () => {
    respond = () => new Response("slow down", { status: 429, headers: { "Retry-After": "120" } });
    await assert.rejects(getDomainInfo(config, "a.test"), (err: Error) => {
      assert.ok(err instanceof NameSiloError);
      assert.equal(err.retryAfterMs, 120_000);
      return true;
    });
    await assert.rejects(checkAvailability(config, "b.test"), /paused for 120s/);
    assert.equal(calls.length, 1, "the paused call never reached NameSilo");
  });

  it("stops at the hourly budget", async () => {
    respond = () => info();
    for (let i = 0; i < HOURLY_BUDGET; i++) await getDomainInfo(config, `d${i}.test`);
    await assert.rejects(getDomainInfo(config, "one-more.test"), /hourly NameSilo call budget/);
    assert.equal(calls.length, HOURLY_BUDGET);
  });

  it("never puts the API key in an error", async () => {
    respond = (url) => { throw new TypeError(`fetch failed for ${url}`); };
    await assert.rejects(getDomainInfo(config, "a.test"), (err: Error) => {
      assert.ok(!err.message.includes(config.apiKey), err.message);
      assert.match(err.message, /\*\*\*/);
      return true;
    });
    resetNameSiloClient({ minGapMs: 5 });
    respond = () => new Response(`<html>bad key ${config.apiKey}</html>`, { status: 502 });
    await assert.rejects(getDomainInfo(config, "a.test"), (err: Error) => !err.message.includes(config.apiKey) && /HTTP 502/.test(err.message));
    resetNameSiloClient({ minGapMs: 5 });
    respond = () => new Response(`<html>${config.apiKey}</html>`);
    await assert.rejects(getDomainInfo(config, "a.test"), (err: Error) => !err.message.includes(config.apiKey) && /not JSON/.test(err.message));
  });

  it("parses Retry-After as seconds or an HTTP date", () => {
    assert.equal(parseRetryAfter("5"), 5000);
    assert.equal(parseRetryAfter(new Date(1_000_000 + 30_000).toUTCString(), 1_000_000), 30_000);
    assert.equal(parseRetryAfter(null), undefined);
    assert.equal(parseRetryAfter("soon"), undefined);
  });
});
