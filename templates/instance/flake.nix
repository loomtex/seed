{
  description = "Seed instance — NixOS workload running in a Kata VM";

  inputs = {
    seed.url = "git+ssh://silo.loom.farm/seed.git";
    nixpkgs.follows = "seed/nixpkgs";
  };

  outputs = { seed, ... }: {
    # Built for whichever architecture the cluster runs (x86_64-linux or
    # aarch64-linux): don't hard-code a system. In web.nix, packages from
    # `pkgs` already match; take another flake's packages with
    #   inputs.myapp.packages.${pkgs.stdenv.hostPlatform.system}.default
    # (that flake must export both systems, e.g. via flake-utils).
    seeds.web = seed.lib.mkSeed {
      name = "web";
      module = ./web.nix;
    };
  };
}
