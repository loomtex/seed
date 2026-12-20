{ config, lib, pkgs, ... }:

let
  cfg = config.seed;

  hypervisorRuntime = {
    clh = "io.containerd.kata-clh.v2";
    qemu = "io.containerd.kata-qemu.v2";
  }.${cfg.hypervisor};

  hypervisorPackage = {
    clh = pkgs.cloud-hypervisor;
    qemu = pkgs.qemu_kvm;
  }.${cfg.hypervisor};

  hypervisorConfigFile = {
    clh = "configuration-clh.toml";
    qemu = "configuration-qemu.toml";
  }.${cfg.hypervisor};

  # Upstream kata config with enable_annotations expanded to allow
  # per-pod VM sizing via annotations (vCPUs, memory), plus the shim-owned
  # swtpm settings (the seed.loom.farm/tpm-* annotations themselves are not
  # io.katacontainers.* keys, so enable_annotations does not apply to them).
  # Each edit must match the upstream file exactly; a kata bump that changes
  # one fails evaluation instead of silently dropping VM sizing.
  kataConfigUpstream = builtins.readFile "${pkgs.kata-runtime}/share/defaults/kata-containers/${hypervisorConfigFile}";
  kataConfigEdits = [
    # kata 3.32 dropped virtio_fs_extra_args from the default (c945d2701:
    # it passes arbitrary virtiofsd arguments). Seed doesn't use it, so it
    # stays off.
    { from = ''enable_annotations = ["enable_iommu", "kernel_params", "kernel_verity_params"]'';
      to = ''enable_annotations = ["enable_iommu", "kernel_params", "kernel_verity_params", "default_vcpus", "default_memory", "default_maxvcpus", "default_maxmemory", "tpm_socket"]''; }
    { from = ''#swtpm_sentinel_path = "/var/lib/seed-controller/tpm/.seed-fs"'';
      to = ''swtpm_sentinel_path = "${cfg.tpm.sentinelPath}"''; }
    { from = ''#swtpm_expected_fsid = ""'';
      to = if cfg.tpm.expectedFsid == null then ''#swtpm_expected_fsid = ""'' else ''swtpm_expected_fsid = "${cfg.tpm.expectedFsid}"''; }
    { from = ''#swtpm_lock_timeout = 120'';
      to = ''swtpm_lock_timeout = ${toString cfg.tpm.lockTimeout}''; }
  ]
  # aarch64: Cloud Hypervisor describes the TPM (CRB at 0xfed40000) only in
  # ACPI, but a directly booted arm64 kernel uses the device tree unless told
  # otherwise, so the guest never sees /dev/tpm0.
  ++ lib.optional pkgs.stdenv.hostPlatform.isAarch64
    { from = ''kernel_params = "cgroup_no_v1=all systemd.unified_cgroup_hierarchy=1"'';
      to = ''kernel_params = "cgroup_no_v1=all systemd.unified_cgroup_hierarchy=1 acpi=force"''; };
  kataConfigMissing = lib.filter (e: !lib.hasInfix e.from kataConfigUpstream) kataConfigEdits;
  kataConfig =
    if kataConfigMissing != [ ] then
      throw "seed: ${hypervisorConfigFile} from kata-runtime ${pkgs.kata-runtime.version} no longer contains: ${lib.concatMapStringsSep "; " (e: e.from) kataConfigMissing}"
    else
      builtins.replaceStrings (map (e: e.from) kataConfigEdits) (map (e: e.to) kataConfigEdits) kataConfigUpstream;

  # MetalLB: bare-metal LoadBalancer implementation (L2/BGP)
  # Using FRR mode for IPv6 BGP support (native mode only supports IPv4 BGP).
  # 0.16 made frr-k8s the default and deprecated FRR mode, but still ships
  # this manifest. Needs >= 0.16.1 on Kubernetes >= 1.36: earlier BGPPeer CRDs
  # declare the ASNs int32 with a uint32 maximum, which the apiserver now
  # rejects when a BGPPeer is created (existing ones still update).
  metallbManifests = pkgs.runCommand "seed-metallb-manifests" {} ''
    mkdir -p $out
    cp ${pkgs.fetchurl {
      url = "https://raw.githubusercontent.com/metallb/metallb/v0.16.2/config/manifests/metallb-frr.yaml";
      hash = "sha256-CvVliug4L8Wtp7bfnQWg4sHhOrLl9f8xgAezO1E5i1s=";
    }} $out/metallb-frr.yaml
  '';

  seedBaseManifests = pkgs.linkFarm "seed-base-manifests" [{
    name = "kata-runtime-class.json";
    path = pkgs.writeText "kata-runtime-class.json" (builtins.toJSON {
      apiVersion = "node.k8s.io/v1";
      kind = "RuntimeClass";
      metadata.name = "kata";
      handler = "kata";
    });
  }];

  disableFlags = map (c: "--disable ${c}") cfg.k3s.disableDefaults;
in {
  options.seed = {
    enable = lib.mkEnableOption "Seed compute node (k3s + Kata VM isolation)";

    hypervisor = lib.mkOption {
      type = lib.types.enum [ "clh" "qemu" ];
      default = "clh";
      description = "Kata Containers hypervisor backend. CLH (Cloud Hypervisor) is lightweight and fast; QEMU supports more device types.";
    };

    role = lib.mkOption {
      type = lib.types.enum [ "server" "agent" ];
      default = "server";
      description = "k3s role. Server runs the control plane + workloads. Agent joins an existing cluster and runs workloads only.";
    };

    serverAddr = lib.mkOption {
      type = lib.types.str;
      default = "";
      description = "k3s server URL to join (e.g. https://server:6443). Required when role = agent, or when a server joins an existing HA cluster.";
    };

    token = lib.mkOption {
      type = lib.types.str;
      default = "";
      description = "k3s cluster join token. Required for agents and servers joining an existing HA cluster.";
    };

    tokenFile = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      description = "File containing k3s cluster join token. Alternative to inline token.";
    };

    k3s = {
      port = lib.mkOption {
        type = lib.types.port;
        default = 6443;
        description = "k3s API server HTTPS port.";
      };

      extraFlags = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [];
        description = "Additional flags passed to k3s.";
      };

      clusterInterface = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        example = "enp1s0f1";
        description = ''
          Interface that carries node-to-node traffic (etcd, MetalLB memberlist,
          flannel VXLAN). When set, flannel tunnels over it (--flannel-iface)
          and those ports are opened on it only. Leave it unset only on hosts
          whose sole NIC is already behind a cluster-only firewall (e.g. an
          AWS security group): the ports are then open on every interface.
        '';
      };

      disableDefaults = lib.mkOption {
        type = lib.types.listOf (lib.types.enum [
          "traefik" "servicelb" "metrics-server" "coredns" "local-storage" "network-policy"
          "gateway-api-crd"
        ]);
        # gateway-api-crd: bundled from k3s 1.37.2; nixpkgs' k3s doesn't embed
        # its chart, so its helm-install job would 404 forever. Seed brings
        # what the cluster needs itself rather than k3s' bundles.
        default = [ "traefik" "servicelb" "metrics-server" "gateway-api-crd" ];
        description = "k3s components to disable (server role only). Keeps the cluster minimal — add back what you need.";
      };

      kubeconfigMode = lib.mkOption {
        type = lib.types.str;
        default = "644";
        description = "File permissions for /etc/rancher/k3s/k3s.yaml.";
      };

      clusterInit = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = "Bootstrap embedded etcd on first server. Only enable on one node for initial cluster creation, then disable.";
      };

      dualStack = lib.mkEnableOption "IPv4/IPv6 dual-stack networking for pods and services";

      nodeIp = lib.mkOption {
        type = lib.types.str;
        default = "";
        description = ''
          k3s --node-ip value. For dual-stack, comma-separate IPv4 and IPv6
          (e.g. "10.0.0.10,2001:db8::1"). When set, also writes
          /run/k3s/node-config.yaml and reads /persist/seed/server-addr
          for cluster join.
        '';
      };

      nodeExternalIp = lib.mkOption {
        type = lib.types.str;
        default = "";
        description = ''
          k3s --node-external-ip value. For dual-stack, comma-separate
          IPv4 and IPv6 (e.g. "96.30.205.16,2001:db8::1").
        '';
      };
    };

    nixSnapshotter = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Enable nix-snapshotter for native nix store path resolution in container images.";
      };
    };

    # Shim-owned swtpm (patches/kata-shim-swtpm.patch). Pods annotated with
    # seed.loom.farm/tpm-mode get a swtpm owned by the Kata shim. The shim
    # refuses to run unless the sentinel file contains expectedFsid.
    tpm = {
      expectedFsid = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        example = "58ec6b96-5df6-49f2-86c3-182501b0602d";
        description = "Ceph fsid of the shared TPM state filesystem. The Kata shim only starts swtpm for tpm-mode pods if the sentinel contains exactly this. When null, tpm-mode pods fail to start (fail closed).";
      };

      sentinelPath = lib.mkOption {
        type = lib.types.str;
        default = "/var/lib/seed-controller/tpm/.seed-fs";
        description = "Sentinel file on the shared TPM filesystem holding its fsid. TPM state dirs must be below its directory, on the same filesystem.";
      };

      lockTimeout = lib.mkOption {
        type = lib.types.ints.positive;
        default = 120;
        description = "Seconds the Kata shim waits for a TPM's session lock (held cluster-wide via CephFS flock by whichever sandbox runs that TPM).";
      };
    };

    persistence = {
      enable = lib.mkEnableOption "Persist /var/lib/rancher across reboots (for impermanence systems)";

      path = lib.mkOption {
        type = lib.types.str;
        default = "/persist";
        description = "Impermanence mount point where /var/lib/rancher will be persisted.";
      };
    };

    # Node upgrade agent (src/host-agent/upgrade.ts, runs in the host agent).
    # Read by the host-side profile (infra/profiles/seed-upgrade.nix: whether
    # the system.autoUpgrade timer stays on) and by controller.nix (the host
    # agent DaemonSet's SEED_UPGRADE_MODE). Keep it the same on every node.
    upgradeAgent.mode = lib.mkOption {
      type = lib.types.enum [ "dry-run" "active" ];
      default = "dry-run";
      description = ''
        dry-run: the host's system.autoUpgrade timer keeps upgrading; the
        agent only acquires/releases the seed-system/node-upgrade Lease at its
        window and logs what it would do.
        active: system.autoUpgrade is disabled and the agent runs the whole
        flow (Lease, cordon, seed-upgrade.service, drain, reboot, health gate).
      '';
    };

    k8s.services = lib.mkOption {
      type = lib.types.attrsOf (lib.types.submodule {
        options = {
          manifests = lib.mkOption {
            type = lib.types.path;
            description = "Directory of JSON/YAML manifests to apply via kubectl.";
          };
          extraManifestPaths = lib.mkOption {
            type = lib.types.listOf lib.types.str;
            default = [];
            description = "Additional file paths (e.g. sops templates) to apply alongside the manifests directory.";
          };
        };
      });
      default = {};
      description = "k8s services to apply on activation. Each entry is a directory of manifests applied via kubectl apply --server-side.";
    };
  };

  config = lib.mkIf cfg.enable {
    # k3s cluster communication ports. Without a cluster interface they go in
    # the global lists: networking.firewall.interfaces.default *is* the global
    # set (allInterfaces = { default = <global>; } // interfaces), so defining
    # it would replace every globally opened port, sshd's 22 included.
    networking.firewall = let
      clusterPorts = {
        allowedTCPPorts = lib.optionals (cfg.role == "server") [
          2379  # etcd client
          2380  # etcd peer
          7946  # MetalLB memberlist (speaker gossip)
        ];
        allowedUDPPorts = [
          7946  # MetalLB memberlist (speaker gossip)
          8472  # flannel VXLAN (cross-node pod traffic)
        ];
      };
    in lib.mkMerge [
      # BGP peers with the upstream router, which may only be reachable
      # publicly, so it isn't limited to the cluster interface.
      { allowedTCPPorts = lib.optionals (cfg.role == "server") [
          179   # BGP (MetalLB speaker ↔ upstream router)
        ]; }
      (if cfg.k3s.clusterInterface != null
        then { interfaces.${cfg.k3s.clusterInterface} = clusterPorts; }
        else clusterPorts)
    ];

    # Deploy MetalLB + RuntimeClass via kubectl apply (server only)
    seed.k8s.services.metallb = lib.mkIf (cfg.role == "server") {
      manifests = metallbManifests;
    };
    seed.k8s.services.seed-base = lib.mkIf (cfg.role == "server") {
      manifests = seedBaseManifests;
    };

    # Kata config with VM sizing annotations enabled
    environment.etc."kata-containers/configuration.toml".text = kataConfig;

    # ip forwarding for pod networking
    boot.kernel.sysctl."net.ipv4.ip_forward" = 1;
    boot.kernel.sysctl."net.ipv6.conf.all.forwarding" = 1;

    # Accept IPv6 router advertisements even with forwarding enabled.
    # forwarding=1 disables RA acceptance by default (accept_ra=1 means
    # "accept unless forwarding"). accept_ra=2 overrides this so nodes
    # get their IPv6 address + gateway via SLAAC while still forwarding
    # pod traffic.
    boot.kernel.sysctl."net.ipv6.conf.all.accept_ra" = lib.mkIf cfg.k3s.dualStack (lib.mkDefault 2);
    boot.kernel.sysctl."net.ipv6.conf.default.accept_ra" = lib.mkIf cfg.k3s.dualStack (lib.mkDefault 2);

    # Disable IPv6 privacy/temporary addresses — infrastructure servers need
    # stable SLAAC addresses for BGP source binding (MD5 auth is keyed to
    # the EUI-64 address, not ephemeral privacy addresses).
    boot.kernel.sysctl."net.ipv6.conf.all.use_tempaddr" = lib.mkIf cfg.k3s.dualStack (lib.mkDefault 0);
    boot.kernel.sysctl."net.ipv6.conf.default.use_tempaddr" = lib.mkIf cfg.k3s.dualStack (lib.mkDefault 0);

    # Kernel modules for Kata VM isolation
    boot.kernelModules = [ "vhost_net" "vhost_vsock" ];

    # nix-snapshotter: resolve nix store paths in container images
    services.nix-snapshotter.enable = lib.mkIf cfg.nixSnapshotter.enable true;

    services.k3s = {
      enable = true;
      role = cfg.role;
      snapshotter = lib.mkIf cfg.nixSnapshotter.enable "nix";

      extraFlags = lib.concatLists [
        (lib.optionals (cfg.k3s.nodeIp != "") [
          "--config" "/run/k3s/node-config.yaml"
        ])
        (lib.optionals (cfg.role == "server") (disableFlags ++ [
          "--https-listen-port ${toString cfg.k3s.port}"
          "--write-kubeconfig-mode ${cfg.k3s.kubeconfigMode}"
        ]))
        (lib.optionals (cfg.role == "server" && cfg.k3s.clusterInit) [
          "--cluster-init"
        ])
        (lib.optionals (cfg.role == "server" && cfg.k3s.dualStack) [
          "--cluster-cidr=10.42.0.0/16,fd00::/56"
          "--service-cidr=10.43.0.0/16,fd01::/108"
        ])
        # Without it flannel picks the interface of the default route, so on
        # a host with a public NIC cross-node pod traffic leaves the private
        # network (and with IPv6, flannel tunnels to public addresses).
        (lib.optionals (cfg.k3s.clusterInterface != null) [
          "--flannel-iface" cfg.k3s.clusterInterface
        ])
        cfg.k3s.extraFlags
      ];

      serverAddr = lib.mkIf (cfg.serverAddr != "" && cfg.k3s.nodeIp == "") cfg.serverAddr;
      token = lib.mkIf (cfg.token != "") cfg.token;
      tokenFile = lib.mkIf (cfg.tokenFile != null) (toString cfg.tokenFile);

      # Kata runtime registration in containerd (config version 3: k3s
      # renders config-v3.toml.tmpl ahead of the legacy config.toml.tmpl,
      # and its v3 "base" carries the nix snapshotter section).
      containerdConfigTemplateV3 = ''
        {{ template "base" . }}

        [plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.kata]
          runtime_type = "${hypervisorRuntime}"
          privileged_without_host_devices = true
          pod_annotations = ["io.katacontainers.*", "seed.loom.farm/tpm-*"]
          container_annotations = ["io.katacontainers.*"]
      '';
    };

    # --- seed.k8s.services: hot-apply k8s manifests on NixOS activation ---
    systemd.services.seed-k8s-apply = lib.mkIf (cfg.k8s.services != {}) {
      description = "Apply seed k8s service manifests";
      wantedBy = [ "multi-user.target" ];
      after = [ "k3s.service" ];
      wants = [ "k3s.service" ];

      # Re-run on NixOS switch when any manifest derivation changes
      restartTriggers = lib.mapAttrsToList (_: svc: svc.manifests) cfg.k8s.services;

      path = [ pkgs.kubectl pkgs.coreutils ];

      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        Environment = "KUBECONFIG=/etc/rancher/k3s/k3s.yaml";
      };

      script = let
        applyCommands = lib.concatStringsSep "\n" (lib.mapAttrsToList (name: svc: ''
          echo "Applying k8s service: ${name}"
          kubectl apply --server-side --force-conflicts -f ${svc.manifests}/
          ${lib.concatMapStringsSep "\n" (p: ''
            if [ -f "${p}" ]; then
              echo "Applying extra manifest: ${p}"
              for attempt in $(seq 1 30); do
                if kubectl apply --server-side --force-conflicts -f "${p}" 2>&1; then
                  break
                fi
                if [ "$attempt" -eq 30 ]; then
                  echo "Failed to apply ${p} after 30 attempts" >&2
                  exit 1
                fi
                echo "Retrying in 2s (attempt $attempt/30)..."
                sleep 2
              done
            fi
          '') svc.extraManifestPaths}
        '') cfg.k8s.services);
      in ''
        set -euo pipefail

        # Wait for k8s API
        echo "Waiting for k8s API..."
        for i in $(seq 1 120); do
          if kubectl get --raw /readyz &>/dev/null; then
            break
          fi
          if [ "$i" -eq 120 ]; then
            echo "Timed out waiting for k8s API" >&2
            exit 1
          fi
          sleep 1
        done

        ${applyCommands}

        echo "All k8s services applied successfully"
      '';
    };

    # The v2 template the k3s module linked before the move to v3. k3s would
    # ignore it (v3 wins), but it points at a store path that will be GC'd.
    systemd.tmpfiles.rules = [
      "r /var/lib/rancher/k3s/agent/etc/containerd/config.toml.tmpl"
    ];

    # k3s service: kata + hypervisor in PATH, device access, service ordering
    systemd.services.k3s = {
      path = [ pkgs.kata-runtime hypervisorPackage ];
      after = lib.mkIf cfg.nixSnapshotter.enable [ "nix-snapshotter.service" ];
      wants = lib.mkIf cfg.nixSnapshotter.enable [ "nix-snapshotter.service" ];

      serviceConfig = {
        # Device access for KVM and vhost (Kata VM isolation)
        DeviceAllow = [
          "/dev/kvm rwm"
          "/dev/vhost-vsock rwm"
          "/dev/vhost-net rwm"
          "/dev/net/tun rwm"
          "/dev/kmsg r"
        ];

        ExecStartPre =
          # Write node-config.yaml from static nix values
          (lib.optionals (cfg.k3s.nodeIp != "") [
            "+${pkgs.writeShellScript "seed-node-config" ''
              set -euo pipefail
              mkdir -p /run/k3s
              echo "node-ip: \"${cfg.k3s.nodeIp}\"" > /run/k3s/node-config.yaml
              ${lib.optionalString (cfg.k3s.nodeExternalIp != "") ''
                echo "node-external-ip: \"${cfg.k3s.nodeExternalIp}\"" >> /run/k3s/node-config.yaml
              ''}

              # If a server-addr file exists (written by provisioner for joining nodes),
              # add it to the k3s config so we don't hardcode the init node's IP.
              if [ -f /persist/seed/server-addr ]; then
                echo "server: \"$(cat /persist/seed/server-addr)\"" >> /run/k3s/node-config.yaml
              fi
            ''}"
          ]);
      };
    };
  };
}
