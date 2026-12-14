# Platform Changes (and Instance-only Changes)

How to ship a change to the seed platform: what the controller node's
switch puts on the cluster. That's the controller, host-agent and
pool-manager source (`src/`) and images, their manifests and CRDs
(`controller.nix`), and the controller's env (e.g. the `age` and plugin on
EST's `PATH`). Read `README.md` first.

The tell: built from the branch, only the controller node's toplevel
differs from what it runs; every other node's comes out identical. A
canary on any other node would switch to the same system and test nothing,
so the canary is the controller node itself, and what you verify is what
its switch rolled out across the cluster. If any other node's toplevel
changes, it's a node change (`node-change.md`); the platform part then
ships when the controller node switches, last.

Instance-only changes (the root flake's instances, tenant pins) are at the
end.

## States

| State | Detection |
|-------|-----------|
| `planned` | Change understood; unit tests pass (`nix develop ./infra -c bash -c 'npx tsc --noEmit && node --import tsx/esm --test src/test/*.test.ts'`) |
| `prepared` | Branch on `github`; every node's toplevel built from the pushed commit; only the controller node's differs from what it runs |
| `preflighted` | Same checks as `node-change.md` (nodes Ready, `/readyz`, no stuck pods, HEALTH_OK, Lease free) |
| `canary-running` | Lease holder = controller node, `upgrade-ref` = the branch |
| `canary-verified` | The rolled-out components run the branch's images and the checks below pass; Lease held (`upgrade-phase=held`) |
| `merged` | `origin/master` contains the branch's commits |
| `done` | Lease free; every node's `/run/current-system` = master's evaluated toplevel; the post-merge webhook reconcile completed; run log written |

There's no `rolling` state: the canary already is the rollout. The other
nodes have nothing to switch to.

### planned → prepared

1. Typecheck and test (above). Add tests for what you changed; the
   controller's logic is mostly pure functions with tests in `src/test/`.
2. Push the branch to `github`; on the build node build every node's
   toplevel from the commit (`node-change.md`, "planned → prepared",
   steps 2-3) and confirm only the controller node differs. Its closure
   diff is usually small: image tarballs, manifests, the controller's env.
3. Components that run guests (the pool manager's VMs) can be tested on
   a node before any canary; see "Testing the pool manager off to the
   side".

### → canary-running

```bash
kubectl annotate node <controller node> --overwrite \
  seed.loom.farm/upgrade-ref=<branch> seed.loom.farm/upgrade-now=true
```
from another node (the controller node's switch restarts things kubectl
may be talking to). Same agent flow and events as a node canary
(`node-change.md`). Re-running after a fix: rebuild at `prepared`, then
annotate first, delete the Lease second (`node-change.md`, "Re-running the
canary").

### canary-running → canary-verified

- **Rolled out.** `kubectl get pods -n seed-system -o wide`: the
  controller, host-agent and pool-manager pods you changed are new (age
  since the switch) and Running; their images
  (`kubectl get ds/deploy -n seed-system -o jsonpath='{..image}'`) are the
  branch's (`kubectl get ds,deploy -n seed-system -o
  jsonpath='{range .items[*]}{.metadata.name} {..image}{"\n"}{end}'`). An
  unchanged controller bundle doesn't restart the controller. Don't roll a
  host-agent change while another node's upgrade is mid-reboot (the upgrade
  agent lives in the host agent).
- **Reconciles through the new code.** A controller restart reconciles
  every flake at startup. If the switch didn't restart it, do:
  `kubectl rollout restart deploy/seed-controller -n seed-system`. Want,
  per flake in the controller log, `reconciliation complete
  (generation=<the generation it already had>)`: nothing redeploys,
  nothing errors.
- **What the change touches**, for example:
  - pool manager: each node's pool-manager log has `exec:` lines with
    `CONNECT 6001 succeeded`, no `request error`, no `guest never
    answered`, and no `guest init:` notes on fresh pools
  - DNS: `[dns] synced N record(s)`, no unexpected `sweeping orphan`,
    `kubectl get sdr -A` all Synced
  - domains / registrar: `kubectl get seeddomains -A` phases unchanged
  - EST / TPM: restart a demo instance (Cluster facts) and check
    `seed-cert-enroll` finished (`node-change.md` has the log filter)
  - host-agent network policy: `src/test/netpol-rules.test.ts` covers the
    rules; live, probe from a **runc** pod in a throwaway `s-*` namespace
    labelled `seed.loom.farm/managed-by=seed` (the netpol watcher ignores
    unlabelled ones, which then look unprotected):
    `kubectl exec probe -- nc -z -w 3 <ip> <port>` must fail for a node's
    VPC and public IPs (MON 3300/6789, OSD 6800-7300, kubelet 10250), the
    metadata service 169.254.169.254:80, and another tenant's pod; and
    succeed for the internet and the cluster DNS. Don't probe from a Kata
    pod's netns (tc redirects replies into the VM; everything looks
    blocked). Delete the namespace after.
- **apiserver 429s** (status-write retries): `infra/helpers/apf-429.sh`
  makes the apiserver reject the controller's SeedDNSRecord / SeedDomain
  status writes in one namespace (the demo instance's, Cluster facts) with
  real 429s. `up`, then `hold <ns> <secs>` on every node at once (detached),
  then make a status stale as admin
  (`kubectl patch sdr <name> -n <ns> --subresource=status --type=merge -p
  '{"status":{"message":"429 test"}}'`, or a SeedDomain's `lastSyncedAt`
  back a day to make it due); `down` after. APF sends `Retry-After` ~32 s
  under that load, so a DNS pass (30 s budget) aborts (`status update
  failed ..., retrying the pass in 30s`) and a later pass rewrites, while a
  SeedDomain write (120 s budget) logs `[kube] ... retrying in 32s` and
  lands. Check `kubectl get sdr -A` all Synced afterwards.
- **Behaviour that needs a trigger you can't cause** (a registrar call due
  hours later): say so in the report and what log line will show it
  working.

### canary-verified → merged (approval gate)

As in `node-change.md`: with the operator's OK, fast-forward master, push
`origin`, delete the branch, delete the Lease. Squash fix-up commits first
if the branch has them: then the canary's state file names a commit master
doesn't have, so check by toplevel (`merged → done` below) that the
squashed tree builds the system the controller node runs before pushing.

### merged → done

- The push fires the webhook: want `reconciliation complete` for the root
  flake after the push time. A platform-only change leaves instance images
  alone, so the generation shouldn't move and no instance restarts.
- Every node: `nix eval --option eval-cache false --raw
  "github:loomtex/seed/<master>?dir=infra#nixosConfigurations.<node>.config.system.build.toplevel.outPath"`
  = `readlink -f /run/current-system`.
- Run log row in the state file.

## Testing the pool manager off to the side

The pool manager can run a second copy by hand on any node, next to the
production one, with the branch's bundle and initramfs:
`SEED_POOL_DEPS_DIR` (a dir of `kata-guest-kernel`, `initramfs`,
`cloud-hypervisor`, `virtiofsd` symlinks), `SEED_POOL_WORK_DIR` (on disk,
e.g. `/var/lib/seed-pool-dev`: each slot copies a 2 GiB snapshot, `/run`
is too small), `SEED_POOL_PORT` (not 9877), `SEED_POOL_SIZE`. Harnesses in
`infra/helpers/pool/`:

- `run-dev.sh`: start a hand-run manager (writes its pid file; stop it by
  that pid, never `pkill`)
- `load.py`: N cheap execs at a manager, k at a time; captures any VM
  that outlives a normal exec with `inspect.py` (guest kernel log out of
  guest RAM, CLH `vm.info`, vCPU activity, guest RIPs)
- `age_snapshot.py`: make a golden snapshot look N seconds older to the
  guest (lowers the timekeeper's `cycle_last` in the RAM image), so
  behaviour of hours-old pools reproduces in minutes;
  `SEED_POOL_REUSE_GOLDEN=1` makes a manager start from an existing golden
  dir; `aged.sh` does fresh golden → age → restart in one go

Compare against a control build (the old behaviour on a throwaway branch,
never merged) under the same conditions: an aged snapshot, the same load,
at the same time. Delete the work dirs when done.

## Instance-only changes

A change to the root flake's instances (`instances/*.nix`, `flake.nix`
`seeds`), with no node toplevel changing. There's no canary: the master
push is the deploy (the webhook rebuilds and applies every changed
instance; each changed pod restarts once).

- **Before the push:** build the changed instances (`nix build
  .#seeds.<instance>.toplevel`) and read what changes in their closures.
  For instances with secrets, `infra/helpers/sops-tpm-check.sh` decrypts
  the instance's real secrets against a scratch copy of its TPM, before any
  pod restarts.
- **After the push** (operator approval as usual): `reconciliation
  complete (generation=<new>)` for the root flake, then for each instance
  (`kubectl get pods -n <root namespace>`): Running, Ready, 0 restarts; in
  its journal `seed-tpm-init` skipped (identity reused), `seed-cert-enroll`
  finished, `multi-user` reached, nothing at priority ≤ 3. DNS:
  `kubectl get sdr -A` back to Synced (records go Held for a pass while the
  dns instance restarts). The public endpoints (Cluster facts) answer.
- **Tenant flakes** pin seed in their own `flake.lock`. Bumping one
  (`nix flake update seed` in its repo, build its instances, commit, push
  to its silo remote) deploys it; the operator OKs each. They lag the root
  flake until bumped, which matters for changes that need every guest
  first (`crypto-toolchain.md`).
