# Seed Cluster Upgrades

How to take a change that touches the running nodes (a nixpkgs bump, a k3s
minor, a kernel, Kata or the guest kernel, the host agent, Ceph clients) from
a branch to every node, safely, one node at a time.

This is a narrative for an agent to follow, not a script. Each upgrade is
different (the 26.11 move hit a guest-kernel bug, the Ceph key rotation
needed new client entities, k3s 1.36 changed the containerd config format),
so it records the reasoning, the checks and the known-good commands, and you
apply judgment. The per-node mechanics (build, kernel compare, switch or
reboot, drain, Ceph noout, health gate) are code: the upgrade agent in the
host-agent DaemonSet. Read the root `CLAUDE.md` "Node upgrades" section before
starting; this document is the process around it.

## Living document

Same rule as `states.md`: improve this file while you work. When a step is
wrong, missing, vague, or a command doesn't work as written, fix it here in
the same branch as the upgrade, and say so in your report. A step you had to
work out yourself is a step the next run shouldn't have to.

## Ground rules

- **Approval gates.** Pushing to `master` changes production (the upgrade
  agent rolls master nightly, and the silo webhook redeploys instances).
  Never push to master unless the operator (Josh) has approved this upgrade
  going to master; if your instructions don't say so, stop at
  `canary-verified` and report. Everything before that (work branch, builds,
  canary) is yours to do.
- **Branches.** Work on a branch named for the change (e.g. `k3s-1.37`).
  Push work branches to the `github` remote only: a push to `origin` (silo)
  fires the production webhook. Master goes to `origin` (silo + GitHub).
- **Commits** are GPG-signed (`git commit -S`) and end with
  `Co-Authored-By: Joshua Perry <josh@6bit.com>`.
- **Never** run `nixos-rebuild switch` by hand on a node, or start
  `seed-upgrade.service` directly: both bypass the Lease. The canary goes
  through the agent too (`upgrade-ref`, below).
- **Stop and ask** (report back; don't improvise) when: the agent holds
  with a Warning (`UpgradeHeld`), a production pod doesn't come back, Ceph
  isn't HEALTH_OK afterwards, a rollback looks necessary, or the change does
  something you can't explain from its diff.

## Access and environment

- `ssh seed-atl1-1` / `-2` / `-3` from signi. `kubectl` works on every node
  (`/etc/rancher/k3s/k3s.yaml`). When a node is the one upgrading, run
  kubectl from another one.
- Nodes can't reach each other by hostname (no `nix copy` between them).
  Every node pulls from the S3 binary cache, so a build on one node warms
  the rest.
- `sudo` on the nodes is plain sudo (no `--why`). Ceph: `sudo
  /run/current-system/sw/bin/ceph ...`.
- Build on nodes with `--option builders ""` (the build pool otherwise
  forwards builds back and deadlocks) and `--option eval-cache false`.
- Long jobs (builds, waits) run detached on the node and write a result
  file; poll it with a fresh ssh each time rather than holding one ssh open:
  ```bash
  ssh -n seed-atl1-2 'mkdir -p ~/build/<job> && cd ~/build/<job> && rm -f rc &&
    (setsid nohup bash -c "<command> > out 2> log; echo \$? > rc" >/dev/null 2>&1 < /dev/null &)'
  ssh -n seed-atl1-2 'cat ~/build/<job>/rc 2>/dev/null'   # empty = still running
  ```
- `pkill -f <pattern>` over ssh matches the remote shell's own command
  line if the pattern appears in it; use a bracket trick (`"[k]136build"`).
- Tools inside `systemd-run` units don't have the system PATH; use full
  paths (`/run/current-system/sw/bin/...`).
- Watching upgrade events: event names have random suffixes and the API
  lists them by name, so **sort by time** before taking the latest:
  ```bash
  kubectl get events -n default --field-selector involvedObject.name=<node> -o json |
    jq -r '[.items[] | select(.reason | startswith("Upgrade"))]
           | sort_by(.lastTimestamp // .eventTime, (.metadata.resourceVersion | tonumber))
           | .[] | "\(.lastTimestamp) \(.reason) \(.message)"' | tail -5
  ```
  Terminal events: `UpgradeComplete`, `UpgradeFailed`, `UpgradeHeld`,
  `UpgradeCanaryHolding`, `UpgradeSkipped`, `UpgradeRejected`,
  `UpgradeLeaseUnavailable`. Also watch the Lease
  (`kubectl get lease node-upgrade -n seed-system -o yaml`: holder,
  `upgrade-phase`, `upgrade-hold-reason`).

## States

Work out where you are from the live system (this section's detection
column), not from memory: an upgrade can span sessions.

| State | Detection |
|-------|-----------|
| `planned` | The change is understood: what moves, from which version to which, and its upstream notes are read |
| `prepared` | Branch on `github`, every node's toplevel builds from the branch on a node |
| `preflighted` | Cluster healthy, nothing in use that the change removes, Lease free |
| `snapshotted` | (k3s/etcd-affecting changes) a named etcd snapshot exists: `sudo k3s etcd-snapshot ls` |
| `canary-running` | Lease holder = canary node, Lease annotation `upgrade-ref` = the branch |
| `canary-verified` | Canary on the branch's system, checks below pass; Lease still held (`upgrade-phase=held`, `UpgradeCanaryHolding`) |
| `merged` | `origin/master` contains the branch's commits |
| `rolling` | Some nodes run master's system, the rest are queued one at a time |
| `done` | Every node runs master's system (`readlink -f /run/current-system` = `/run/seed-upgrade/state` `.system`), Lease free, cluster healthy, run log written |

### planned

- Read what actually changes: `git diff master...<branch>`, and for package
  bumps the closure diff (`nvd diff` on a node, below).
- Read the upstream release/upgrade notes for each component that moves
  (see "Change types" for what to look for). Note anything removed or
  renamed.
- Decide whether it needs a canary (see "Change types"). When unsure: yes.

### planned → prepared

1. Branch, commit, push to `github`: `git push github <branch>`.
2. Build every node's toplevel from the pushed branch on atl1-2 (detached,
   see above), one after another:
   ```bash
   nix build --option builders "" --option eval-cache false --no-link --print-out-paths \
     "github:loomtex/seed/<branch>?dir=infra#nixosConfigurations.seed-atl1-N.config.system.build.toplevel"
   ```
   Building from GitHub (not an rsync of a working tree) tests exactly what
   the agent will build, and pushes everything to the cache so each node's
   own build later is mostly substitution. atl1-1's closure includes the
   controller images and takes longest.
3. Look at the closure diff for one node:
   `nix run nixpkgs#nvd -- diff /run/current-system <built path>` on that
   node. Anything you can't explain from the change → stop and find out.

### prepared → preflighted

All must hold (from any node):
- every node `Ready`; `kubectl get --raw /readyz` = `ok`
- no pod outside Running/Completed: `kubectl get pods -A --no-headers | grep -vE 'Running|Completed'`
- `sudo ceph health` = `HEALTH_OK`
- Lease free (`spec.holderIdentity` empty or Lease absent)
- nothing in use that the change removes (see "Change types"; for
  Kubernetes: `kubectl get --raw /metrics | grep ^apiserver_requested_deprecated_apis`
  lists deprecated APIs clients are still calling, with `removed_release`)

### preflighted → snapshotted (k3s, etcd, or anything that can't simply be switched back)

```bash
ssh -n seed-atl1-1 'sudo k3s etcd-snapshot save --name pre-<change>'
```
Record the snapshot name in the run log. It lands in
`/var/lib/rancher/k3s/server/db/snapshots/` on atl1-1 (persistent).

### → canary-running

The canary is seed-atl1-3 (not the controller node, not the cluster-init
node). The agent builds the branch instead of master and, on success, keeps
the Lease so nothing else upgrades while you verify:

```bash
kubectl annotate node seed-atl1-3 --overwrite \
  seed.loom.farm/upgrade-ref=<branch> seed.loom.farm/upgrade-now=true
```
Both annotations in one command, so the agent sees them together. It
cordons, runs the build on the node, switches (or drains and reboots if the
kernel changed), passes its health gate, uncordons, emits
`UpgradeComplete … (canary ref <branch>)` and then `UpgradeCanaryHolding`.
A failure releases the Lease like any failed upgrade (`UpgradeFailed`): read
`journalctl -u seed-upgrade` on the node.

Requires the canary node's own system to already have upgrade-ref support
in `seed-upgrade.sh` (rolled out 2026-12; true for all nodes since then).

### canary-running → canary-verified

On top of the agent's health gate, check what the change could break:
- **Always:** the node's `kubectl get node` version/conditions; pods that
  stayed on it through a switch still Running with no new restarts.
- **Kata smoke test** (anything touching k3s, containerd, Kata, CLH,
  virtiofsd, the guest kernel or the host kernel): start throwaway Kata pods
  pinned to the canary and require each to stay Running for 100 s (the
  26.11 guest-kernel bug killed VMs at ~40 s). Use the hello instance's
  image:
  ```bash
  img=$(kubectl get deploy -n s-heytkndeme4t -o jsonpath='{.items[0].spec.template.spec.containers[0].image}')
  kubectl create ns canary-smoke
  for i in 1 2 3; do
    kubectl -n canary-smoke delete pod smoke --ignore-not-found --wait=true
    kubectl apply -f - <<EOF
  apiVersion: v1
  kind: Pod
  metadata: {name: smoke, namespace: canary-smoke}
  spec:
    nodeName: seed-atl1-3
    runtimeClassName: kata
    restartPolicy: Never
    automountServiceAccountToken: false
    containers: [{name: c, image: "$img"}]
  EOF
    sleep 100; kubectl -n canary-smoke get pod smoke --no-headers   # want 1/1 Running, 0 restarts
  done
  kubectl delete ns canary-smoke --wait=false
  ```
  (`sleep` here is fine in a script on the node; in a tool that forbids
  foreground sleeps, run the loop detached and poll.)
- **TPM instances** (anything in the Kata shim, swtpm, CephFS, guest
  kernel): get a TPM instance to boot on the canary. The demo instances are
  safe to restart: `hello` (`s-heytkndeme4t`) and `shoot-demo`
  (`s-gi2wizddgm3w`), both TPM verify mode. Delete their pods
  (`kubectl delete pods -n <ns> -l seed.loom.farm/managed-by=seed`); if they
  don't land on the canary, cordon the other two nodes, delete again, and
  uncordon them once the pods are scheduled (cordon doesn't touch running
  pods). Pass = Running, 0 restarts, and in `kubectl logs` the guest reached
  `multi-user` with no failed units; `seed-tpm-init` skipped (identity
  exists) is the expected line.
- When a Kata VM dies, look at the **guest** kernel log before anything
  else (agent debug console, `dmesg -n 8`): the 26.11 root cause was an
  oops that a quiet console hid.

### canary-verified → merged (approval gate)

Only with the operator's OK for this upgrade:
```bash
git switch master && git pull --ff-only origin master
git merge --ff-only <branch> && git push origin master
git push github --delete <branch> && git branch -d <branch>
```
Then end the canary hold: `kubectl delete lease node-upgrade -n seed-system`.
The canary already runs the branch's system; if master is the same commit
its next upgrade is a no-op.

### merged → rolling → done

One node at a time, controller node (atl1-1) last: it builds the controller
and host-agent images, and its switch rolls the cluster-wide DaemonSets.
```bash
kubectl annotate node seed-atl1-2 --overwrite seed.loom.farm/upgrade-now=true
```
Wait for its `UpgradeComplete` (sorted events, above) and a free Lease,
check pods are all Running again, then the next node. A switch takes ~2-6
min when the cache is warm; a reboot ~15 min; atl1-1 with new images up to
~1 h. Then verify `done` (detection above) and write the run log.

## Change types

**k3s minor (1.N → 1.N+1).** One minor at a time; never skip. k3s comes
from the nix-snapshotter fork (`github:joshperry/nix-snapshotter/k3s-1.N-support`,
input in the root `flake.nix`); the fork branch must exist and pass its VM
tests first. Read the Kubernetes "urgent upgrade notes" and removals for the
version and the k3s release notes (docs.k3s.io/release-notes/v1.N.X).
Check the deprecated-API metric and anything the notes remove (e.g. 1.36:
`gitRepo` volumes, `Service.spec.externalIPs` deprecation). Containerd config
template changes show up as `config-v3.toml.tmpl` in the k3s module.
Rollback below 1.N+1 needs the etcd snapshot (`snapshotted`) and the k3s
cluster-reset procedure: don't attempt it without the operator.
Usually a switch, no reboot (k3s restarts, running pods survive).

**Host kernel.** Reboot path: the agent drains, sets Ceph `noout` on the
node's CRUSH host, reboots, waits for Ceph recovery. Kernel Ceph clients
(CephFS mount, krbd) depend on it: check the CephFS mount
(`/var/lib/seed-controller/tpm`, sentinel `.seed-fs` holds the cluster fsid)
and RBD PVCs after the canary reboot.

**Guest kernel / Kata / CLH / virtiofsd.** Node-level (the guest kernel comes
from the host's Kata config, not from the instance's NixOS). Kata smoke test
and TPM instances are mandatory. New VMs pick it up; running ones keep the
old until they restart.

**Host agent / controller source (`src/`).** Ships when atl1-1 switches
(it builds the images; the DaemonSets roll cluster-wide from its config). The
host-agent DaemonSet rolls with RollingUpdate; the upgrade agent resumes an
in-flight upgrade across its own restart, but don't roll a host-agent change
while another node's upgrade is mid-reboot.

**Ceph client keys.** Kernel clients re-authenticate with the key they
mounted with: never rotate a key in place. Create a new client entity, cut
nodes over one at a time, delete the old entity only once no mon session
uses it (`ceph tell mon.<id> sessions -f json`). See the 2026-12 aes256k
rotation in the run log.

**nixpkgs channel (root or infra flake).** Combination of all of the above;
also rebuilds every instance image when the root flake's nixpkgs moves, so
the master push redeploys all instances. Canary, and expect it to take a
while.

## Run log

Append one row per upgrade to the "Upgrades" table in `.state/atl1.md`
(date, change, master commit, canary result, snapshot, notes) in the same
branch, before merging, and a follow-up line once `done`.
