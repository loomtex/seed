// Instance architecture. A seed cluster runs a single architecture, so the
// controller's own (it runs on a cluster node) is the cluster's. Tenants
// don't choose one: mkSeed exports `seeds.<name>.systems.<system>` for every
// system seed supports, and the controller builds the variant for its
// cluster. A tenant may pin one with mkSeed's `system`; a pinned instance
// for the other architecture is rejected before any builder starts.

const NIX_SYSTEMS: Record<string, string> = {
  x64: "x86_64-linux",
  arm64: "aarch64-linux",
};

/** The Nix system of this cluster, from the controller's own architecture. */
export function clusterSystem(arch: string = process.arch): string {
  const system = NIX_SYSTEMS[arch];
  if (!system) throw new Error(`seed: unsupported controller architecture ${arch}`);
  return system;
}

/**
 * Nix expression for `nix eval <flake>#seeds --apply`: instance name → the
 * systems it has variants for, without evaluating any of them. null when
 * there's no `systems` attribute (a seed lib from before 2026-12-20, or not
 * made by mkSeed): that instance is built from its top level.
 */
export const INSTANCE_SYSTEMS_APPLY =
  "s: builtins.mapAttrs (_: v: if builtins.isAttrs v && v ? systems then builtins.attrNames v.systems else null) s";

export interface InstancePlan {
  /** Instance name → attribute path under the flake (`seeds.<name>[.systems.<system>]`). */
  attrPaths: Map<string, string>;
  /** One message per instance pinned to another system. */
  errors: string[];
}

/** Which attribute each instance is built from on a cluster running `cluster`. */
export function planInstanceSystems(
  listing: Record<string, string[] | null>,
  cluster: string,
): InstancePlan {
  const attrPaths = new Map<string, string>();
  const errors: string[] = [];
  for (const [name, systems] of Object.entries(listing)) {
    if (systems === null) {
      attrPaths.set(name, `seeds.${name}`);
    } else if (systems.includes(cluster)) {
      attrPaths.set(name, `seeds.${name}.systems.${cluster}`);
    } else {
      errors.push(
        `instance ${name} is pinned to ${systems.join(", ")} (mkSeed's system) but this cluster runs ${cluster}: ` +
        `drop system from its mkSeed call`);
    }
  }
  return { attrPaths, errors };
}

/**
 * Post-build check for instances built from their top level (older seed
 * libs default to x86_64-linux): one message per instance whose metadata
 * names another system.
 */
export function systemMismatches(
  systems: Record<string, unknown>,
  cluster: string,
): string[] {
  return Object.entries(systems)
    .filter(([, system]) => system !== null && system !== undefined && system !== cluster)
    .map(([name, system]) =>
      `instance ${name} was built for ${String(system)} but this cluster runs ${cluster}: ` +
      `update the flake's seed input (seed.lib.mkSeed builds for the cluster's system since 2026-12-20)`);
}
