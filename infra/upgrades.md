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
  The `<command>` sits inside three layers of quoting (local single quotes,
  remote double quotes, `bash -c`); anything with its own quotes or
  redirections (a loop, `--option builders ""`) breaks silently or with an
  "unexpected EOF". For more than one command, write a script to the node
  first and run that:
  ```bash
  ssh seed-atl1-2 'mkdir -p ~/build/<job> && cat > ~/build/<job>/run.sh' <<'EOF'
  ...commands, exit non-zero on failure...
  EOF
  ssh -n seed-atl1-2 'cd ~/build/<job> && rm -f rc &&
    (setsid nohup bash -c "bash run.sh > out 2> log; echo \$? > rc" >/dev/null 2>&1 < /dev/null &)'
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
  Earlier runs' events stay listed (an hour or more), so only count
  events newer than your annotate. A canary's `UpgradeComplete` and
  `UpgradeCanaryHolding` land in the same second and may print in either
  order; the Lease (`upgrade-phase=held`) is the tie-breaker.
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
2. Build every node's toplevel from the pushed branch on atl1-2 (detached,
   see above), one after another:
   ```bash
   nix build --option builders "" --option eval-cache false --no-link --print-out-paths \
     "github:loomtex/seed/<commit>?dir=infra#nixosConfigurations.seed-atl1-N.config.system.build.toplevel"
   ```
   Use the pushed commit hash rather than the branch name: nix caches what
   a `github:` branch ref resolves to (tarball-ttl, ~1 h), so after a
   second push a branch-name build can silently build the old commit (or
   add `--refresh`). The canary itself takes the branch name; the agent's
   unit refreshes.
   Building from GitHub (not an rsync of a working tree) tests exactly what
   the agent will build, and pushes everything to the cache so each node's
   own build later is mostly substitution. atl1-1's closure includes the
   controller images and takes longest.
3. Look at the closure diff for the canary node, on that node. The path
   was built on atl1-2, so realise it from the cache first:
   ```bash
   ssh -n seed-atl1-3 'P=<built path>; nix-store -r $P >/dev/null &&
     nix run nixpkgs#nvd -- diff /run/current-system $P;
     for f in kernel initrd; do [ "$(readlink /run/current-system/$f)" = "$(readlink $P/$f)" ] && echo "$f same"; done'
   ```
   Anything you can't explain from the change → stop and find out. Same
   kernel and initrd = the agent will take the switch path (no reboot).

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

**When only the controller node changes** (seed platform changes: controller
or host-agent images, the controller Deployment's env such as EST's
`PATH`), the non-controller nodes' toplevels come out identical to what
they run (`readlink -f /run/current-system` = the built path at
`prepared`), and a canary there tests nothing. With the operator's OK,
canary the controller node itself (same `upgrade-ref` annotations; run
kubectl from another node) and verify what it reconciles onto the cluster.
2026-12-13 age 1.4 phase 2 did this. Known gap: node (NixOS/k8s) changes and
seed platform changes need separate paths in this narrative.

**Re-running the canary** (a fix pushed to the branch after a canary,
while the canary still holds the Lease): go back to `prepared` (build all
three nodes from the new commit, closure diff on the canary against its
*current* system, which is the old branch commit). Then annotate first,
delete the Lease second:
```bash
kubectl annotate node seed-atl1-3 --overwrite \
  seed.loom.farm/upgrade-ref=<branch> seed.loom.farm/upgrade-now=true
kubectl delete lease node-upgrade -n seed-system
```
While it holds, the agent is parked inside its hold loop and doesn't look
at node annotations at all, so annotating alone does nothing, and
`upgrade-now` set during the hold isn't lost either. Deleting the Lease ends
the hold within one renewal (≤ 60 s); the agent's next tick (≤ 30 s)
reads the annotations and re-acquires the Lease (≤ 60 s retry). Nothing else
can take the Lease in that gap unless another node has `upgrade-now` set
or its nightly window falls in it (04:00-05:40 local), so check both
first. Only count events newer than the annotate. A snapshot is not needed
again if the etcd/k3s versions didn't move since the first one.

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
- **TPM instances** (anything in the Kata shim, swtpm, CephFS, guest
  kernel): get a TPM instance to boot on the canary. The demo instances are
  safe to restart: `hello` (`s-heytkndeme4t`) and `shoot-demo`
  (`s-gi2wizddgm3w`), both TPM verify mode. Delete their pods
  (`kubectl delete pods -n <ns> -l seed.loom.farm/managed-by=seed`); if they
  don't land on the canary, cordon the other two nodes, delete again, and
  uncordon them once the pods are scheduled (cordon doesn't touch running
  pods). The demo pods usually already run on atl1-3 and a switch keeps
  them running on the *old* VMs, so cordon the other two before deleting
  to make sure the new pods boot on the canary. Pass = Running, 0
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
flake, not the nodes, and doesn't block the rollout, but report it. (2026-12-12:
it failed before and after the 1.37 merge on `buildGo125Module` from the
root flake's sops-nix pin, a 26.11 leftover.)

### merged → rolling → done

One node at a time, controller node (atl1-1) last: it builds the controller
and host-agent images, and its switch rolls the cluster-wide DaemonSets.
```bash
kubectl annotate node seed-atl1-2 --overwrite seed.loom.farm/upgrade-now=true
```
Wait for its `UpgradeComplete` (sorted events, above, newer than your
annotate) and a free Lease, check pods are all Running again, then the
next node. Run kubectl for atl1-1's upgrade from atl1-2. A switch takes
~2-6 min when the cache is warm (k3s 1.37: atl1-2 2.5 min, atl1-1 5.5
min); a reboot ~15 min; atl1-1 with new images up to ~1 h.

Then verify `done` (detection above). The canary's state file names the
branch commit, not master. If master only added docs on top of what the
canary ran, its toplevel is the same path; check without building:
```bash
nix eval --option eval-cache false --raw \
  "github:loomtex/seed/<master commit>?dir=infra#nixosConfigurations.seed-atl1-3.config.system.build.toplevel.outPath"
```
(= `readlink -f /run/current-system` on atl1-3). Otherwise upgrade the
canary again from master like the other nodes. For k3s minors, the etcd
cluster version moves when the last node comes up (`journalctl -u k3s |
grep "cluster version is updated"`); from then on rollback is
snapshot-only. Write the run log: finish the row in `.state/atl1.md` and
commit it to master (signed, co-author line).

## Change types

**k3s minor (1.N → 1.N+1).** One minor at a time; never skip. k3s comes
from the nix-snapshotter fork (`github:joshperry/nix-snapshotter/k3s-1.N-support`,
input in the root `flake.nix`, `inputs.nixpkgs.follows = "nixpkgs"`, so the
k3s version is whatever `k3s_1_N` is in *seed's* nixpkgs).

- **The change** is the input URL plus both lock files (the infra flake
  takes seed as `path:..` and pins its own copy of the transitive inputs):
  ```bash
  sed -i 's#nix-snapshotter/k3s-1.N-support#nix-snapshotter/k3s-1.M-support#' flake.nix
  nix flake update nix-snapshotter          # root flake.lock
  (cd infra && nix flake update seed)       # infra/flake.lock
  ```
  Plus whatever the fork branch's commits say changed for consumers
  (`git log k3s-1.N-support..k3s-1.M-support` in `~/projects/nix-snapshotter`,
  remote `github`). 1.36 needed module.nix changes (containerd config v3);
  1.37 needed none.
- **Fork VM tests.** "Passes its VM tests" means you ran them: the fork's
  CI only runs on PRs to main with a label, so a support branch has no
  check results (`gh api repos/joshperry/nix-snapshotter/commits/<rev>/status`
  = pending, no contexts). Check that the fork's locked nixpkgs rev equals
  seed's (`flake.lock`, node `nixpkgs`); if not, add
  `--override-input nixpkgs github:nixos/nixpkgs/<seed's rev>`. Run on
  atl1-2 (KVM; detached script, see above), ~10 min with a warm cache:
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

Append one row per upgrade to the "Upgrades" table in `.state/atl1.md`
(date, change, master commit, canary result, snapshot, notes) in the same
branch, before merging, and a follow-up line once `done`.
