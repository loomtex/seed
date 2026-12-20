# Seed on aarch64

Seed was tested on AWS Graviton 2 on 2026-12-19/20. Graviton 2 uses Neoverse N1, the same core as Ampere Altra. Everything Seed does on x86_64 also worked there:

- k3s, the controller and the host agent;
- the controller building aarch64 instance images;
- Kata/Cloud Hypervisor guests;
- the shim-owned vTPM, including create → verify and moving to another node;
- MetalLB BGP.

It needed the arm64 fixes below. The test also found platform bugs that affect every cluster, x86 included.

Authors: Ada, Joshua Perry.

## Test setup

`tests/aws-arm64/` is a standalone flake, not part of the main flake's outputs:

| Host | Instance type | Role |
|---|---|---|
| arm-1 (10.90.0.11) | c6g.metal (64 vCPU) | k3s server (`--cluster-init`), controller, NFS export of the TPM state tree |
| arm-2 (10.90.0.12) | c6g.metal | k3s agent; mounts the TPM tree over NFSv4 |
| arm-frr (10.90.0.5) | t4g.small | FRR, BGP peer of both nodes (ASN 64513 ↔ 64512) |

- **Image:** NixOS 26.11 AMI. The hosts ran kernel 6.18 at first, then the production 7.3 series after a reboot; the guests ran kernel 6.18.
- **Software:** k3s 1.37.2, Kata 3.32, Cloud Hypervisor v55.
- **AWS:** account quota of 132 vCPUs in us-east-2a. The AWS access setup is recorded in the nuketown memory, not in this repo.
- **Stand-ins for production:**
  - NFS replaced CephFS. It has the same flock semantics, and the sentinel carries the fsid `aws-arm64-test-nfs`.
  - There was one server, not three: two etcd members only add a quorum hazard.
- **Data path limit:** AWS only delivers to addresses attached to an instance, so traffic to the LoadBalancer IP was only tested towards the node holding it as a secondary IP.

The test instance is `tests/aws-arm64/instances/hello.nix`. It is an nginx page that reports:

- architecture and CPU;
- TPM device, age recipient and kernel command line;
- the TPM sysfs entries and the TPM/CRB lines from dmesg.

## What was verified

1. Both nodes were Ready on k3s 1.37, and the controller, host agent, cert-manager and MetalLB were running.
2. The controller's builder Job built `hello` for `aarch64-linux`, and it booted in a Kata VM. The guest saw the Neoverse N1 CPU (part 0xd0c) and ran NixOS on kernel 6.18.
3. vTPM:
   - The guest saw `/dev/tpm0` (CRB, ACPI) and `seed-tpm-init` created an age identity.
   - The controller recorded the SeedTPM after Ready and rolled the pod into verify mode.
   - After the pod moved to arm-2, the instance booted in verify mode with the same TPM (same age recipient).
4. BGP:
   - FRR had sessions with both speakers.
   - With `externalTrafficPolicy: Local` the /32 route followed the pod between nodes.
   - FRR reached `hello` on 10.90.0.100.
5. arm-2 rebooted into the 7.3 host kernel and rejoined as Ready.

## arm64 fixes

All of these are in the repo. Where a fix is also correct on x86_64, it applies everywhere.

| Fix | Where | Scope | Symptom without it |
|---|---|---|---|
| Ask CLH for nested virtualization only when KVM reports `KVM_CAP_ARM_EL2` | `patches/kata-clh-nested-host-cap.patch` | arm64 check; x86 keeps upstream (nested on) | CLH v55: "Nested virtualization requested but not supported"; no VM boots on N1 |
| CLH serial port `Null` rather than `Off` outside debug | `patches/kata-clh-serial-null.patch` | aarch64 only | CLH publishes an ACPI SPCR table even with serial off. An `acpi=force` guest takes the fake UART as its console and stalls, so the Kata agent's vsock times out. |
| Guest `kernel_params += acpi=force` | `module.nix` (`kataConfigEdits`) | aarch64 only | CLH describes the TPM only in ACPI; a directly booted arm64 kernel uses the device tree and never sees `/dev/tpm0` |
| TPM CRB serves aligned 64-bit register reads | `patches/cloud-hypervisor-tpm-crb-64bit-read.patch` | all | arm64 `tpm_crb` reads `CTRL_RSP_ADDR` as one 8-byte load; CLH rejected it, so probing failed with -EIO |
| swtpm data-socket read timeout 100 ms → 30 s | `patches/cloud-hypervisor-tpm-read-timeout.patch` | all | Software `TPM2_SelfTest` on N1 takes over 100 ms, so the guest's first TPM command failed with -EIO |
| Guest kernel built as arm64 `Image` (installed as `vmlinux`) | `flake.nix` | aarch64 only | — |
| Packages, apps and dev shells for both systems | `flake.nix` (`forAllSystems`); netboot and the `vm` app stay x86-only | — | — |

The last two CLH fixes were found by running CLH with `-vv` through a wrapper, not by guesswork. A busy x86 host can hit the 100 ms timeout too, and a 64-bit read is a valid CRB access on any architecture.

## Nested virtualization on arm64

Nested virtualization on arm64 needs FEAT_NV2 (Armv8.4+) in hardware. The host must also be booted with `kvm-arm.mode=nested`: Linux 6.16+ then reports `KVM_CAP_ARM_EL2`. CLH asks for exactly that capability before refusing a nested VM, so the kata patch asks first and only requests nesting when it is there.

- **Neoverse N1** (Graviton 2, Ampere Altra / Altra Max) implements Armv8.2. It has no nested virtualization, and no kernel option adds it.
- **Newer cores with FEAT_NV2** can run nested guests on bare metal with `kvm-arm.mode=nested`. Neoverse V2 (Graviton 4) is one. AmpereOne is reported to be another, which needs confirming on real hardware. Seed does not set that option yet.
- **CLH caveat:** CLH can't snapshot a nested aarch64 VM. The pool manager's warm VMs use snapshots, so they would need nesting off.

kata's arm64 confidential-computing probe asks KVM for capability 240 as an early ID for Arm CCA (RME). Mainline Linux has since given number 240 to `KVM_CAP_ARM_EL2`. On a host with nested KVM, `kata-runtime env` would therefore report "cca" guest protection. Only that report is wrong: CLH only enables protection with `confidential_guest`, which Seed never sets.

## Platform bugs the test found

| Bug | Affects | Status |
|---|---|---|
| Without `seed.k3s.clusterInterface`, the cluster ports went into `networking.firewall.interfaces.default`, which *is* the global set. That replaced every globally opened port, so the node lost SSH and the k3s API. | Any node without a cluster interface (atl1 sets one) | Fixed. The ports merge into the global lists. `clusterInterface` now also sets `--flannel-iface` (previously in `infra/profiles/seed-vpc.nix`). |
| MetalLB v0.15.3's BGPPeer CRD declares `myASN`/`peerASN` as `format: int32` with a uint32 `maximum`. Since Kubernetes 1.36 the apiserver rejects that schema when a BGPPeer is *created*. Existing peers still update, because of ratcheting. | Any fresh cluster on k3s ≥ 1.36, including a rebuilt atl1 | Fixed: MetalLB v0.16.2 (fixed upstream in 0.16.0/0.16.1). FRR mode is deprecated in 0.16 but still shipped. |
| The controller always rendered an IPv6 ingress Service. On IPv4-only clusters every reconcile failed, so the stored desired state the TPM flip needs never existed. | IPv4-only clusters | Fixed: rendered only with `SEED_IPV6_BLOCK`. |
| TPM create-mode deadlock. If a first boot fails after the shim wrote `tpm2-00.permall` and `tpm-fingerprint`, there is no SeedTPM, because the pod never got Ready. The controller kept rendering create mode and the shim refused the existing permall, so the instance stayed stuck until an operator moved the state dir. | Any cluster | Fixed in `patches/kata-shim-swtpm.patch`. Create mode resumes such a TPM when `tpm-fingerprint` is valid and matches the state, without `SWTPM_SEED_ALLOW_CREATE`. The shim rewrites the file so the controller records it after Ready. A missing (host-agent era), damaged or mismatched file is still refused. |
| Instances are `x86_64-linux` unless the tenant flake says otherwise, and the controller is not arch-aware. | Mixed or arm-only clusters | Open; see below. |

## Instance architecture

**How the test ran guests:** the test flake set the system explicitly:

```nix
seeds.hello = seed.lib.mkSeed { name = "hello"; system = "aarch64-linux"; module = ./hello.nix; };
```

`mkInstance` defaults `system` to `"x86_64-linux"`, and `seed.meta.system` carries it to the controller's eval. The controller never reads it: every node was arm64, so the builder Job and the pod could only land on arm64. A tenant flake that omits `system` would have failed to build there, since there's no x86 builder and no binfmt.

**Recommendation:** treat the architecture like `packages.<system>`, as a property of the closure the tenant chose, and make the controller enforce it rather than guess:

1. Keep `system` on `mkSeed`, with the x86_64 default, so existing flakes keep working.
2. Have the controller pin both the builder Job and the instance pod with `nodeSelector: kubernetes.io/arch` (amd64/arm64) derived from `meta.system`. That pin is what makes a mixed cluster safe.
3. If no Ready node of that architecture exists, report it, e.g. an event or flake status saying "no arm64 nodes". Don't leave a Job Pending or a pod in ImagePullBackOff.

The alternative is for tenants to export `seeds.<system>.<name>` and let the controller pick its own architecture. That doubles every eval and build for a choice the tenant should make once. Builds can't detect the cluster either: flake evaluation is pure, so there's no `currentSystem`.

The selector changes every Deployment's pod template, so turning it on rolls each instance once. That's best done with a planned deploy.

## Re-running the test

1. Launch arm-1, arm-2 and arm-frr from the NixOS AMI in the test subnet (`net.nix`).
2. Write `/var/lib/seed-test/k3s-token` on both nodes.
3. Copy `tests/aws-arm64` to the nodes and switch each with `.#<host>`.
4. Manual steps:
   - Copy the instance closure to the node that doesn't run the builder: `nix copy --no-check-sigs`. The nodes share no binary cache.
   - Write the TPM sentinel (tmpfiles does this on arm-1).
   - Check that BGPPeers can be created. The test patched the BGPPeer CRD by hand; with MetalLB v0.16.2 that should no longer be needed, but it hasn't been re-tested.
5. Never set the boot profile before a live `switch-to-configuration test` with a revert timer has proved the node stays reachable. The firewall bug cost two arm-1 relaunches.
