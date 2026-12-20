{
  description = "The Vercel for Nix derivations — VM-isolated compute on k3s + Kata Containers";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-26.11";
    nix-snapshotter = {
      url = "github:joshperry/nix-snapshotter/k3s-1.37-support";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    sops-nix = {
      url = "github:Mic92/sops-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { self, nixpkgs, nix-snapshotter, sops-nix, ... }:
  let
    # Node and instance platforms. x86_64 runs atl1; aarch64 (Neoverse N1:
    # Graviton 2, Ampere Altra) is being brought up. Outputs that only make
    # sense on the production cluster (seeds, VM tests, netboot installer)
    # stay x86_64-only.
    systems = [ "x86_64-linux" "aarch64-linux" ];
    forAllSystems = nixpkgs.lib.genAttrs systems;
    pkgsFor = system: import nixpkgs {
      inherit system;
      overlays = [
        nix-snapshotter.overlays.default
        self.overlays.default
      ];
    };

    system = "x86_64-linux";
    pkgs = pkgsFor system;

    mkInstance = import ./lib/mkInstance.nix { inherit nixpkgs; seed = self; };
    # The image is built with the instance's own platform's pkgs.
    mkImageFor = system: import ./lib/mkImage.nix { pkgs = pkgsFor system; };
    mkImage = mkImageFor system;
    mkSeed = import ./lib/mkSeed.nix { inherit mkInstance mkImageFor systems; };
  in {
    # Overlay: patch kata-runtime for nix-snapshotter + CLH paths + TPM kernel
    overlays.default = final: prev: {
      # Custom guest kernel: kata's minimal config + TPM 2.0 CRB support
      # Upstream kata-images ships without CONFIG_TCG_TPM — we rebuild
      # the guest vmlinux from the same config with TPM options enabled.
      # Version and config number follow the kata release (versions.yaml,
      # tools/packaging/kernel/kata_config_version).
      kata-guest-kernel-tpm = let
        # CLH direct-boots an ELF vmlinux on x86_64 and the raw Image on
        # aarch64; kata ships either under the name vmlinux.
        arm = final.stdenv.hostPlatform.isAarch64;
        kernelTarget = if arm then "Image" else "vmlinux";
        kernelImage = if arm then "arch/arm64/boot/Image" else "vmlinux";
      in final.stdenv.mkDerivation {
        pname = "kata-guest-kernel-tpm";
        version = "6.18.35";

        src = final.fetchurl {
          url = "https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-6.18.35.tar.xz";
          hash = "sha256-94YCkyIZEl4hHF9b/YTtz9TsXOiPyUT4JIQT9mW+8jY=";
        };

        # Upstream 06b41351779e (v7.2, stable 6.18.37, CVE-2026-53381): since
        # 6.18 RELEASE is async, and a virtiofs submount superblock (virtiofsd
        # --announce-submounts) torn down by an exiting private mount namespace
        # leaves the RELEASE reply to iput() a dead inode. The oops kills the
        # virtio-fs done_work kworker, so every later read in the guest hangs
        # and the agent dies. Drop once the version above is >= 6.18.37.
        patches = [ ./patches/guest-kernel-virtiofs-submount-uaf.patch ];

        nativeBuildInputs = with final; [
          flex bison bc perl openssl elfutils
        ];

        configurePhase = ''
          runHook preConfigure

          # Start from kata's minimal guest kernel config
          cp ${prev.kata-runtime.passthru.kata-images}/share/kata-containers/config-6.18.35-197 .config
          chmod +w .config

          # Enable TPM 2.0 support (CRB interface for CLH/swtpm)
          sed -i 's/^# CONFIG_TCG_TPM is not set$/CONFIG_TCG_TPM=y/' .config
          sed -i 's/^# CONFIG_SECURITYFS is not set$/CONFIG_SECURITYFS=y/' .config
          echo 'CONFIG_TCG_CRB=y' >> .config
          echo 'CONFIG_TCG_TPM2_HMAC=y' >> .config

          # POSIX ACLs + xattrs on tmpfs (/run): resolvconf and systemd setfacl
          # their runtime dirs and fail with EOPNOTSUPP without them
          sed -i 's/^# CONFIG_TMPFS_POSIX_ACL is not set$/CONFIG_TMPFS_POSIX_ACL=y/' .config
          sed -i 's/^# CONFIG_TMPFS_XATTR is not set$/CONFIG_TMPFS_XATTR=y/' .config

          # Resolve new dependencies
          make olddefconfig

          # The seds above match "is not set" lines; fail if a new kata config
          # words them differently instead of shipping a guest without them.
          for opt in TCG_TPM SECURITYFS TCG_CRB TCG_TPM2_HMAC TMPFS_POSIX_ACL TMPFS_XATTR; do
            grep -qx "CONFIG_$opt=y" .config || { echo "CONFIG_$opt not enabled"; exit 1; }
          done

          runHook postConfigure
        '';

        buildPhase = ''
          runHook preBuild
          make -j$NIX_BUILD_CORES ${kernelTarget}
          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall
          mkdir -p $out
          cp ${kernelImage} $out/vmlinux
          runHook postInstall
        '';

        # Don't try to strip the kernel binary
        dontStrip = true;
      };

      # CSI sidecars for Ceph RBD (and future CSI drivers)
      csi-provisioner = final.buildGoModule rec {
        pname = "csi-provisioner";
        version = "5.1.0";
        src = final.fetchFromGitHub {
          owner = "kubernetes-csi"; repo = "external-provisioner";
          rev = "v${version}"; hash = "sha256-NmKfRgnVj4auBZp3SRX5yb3r4clMN7gNenPaaz3ZyTY=";
        };
        vendorHash = null;
        subPackages = [ "cmd/csi-provisioner" ];
        ldflags = [ "-s" "-w" "-X main.version=v${version}" ];
      };

      csi-attacher = final.buildGoModule rec {
        pname = "csi-attacher";
        version = "4.7.0";
        src = final.fetchFromGitHub {
          owner = "kubernetes-csi"; repo = "external-attacher";
          rev = "v${version}"; hash = "sha256-TqfBLZQjLqNCg3awhrvedK8Ye4MODP9EFHyYQ7jM+qI=";
        };
        vendorHash = null;
        subPackages = [ "cmd/csi-attacher" ];
        ldflags = [ "-s" "-w" "-X main.version=v${version}" ];
      };

      csi-resizer = final.buildGoModule rec {
        pname = "csi-resizer";
        version = "1.12.0";
        src = final.fetchFromGitHub {
          owner = "kubernetes-csi"; repo = "external-resizer";
          rev = "v${version}"; hash = "sha256-4YN4XzLjjhULfkxmgMpSVYK4H/snJDSnCdub6Vn7BFw=";
        };
        vendorHash = null;
        subPackages = [ "cmd/csi-resizer" ];
        ldflags = [ "-s" "-w" "-X main.version=v${version}" ];
      };

      csi-node-driver-registrar = final.buildGoModule rec {
        pname = "csi-node-driver-registrar";
        version = "2.12.0";
        src = final.fetchFromGitHub {
          owner = "kubernetes-csi"; repo = "node-driver-registrar";
          rev = "v${version}"; hash = "sha256-5uWpaIbD/bmAwLdwkU8GHxrSjD3bw0tibofTqumC+dA=";
        };
        vendorHash = null;
        subPackages = [ "cmd/csi-node-driver-registrar" ];
        ldflags = [ "-s" "-w" "-X main.version=v${version}" ];
      };

      # Split-path NVRAM backend for multi-host TPM: routes permall to
      # shared storage (CephFS) and volatile state to local tmpfs.
      # IMPORTANT: This is a separate package, NOT an override of pkgs.swtpm.
      # Overriding swtpm globally would cascade: tpm2-tss (test dep on swtpm)
      # → systemd → zfs → ceph → everything, rebuilding the entire closure.
      swtpm-seed = prev.swtpm.overrideAttrs (old: {
        pname = "swtpm-seed";
        patches = (old.patches or []) ++ [
          ./patches/swtpm-seed-backend.patch
        ];
      });

      # age-plugin-tpm 1.0.1 + Foxboron/age-plugin-tpm#52 (head e0a4714,
      # unmerged): nixpkgs' 1.0.1 can't decrypt the p256tagv2 stanzas age 1.4
      # writes for age1tag1 recipients (#51) and is marked broken with age
      # 1.4. The patched build reads p256tag and p256tagv2 and writes
      # p256tagv2 for age1tpm1 recipients too. Drop the patch for a release
      # that has the fix, after re-running the compat matrix
      # (infra/narratives/crypto-toolchain.md, "Carrying an unmerged upstream patch").
      age-plugin-tpm = prev.age-plugin-tpm.overrideAttrs (old: {
        pname = "age-plugin-tpm-p256tagv2";
        patches = (old.patches or []) ++ [ ./patches/age-plugin-tpm-p256tagv2.patch ];
        vendorHash = "sha256-3mowMNt8brgxyxagoDRZpO2CFlyG2FbyPhTXnWBbWmU=";
        meta = old.meta // { broken = false; };
      });

      # vTPM fixes for CLH, found on aarch64 but wrong on any host:
      # - the CRB device rejected 64-bit register reads, which arm64 guests
      #   use for CTRL_RSP_ADDR (x86 guests split them, so it never showed);
      # - a 100 ms read timeout on the swtpm data socket, shorter than
      #   software TPM2_SelfTest takes on Neoverse N1 (or a busy x86 host).
      # Either one made the guest's tpm_crb fail with -EIO.
      cloud-hypervisor = prev.cloud-hypervisor.overrideAttrs (old: {
        patches = (old.patches or []) ++ [
          ./patches/cloud-hypervisor-tpm-crb-64bit-read.patch
          ./patches/cloud-hypervisor-tpm-read-timeout.patch
        ];
      });

      # Zitadel v4 — nixpkgs is stuck on v2.71.7
      zitadel = final.callPackage ./pkgs/zitadel/package.nix {};

      kata-runtime = prev.kata-runtime.overrideAttrs (old: {
        # Patch kata shim to support multi-mount rootfs from snapshotters
        # like nix-snapshotter that return overlay + bind mounts:
        # 1. Populate rootFs metadata from first mount even with multiple mounts
        # 2. Copy Mount.Target field for subdirectory bind mount resolution
        # 3. Use recursive bind (MS_BIND|MS_REC) so sub-mounts propagate
        #    through virtiofs into the guest VM
        # 4. Shim-owned swtpm: for pods annotated seed.loom.farm/tpm-mode the
        #    shim checks the CephFS sentinel, takes the per-TPM session
        #    flock, runs swtpm and verifies the TPM fingerprint before CLH
        #    starts (kata-shim-swtpm.patch, virtcontainers/swtpm.go)
        patches = (old.patches or []) ++ [
          ./patches/kata-multi-mount-rootfs.patch
          ./patches/kata-tpm-socket.patch
          ./patches/kata-shim-swtpm.patch
        # 5. Request nested virtualization from CLH only where KVM can give
        #    guests EL2 (aarch64: KVM_CAP_ARM_EL2, FEAT_NV2 hosts booted with
        #    kvm-arm.mode=nested). CLH v55 refuses to boot a nested VM on
        #    hosts without it (Neoverse N1: Graviton 2, Ampere Altra).
        #    x86_64 keeps upstream's default (nested on).
          ./patches/kata-clh-nested-host-cap.patch
        ]
        # 6. Serial port in Null (not Off) mode outside debug: on aarch64 CLH
        #    still publishes an SPCR table, and an acpi=force guest stalls
        #    writing to the missing UART. x86 has no SPCR; a Null UART there
        #    would only add port I/O exits.
        ++ final.lib.optionals final.stdenv.hostPlatform.isAarch64 [
          ./patches/kata-clh-serial-null.patch
        ];

        # Fix CLH paths, use TPM-enabled guest kernel, point the shim at
        # the seed:// swtpm build. swtpm_expected_fsid is cluster-specific
        # and set by module.nix (seed.tpm.expectedFsid).
        postInstall = (old.postInstall or "") + ''
          sed -i \
            -e 's!path = ".*cloud-hypervisor"!path = "${final.cloud-hypervisor}/bin/cloud-hypervisor"!' \
            -e 's!valid_hypervisor_paths = \[".*cloud-hypervisor"\]!valid_hypervisor_paths = ["${final.cloud-hypervisor}/bin/cloud-hypervisor"]!' \
            -e 's!kernel = ".*vmlinux.container"!kernel = "${final.kata-guest-kernel-tpm}/vmlinux"!' \
            -e 's!^#swtpm_path = ""!swtpm_path = "${final.swtpm-seed}/bin/swtpm"!' \
            "$out/share/defaults/kata-containers/configuration-clh.toml"
          grep -q '^swtpm_path = "${final.swtpm-seed}/bin/swtpm"' \
            "$out/share/defaults/kata-containers/configuration-clh.toml"
        '';
      });

    };

    # NixOS modules
    nixosModules = {
      # Node-level: k3s + nix-snapshotter + Kata/CLH
      default = {
        imports = [
          nix-snapshotter.nixosModules.default
          ./module.nix
        ];
        nixpkgs.overlays = [
          nix-snapshotter.overlays.default
          self.overlays.default
        ];
      };

      # Import alongside impermanence to auto-persist /var/lib/rancher
      persistence = ./persistence.nix;

      # Instance-level: seed.size, seed.expose, seed.storage, seed.connect
      instance = ./instance.nix;

      # Stripped NixOS profile for Kata VM guests
      instance-base = ./instance-base.nix;

      # sops-nix for instance secrets decryption via TPM
      sops = sops-nix.nixosModules.sops;

      # SSH any-key identity auth (used by seed-shell and silo)
      ssh-auth = ./ssh-auth.nix;

      # nginx pinned to a release with the 2026 HTTP/2 RCE fixes
      nginx = ./nginx.nix;

      # silo's git service on a plain NixOS host (local stand-in for VM tests)
      silo-standalone = ./instances/silo/standalone.nix;

      # Wrapped instance modules — seed.services.*
      postgresql = ./instance-modules/postgresql.nix;
      keycloak = ./instance-modules/keycloak.nix;
      zitadel = ./instance-modules/zitadel.nix;

      # Controller: reconciles instance definitions into Kata pods
      controller = ./controller.nix;
    };

    # Helpers: build Seed instances and images
    lib.mkSeed = mkSeed;
    lib.mkInstance = mkInstance;
    lib.mkImage = mkImage;

    # Combinable k8s components: pkgs -> args -> { image, imageRef, container }
    lib.mkK8sComponent = pkgs: import ./lib/mkK8sComponent.nix { inherit pkgs; };
    # Ceph RBD CSI composition: { pkgs, mkK8sComponent } -> config -> manifests
    lib.mkCephCsiRbd = import ./lib/mkCephCsiRbd.nix;
    # cert-manager: { pkgs, mkK8sComponent } -> config -> { manifests, platformCA, images }
    lib.mkCertManager = import ./lib/mkCertManager.nix;

    # Re-export nix-snapshotter home modules for rootless k3s consumers
    homeModules = nix-snapshotter.homeModules;

    # Test VM: boots k3s + Kata + controller, requires KVM on host
    nixosConfigurations.vm = nixpkgs.lib.nixosSystem {
      inherit system;
      modules = [
        self.nixosModules.default
        self.nixosModules.controller
        ./vm.nix
      ];
    };

    # Minimal NixOS netboot image for iPXE-based bare metal provisioning.
    # Boots SSH + DHCP, then nixos-anywhere handles disko + install.
    nixosConfigurations.installer = nixpkgs.lib.nixosSystem {
      inherit system;
      modules = [ ./infra/installer/installer.nix ];
    };

    apps = forAllSystems (system: let
      pkgs = pkgsFor system;
    in {
      # silo CLI — git-native issue tracker
      silo = {
        type = "app";
        program = "${self.packages.${system}.silo}/bin/silo";
      };

      # Derive IPNS CID from an Ed25519 SSH key for .seed-identity
      seed-identity = {
        type = "app";
        program = toString (pkgs.writeShellScript "seed-identity" ''
          exec ${pkgs.nodejs_22}/bin/node ${self.packages.${system}.controller}/app/seed-identity.mjs "$@"
        '');
      };

      # Record an instance's TPM fingerprint after verifying its age identity
      # (root, on a seed node): nix run .#tpm-backfill -- [--write-status] <ns> <instance>
      tpm-backfill = {
        type = "app";
        program = "${self.packages.${system}.tpm-backfill}/bin/tpm-backfill";
      };

      # Sign a plant invite code with a seed identity key
      seed-sign = {
        type = "app";
        program = toString (pkgs.writeShellScript "seed-sign" ''
          export PATH="${pkgs.openssh}/bin:$PATH"
          exec ${pkgs.nodejs_22}/bin/node ${self.packages.${system}.controller}/app/seed-sign.mjs "$@"
        '');
      };

      # One-liner: generate identity + sign + plant
      seed-plant = {
        type = "app";
        program = toString (pkgs.writeShellScript "seed-plant" ''
          set -euo pipefail
          export PATH="${pkgs.lib.makeBinPath [ pkgs.openssh pkgs.nodejs_22 ]}:$PATH"
          CTRL="${self.packages.${system}.controller}/app"

          usage() {
            echo "usage: seed-plant <flake-uri> <invite-code> [<identity-key>]" >&2
            echo "" >&2
            echo "Register a flake with the Seed platform." >&2
            echo "" >&2
            echo "If no identity key exists, generates one at .seed-identity-key" >&2
            echo "and writes the IPNS CID to .seed-identity." >&2
            echo "" >&2
            echo "Examples:" >&2
            echo "  seed-plant silo:my-app a3f8c2e1" >&2
            echo "  seed-plant github:me/app a3f8c2e1 ~/.ssh/seed-key" >&2
            exit 1
          }

          [ -z "''${1:-}" ] || [ -z "''${2:-}" ] && usage
          FLAKE_URI="$1"
          INVITE_CODE="$2"
          KEY_FILE="''${3:-.seed-identity-key}"

          # Generate identity keypair if it doesn't exist
          if [ ! -f "$KEY_FILE" ]; then
            echo "generating identity keypair at $KEY_FILE" >&2
            ssh-keygen -t ed25519 -f "$KEY_FILE" -C "seed-identity" -N "" -q
          fi

          # Derive CID and write .seed-identity
          CID=$(node "$CTRL/seed-identity.mjs" "$KEY_FILE")
          echo "$CID" > .seed-identity
          echo "identity: $CID" >&2

          # Sign the invite code
          SIG=$(node "$CTRL/seed-sign.mjs" "$INVITE_CODE" "$KEY_FILE")

          # Plant
          echo "planting $FLAKE_URI..." >&2
          ssh seed.loom.farm plant "$FLAKE_URI" "$INVITE_CODE" "$SIG"
        '');
      };
    } // nixpkgs.lib.optionalAttrs (system == "x86_64-linux") {
      vm = {
        type = "app";
        program = "${self.nixosConfigurations.vm.config.system.build.vm}/bin/run-nixos-vm";
      };
    });

    # Dogfooding: seed's own instances
    # Namespace grandparented from URI-based derivation (github:loomtex/seed)
    seeds = let ns = { namespace = "s-gaydazldmnsg"; }; in {
      web = mkSeed (ns // { name = "web"; module = ./instances/web.nix; });
      dns = mkSeed (ns // { name = "dns"; module = ./instances/dns.nix; });
      silo = mkSeed (ns // { name = "silo"; module = ./instances/silo; });
      shell = mkSeed (ns // { name = "shell"; module = ./instances/shell.nix; });
      gateway = mkSeed (ns // { name = "gateway"; module = ./instances/gateway.nix; });
      social = mkSeed (ns // { name = "social"; module = ./instances/social.nix; });
      zitadel = mkSeed (ns // { name = "zitadel"; module = ./instances/zitadel.nix; });
      postgres = mkSeed (ns // { name = "postgres"; module = ./instances/postgres.nix; });
      sandbox = mkSeed (ns // { name = "sandbox"; module = ./instances/sandbox.nix; });
    };

    # Controller + host agent TypeScript packages
    packages = forAllSystems (system: let
      pkgs = pkgsFor system;
      # Build TypeScript controller and host agent
      seedController = pkgs.buildNpmPackage {
        pname = "seed-controller";
        version = "0.1.0";
        src = pkgs.lib.cleanSourceWith {
          src = ./.;
          filter = path: type:
            let base = builtins.baseNameOf path; in
            (type == "directory" && builtins.elem base [ "src" ]) ||
            (type == "directory" && builtins.elem base [ "shared" "controller" "host-agent" "pool-manager" "acceptance" "cli" ]) ||
            builtins.match ".*\\.ts$" path != null ||
            builtins.match ".*\\.mjs$" path != null ||
            builtins.elem base [ "package.json" "package-lock.json" "tsconfig.json" "build.mjs" ];
        };
        npmDepsHash = "sha256-4YKyDpdPk57FpfeR6ilPVpS5JS/n2//Ph1dW8BksRL0=";
        buildPhase = ''
          runHook preBuild
          node build.mjs
          runHook postBuild
        '';
        installPhase = ''
          runHook preInstall
          mkdir -p $out/app
          cp dist/controller.mjs $out/app/
          cp dist/host-agent.mjs $out/app/
          cp dist/pool-manager.mjs $out/app/
          cp dist/acceptance.mjs $out/app/
          cp dist/seed-identity.mjs $out/app/
          cp dist/seed-sign.mjs $out/app/
          # Copy k8s client (external in esbuild)
          cp -r node_modules $out/app/
          runHook postInstall
        '';
      };
    in {
      # silo CLI — git-native issue tracker
      silo = import ./instances/silo/cli { inherit pkgs; };

      # Zitadel v4 (nixpkgs only has v2.71.7)
      zitadel = pkgs.zitadel;

      # Patched runtime pieces (exposed for building/testing the patches)
      swtpm-seed = pkgs.swtpm-seed;
      kata-runtime = pkgs.kata-runtime;

      # Bundled TypeScript
      controller = seedController;

      # Acceptance test runner (not an OCI image — runs from CLI)
      acceptance = pkgs.writeShellScriptBin "seed-acceptance" ''
        export PATH="${pkgs.lib.makeBinPath [ pkgs.openssh pkgs.curl ]}:$PATH"
        # Auto-detect k3s kubeconfig if no KUBECONFIG is set
        if [ -z "$KUBECONFIG" ] && [ -f /etc/rancher/k3s/k3s.yaml ]; then
          export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
        fi
        exec ${pkgs.nodejs_22}/bin/node ${seedController}/app/acceptance.mjs "$@"
      '';

      # Record fingerprints of existing instance TPM states (shim-owned swtpm
      # migration). Run as root on a node; see src/cli/tpm-backfill.sh.
      # Plain pkgs.swtpm (dir backend on a scratch copy), not swtpm-seed.
      tpm-backfill = pkgs.writeShellApplication {
        name = "tpm-backfill";
        runtimeInputs = with pkgs; [
          swtpm tpm2-tools age age-plugin-tpm kubectl
          coreutils gnused gawk diffutils util-linux kmod bash
        ];
        text = builtins.readFile ./src/cli/tpm-backfill.sh;
      };

      # OCI images for k8s deployment
      controllerImage = pkgs.nix-snapshotter.buildImage {
        name = "seed-controller";
        resolvedByNix = true;
        copyToRoot = pkgs.runCommand "controller-rootfs" {} ''
          mkdir -p $out/{app,tmp,nix/store}
          cp ${seedController}/app/controller.mjs $out/app/
          cp -r ${seedController}/app/node_modules $out/app/
        '';
        config.entrypoint = [ "${pkgs.nodejs_22}/bin/node" "/app/controller.mjs" ];
      };

      hostAgentImage = pkgs.nix-snapshotter.buildImage {
        name = "seed-host-agent";
        resolvedByNix = true;
        copyToRoot = pkgs.runCommand "host-agent-rootfs" {} ''
          mkdir -p $out/{app,tmp,nix/store,usr/bin}
          cp ${seedController}/app/host-agent.mjs $out/app/
          cp -r ${seedController}/app/node_modules $out/app/
          ln -s ${pkgs.iptables}/bin/iptables $out/usr/bin/iptables
          ln -s ${pkgs.iptables}/bin/ip6tables $out/usr/bin/ip6tables
          ln -s ${pkgs.iptables}/bin/iptables-restore $out/usr/bin/iptables-restore
          ln -s ${pkgs.iptables}/bin/ip6tables-restore $out/usr/bin/ip6tables-restore
          # upgrade agent: run host systemctl/cat in the host namespaces
          ln -s ${pkgs.util-linux}/bin/nsenter $out/usr/bin/nsenter
        '';
        config.entrypoint = [ "${pkgs.nodejs_22}/bin/node" "/app/host-agent.mjs" ];
      };

      builderImage = pkgs.nix-snapshotter.buildImage {
        name = "seed-builder";
        resolvedByNix = true;
        copyToRoot = pkgs.runCommand "builder-rootfs" {} ''
          mkdir -p $out/{tmp,nix/store,bin}
          ln -s ${pkgs.bash}/bin/bash $out/bin/sh
        '';
        config.entrypoint = [ "${pkgs.bash}/bin/bash" ];
        config.env = [
          "PATH=${pkgs.lib.makeBinPath [ pkgs.bash pkgs.coreutils pkgs.nix pkgs.kubectl pkgs.git ]}"
        ];
      };

      # Pool VM initramfs: cpio+gzip initramfs for snapshot-based nix eval/build VMs
      poolVmInitramfs = pkgs.runCommand "pool-vm-initramfs" {
        nativeBuildInputs = [ pkgs.cpio ];
      } ''
        # Create initramfs layout
        mkdir -p rootfs/{bin,proc,sys,dev,tmp,run,nix/store,nix/var/nix/daemon-socket}

        # Full static busybox for pre-virtiofs phase (needs mount, sleep, etc.)
        cp ${pkgs.pkgsStatic.busybox}/bin/busybox rootfs/bin/busybox
        for cmd in sh mount umount mkdir sleep cat echo ls ln chmod cp poweroff; do
          ln -s busybox rootfs/bin/$cmd
        done

        # Init script (two-phase: template boot + post-restore)
        #
        # Phase 1 (template boot): mount basics, then sleep forever.
        #   The pool manager pauses the VM via CLH API after boot.
        #
        # Phase 2 (after snapshot restore + virtiofs hotplug + resume):
        #   VM wakes from sleep. virtiofs has been hotplugged but not yet
        #   mounted. Mount it, set up PATH from nix store, listen on vsock
        #   for a command, execute it, write result.
        cat > rootfs/init << 'INITEOF'
#!/bin/sh
# Phase 1: basic mounts (runs on template boot)
mount -t proc proc /proc
mount -t sysfs sys /sys
mount -t devtmpfs dev /dev
mount -t tmpfs tmpfs /tmp
mount -t tmpfs tmpfs /run
mkdir -p /run/nix

echo ready > /tmp/.pool-ready

# Phase 2 (after snapshot restore + virtiofs hotplug + resume):
# Mount nixstore (always present), then serve commands.
# Additional mounts (nixvar, nixcache, PVC storage, etc.) are
# specified per-request in the JSON command and mounted by the agent.

# KERN_ERR so it reaches the serial console under "quiet": the pool
# manager keeps the console tail and logs these lines.
log() { echo "<3>pool-init: $*" > /dev/kmsg; }

# vsock and virtiofs are hotplugged after resume. If the guest misses the
# ACPI hotplug event (2026-12-13: AE_AML_LOOP_TIMEOUT when the restored
# guest's clock jump landed inside the event's AML loop; the pool manager
# now hotplugs only after the jump), the devices stay invisible and the old
# loop here spun forever on "tag <nixstore> not found". Fallback: after 1 s
# without the device, rescan the PCI bus every second.
# The fallback arms only after a clock leap. The template VM is snapshotted
# inside this loop, so the loop can't tell "waiting since template boot"
# from "waiting since resume" by counting; but a restored VM whose snapshot
# is old shows a clock leap (more than 1 s between two 100 ms polls), and
# that is also the only case that loses the hotplug event (the ACPI loop
# timeout needs a leap of 30 s or more). Young snapshots barely leap and
# never need it. Unarmed, a missing device is left to the pool manager's
# 30 s CONNECT deadline.
armed=0
rescans=0
uptime_cs() { read -r up _ < /proc/uptime; echo $(( ''${up%.*} * 100 + 1''${up#*.} - 100 )); }
wait_dev() { # <description> <test command...>; gives up 30 s after arming
  desc="$1"; shift
  ticks=0
  last=$(uptime_cs)
  until "$@" 2>/dev/null; do
    now=$(uptime_cs)
    if [ $((now - last)) -gt 100 ]; then armed=1; ticks=0; rescans=0; fi
    last=$now
    if [ "$armed" = 1 ]; then
      ticks=$((ticks + 1))
      if [ "$ticks" -ge 300 ]; then
        log "$desc still not present after 30s and $rescans PCI rescan(s), giving up"
        return 1
      fi
      if [ $((ticks % 10)) -eq 0 ]; then
        rescans=$((rescans + 1))
        log "$desc not present $((ticks / 10))s after resume, PCI rescan $rescans"
        echo 1 > /sys/bus/pci/rescan
      fi
    fi
    sleep 0.1
  done
}
vsock_bound() { ls -d /sys/bus/virtio/drivers/vmw_vsock_virtio_transport/virtio* >/dev/null 2>&1; }

mkdir -p /tmp/nix-lower /tmp/store-upper /tmp/store-work
wait_dev "virtiofs nixstore" mount -t virtiofs nixstore /tmp/nix-lower
wait_dev "vsock device" vsock_bound
[ "$rescans" -gt 0 ] && log "devices present after $rescans PCI rescan(s)"

# Overlay: writable nix store (tmpfs upper for lock files + new paths,
# virtiofs lower for existing store paths). Required because nix creates
# .lock files in /nix/store/ during flake input resolution.
# xino=off: with xattrs on the tmpfs upper, xino=auto looks up every entry on
# readdir, a virtiofs round trip each. That made one glob of the store ~20x
# slower, and the globs below run before the vsock listener starts.
mount -t overlay overlay \
  -o lowerdir=/tmp/nix-lower,upperdir=/tmp/store-upper,workdir=/tmp/store-work,xino=off \
  /nix/store

# Find tools in nix store
for d in /nix/store/*-socat-*/bin; do
  [ -x "$d/socat" ] && export PATH="$d:$PATH" && break
done
for d in /nix/store/*-nix-2.*/bin; do
  [ -x "$d/nix" ] && export PATH="$d:$PATH" && break
done
for d in /nix/store/*-git-2.*/bin; do
  [ -x "$d/git" ] && export PATH="$d:$PATH" && break
done
for d in /nix/store/*-coreutils-*/bin; do
  [ -x "$d/env" ] && export PATH="$d:$PATH" && break
done
for d in /nix/store/*-gnutar-*/bin; do
  [ -x "$d/tar" ] && export PATH="$d:$PATH" && break
done
for d in /nix/store/*-gzip-*/bin; do
  [ -x "$d/gzip" ] && export PATH="$d:$PATH" && break
done
for d in /nix/store/*-xz-*/bin; do
  [ -x "$d/xz" ] && export PATH="$d:$PATH" && break
done
for d in /nix/store/*-jq-*/bin; do
  [ -x "$d/jq" ] && export PATH="$d:$PATH" && break
done
for d in /nix/store/*-bash-*/bin; do
  [ -x "$d/bash" ] && export PATH="$d:$PATH" && break
done

export HOME=/tmp
export USER=root

# Find CA certs
for d in /nix/store/*-nss-cacert*/etc/ssl/certs; do
  if [ -f "$d/ca-bundle.crt" ]; then
    export NIX_SSL_CERT_FILE="$d/ca-bundle.crt"
    export SSL_CERT_FILE="$d/ca-bundle.crt"
    export GIT_SSL_CAINFO="$d/ca-bundle.crt"
    break
  fi
done

# Write the command agent script
cat > /run/cmd-agent.sh << 'AGENT'
#!/bin/sh
read -r request_json

# Mount additional virtiofs tags from request (nixvar, nixcache, PVC storage, etc.)
echo "$request_json" | jq -r '.mounts // {} | to_entries[] | "\(.key) \(.value)"' | \
while read -r tag mountpoint; do
  [ -z "$tag" ] && continue
  mkdir -p "$mountpoint"
  mount -t virtiofs "$tag" "$mountpoint" 2>/dev/null || true
done

# If nixvar was mounted (nix eval/build workloads), set up nix state
if [ -f /nix/var/nix/db/db.sqlite ]; then
  mkdir -p /tmp/nix-state/db
  # The host DB runs in WAL mode: paths registered moments ago (e.g. the
  # controller's input prefetch) live only in db.sqlite-wal until the next
  # checkpoint. Copy the WAL too, or the VM sees those paths as invalid and
  # tries to delete and re-fetch them. WAL first: if a checkpoint lands
  # between the two copies, replaying already-checkpointed frames is harmless.
  if [ -f /nix/var/nix/db/db.sqlite-wal ]; then
    cp /nix/var/nix/db/db.sqlite-wal /tmp/nix-state/db/
  fi
  cp /nix/var/nix/db/db.sqlite /tmp/nix-state/db/
  export NIX_STATE_DIR=/tmp/nix-state
  export NIX_REMOTE=""
  export NIX_CONFIG="experimental-features = nix-command flakes"
fi

# Parse command as properly shell-quoted array
cmd=$(echo "$request_json" | jq -r '.command | map(@sh) | join(" ")')
timeout_ms=$(echo "$request_json" | jq -r '.timeout // 120000')
timeout_s=$((timeout_ms / 1000))

# Set env vars from request
eval $(echo "$request_json" | jq -r '.env // {} | to_entries[] | "export \(.key)=\(.value|@sh)"' 2>/dev/null)

# Execute command, capture output
stdout_file=$(mktemp)
stderr_file=$(mktemp)
set +e
eval timeout "$timeout_s" $cmd > "$stdout_file" 2> "$stderr_file"
exit_code=$?
set -e

stdout=$(cat "$stdout_file")
stderr=$(cat "$stderr_file")

# Write JSON response
jq -nc --argjson exitCode "$exit_code" \
  --arg stdout "$stdout" \
  --arg stderr "$stderr" \
  '{exitCode: $exitCode, stdout: $stdout, stderr: $stderr}'
AGENT

# Command agent: listen on vsock port 6001 for one command. Started only
# now that cmd-agent.sh exists: a CONNECT that lands earlier would run a
# missing script and close the channel without a result.
socat VSOCK-LISTEN:6001,reuseaddr EXEC:'/bin/sh /run/cmd-agent.sh' &

# Wait for the socat command agent to finish
wait

# Halt; the pool manager destroys the VM anyway. init must never exit (the
# kernel panics and the vCPU spins until someone kills the VM).
poweroff -f
while true; do sleep 3600; done
INITEOF
        chmod +x rootfs/init

        # Create cpio archive
        cd rootfs
        find . | cpio -o -H newc | gzip > $out
      '';

      # Pool manager: maintains warm CLH VM pool for sandboxed nix eval/build
      poolManagerImage = pkgs.nix-snapshotter.buildImage {
        name = "seed-pool-manager";
        resolvedByNix = true;
        copyToRoot = pkgs.runCommand "pool-manager-rootfs" {} ''
          mkdir -p $out/{app,tmp,nix/store,run/seed-pool}
          cp ${seedController}/app/pool-manager.mjs $out/app/
          cp -r ${seedController}/app/node_modules $out/app/

          # Include VM runtime deps in the image closure so nix-snapshotter
          # realizes them on every node (not just the controller node).
          mkdir -p $out/app/deps
          ln -s ${pkgs.cloud-hypervisor} $out/app/deps/cloud-hypervisor
          ln -s ${pkgs.virtiofsd} $out/app/deps/virtiofsd
          ln -s ${pkgs.kata-guest-kernel-tpm} $out/app/deps/kata-guest-kernel
          ln -s ${self.packages.${system}.poolVmInitramfs} $out/app/deps/initramfs
        '';
        config.entrypoint = [ "${pkgs.nodejs_22}/bin/node" "/app/pool-manager.mjs" ];
      };
    } // nixpkgs.lib.optionalAttrs (system == "x86_64-linux") {
      # Netboot artifacts for iPXE-based bare metal provisioning
      netboot = let
        installerBuild = self.nixosConfigurations.installer.config.system.build;
      in pkgs.symlinkJoin {
        name = "seed-netboot";
        paths = [
          installerBuild.netbootRamdisk
          installerBuild.kernel
          installerBuild.netbootIpxeScript
        ];
      };
    });

    # Platform services — domain registration, etc.
    combine = {
      domains = {
        "loom.farm" = {
          register = true;
          default = true;
        };
      };
    };

    # Platform config — routing, networking, etc.
    seed = {
      ipv4 = {
        enable = true;
        routes = {
          dns = { port = 53; protocol = "dns"; instance = "gateway"; };
          http = { port = 80; protocol = "tcp"; instance = "gateway"; };
          https = { port = 443; protocol = "tcp"; instance = "gateway"; };
          silo-ssh = { port = 22; protocol = "tcp"; instance = "gateway"; };
        };
      };

      ipv6 = {
        enable = true;
        block = "2001:19f0:5400:20a7::/64";
        routes = {
          dns = { host = "1"; port = 53; protocol = "dns"; instance = "dns"; };
          dns2 = { host = "2"; port = 53; protocol = "dns"; instance = "dns"; };
          web-http = { host = "7"; port = 80; protocol = "tcp"; instance = "web"; };
          web-https = { host = "7"; port = 443; protocol = "tcp"; instance = "web"; };
          silo-https = { host = "8"; port = 443; protocol = "tcp"; instance = "silo"; };
          silo-ssh = { host = "8"; port = 22; protocol = "tcp"; instance = "silo"; };
          http = { host = "3"; port = 80; protocol = "tcp"; instance = "gateway"; };
          https = { host = "3"; port = 443; protocol = "tcp"; instance = "gateway"; };
          shell-ssh = { host = "5"; port = 22; protocol = "tcp"; instance = "shell"; };
          social-https = { host = "9"; port = 443; protocol = "tcp"; instance = "social"; };
        };
      };
    };

    # Automated tests (run with: nix flake check)
    checks.${system} = {
      # Tests metadata eval + image build (no KVM needed)
      image = import ./tests/image.nix { inherit self pkgs nixpkgs; };
      # Tests shell instance eval + image build
      shell = import ./tests/shell.nix { inherit self pkgs nixpkgs; };
      # Tests Vultr metadata API jq parsing (canned payloads, no network)
      metadata = import ./tests/metadata.nix { inherit pkgs; };
      # silo behaviors relied on by loom enrollment, on silo-standalone (KVM)
      silo-enrollment = import ./tests/silo/enrollment.nix { inherit self pkgs; };
      # tpm-backfill on throwaway TPM states: vtpm-proxy + identity check (KVM)
      tpm-backfill = import ./tests/tpm-backfill.nix { inherit self pkgs; };
    };

    templates = {
      default = {
        path = ./templates/default;
        description = "Seed compute node — k3s + nix-snapshotter + Kata/CLH";
      };

      instance = {
        path = ./templates/instance;
        description = "Seed instance — NixOS workload running in a Kata VM";
      };

      instance-caddy = {
        path = ./templates/instance-caddy;
        description = "Seed instance — Caddy reverse proxy with automatic TLS";
      };

      instance-api = {
        path = ./templates/instance-api;
        description = "Seed instance — API server with encrypted secrets";
      };

      multi = {
        path = ./templates/multi;
        description = "Seed multi-instance — web frontend + API backend";
      };
    };

    devShells = forAllSystems (system: {
      tui = (pkgsFor system).mkShell {
        buildInputs = with (pkgsFor system); [ go gopls ];
      };
    });
  };
}
