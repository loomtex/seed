# Seed controller + host agent on arm-1, deploying the test instances.
{ config, pkgs, seed, net, ... }:
let
  sp = seed.packages.aarch64-linux;
  # Instance flake in the store; its seed input is this seed source, so the
  # builder pods need no network access to seed itself.
  instances = pkgs.runCommand "seed-arm-test-instances" {} ''
    mkdir $out
    cp ${./instances}/*.nix $out/
    substitute ${./instances/flake.nix.in} $out/flake.nix --subst-var-by seed ${seed}
  '';
in {
  imports = [
    seed.nixosModules.controller
    # The controller's TLS Certificate needs cert-manager (as on atl1)
    "${seed}/infra/profiles/seed-cert-manager.nix"
  ];

  seed.controller = {
    enable = true;
    flakePaths = [ "path:${instances}" ];
    controllerImage = "${sp.controllerImage}";
    hostAgentImage = "${sp.hostAgentImage}";
    netpol.enable = true;
    ipv4Address = net.lbIp;
    bgp = {
      enable = true;
      inherit (net) myASN peerASN;
      peerAddress = net.frr;
    };
  };

  environment.systemPackages = [ pkgs.kubectl ];
}
