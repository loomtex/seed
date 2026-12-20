# seed.lib.mkSeed — convenience wrapper for mkInstance + mkImage
#
# Returns everything mkInstance returns (toplevel, meta, config, module)
# plus the OCI image. This is the user-facing API — mkInstance and mkImage
# remain available for advanced use.
#
# Architecture: a tenant doesn't choose one. `systems.<system>` holds the
# instance for every system seed runs on (x86_64-linux, aarch64-linux), and
# the controller builds the one matching its cluster; Nix is lazy, so the
# others are never evaluated. Passing `system` pins the instance to that
# system alone (`systems` then has only it). The top-level attributes are the
# x86_64-linux (or pinned) variant, so `nix build .#seeds.<name>.image` and
# controllers from before `systems` keep working.
{ mkInstance, mkImageFor, systems }:

args:

let
  forSystem = system:
    let
      instance = mkInstance (args // { inherit system; });
    in instance // {
      image = mkImageFor system { inherit (args) name; inherit (instance) toplevel; };
    };

  variants =
    if args ? system
    then { ${args.system} = forSystem args.system; }
    else builtins.listToAttrs (map (system: { name = system; value = forSystem system; }) systems);
in
  variants.${args.system or "x86_64-linux"} // { systems = variants; }
