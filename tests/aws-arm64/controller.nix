# Seed controller + host agent on arm-1, deploying the test instances.
{ config, pkgs, seed, net, ... }:
let
  sp = seed.packages.aarch64-linux;
  # Instance flake in the store; its seed input is this seed source, so the
  # builder pods need no network access to seed itself.
  # No inputs (so no flake.lock, which couldn't be written in the store):
  # flake.nix fetches seed with builtins.getFlake, locked by its NAR hash.
  instances = pkgs.runCommand "seed-arm-test-instances" {
    nativeBuildInputs = [ pkgs.nix ];
  } ''
    mkdir $out
    cp ${./instances}/*.nix $out/
    src=$(realpath ${seed})
    substitute ${./instances/flake.nix.in} $out/flake.nix \
      --subst-var-by seed "$src" \
      --subst-var-by narHash "$(nix-hash --type sha256 --sri "$src" | sed 's/+/%2B/g; s,/,%2F,g; s/=/%3D/g')"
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
