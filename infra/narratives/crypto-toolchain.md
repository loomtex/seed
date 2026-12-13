# Crypto Toolchain Changes (age, age-plugin-tpm, sops)

How to change the versions of `age`, `age-plugin-tpm` or `sops` that guests
and nodes run without locking anything out of its secrets: a nixpkgs bump that
moves them, a CVE fix, or a patch carried ahead of an upstream release.

This is a narrative for an agent to follow and improve as it goes (read
`README.md` first). It sits on top of the change narratives: the
node/controller side of a crypto change is a normal node or platform change
(`node-change.md` / `platform-change.md`: ground rules, approval gates,
canary, run log), and the guest side is a normal instance deploy
(`platform-change.md`, "Instance-only changes").
What this file adds is the **order**, and how to prove each step is safe
before it ships.

## Why the order matters

Every TPM instance has an age identity bound to its vTPM (`age-plugin-tpm
--generate`, `<state-dir>/guest/age-identity`). Things are encrypted to it in
two places, by code that is not in the guest:

- **EST** (`src/controller/est.ts`): to issue an instance's SPIFFE cert, the
  controller encrypts a nonce with `age -r <recipient>` (the `# Recipient:`
  line of the identity file, an `age1tpm1…` plugin recipient) and the guest
  must decrypt it (`seed-cert-enroll`, `age -d` + the plugin). Renewal runs
  every 12 h and the cert lasts 24 h, so a guest that can't decrypt loses its
  cert within a day.
- **sops** (`secrets/*.yaml`, `.sops.yaml`): an operator editing a secret
  re-wraps its data key for every recipient, using the age library in `sops`
  and, for `age1tpm1` recipients, the plugin on the operator's PATH. The
  guest's `sops-install-secrets` decrypts at activation, so a guest that
  can't read the new stanza boots without its secrets.
- `tpm-backfill` also encrypts (to `age-plugin-tpm -y`, an `age1tag1…`
  recipient) but decrypts with the same node toolchain, so it only needs the
  node to be self-consistent.

The stanza an encryptor writes depends on its versions, and an older
decryptor may not understand a newer stanza. A decryptor that understands
both is harmless to ship early. So: **decryptors first, encryptors last.**
Never the other way round, and never both in one push, because guests and
nodes roll at different times (guests on the master push, nodes one by one
over hours, tenant flakes whenever their owner bumps their seed lock).

### Who is which

| Role | Component | Ships with |
|---|---|---|
| decryptor | every guest: `sops.age.plugins`, `seed-cert-enroll`, `seed-tpm-init` (`instance-base.nix`) | root flake instances: master push. Tenant flakes: their own `flake.lock` (`seed` input) |
| encryptor | controller EST: `pkgs.age` + `pkgs.age-plugin-tpm` on the controller's PATH (`controller.nix`) | the controller node's switch (`platform-change.md`, controller source) |
| encryptor | operator `sops` edits | whatever plugin/sops the editor runs |
| self-contained | `tpm-backfill` (node) | every node's switch |

**Who picks the stanza.** It depends on the recipient form:

- `age1tpm1…` (the plugin's legacy form; the identity file's `# Recipient:`
  line, used by EST and `.sops.yaml`): `age` (or sops' age library) hands
  the wrap to the **plugin binary**, so the plugin's build decides, whatever
  `age`/sops version runs it. 2026-12: plugin 1.0.1 writes `p256tag` even
  under age 1.4.0; plugin 1.0.1 + PR #52 (built on age 1.4) writes
  `p256tagv2` even under age 1.3.2. Moving only the plugin on the nodes is
  an encryptor change.
- `age1tag1…` (`age-plugin-tpm -y`, the current form; plugin 1.0.1 warns
  that `age1tpm1` recipients are "from a previous version"): `age` wraps it
  natively, so the **age library** decides: age ≤ 1.3 → `p256tag`, age 1.4 →
  `p256tagv2`. `tpm-backfill` encrypts to this form. sops 3.13.3 (nixpkgs
  26.11) links age 1.3.1; sops `main` has moved to age 1.4.0, so the next
  sops release writes `p256tagv2` for these.

Moving `.sops.yaml` or EST from `age1tpm1` to `age1tag1` recipients is
itself an encryptor change: do it only after every guest reads the new
stanza.

### Finding every decryptor

- Root flake instances: `nix eval --json .#seeds --apply builtins.attrNames`.
- Every TPM instance on the cluster, tenants included:
  `ls /var/lib/seed-controller/tpm/` on a node (`<namespace>-<instance>`).
  For namespaces that aren't the root flake's, find the flake (the
  controller's flake list, or ask) and read the `seed` rev in its
  `flake.lock`; that rev's `instance-base.nix` is what the guest runs.
  2026-12: `seed-demo` (`hello`) and `shoot-demo`, both on silo
  (`ssh://silo.loom.farm/<name>`, `~/projects/<name>`).
- A running guest's actual plugin: the deployment image
  (`kubectl get deploy <i> -n <ns> -o jsonpath='{..image}'`, `nix:0/nix/store/…`)
  references its `nixos-system-*` toplevel; `nix-store -qR <toplevel> | grep
  age-plugin-tpm` on a node that has the image (the node running the pod).

## States

### planned

Write down the from/to versions for `age`, `age-plugin-tpm`, `sops`, and
the age library inside `sops-nix`'s `sops-install-secrets` (its `go.mod`,
`filippo.io/age`). Read their changelogs for stanza or recipient format
changes (new stanza types, new recipient prefixes, removed legacy formats).
If nothing about the wire format changes, this is an ordinary upgrade:
still run the matrix (below) to prove it, then ship in one go.

### planned → matrix-tested

Build every version pair you will have in production at any point of the
rollout (today's, the guests-moved state, the final state) and run them
against a **scratch copy** of a real instance's TPM. Never the live TPM:
the running pod's swtpm owns it.

- Build the binaries on signi (the overlay attrs are not flake outputs):
  ```bash
  e='let f = builtins.getFlake (toString ./.); p = import f.inputs.nixpkgs { system = "x86_64-linux"; overlays = [ f.overlays.default ]; }; q = import f.inputs.nixpkgs { system = "x86_64-linux"; }; in'
  nix build --no-link --print-out-paths --impure --expr "$e p.age"   # and q.age, p.age-plugin-tpm, ...
  ```
  and copy them to a node: `nix copy --no-check-sigs --to ssh-ng://<node>
  <paths>` works from signi (nodes can't copy between each other).
- `infra/helpers/age-compat-matrix.sh <tpm-state-dir> <swtpm-bin> <age-old>
  <age-new> <plugin-old> <plugin-new>` (as root on a node; `<swtpm-bin>` =
  any `/nix/store/*-swtpm-*/bin`). It encrypts a test string with every
  encryptor combination (to the identity file's recipient and to `-y`),
  prints each stanza type, and decrypts each ciphertext with every decryptor
  combination. Nothing secret is printed.
- `infra/helpers/sops-tpm-check.sh <instance-toplevel> <tpm-state-dir>
  <swtpm-bin> [plugin-pkg]` runs an instance's own `sops-install-secrets` and
  manifest against the scratch TPM, optionally with a different plugin, and
  prints secret names and sizes. Use it on every instance that has secrets
  (`secrets/*.yaml` in `.sops.yaml`). The toplevel must exist on that node:
  run it where the pod runs.
- **Pass:** the new decryptor reads everything every encryptor in the plan
  writes (including old ciphertext: existing secrets are not re-encrypted by
  the migration), and the stanza types match what you expect. Write the
  matrix into the run log.

### matrix-tested → guests-moved

Commit A (branch, then master with approval): guests get the new
decryptor, encryptors stay put.

- If the new versions come from the overlay, add them under a separate
  attribute (2026-12: `age-plugin-tpm-p256tagv2`) and point
  `instance-base.nix` at it (`agePluginTpm` let binding), leaving `pkgs.age`
  / `pkgs.age-plugin-tpm` (what `controller.nix` and the node use) alone.
- Check the guest closure has only the new plugin:
  `nix-store -qR $(nix build --no-link --print-out-paths .#seeds.<i>.toplevel) | grep age`.
- Check no node closure changed: the change should only touch
  `instance-base.nix` and a new overlay attribute nothing on the node
  references. If it does more, it is not a guests-only commit.
- Master push: the webhook rebuilds and rolls every root instance (each pod
  restarts once). Verify (`platform-change.md`, "Instance-only changes"), then per
  TPM instance: Running, `seed-tpm-init` skipped (identity reused), secrets
  present (instances with secrets reached multi-user; their service works),
  `seed-cert-enroll` succeeded (`kubectl logs` has the journal).
- Tenant flakes: bump their `seed` input to commit A (or later), push, and
  check the same things. They are tenants' repos: get the operator's OK for
  each.
- **Done when** every TPM instance in `ls /var/lib/seed-controller/tpm/`
  runs a toplevel with the new plugin. An instance not running at all (scaled
  to zero, broken) still counts: it gets the old toolchain when it comes
  back, so either move it or record why it doesn't matter.

### guests-moved → encryptors-moved

Commit B: the overlay itself moves (`age`, `age-plugin-tpm`), so the nodes
and the controller's EST pick up the new versions, and `instance-base.nix`
goes back to `pkgs.age-plugin-tpm` (the same package, so guests don't
change). Drop any nixpkgs pin input that only existed for the hold.

- Build every node's toplevel and decide the path (`node-change.md`,
  "planned → prepared"). If only the controller node changes (2026-12:
  `age` and the plugin were only on the controller's EST `PATH`), it's a
  platform change: canary the controller node (`platform-change.md`).
  Otherwise a node change, controller node last. Either way EST only
  changes when the controller node switches.
- After the controller node switches: restart one TPM instance (delete its
  pod) and check `seed-cert-enroll` succeeds. Before the push, run
  `tpm-backfill`'s VM test (`nix build -L --option builders ""
  .#checks.x86_64-linux.tpm-backfill`, KVM: on a node), which exercises the
  node toolchain end to end.
- sops: no re-encryption is needed. The next secret edit writes the new
  stanza; every guest can already read it.

### encryptors-moved → done

Remove the temporary attribute and the `agePluginTpm` indirection once
nothing references them, append the run log, and record in this file
anything that surprised you.

## Carrying an unmerged upstream patch

2026-12: age 1.4.0 wraps `age1tag1` recipients as `p256tagv2`, and so
does any plugin built on age 1.4 for `age1tpm1`; age-plugin-tpm 1.0.1 only
reads `p256tag` (Foxboron/age-plugin-tpm#51). What forced the hold on
26.11 was `tpm-backfill`'s `age1tag1` round trip (age 1.4 encrypts, 1.0.1
can't decrypt) and nixpkgs marking 1.0.1 broken; what keeps the patch
needed is moving off the legacy `age1tpm1` recipients, and any future
plugin release built on age 1.4. The fix, PR #52, was unmerged with the
maintainer unlikely to take it as is, so seed carries it as
`patches/age-plugin-tpm-p256tagv2.patch` (`gh pr diff 52 -R
Foxboron/age-plugin-tpm`, base = the v1.0.1 tag) on the nixpkgs package.

- Review a crypto patch against the library it implements, not the PR's
  description: for #52 the tag and HPKE labels were checked against
  `filippo.io/age` v1.4.0 `tag/tag.go` (`TagV2`, `Tag`, `WrapWithLabels`).
- The patch changes `go.mod`, so `vendorHash` changes: set
  `lib.fakeHash`, build, take the `got:` hash.
- nixpkgs marks the plugin `broken` with age ≥ 1.4; override `meta.broken`
  only on the patched build, and build it against the new age
  (`.override { age = prev.age; }`) so its own tests (`age` round trip in
  `scripts_test.go`) exercise the new format.
- Change `pname`, not `version` (overriding `version` without `src` warns on
  every eval), so the store path shows it's the patched build.
- Watch for an upstream release with the fix (`gh release list -R
  Foxboron/age-plugin-tpm`). When nixpkgs has it, replace the patch with the
  release and run the matrix again: an upstream fix that differs from the
  carried patch can disagree on edge cases.
