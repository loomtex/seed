# Seed node (k3s + nix-snapshotter + Kata/CLH). arm-1 is the cluster-init
# server, arm-2 an agent: two etcd members would only add a quorum hazard.
{ config, lib, pkgs, seed, net, ... }:
let
  name = config.networking.hostName;
  isServer = name == "arm-1";
  fsid = "aws-arm64-test-nfs";
  tpmDir = "/var/lib/seed-controller/tpm";
in {
  imports = [ seed.nixosModules.default ];

  # Same series as production (infra/archetypes/seed/base.nix)
  boot.kernelPackages = pkgs.linuxPackages_7_3;

  seed = {
    enable = true;
    role = if isServer then "server" else "agent";
    # Written by the test operator before the first switch (not in git)
    tokenFile = "/var/lib/seed-test/k3s-token";
    k3s.nodeIp = net.nodes.${name};
    k3s.clusterInit = isServer;
    tpm.expectedFsid = fsid;
  };

  # TPM state: production uses CephFS. Here arm-1 exports a local directory
  # over NFSv4 (flock works) so the shim's session lock and the controller's
  # fingerprint reads see one tree whichever node runs the pod.
  services.nfs.server = lib.mkIf isServer {
    enable = true;
    exports = ''
      ${tpmDir} ${net.nodes.arm-2}(rw,sync,no_root_squash,no_subtree_check)
    '';
  };
  systemd.tmpfiles.settings."10-seed-test" = lib.mkIf isServer {
    ${tpmDir}.d = { mode = "0700"; };
    "${tpmDir}/.seed-fs".f = { mode = "0644"; argument = fsid; };
  };
  fileSystems.${tpmDir} = lib.mkIf (!isServer) {
    device = "${net.nodes.arm-1}:${tpmDir}";
    fsType = "nfs4";
    # Wait for the network: at boot the mount otherwise ran before dhcpcd had
    # an address ("Network is unreachable") and k3s, which requires it, failed.
    options = [ "hard" "_netdev" "x-systemd.after=network-online.target" "x-systemd.wants=network-online.target" ];
  };
  systemd.services.k3s = lib.mkIf (!isServer) {
    requires = [ "var-lib-seed\\x2dcontroller-tpm.mount" ];
    after = [ "var-lib-seed\\x2dcontroller-tpm.mount" ];
  };

  # Agent join address, read by the module's node-config writer (nodeIp set)
  systemd.tmpfiles.rules = lib.optionals (!isServer) [
    "f+ /persist/seed/server-addr 0644 root root - https://${net.nodes.arm-1}:6443"
  ];

  # dhcpcd manages every interface by default, including flannel, CNI veths
  # and Kata taps; it then rewrites routes and the node drops off the network
  # (atl1 has the same guard in infra/profiles/seed-vpc.nix). Only the ENA NIC.
  networking.dhcpcd.allowInterfaces = [ "enp*" "ens*" "eth*" ];
  networking.dhcpcd.denyInterfaces = [ "flannel*" "veth*" "cni*" "tap*" "kube*" ];

  networking.firewall = {
    allowedTCPPorts = [ 22 10250 ] ++ lib.optionals isServer [ 6443 2049 ];
    # The SG already limits who can reach the nodes; flannel/etcd/kubelet
    # ports are opened by the seed module.
  };
}
