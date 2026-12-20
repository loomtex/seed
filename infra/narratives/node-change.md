# Node Changes

How to take a change to what the nodes run (a nixpkgs bump, a k3s minor, a
kernel, Kata or the guest kernel, Ceph clients, host NixOS config) from a
branch to every node, safely, one node at a time. Read `README.md` first:
ground rules, roles (canary, build node, controller node, rolling order),
access, and the cluster's state file. The per-node mechanics (build, kernel
compare, switch or reboot, drain, Ceph noout, health gate) are the upgrade
agent's; this is the process around it.

If the branch changes only the controller node's system, it's a platform
change: follow `platform-change.md` instead (decided at `prepared`).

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
| `done` | Every node runs master's system (`readlink -f /run/current-system` = `/run/seed-upgrade/state` `.system`, and that `.rev` is master; for the canary, whose `.rev` is the branch commit, compare with master's evaluated toplevel instead, see "merged → rolling → done"), Lease free (Lease absent or `spec.holderIdentity` empty), cluster healthy, run log written |

### planned

- Read what actually changes: `git diff master...<branch>`, and for package
  bumps the closure diff (`nvd diff` on a node, below).
- Read the upstream release/upgrade notes for each component that moves
  (see "Change types" for what to look for). Note anything removed or
  renamed.
- Decide whether it needs a canary (see "Change types"). When unsure: yes.

### planned → prepared

1. Branch, commit, push to `github`: `git push github <branch>`.
2. On the build node (detached, `README.md`), build every node's toplevel
   from the pushed commit, one after another:
   ```bash
   nix build --option builders "" --option eval-cache false --no-link --print-out-paths \
     "github:loomtex/seed/<commit>?dir=infra#nixosConfigurations.<node>.config.system.build.toplevel"
   ```
   (the commit hash, not the branch name: `README.md`). The canary itself
   takes the branch name; the agent's unit refreshes. The builds push
   everything to the cache, so each node's own build later is mostly
   substitution. The controller node's closure includes the controller
   images and takes longest.
3. **Decide the path.** Compare each built path with what that node runs
   (`ssh -n <node> 'readlink -f /run/current-system'`):
   - a node other than the controller node differs → continue here
   - only the controller node differs → `platform-change.md`
   - none differs → nothing to roll on the nodes (instance-only, or docs)
4. Look at the closure diff for the canary, on the canary. The path was
   built on the build node, so realise it from the cache first:
   ```bash
   ssh -n <canary> 'P=<built path>; nix-store -r $P >/dev/null &&
     nix run nixpkgs#nvd -- diff /run/current-system $P;
     for f in kernel initrd; do [ "$(readlink /run/current-system/$f)" = "$(readlink $P/$f)" ] && echo "$f same"; done'
   ```
   Anything you can't explain from the change → stop and find out. Same
   kernel and initrd = the agent will take the switch path (no reboot).

### prepared → preflighted

All must hold (from any node):
- every node `Ready`; `kubectl get --raw /readyz` = `ok`
- no pod outside Running/Completed: `kubectl get pods -A --no-headers | grep -vE 'Running|Completed'`
- `sudo /run/current-system/sw/bin/ceph health` = `HEALTH_OK`
- Lease free (`spec.holderIdentity` empty or Lease absent)
- nothing but k3s' own files in each server's auto-deploy dir:
  `ssh -n <node> 'sudo ls /var/lib/rancher/k3s/server/manifests/'` shows only
  `ccm coredns local-storage rolebindings runtimes` (`.yaml`). Seed applies
  its manifests with `seed-k8s-apply` (`seed.k8s.services`); a leftover
  `seed-*.yaml` from the old auto-deploy era is re-applied by k3s every time
  it starts, so the first switch that restarts k3s *reverts* what
  seed-k8s-apply just applied (2026-12-20: v0.15.3 `seed-metallb.yaml` links
  on two nodes undid the MetalLB 0.16.2 apply, leaving a hybrid DaemonSet
  whose speaker crash-looped). Delete leftovers before the canary: removing
  a file there never deletes its resources (k3s only deletes for addons in
  `--disable`).
- nothing in use that the change removes (see "Change types"; for
  Kubernetes: `kubectl get --raw /metrics | grep ^apiserver_requested_deprecated_apis`
  lists deprecated APIs clients are still calling, with `removed_release`)

### preflighted → snapshotted (k3s, etcd, or anything that can't simply be switched back)

```bash
ssh -n <clusterInit node> 'sudo k3s etcd-snapshot save --name pre-<change>'
```
Record the snapshot name in the run log. It lands in
`/var/lib/rancher/k3s/server/db/snapshots/` on that node (persistent).

### → canary-running

Run it on the canary (`README.md`, Roles; the state file's Cluster facts
names it). The agent builds the branch instead of master and, on success,
keeps the Lease so nothing else upgrades while you verify:

```bash
kubectl annotate node <canary> --overwrite \
  seed.loom.farm/upgrade-ref=<branch> seed.loom.farm/upgrade-now=true
```
Both annotations in one command, so the agent sees them together. It
cordons, runs the build on the node, switches (or drains and reboots if the
kernel changed), passes its health gate, uncordons, emits
`UpgradeComplete … (canary ref <branch>)` and then `UpgradeCanaryHolding`.
A failure releases the Lease like any failed upgrade (`UpgradeFailed`): read
`journalctl -u seed-upgrade` on the node.

Requires the canary node's own system to have upgrade-ref support in
`seed-upgrade.sh` (every node built from master since 2026-12 does).

**Re-running the canary** (a fix pushed to the branch after a canary,
while the canary still holds the Lease): go back to `prepared` (build every
node from the new commit, closure diff on the canary against its *current*
system, which is the old branch commit). Then annotate first, delete the
Lease second:
```bash
kubectl annotate node <canary> --overwrite \
  seed.loom.farm/upgrade-ref=<branch> seed.loom.farm/upgrade-now=true
kubectl delete lease node-upgrade -n seed-system
```
While it holds, the agent is parked inside its hold loop and doesn't look
at node annotations at all, so annotating alone does nothing, and
`upgrade-now` set during the hold isn't lost either. Deleting the Lease ends
the hold within one renewal (≤ 60 s); the agent's next tick (≤ 30 s)
reads the annotations and re-acquires the Lease (≤ 60 s retry). Nothing else
can take the Lease in that gap unless another node has `upgrade-now` set
or its nightly window falls in it (Cluster facts: nightly window), so check both
first. Only count events newer than the annotate. A snapshot is not needed
again if the etcd/k3s versions didn't move since the first one.

### canary-running → canary-verified

On top of the agent's health gate, check what the change could break:
- **Always:** the node's `kubectl get node` version/conditions; pods that
  stayed on it through a switch still Running with no new restarts.
- **Kata smoke test** (anything touching k3s, containerd, Kata, CLH,
  virtiofsd, the guest kernel or the host kernel): start throwaway Kata pods
  pinned to the canary and require each to stay Running for 100 s (the
  26.11 guest-kernel bug killed VMs at ~40 s). Use a demo instance's image
  (Cluster facts: demo instances):
  ```bash
  img=$(kubectl get deploy -n <demo namespace> -o jsonpath='{.items[0].spec.template.spec.containers[0].image}')
  kubectl create ns canary-smoke
  for i in 1 2 3; do
    kubectl -n canary-smoke delete pod smoke --ignore-not-found --wait=true
    kubectl apply -f - <<EOF
  apiVersion: v1
  kind: Pod
  metadata: {name: smoke, namespace: canary-smoke}
  spec:
    nodeName: <canary>
    runtimeClassName: kata
    restartPolicy: Never
    automountServiceAccountToken: false
    containers: [{name: c, image: "$img", securityContext: {privileged: true}}]
  EOF
    sleep 100; kubectl -n canary-smoke get pod smoke --no-headers   # want 1/1 Running, 0 restarts
  done
  kubectl delete ns canary-smoke --wait=false
  ```
  (`sleep` here is fine in a script on the node; in a tool that forbids
  foreground sleeps, run the loop detached and poll.)
  `privileged: true` is required: the controller runs every instance
  container privileged (`src/controller/manifests.ts`), and without it the
  guest's NixOS stage 2 gets `mount: /proc: permission denied` and the pod
  goes to `Error` within ~5 s on *any* node, old or new. If smoke fails,
  run the same pod on a not-yet-upgraded node as a control before blaming
  the change.
- **TPM instances** (anything in the Kata shim, swtpm, CephFS, the guest
  kernel, or what runs the shim: k3s, containerd): get a TPM instance to boot on the canary. The demo instances
  (Cluster facts) are safe to restart. Cordon every node but the canary,
  delete their pods (`kubectl delete pods -n <ns> -l
  seed.loom.farm/managed-by=seed`), and uncordon once the new pods are
  scheduled (cordon doesn't touch running pods). Cordon first even if they
  already run on the canary: a switch keeps them on the *old* VMs. Pass = Running, 0
  restarts, and in `kubectl logs` the guest reached
  `multi-user` with no failed units; `seed-tpm-init` skipped (identity
  exists) is the expected line. The logs are journal JSON, one object per
  line, so filter on `MESSAGE` and `PRIORITY`:
  ```bash
  kubectl logs -n <ns> -l seed.loom.farm/managed-by=seed --tail=-1 |
    jq -Rr 'fromjson? | select((.MESSAGE|tostring|test("Multi-User|[Ff]ailed"))
             or ((.UNIT // "")|test("seed-tpm-init")) or ((.PRIORITY // "6")|tonumber) <= 3)
           | "\(.PRIORITY) \(.UNIT // .SYSLOG_IDENTIFIER // ""): \(.MESSAGE|tostring|.[0:160])"'
  ```
  (systemd's skip/start messages carry the unit's *description*, not its
  name, so match `seed-tpm-init` on `UNIT`.)
  Want: `Reached target Multi-User System.`, the `seed-tpm-init` skip
  line, and nothing at priority ≤ 3.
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
The canary's agent leaves its hold loop within a minute and does not take
the Lease again (nothing is annotated); check it stays absent for ~90 s
before starting the next node. The canary already runs the branch's
system; if master is the same commit its next upgrade is a no-op.

The push to `origin` also fires the silo webhook: the controller
reconciles the production instance flake from master. Look at the result
(`kubectl logs -n seed-system deploy/seed-controller --since=10m | grep
'seed/archive/master'`, want `reconciliation complete`). A k3s-only change
leaves the instance images alone; a failure there is about the instance
flake, not the nodes, and doesn't block the rollout, but report it (a
nixpkgs bump that strands an input pin of the root flake shows up here).

### merged → rolling → done

One node at a time in the rolling order (`README.md`): the other
non-controller servers, then the controller node last (it builds the
controller and host-agent images, and its switch rolls the cluster-wide
DaemonSets).
```bash
kubectl annotate node <node> --overwrite seed.loom.farm/upgrade-now=true
```
Wait for its `UpgradeComplete` (sorted events, `README.md`, newer than your
annotate) and a free Lease, check pods are all Running again, then the
next node. Run kubectl for a node's upgrade from another node. A switch
takes ~2-6 min when the cache is warm (the controller node longest); a
reboot ~15 min; the controller node with new images up to ~1 h.

Then verify `done` (detection above). The canary's state file names the
branch commit, not master. If master only added docs on top of what the
canary ran, its toplevel is the same path; check without building:
```bash
nix eval --option eval-cache false --raw \
  "github:loomtex/seed/<master commit>?dir=infra#nixosConfigurations.<canary>.config.system.build.toplevel.outPath"
```
(= `readlink -f /run/current-system` on the canary). Otherwise upgrade the
canary again from master like the other nodes. For k3s minors, the etcd
cluster version moves when the last node comes up (`journalctl -u k3s |
grep "cluster version is updated"`); from then on rollback is
snapshot-only. Write the run log: finish the row in the state file's
change log and commit it to master (signed, co-author line).

## Change types

**k3s minor (1.N → 1.N+1).** One minor at a time; never skip. k3s comes
from the nix-snapshotter fork (`github:joshperry/nix-snapshotter/k3s-1.N-support`,
input in the root `flake.nix`, `inputs.nixpkgs.follows = "nixpkgs"`, so the
k3s version is whatever `k3s_1_N` is in *seed's* nixpkgs).

- **Before anything:** the fork branch exists (`git ls-remote
  https://github.com/joshperry/nix-snapshotter k3s-1.M-support`) and seed's
  nixpkgs has `k3s_1_M` (from the repo root: `nix eval --impure --expr
  '(builtins.getFlake (toString ./.)).inputs.nixpkgs.legacyPackages.x86_64-linux.k3s_1_M.version'`).
  If either is missing, stop: that's work in the fork or a nixpkgs bump.
- **The change** is the input URL plus both lock files (the infra flake
  takes seed as `path:..` and pins its own copy of the transitive inputs):
  ```bash
  sed -i 's#nix-snapshotter/k3s-1.N-support#nix-snapshotter/k3s-1.M-support#' flake.nix
  nix flake update nix-snapshotter          # root flake.lock
  (cd infra && nix flake update seed)       # infra/flake.lock
  ```
  Plus whatever the fork branch's commits say changed for consumers
  (`git fetch github && git log github/k3s-1.N-support..github/k3s-1.M-support`
  in `~/projects/nix-snapshotter`). 1.36 needed module.nix changes (containerd config v3);
  1.37 needed none.
- **Fork VM tests.** "Passes its VM tests" means you ran them: the fork's
  CI only runs on PRs to main with a label, so a support branch has no
  check results (`gh api repos/joshperry/nix-snapshotter/commits/<rev>/status`
  = pending, no contexts). Check that the fork's locked nixpkgs rev equals
  seed's (`flake.lock`, node `nixpkgs`); if not, add
  `--override-input nixpkgs github:nixos/nixpkgs/<seed's rev>`. Run on
  the build node (KVM; detached script, `README.md`), ~10 min with a warm cache:
  ```bash
  R=github:joshperry/nix-snapshotter/<rev>
  nix build -L --option builders "" --no-link "$R#checks.x86_64-linux.k3s-pause-image"
  nix run -L --option builders "" "$R#test-k3s"
  nix run -L --option builders "" "$R#test-k3s-external"
  ```
  Pass = every step exits 0 (`test script finished` per test). The logs
  are full of flannel `subnet.env` / `context deadline exceeded` errors
  while the VM's k3s comes up; those are normal.
- **Release notes.** k3s: docs.k3s.io/release-notes/v1.M.X (component
  table per patch release: containerd, etcd, runc, flannel). Kubernetes:
  read the raw changelog,
  `https://raw.githubusercontent.com/kubernetes/kubernetes/master/CHANGELOG/CHANGELOG-1.M.md`
  (the github.com blob page renders no text for fetchers), sections
  "Urgent Upgrade Notes" and "Deprecation"/"API Change". The
  kubernetes.io deprecation guide lags (in 2026-12 its newest section was
  1.32); don't take a missing section as "nothing removed".
- **What to check against the notes:** the deprecated-API metric (in
  preflight); alpha/beta API groups the notes drop
  (`kubectl api-versions`); removed kubelet/apiserver flags against the
  k3s `ExecStart` (`systemctl cat k3s`) and `/run/k3s/node-config.yaml`;
  etcd version jumps (a minor etcd bump makes rollback snapshot-only).
  Past ones: 1.36 `gitRepo` volumes, `Service.spec.externalIPs`
  deprecation, containerd config v3 (`config-v3.toml.tmpl` in the k3s
  module); 1.37 drops `scheduling.k8s.io/v1alpha2` (not enabled here), the
  kubelet cAdvisor flags (not set here), refuses a loopback advertise
  address (nodes use VPC IPs), and moves etcd 3.6 → 3.7 (the cluster
  version stays 3.6 until every member runs 3.7, then bumps itself: from
  then on going back is snapshot-only).
- **Bundled addons vs nixpkgs.** k3s embeds the charts its addon
  manifests point at; nixpkgs' k3s build embeds only the ones in its
  `chart-versions.nix` (traefik, traefik-crd). A new bundled addon in a
  k3s release shows up as a `helm-install-<addon>` Job in kube-system that
  fails with `404 Not Found` on `https://10.43.0.1:443/static/charts/...`
  on every node, upgraded or not. 1.37.2 added `gateway-api-crd`
  (Gateway API CRDs 1.6.301). Compare
  `/var/lib/rancher/k3s/server/manifests/` on the canary with an old node.
  Seed's policy is to disable k3s' bundles (`seed.k3s.disableDefaults` in
  `module.nix`: option enum + default). On the next k3s start the disable
  deletes the manifest, the Addon and the HelmChart, and helm-controller
  runs a `helm-delete-<addon>` Job that succeeds even though nothing was
  installed; afterwards `kubectl -n kube-system get helmchart,addon,job`
  shows nothing for it.
- Rollback below 1.M needs the etcd snapshot (`snapshotted`) and the k3s
  cluster-reset procedure: don't attempt it without the operator.
- Usually a switch, no reboot (k3s restarts, running pods survive).

**Host kernel.** Reboot path: the agent drains, sets Ceph `noout` on the
node's CRUSH host, reboots, waits for Ceph recovery. Kernel Ceph clients
(CephFS mount, krbd) depend on it: check the CephFS mount
(`/var/lib/seed-controller/tpm`, sentinel `.seed-fs` holds the cluster fsid)
and RBD PVCs after the canary reboot.

**Guest kernel / Kata / CLH / virtiofsd.** Node-level (the guest kernel comes
from the host's Kata config, not from the instance's NixOS). Kata smoke test
and TPM instances are mandatory. New VMs pick it up; running ones keep the
old until they restart.

**Host agent / controller / pool-manager source (`src/`, `controller.nix`).**
A platform change: `platform-change.md`. When it rides along with a node
change it ships when the controller node switches (last). The host-agent
DaemonSet rolls with RollingUpdate; the upgrade agent resumes an in-flight
upgrade across its own restart, but don't roll a host-agent change while
another node's upgrade is mid-reboot.

**Ceph client keys.** Kernel clients re-authenticate with the key they
mounted with: never rotate a key in place. Create a new client entity, cut
nodes over one at a time, delete the old entity only once no mon session
uses it (`ceph tell mon.<id> sessions -f json`). See the 2026-12 aes256k
rotation in the run log.

**Crypto toolchain (age, age-plugin-tpm, sops).** Guests decrypt what the
controller (EST) and operators (sops) encrypt, so a version change that
alters the wire format ships in two commits: guests first, encryptors after
every guest has moved. `crypto-toolchain.md` has the order, the compat
matrix and the 2026-12 p256tagv2 example. A nixpkgs bump that moves these
packages is one of these too: hold them (overlay) until it's done.

**nixpkgs channel (root or infra flake).** Combination of all of the above;
also rebuilds every instance image when the root flake's nixpkgs moves, so
the master push redeploys all instances. Canary, and expect it to take a
while.

## Run log

Append one row per change to the "Change log" table in the cluster's state
file (date, change, master commit, canary result, snapshot, notes) in the
same branch, before merging, and finish it once `done`.
