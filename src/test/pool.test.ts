// Tests for pool-manager/vm.ts clhRequest and controller/pool-client.ts poolExec —
// a hung CLH must fail, and only pool infrastructure failures are retried.

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net, { type AddressInfo } from "node:net";
import { clhRequest, connectGuest, runOnChannel, VmUnavailableError } from "../pool-manager/vm.js";
import { poolExec } from "../controller/pool-client.js";
import { TransientApiError } from "../shared/kube.js";

describe("clhRequest", () => {
  const dir = mkdtempSync(join(tmpdir(), "clh-test-"));
  const socket = join(dir, "api.sock");
  // Answers /ok, never answers anything else (a hung CLH).
  const server = http.createServer((req, res) => {
    if (req.url === "/ok") { res.writeHead(204); res.end(); }
  });

  before(() => new Promise<void>((resolve) => { server.listen(socket, resolve); }));
  after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns a response from a live CLH", async () => {
    const resp = await clhRequest(socket, "GET", "/ok");
    assert.equal(resp.status, 204);
  });

  it("rejects when CLH never answers", async () => {
    await assert.rejects(
      clhRequest(socket, "PUT", "/api/v1/vm.resume", undefined, 50),
      /CLH PUT \/api\/v1\/vm\.resume timed out after 50ms/,
    );
  });
});

describe("poolExec", () => {
  let status = 200;
  const server = http.createServer((_req, res) => {
    if (status === 0) return; // a pool manager that never answers
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(status === 200 ? '{"exitCode":1,"stdout":"","stderr":"eval failed"}' : '{"error":"boom"}');
  });
  let url = "";

  before(() => new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  }));
  after(() => { server.closeAllConnections(); server.close(); });

  const request = { command: ["true"] };

  it("returns a failed command as a normal result", async () => {
    status = 200;
    assert.equal((await poolExec(url, request)).exitCode, 1);
  });

  it("treats 503 (no VM came up) as transient", async () => {
    status = 503;
    await assert.rejects(poolExec(url, request), TransientApiError);
  });

  it("does not retry a 500 (e.g. an eval timeout)", async () => {
    status = 500;
    await assert.rejects(poolExec(url, request), (err: Error) => {
      assert.ok(!(err instanceof TransientApiError));
      assert.match(err.message, /pool manager returned 500/);
      return true;
    });
  });

  it("treats an unreachable pool manager as transient", async () => {
    await assert.rejects(poolExec("http://127.0.0.1:1", request), TransientApiError);
  });

  it("gives up on a pool manager that never answers, as transient", async () => {
    status = 0;
    await assert.rejects(poolExec(url, { command: ["true"], timeout: 50 }, 50), (err: Error) => {
      assert.ok(err instanceof TransientApiError);
      assert.match(err.message, /did not answer within 100ms/);
      return true;
    });
  });
});

// A fake CLH hybrid-vsock socket. `mode` decides what a connection gets:
//   silent  - accepted, never answered (guest never saw the vsock device)
//   refuse  - closed at once (guest up, nothing listening yet)
//   ok      - "OK 1\n", then the guest side of the command channel (`guest`)
describe("guest command channel", () => {
  const dir = mkdtempSync(join(tmpdir(), "vsock-test-"));
  const socket = join(dir, "vsock.sock");
  let mode: "silent" | "refuse" | "ok" = "ok";
  let refusalsLeft = 0;
  let guest: (conn: net.Socket) => void = () => {};
  const conns = new Set<net.Socket>();
  const server = net.createServer((conn) => {
    conns.add(conn);
    conn.on("close", () => conns.delete(conn));
    conn.once("data", () => {
      if (mode === "silent") return;
      if (mode === "refuse" || refusalsLeft > 0) { refusalsLeft--; conn.destroy(); return; }
      conn.write("OK 1\n");
      guest(conn);
    });
  });

  before(() => new Promise<void>((resolve) => { server.listen(socket, resolve); }));
  after(() => {
    for (const c of conns) c.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const request = { command: ["true"] };
  const reply = JSON.stringify({ exitCode: 0, stdout: "hi", stderr: "" }) + "\n";

  it("retries refused CONNECTs until the listener is up", async () => {
    mode = "ok"; refusalsLeft = 3;
    guest = (c) => c.on("data", () => c.write(reply));
    const conn = await connectGuest(socket, 6001, 5_000, 500);
    const result = await runOnChannel(conn, request, 1_000);
    assert.equal(result.stdout, "hi");
  });

  it("fails a guest that never answers by the deadline, as VmUnavailableError", async () => {
    mode = "silent";
    const t0 = Date.now();
    await assert.rejects(connectGuest(socket, 6001, 300, 100), (err: Error) => {
      assert.ok(err instanceof VmUnavailableError);
      assert.match(err.message, /not answering after 300ms/);
      return true;
    });
    assert.ok(Date.now() - t0 < 1_000);
  });

  it("keeps a result sent in the same packet as OK", async () => {
    mode = "ok";
    guest = () => {};
    const s2 = join(dir, "eager.sock");
    const eager = net.createServer((c) => c.once("data", () => c.write("OK 1\n" + reply)));
    await new Promise<void>((r) => eager.listen(s2, r));
    try {
      const conn = await connectGuest(s2, 6001, 1_000, 500);
      assert.equal((await runOnChannel(conn, request, 1_000)).stdout, "hi");
    } finally { eager.close(); }
  });

  it("rejects when the guest closes the channel without a result", async () => {
    mode = "ok";
    guest = (c) => c.on("data", () => c.end());
    const conn = await connectGuest(socket, 6001, 1_000, 500);
    await assert.rejects(runOnChannel(conn, request, 1_000), (err: Error) => {
      assert.ok(!(err instanceof VmUnavailableError));
      assert.match(err.message, /closed the command channel without a result/);
      return true;
    });
  });

  it("times out a command that never answers", async () => {
    mode = "ok";
    guest = () => {};
    const conn = await connectGuest(socket, 6001, 1_000, 500);
    await assert.rejects(runOnChannel(conn, request, 100), /exec timed out after 100ms/);
  });
});
