# Seed Infrastructure Narratives

How to build a seed cluster and change a running one. These are narratives
for an agent to follow, not scripts: each run is different (the 26.11 move
hit a guest-kernel bug, the Ceph key rotation needed new client entities,
k3s 1.36 changed the containerd config format), so they record the
reasoning, the checks and the known-good commands, and you apply judgment.
Mechanical, risky per-node steps are code (the upgrade agent in the
host-agent DaemonSet; read the root `CLAUDE.md` "Node upgrades" section).

They describe clusters by **role**, never by host name. The roles resolve
from `cluster.nix` and the cluster's state file (below), so the same
narrative works for any cluster of three or more servers.

## Which narrative

Read this file, then the one for your task. A change can need more than
one (a nixpkgs bump is a node change, may touch the platform, and moves the
crypto toolchain).

| Task | Narrative |
|------|-----------|
| Build a cluster; add, replace or recover a node, the stake or the puncher | `provision.md` |
| Change what the nodes run: nixpkgs, kernel, k3s, Kata / guest kernel, Ceph, host NixOS config | `node-change.md` |
| Change the seed platform: controller / host-agent / pool-manager source, their manifests and CRDs, the controller's env | `platform-change.md` |
| Change an instance of the root flake (`instances/*.nix`) or a tenant flake's seed pin | `platform-change.md`, "Instance-only changes" |
| Change `age`, `age-plugin-tpm` or `sops` versions | `crypto-toolchain.md`, on top of the above |

Which path a branch takes is decided by what it changes when built, not by
which files it touches: build every node's toplevel from the branch and
compare with what each node runs (`node-change.md`, "planned → prepared").
- some node other than the controller node changes → `node-change.md`
- only the controller node changes → `platform-change.md`
- no node changes, instance images do → instance-only

## Living documents

Improve these files while you work. When a step is wrong, missing, vague,
or a command doesn't work as written, fix it in the same branch as the
change and say so in your report. A step you had to work out yourself is a
step the next run shouldn't have to. Split a transition that needs an
intermediate step, fix detection that doesn't work in practice, add missing
guards, merge states that turned out to be one.

Keep them cluster-agnostic: a fact about one cluster (a host name, an ID,
which demo instance to restart) goes in that cluster's state file, and the
narrative says which fact to look up.

## The cluster's state file

`.state/<cluster>.md` (checked into git) holds what's true now: Vultr IDs,
IPs, resource states, the change run log, and at the top **Cluster facts**,
the role map and the cluster-specific details the narratives ask for. Read
it before anything else. If it's stale or missing, probe (Vultr API, SSH,
kubectl) and rewrite it. Commit updates alongside the change they describe.

### Roles

Resolved from `cluster.nix` (`clusters.<cluster>.nodes.<host>`); the state
file's Cluster facts records the result.

- **controller node**: `controller = true`. Its NixOS config builds the
  controller, host-agent and pool-manager images and sets the cluster-wide
  Deployment/DaemonSet specs (so its switch rolls them everywhere).
- **clusterInit node**: `clusterInit = true`. Etcd snapshots are taken and
  kept there.
- **servers**: every node (all are control-plane + etcd). A cluster has at
  least three; fewer is out of scope for these narratives.
- **canary** (node changes): a server that is neither the controller node
  nor the clusterInit node; if several qualify, the last one in the upgrade
  agent's schedule order (control-plane nodes sorted by name). If none
  qualifies, stop and ask.
- **build node**: a server that is neither the canary nor the controller
  node (the first by name if several), else any server other than the
  canary. Builds and
  KVM tests (fork VM tests, `checks.*` VM tests) run there; it pushes to
  the S3 cache, which warms the other nodes.
- **rolling order** (node changes): the canary (during the canary step),
  then the other non-controller servers one at a time, the controller node
  last.

## Ground rules

- **Approval gates.** Pushing to `master` changes production (the upgrade
  agent rolls master nightly, and the silo webhook redeploys instances).
  Never push to master unless the operator (Josh) has approved this change
  going to master; if your instructions don't say so, stop at the verified
  canary (or the tested branch, for instance-only changes) and report.
  Everything before that (work branch, builds, tests, canary) is yours to do.
  A push to a tenant's repo (their seed pin) needs the operator's OK too.
- **Branches.** Work on a branch named for the change. Push work branches
  to the `github` remote only: a push to `origin` (silo) fires the
  production webhook. Master goes to `origin` (silo + GitHub).
- **Commits** are GPG-signed (`git commit -S`) and end with
  `Co-Authored-By: Joshua Perry <josh@6bit.com>`. Throwaway test branches
  too.
- **Background agents** (subagents running a narrative) work in their own
  git worktree, never the shared checkout: switching its branch pulls the
  ground out from under everyone else.
- **Never** run `nixos-rebuild switch` by hand on a node, or start
  `seed-upgrade.service` directly: both bypass the upgrade Lease. Canaries
  go through the agent too (`upgrade-ref`).
- **Stop and ask** (report back; don't improvise) when: the agent holds
  with a Warning (`UpgradeHeld`), a production pod doesn't come back, Ceph
  isn't HEALTH_OK afterwards, a rollback looks necessary, or the change does
  something you can't explain from its diff.

## Access and environment

The state file's Cluster facts has the host aliases; replace `<node>`
below with a host.

- `ssh <node>` from signi. `kubectl` works on every node
  (`/etc/rancher/k3s/k3s.yaml`). When a node is the one upgrading, run
  kubectl from another one.
- Nodes can't reach each other by hostname (no `nix copy` between them),
  but `nix copy --no-check-sigs --to ssh-ng://<node> <paths>` works from
  signi. Every node pulls from the S3 binary cache, so a build on one node
  warms the rest.
- `sudo` on the nodes is plain sudo (no `--why`). Ceph: `sudo
  /run/current-system/sw/bin/ceph ...`.
- Build on nodes with `--option builders ""` (the build pool otherwise
  forwards builds back and deadlocks) and `--option eval-cache false`.
  Build from a pushed commit (`github:loomtex/seed/<commit>?dir=infra#...`),
  not a copied working tree: it tests exactly what the agent will build.
  Use the commit hash, not the branch name: nix caches what a `github:`
  branch ref resolves to (~1 h), so after a second push a branch-name build
  can silently build the old commit.
- Long jobs (builds, waits) run detached on the node and write a result
  file; poll it with a fresh ssh each time rather than holding one ssh open:
  ```bash
  ssh <node> 'mkdir -p ~/build/<job> && cat > ~/build/<job>/run.sh' <<'EOF'
  ...commands, exit non-zero on failure...
  EOF
  ssh -n <node> 'cd ~/build/<job> && rm -f rc &&
    (setsid nohup bash -c "bash run.sh > out 2> log; echo \$? > rc" >/dev/null 2>&1 < /dev/null &)'
  ssh -n <node> 'cat ~/build/<job>/rc 2>/dev/null'   # empty = still running
  ```
  Put anything with its own quotes or redirections in the script file: the
  command line sits inside three layers of quoting.
- `pkill -f <pattern>` over ssh matches the remote shell's own command
  line if the pattern appears in it; use a bracket trick (`"[k]136build"`).
  As root it also matches **production** processes with the same command
  line (a hand-run `pool-manager.mjs` vs the pool-manager pod's): stop
  anything you started by its PID (write a pid file when you start it).
- Tools inside `systemd-run` units don't have the system PATH; use full
  paths (`/run/current-system/sw/bin/...`).
- Node journals are in the cluster's local time zone (Cluster facts);
  `journalctl --since "<time> UTC"` to query in UTC.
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

## Tools on signi

- Vultr API: `nix run .#vultr -- <command>` (key at
  `/run/secrets/ada/vultr-api-key`)
- `nix develop ./infra` for node/tsc/jq/sops; sops/age, ssh-to-age,
  nixos-anywhere, clevis/jose as needed via nix
- `infra/helpers/`: provisioning helpers (`provision-stake`, `sops-enroll`,
  `clevis-bind`, `vultr`) and verification harnesses (`age-compat-matrix.sh`,
  `sops-tpm-check.sh`, `apf-429.sh`, `pool/`)
