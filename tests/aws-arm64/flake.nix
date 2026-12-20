{
  description = "Seed on aarch64 (Graviton 2 / Neoverse N1): AWS test nodes";

  inputs = {
    seed.url = "path:../..";
    nixpkgs.follows = "seed/nixpkgs";
  };

  outputs = { self, seed, nixpkgs }: let
    lib = nixpkgs.lib;
    system = "aarch64-linux";
    net = import ./net.nix;
    mk = modules: lib.nixosSystem {
      inherit system;
      specialArgs = { inherit seed net; seedFlake = seed; };
      modules = [ ./common.nix ] ++ modules;
    };
  in {
    nixosConfigurations = {
      arm-1 = mk [ ./node.nix ./controller.nix { networking.hostName = "arm-1"; } ];
      arm-2 = mk [ ./node.nix { networking.hostName = "arm-2"; } ];
      arm-frr = mk [ ./frr.nix { networking.hostName = "arm-frr"; } ];
    };
  };
}
