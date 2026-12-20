# seed.lib.mkSeed — convenience wrapper for mkInstance + mkImage
#
# Returns everything mkInstance returns (toplevel, meta, config, module)
# plus the OCI image. This is the user-facing API — mkInstance and mkImage
# remain available for advanced use.
{ mkInstance, mkImageFor }:

args:

let
  instance = mkInstance args;
in instance // {
  image = mkImageFor instance.meta.system { inherit (args) name; inherit (instance) toplevel; };
}
