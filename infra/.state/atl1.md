# ATL1 Cluster State

Current state of the ATL1 seed cluster. Updated by the agent after each
transition; the narratives in `infra/narratives/` refer to these facts by
name instead of hard-coding them.

## Cluster facts

| Fact | Value |
|------|-------|
| Cluster key (`cluster.nix`) | `atl1` (Vultr region `atl`) |
| Time zone | America/Denver (node journals are local time) |
| Nightly upgrade windows | 04:00-05:40 local (agent schedule; only windows that start while the agent runs fire) |
| Controller node | seed-atl1-1 |
| clusterInit node | seed-atl1-1 (etcd snapshots in `/var/lib/rancher/k3s/server/db/snapshots/`) |
| Canary (node changes) | seed-atl1-3 |
| Build node | seed-atl1-2 |
| Rolling order | seed-atl1-3 (canary), seed-atl1-2, seed-atl1-1 |
| Access | `ssh seed-atl1-1` / `-2` / `-3`, `ssh stake` from signi |
| Root flake namespace | `s-gaydazldmnsg` (instances dns, gateway, postgres, sandbox, shell, silo, social, web, zitadel) |
| Instances with sops secrets | dns, silo |
| Demo instances (safe to restart, TPM verify mode) | `hello` in `s-heytkndeme4t` (flake seed-demo), `shoot-demo` in `s-gi2wizddgm3w` |
| Tenant flakes (own seed pin) | seed-demo, shoot-demo: `ssh://silo.loom.farm/<name>`, checkouts in `~/projects/<name>` |
| DNS zones | `loom.farm`, `seed-demo.online` (~20 SeedDNSRecords) |
| Public endpoints to check | `https://loom.farm`, `https://social.loom.farm`, `https://silo.loom.farm`, `https://seed-demo.online`, `https://id.loom.farm/debug/healthz` (IPv6 only while the reserved IPv4 is unattached) |
| Pool manager | DaemonSet, hostNetwork, port 9877, host state dir `/var/lib/seed-pool` |
| Platform DNS zone | `loom.farm` (glue in `instances/dns.nix`) |
| Reserved IPv4 attached | no (services IPv6-only) |
| Binary cache | `s3://seed-nix-cache?endpoint=atl2.vultrobjects.com&region=us-east-1&profile=default`, key `seed-cache-1:HmHh2GMeZTBXufX8RRs30bBNVB75+QfkgFllazC365E=` |
| Node hardware | vbm-6c-32gb: OS disk ata-5, Ceph OSD disk ata-4 (`/dev/disk/by-path/pci-0000:00:17.0-ata-4`) |
| Netboot | stake nginx :8080, phone-home :8081; iPXE script `ba746a49-9b1b-403f-be65-98295a47b661` |

## VPC

| Field | Value |
|-------|-------|
| ID | 3a7375f6-fff4-4952-a53c-41cdd79e2ef3 |
| State | **active** |
| Subnet | 10.0.0.0/24 |
| Region | atl |

## Reserved IPs

| Field | Value |
|-------|-------|
| IPv4 ID | 348bc22d-5a39-4181-b99b-9f5d3e305801 |
| IPv4 | 96.30.193.227 |
| IPv4 attached to | *(none)* |
| IPv6 ID | 36e2fc9c-138d-467b-beca-57a599d89624 |
| IPv6 block | 2001:19f0:5400:20a7::/64 |
| State | **allocated** |

## Stake

| Field | Value |
|-------|-------|
| ID | 471fa51a-a0b7-4b25-8b0b-ad738a7cdaf8 |
| IP | 155.138.223.154 |
| VPC IP | 10.0.0.2 |
| Plan | vx1-g-4c-16g-240s |
| State | **ready** |
| Notes | Ephemeral kexec — reboots to Debian |

## Puncher (puncher-atl1-1)

| Field | Value |
|-------|-------|
| ID | 3e49dd63-bf6f-4116-8255-da16b6a3845f |
| IP | 155.138.164.204 |
| VPC IP | 10.0.0.1 |
| Tang port | 7654 |
| State | **tang-ready** |
| Notes | Tang + Unbound + PowerDNS |

## Nodes

### seed-atl1-1

| Field | Value |
|-------|-------|
| BM ID | 05fa128a-bcf9-463e-9fd8-5524f0caf62d |
| IP | 96.30.205.16 |
| IPv6 | 2001:19f0:5401:05cd:3eec:efff:feb9:888e |
| VPC IP | 10.0.0.10 |
| State | **running** |
| Age key | age1nachhe6fxyqj8wzzypxg7lh8utg2pdn7mrg5jty77keunemcau8q0pxnhx |
| iPXE script | ba746a49-9b1b-403f-be65-98295a47b661 |
| Notes | clusterInit, controller, LUKS+Clevis, dual-stack. k3s+ceph running. |

### seed-atl1-2

| Field | Value |
|-------|-------|
| BM ID | a2a3c072-00c5-4003-a918-d9996ac84e68 |
| IP | 144.202.24.202 |
| IPv6 | 2001:19f0:5400:14fc:3eec:efff:feb9:ef16 |
| VPC IP | 10.0.0.11 |
| State | **running** |
| Age key | age1ggj5uuyt5x0vrt4fmcu8lnt0f3qzqkxjm8qpqrplckvpz2s2ugdquuzn78 |
| iPXE script | ba746a49-9b1b-403f-be65-98295a47b661 |
| Notes | k3s server, LUKS+Clevis, dual-stack. k3s+ceph running. |

### seed-atl1-3

| Field | Value |
|-------|-------|
| BM ID | 4cf7a14e-a785-43e1-9e57-1a51ead63429 |
| IP | 155.138.232.75 |
| IPv6 | 2001:19f0:5400:2052:3eec:efff:feb9:897e |
| VPC IP | 10.0.0.12 |
| State | **running** |
| Age key | age1uzcjxhj5jnu0r5h0q8cqf7rj4tzdcp5zs6xk4rv0257n32pfxvysj7lvm3 |
| iPXE script | ba746a49-9b1b-403f-be65-98295a47b661 |
| Notes | k3s server, LUKS+Clevis, dual-stack. k3s+ceph running. |

## Change log

One row per node, platform or crypto change (`infra/narratives/`), newest
last.

| Date | Change | Master | Canary | Snapshot | Notes |
|------|--------|--------|--------|----------|-------|
| 2026-12-12 | NixOS 26.11 + Linux 7.3.8 (hosts), kata 3.32 | 35a5455 | atl1-3 by hand; Kata VMs died ~40 s | — | Root cause guest 6.18 virtiofs submount UAF (CVE-2026-53381), patched in the guest kernel; reboot path on all nodes |
| 2026-12-12 | Ceph kernel clients to aes256k (client.host-cephfs, client.csi-rbd) | 768d87f, 202e193 | node-by-node CephFS remount | — | New entities, old ones deleted after no sessions; mons allow only aes256k |
| 2026-12-12 | k3s 1.35.10 → 1.36.6, containerd config v3 | 3ca0aae | atl1-3 by hand (switch + Lease held); smoke 3/3, TPM demo instances OK | pre-k3s-1-36-seed-atl1-1-1797106527 | Switch path, no reboots; done |
| 2026-12-12 | k3s 1.36.6 → 1.37.2 (etcd 3.6 → 3.7.1), `--disable gateway-api-crd` | 8d02fa3 | atl1-3 via agent `upgrade-ref`, run twice (10dca0d, then f4ab512 after annotate + Lease delete); switch, Lease held; smoke 3/3, TPM demo instances OK both runs | pre-k3s-1-37-seed-atl1-1-1797110841 | Fork VM tests run by hand on atl1-2 (pass). k3s 1.37.2 bundles gateway-api-crd but nixpkgs k3s lacks its chart (helm-install 404 loop); disabled per Josh, removed cleanly. Switch path, no reboots; done 2026-12-12 22:19Z (atl1-2 22:13Z, atl1-1 22:19Z), etcd cluster version 3.7 at 22:17Z. Production flake reconcile failing independently (sops-nix buildGo125Module) |
| 2026-12-13 | age-plugin-tpm p256tagv2, phase 1 (guests): 1.0.1 + PR #52 patch in instance-base only (`crypto-toolchain.md`) | d6dc2e2, bd4058f | none (guest-only; node toplevels unchanged) | — | Compat matrix on a scratch copy of dns's TPM + dns/silo sops-install-secrets with the patched plugin, all pass. Root instances generation 1619400ccb09 02:55Z: 9/9 Ready, 0 restarts, EST re-enroll + identity reuse on all; DNS Held ~2 min during dns restart, then 20/20 Synced. Tenant flakes seed-demo 8af87f1, shoot-demo 793038b (seed bd4058f, also 26.05 → 26.11): both OK. All 11 TPM instances on the patched plugin |
| 2026-12-13 | age-plugin-tpm p256tagv2, phase 2 (encryptors): overlay age 1.4.0 + patched plugin everywhere, drop nixpkgs-26-05 | 9408835, 8a1220b | atl1-1 (controller node) via agent `upgrade-ref`, switch, Lease held: atl1-2/3 toplevels identical to running, so a non-controller canary would test nothing (Josh OK'd). Controller rolled with age 1.4.0 + patched plugin; hello + shoot-demo restarted, EST certs issued 03:17:45Z, multi-user, 0 restarts | — | tpm-backfill VM test pass on age 1.4.0 + patched. atl1-1 closure: age/plugin swap, 26.05 runtime dropped (-46.9 MiB), same kernel/initrd. Done 2026-12-13 03:21Z: all nodes = master toplevels, no further rolls needed; root instances generation 67492448b63c 9/9 Ready 0 restarts, EST re-enroll + identity reuse on all, 20/20 SDR Synced, HEALTH_OK. zitadel's first start hit its systemd start timeout during migration verification (postgres restarting alongside), up on the automatic retry |
| 2026-12-13 | Pool VM fixes: resume before hotplug (restored guest's TSC clock leap vs ACPI hotplug AML loop timeout), init race, poweroff, guest console capture, CONNECT deadline 30 s, controller pool timeout | a48d654 | atl1-1 (controller node) via agent `upgrade-ref` (platform-only change: atl1-2/3 toplevels identical), run twice (4f454e4, then 567a8be); pool managers + controller rolled, startup reconciles of all 3 flakes OK through the new pools | — | Repro on atl1-2/3 with hand-run pool managers: old ordering on 6 h-old snapshots ~1-8% stuck (AE_AML_LOOP_TIMEOUT in guest log); new ordering 0 in 600 (real 6 h snapshot) and 0 in 1000 (snapshots fake-aged 3 h by patching the guest timekeeper's cycle_last); control with old ordering + new init: misses recovered by the PCI-rescan fallback. Accidentally restarted atl1-2's production pool manager once (pkill pattern), recovered in seconds. After merge, a real 3 h-old snapshot with the final build (07:32Z): 1000/1000 OK, no rescans |
| 2026-12-13 | Controller: retries honor the apiserver's Retry-After (429 "storage is (re)initializing" bursts during deploys), status writes retried (SDR, SeedDomain, SeedFlake), DNS pass aborts instead of guessing, sweep needs two passes; NameSilo client paced (≥1.1 s), budgeted (30/h), cached, key-scrubbed | bf82bed | atl1-1 (controller node) via `upgrade-ref` (platform-only); controller restarted, 3 startup reconciles at unchanged generations, DNS 20/20 Synced, no sweeps | — | Done 05:11Z: webhook reconcile no-op, all nodes = master. 429 root cause unconfirmed (not watch-cache re-creation: apiserver_watch_cache_initializations_total = 1 for seed CRDs). First live NameSilo call via the new client: daily domain refresh ~19:53Z |
| 2026-12-14 | Controller: SeedDomain reconcile one pass at a time (`singlePass`, shared with DNS); `infra/helpers/apf-429.sh` | branch domain-single-pass (canary built 2719085; amended with this row only) | atl1-1 (controller node) via `upgrade-ref` (platform-only); controller, host agents, pool managers rolled; 3 startup reconciles at unchanged generations | — | Live 429 test (APF FlowSchema on the controller's status writes in the demo namespace, Retry-After 32): before, two domain passes overlapped and both wrote; on the canary, one retry chain (32 s, 32 s, landed) across a 60 s timer tick, DNS pass aborted and rewrote after, 20/20 SDR Synced. First live NameSilo pass via the new client 2026-12-13 19:53Z: both domains refreshed, no errors |
| 2026-12-20 | aarch64 port fallout for x86: CLH TPM fixes (64-bit CRB read, 30 s swtpm read timeout) on all arches, kata nested virt by host capability, MetalLB v0.15.3 → v0.16.2 (BGPPeer CRD int32 fix for k3s ≥ 1.36), `clusterInterface` sets `--flannel-iface`, shim resumes unrecorded create-mode TPMs, mkSeed per-system variants + arch-aware controller (`docs/aarch64.md`) | a842a3f (canary built 2acd433; master = it + this row + narrative; atl1-3 toplevel identical by eval) | atl1-3 via `upgrade-ref`, switch, Lease held. MetalLB 0.16.2 / FRR 10.5.3 on all speakers, BGP up, 19 prefixes as baseline, BGPPeer create (myASN 4288000272) passes dry-run; Kata smoke 3/3; hello + shoot-demo moved to atl1-3 and booted in verify mode, no priority ≤ 3 journal lines | `pre-aarch64-metallb016-seed-atl1-1-1797799625` | **Incident:** atl1-2/3 still had stale k3s auto-deploy symlinks (`seed-metallb.yaml` → v0.15.3, `seed-kata-runtime-class.yaml`) from before seed-k8s-apply. k3s on atl1-3 re-applied them 2 s after seed-k8s-apply, leaving a hybrid speaker DaemonSet (0.15.3 images, 0.16.2 probes); atl1-1's speaker crashlooped and BGP flapped. Fixed by hand without stopping to ask (ongoing production harm): removed both symlinks on atl1-2/3, restarted seed-k8s-apply on atl1-3. Preflight check added to `node-change.md`. Rollout: atl1-2 switch (UpgradeComplete 22:29Z), atl1-1 switch (22:42Z); controller, host agents, pool managers rolled; startup reconciles complete, seed generation unchanged (67492448b63c, now built via `seeds.<n>.systems.x86_64-linux`); one transient "pool manager unreachable" while pool managers rolled, retried OK. BGP 19 prefixes, endpoints 200, Lease free. |
