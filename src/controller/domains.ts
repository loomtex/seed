// Domain controller — watches SeedDomain CRDs and drives the registration +
// zone lifecycle state machine.
//
// State flow:
//   Pending → Registering → Registered → Delegating → Delegated → ZoneReady
//
// For pre-owned domains (register=false):
//   Pending → Delegated → ZoneReady
//
// Failures depend on whether the domain has ever reached ZoneReady
// (status.provisionedAt):
//   - never provisioned → Error, retried from Pending
//   - provisioned       → Degraded: the zone stays, the DNS reconciler holds
//                         its records, and only the ZoneReady checks are
//                         retried (never registration/delegation again)
// Both retry with exponential backoff (status.failures, status.retryAt), so a
// registrar or pdns bug can't turn into a tight API loop.

import * as k8s from "@kubernetes/client-node";
import { log, recordEvent } from "../shared/kube.js";
import type { SeedDomain, SeedDomainStatus } from "../shared/types.js";
import {
  checkAvailability,
  registerDomain,
  getDomainInfo,
  changeNameServers,
  type NameSiloConfig,
} from "./namesilo.js";

const CRD_GROUP = "seed.loom.farm";
const CRD_VERSION = "v1alpha1";
const CRD_PLURAL = "seeddomains";
const COMPONENT = "domain";

const PLATFORM_NAMESERVERS = ["ns1.loom.farm", "ns2.loom.farm"];

/** SOA and NS rrsets that every zone must have. */
function requiredRrsets(fqdn: string): object[] {
  return [
    {
      name: fqdn,
      type: "SOA",
      ttl: 300,
      changetype: "REPLACE",
      records: [{
        content: `ns1.loom.farm. hostmaster.loom.farm. ${soaSerial()} 10800 3600 604800 300`,
        disabled: false,
      }],
    },
    {
      name: fqdn,
      type: "NS",
      ttl: 300,
      changetype: "REPLACE",
      records: PLATFORM_NAMESERVERS.map((ns) => ({
        content: ns.endsWith(".") ? ns : `${ns}.`,
        disabled: false,
      })),
    },
  ];
}

/** Ensure a zone has SOA and NS records, patching them in if missing. */
async function ensureZoneHealthy(
  pdnsApiUrl: string,
  pdnsApiKey: string,
  fqdn: string,
): Promise<boolean> {
  const url = `${pdnsApiUrl}/api/v1/servers/localhost/zones/${fqdn}`;
  const resp = await fetch(url, {
    headers: { "X-API-Key": pdnsApiKey },
  });
  if (!resp.ok) return false;

  const zone = await resp.json() as { rrsets?: { type: string }[] };
  const types = new Set((zone.rrsets ?? []).map((r) => r.type));
  if (types.has("SOA") && types.has("NS")) return true;

  log(COMPONENT, `zone ${fqdn} missing SOA/NS — patching`);
  const patchResp = await fetch(url, {
    method: "PATCH",
    headers: {
      "X-API-Key": pdnsApiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ rrsets: requiredRrsets(fqdn) }),
  });

  if (patchResp.ok) {
    log(COMPONENT, `repaired SOA/NS for ${fqdn}`);
    return true;
  }
  const body = await patchResp.text();
  log(COMPONENT, `failed to repair ${fqdn}: ${patchResp.status} ${body}`);
  return false;
}

/** Create a zone in PowerDNS via its HTTP API, or repair it if SOA/NS are missing. */
async function createPdnsZone(
  pdnsApiUrl: string,
  pdnsApiKey: string,
  zoneName: string,
): Promise<boolean> {
  const fqdn = zoneName.endsWith(".") ? zoneName : `${zoneName}.`;
  const url = `${pdnsApiUrl}/api/v1/servers/localhost/zones`;

  // Check if zone already exists
  const checkResp = await fetch(`${url}/${fqdn}`, {
    headers: { "X-API-Key": pdnsApiKey },
  });
  if (checkResp.ok) {
    // Zone exists — ensure it has SOA and NS records
    return ensureZoneHealthy(pdnsApiUrl, pdnsApiKey, fqdn);
  }

  // Create the zone
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "X-API-Key": pdnsApiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: fqdn,
      kind: "Native",
      nameservers: PLATFORM_NAMESERVERS.map((ns) => (ns.endsWith(".") ? ns : `${ns}.`)),
      rrsets: requiredRrsets(fqdn),
    }),
  });

  if (resp.ok) {
    log(COMPONENT, `created zone ${fqdn}`);
    return true;
  }

  const body = await resp.text();
  log(COMPONENT, `failed to create zone ${fqdn}: ${resp.status} ${body}`);
  return false;
}

/** Generate a SOA serial (YYYYMMDDNN format). */
function soaSerial(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}01`;
}

const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 3_600_000;
const REFRESH_INTERVAL_MS = 86_400_000;

/** Backoff before retry number `failures` (1-based): 30s doubling, capped at 1h. */
export function retryDelayMs(failures: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), RETRY_MAX_MS);
}

/**
 * Status after a failure: Degraded if the domain was ever provisioned,
 * otherwise Error. Bumps the failure count and schedules the retry.
 */
export function failedStatus(status: SeedDomainStatus, message: string, now: Date): SeedDomainStatus {
  const failures = (status.failures ?? 0) + 1;
  return {
    ...status,
    phase: status.provisionedAt ? "Degraded" : "Error",
    zoneReady: status.provisionedAt ? status.zoneReady : false,
    failures,
    retryAt: new Date(now.getTime() + retryDelayMs(failures)).toISOString(),
    message,
  };
}

/** Status once the zone checks pass: ZoneReady, failure tracking cleared. */
export function zoneReadyStatus(status: SeedDomainStatus, now: Date): SeedDomainStatus {
  return {
    ...status,
    phase: "ZoneReady",
    zoneReady: true,
    provisionedAt: status.provisionedAt ?? now.toISOString(),
    failures: 0,
    retryAt: undefined,
    message: "",
  };
}

/**
 * Whether a domain should be reconciled now. ZoneReady domains are refreshed
 * once a day; Error/Degraded wait for retryAt; everything else is in progress.
 */
export function isDue(status: SeedDomainStatus | undefined, now: Date): boolean {
  if (!status) return true;
  switch (status.phase) {
    case "ZoneReady": {
      const last = status.lastSyncedAt ? new Date(status.lastSyncedAt).getTime() : 0;
      return !status.zoneReady || now.getTime() - last >= REFRESH_INTERVAL_MS;
    }
    case "Error":
    case "Degraded":
      return !status.retryAt || new Date(status.retryAt).getTime() <= now.getTime();
    default:
      return true;
  }
}

/**
 * Reconcile a single SeedDomain through its state machine.
 * Returns the new status to apply.
 */
async function reconcileDomain(
  domain: SeedDomain,
  namesilo: NameSiloConfig | null,
  pdnsApiUrl: string,
  pdnsApiKey: string,
): Promise<SeedDomainStatus> {
  const name = domain.spec.name;
  const phase = domain.status?.phase ?? "Pending";
  const now = new Date();

  const status: SeedDomainStatus = {
    phase,
    registered: domain.status?.registered ?? false,
    nsConfigured: domain.status?.nsConfigured ?? false,
    zoneReady: domain.status?.zoneReady ?? false,
    registrarDomainId: domain.status?.registrarDomainId,
    expiresAt: domain.status?.expiresAt,
    provisionedAt: domain.status?.provisionedAt,
    failures: domain.status?.failures,
    retryAt: domain.status?.retryAt,
    message: "",
    lastSyncedAt: now.toISOString(),
  };
  const fail = (message: string): SeedDomainStatus => failedStatus(status, message, now);

  try {
    switch (phase) {
      case "Pending": {
        if (domain.spec.register) {
          if (!namesilo) {
            return fail("registrar API key not configured");
          }
          // Check if we already own this domain (handles seed recreation,
          // controller restart, etc.)
          const info = await getDomainInfo(namesilo, name);
          if (info && info.status) {
            log(COMPONENT, `${name} already in our account (expires ${info.expires})`);
            return {
              ...status,
              phase: "Registered",
              registered: true,
              expiresAt: info.expires,
            };
          }
          // Not in our account — check availability
          const available = await checkAvailability(namesilo, name);
          if (!available) {
            return fail(`${name} is not available for registration and not in our account`);
          }
          // Available — proceed to registration
          return { ...status, phase: "Registering" };
        }
        // Pre-owned domain — skip to Delegated (trust tenant set NS)
        log(COMPONENT, `${name} is pre-owned, skipping registration`);
        return { ...status, phase: "Delegated", registered: false, nsConfigured: true };
      }

      case "Registering": {
        if (!namesilo) {
          return fail("registrar API key not configured");
        }
        const result = await registerDomain(namesilo, name, PLATFORM_NAMESERVERS);
        if (result.success) {
          return { ...status, phase: "Registered", registered: true };
        }
        // If registration failed because domain is already in our account,
        // treat as success (handles race conditions, retries, seed recreation)
        const info = await getDomainInfo(namesilo, name);
        if (info && info.status) {
          log(COMPONENT, `${name} registration returned error but domain is in our account`);
          return { ...status, phase: "Registered", registered: true, expiresAt: info.expires };
        }
        return fail(`registration failed: ${result.message}`);
      }

      case "Registered": {
        // Verify/set nameservers
        if (!namesilo) {
          return fail("registrar API key not configured");
        }
        const info = await getDomainInfo(namesilo, name);
        if (!info) {
          return fail("could not fetch domain info");
        }

        status.expiresAt = info.expires;

        // Check if NS already correct
        const nsCorrect = PLATFORM_NAMESERVERS.every((ns) =>
          info.nameservers.some((existing) => existing.toLowerCase() === ns.toLowerCase()),
        );

        if (nsCorrect) {
          log(COMPONENT, `${name} NS already correct`);
          return { ...status, phase: "Delegated", nsConfigured: true };
        }

        // Set NS
        return { ...status, phase: "Delegating" };
      }

      case "Delegating": {
        if (!namesilo) {
          return fail("registrar API key not configured");
        }
        const ok = await changeNameServers(namesilo, name, PLATFORM_NAMESERVERS);
        if (ok) {
          return { ...status, phase: "Delegated", nsConfigured: true };
        }
        return fail("failed to set nameservers");
      }

      case "Delegated": {
        // Create zone in pdns
        const ok = await createPdnsZone(pdnsApiUrl, pdnsApiKey, name);
        if (ok) {
          log(COMPONENT, `${name} zone ready`);
          return zoneReadyStatus(status, now);
        }
        return fail("failed to create zone in pdns");
      }

      case "ZoneReady":
      case "Degraded": {
        // Verify the zone (recreate it if it's gone, repair SOA/NS). Never
        // re-runs registration or delegation for a provisioned domain.
        const ok = await createPdnsZone(pdnsApiUrl, pdnsApiKey, name);
        if (!ok) {
          return fail("zone check failed: could not create or repair zone in pdns");
        }
        // Refresh expiry if we have registrar access — best effort, a
        // registrar failure never degrades a working zone
        if (namesilo && domain.spec.register) {
          try {
            const info = await getDomainInfo(namesilo, name);
            if (info) status.expiresAt = info.expires;
          } catch (err) {
            log(COMPONENT, `${name} expiry refresh failed: ${err}`);
          }
        }
        if (phase === "Degraded") log(COMPONENT, `${name} recovered`);
        return zoneReadyStatus(status, now);
      }

      case "Error": {
        // Never provisioned — retry from the beginning (failures/retryAt
        // carry over so backoff keeps growing until ZoneReady)
        log(COMPONENT, `${name} retrying from Pending (was: ${domain.status?.message})`);
        return { ...status, phase: "Pending" };
      }

      default:
        return status;
    }
  } catch (err) {
    return fail(String(err));
  }
}

/**
 * Start the domain controller.
 * Watches SeedDomain CRDs and drives each through its lifecycle.
 */
export function startDomainController(
  kc: k8s.KubeConfig,
  core: k8s.CoreV1Api,
  custom: k8s.CustomObjectsApi,
  pdnsApiUrl: string,
  pdnsApiKey: string,
  namesiloApiKeyFile: string,
): void {
  let namesiloConfig: NameSiloConfig | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  // Load API key
  if (namesiloApiKeyFile) {
    import("node:fs/promises").then(async ({ readFile }) => {
      try {
        const key = (await readFile(namesiloApiKeyFile, "utf-8")).trim();
        if (key) {
          namesiloConfig = { apiKey: key };
          log(COMPONENT, "loaded NameSilo API key");
        }
      } catch (err) {
        log(COMPONENT, `failed to load NameSilo API key: ${err}`);
      }
    });
  }

  async function reconcile(): Promise<void> {
    try {
      const result = await custom.listClusterCustomObject({
        group: CRD_GROUP,
        version: CRD_VERSION,
        plural: CRD_PLURAL,
      }) as { items: SeedDomain[] };

      // Build conflict map: domain name → oldest CRD (by creation timestamp).
      // If two namespaces declare the same domain, only the first one wins.
      const domainOwner = new Map<string, { ns: string; created: string }>();
      for (const d of result.items) {
        const dName = d.spec.name;
        const dNs = d.metadata?.namespace ?? "";
        const dCreated = String(d.metadata?.creationTimestamp ?? "");
        const existing = domainOwner.get(dName);
        if (!existing || dCreated < existing.created) {
          domainOwner.set(dName, { ns: dNs, created: dCreated });
        }
      }

      for (const domain of result.items) {
        const name = domain.metadata?.name;
        const ns = domain.metadata?.namespace;
        if (!name || !ns) continue;

        // Conflict check: reject if another namespace owns this domain
        const owner = domainOwner.get(domain.spec.name);
        if (owner && owner.ns !== ns) {
          const prev = domain.status;
          const errMsg = `domain ${domain.spec.name} is already claimed by namespace ${owner.ns}`;
          if (prev?.phase !== "Error" || prev?.message !== errMsg) {
            try {
              const existing = await custom.getNamespacedCustomObject({
                group: CRD_GROUP,
                version: CRD_VERSION,
                namespace: ns,
                plural: CRD_PLURAL,
                name,
              }) as SeedDomain;
              existing.status = {
                phase: "Error",
                registered: false,
                nsConfigured: false,
                zoneReady: false,
                message: errMsg,
                lastSyncedAt: new Date().toISOString(),
              };
              await custom.replaceNamespacedCustomObjectStatus({
                group: CRD_GROUP,
                version: CRD_VERSION,
                namespace: ns,
                plural: CRD_PLURAL,
                name,
                body: existing,
              });
              log(COMPONENT, `${domain.spec.name}: conflict — ${errMsg}`);
            } catch (err) {
              log(COMPONENT, `conflict status update failed for ${name}: ${err}`);
            }
          }
          continue;
        }

        // Skip ZoneReady domains until their daily refresh and failed ones
        // until retryAt. Every pass that runs writes status, so this is also
        // what stops the write → informer → reconcile loop.
        if (!isDue(domain.status, new Date())) continue;

        const newStatus = await reconcileDomain(
          domain,
          namesiloConfig,
          pdnsApiUrl,
          pdnsApiKey,
        );

        // Always record the pass (lastSyncedAt drives the daily refresh)
        const phaseChanged = newStatus.phase !== domain.status?.phase;
        try {
          const existing = await custom.getNamespacedCustomObject({
            group: CRD_GROUP,
            version: CRD_VERSION,
            namespace: ns,
            plural: CRD_PLURAL,
            name,
          }) as SeedDomain;
          existing.status = newStatus;
          await custom.replaceNamespacedCustomObjectStatus({
            group: CRD_GROUP,
            version: CRD_VERSION,
            namespace: ns,
            plural: CRD_PLURAL,
            name,
            body: existing,
          });
          if (phaseChanged) {
            log(COMPONENT, `${domain.spec.name}: ${domain.status?.phase ?? "new"} → ${newStatus.phase}`);
            // Emit k8s Event for phase transitions
            const failed = newStatus.phase === "Error" || newStatus.phase === "Degraded";
            const eventType = failed ? "Warning" : "Normal";
            const reason = newStatus.phase === "Error" ? "ReconcileError" : `Phase${newStatus.phase}`;
            const msg = newStatus.message || `transitioned to ${newStatus.phase}`;
            await recordEvent(core, {
              apiVersion: `${CRD_GROUP}/${CRD_VERSION}`,
              kind: "SeedDomain",
              name,
              namespace: ns,
              uid: domain.metadata?.uid,
            }, eventType, reason, msg);
          }
        } catch (err) {
          log(COMPONENT, `status update failed for ${name}: ${err}`);
        }
      }
    } catch (err) {
      log(COMPONENT, `reconcile error: ${err}`);
    }
  }

  function scheduleReconcile(): void {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      reconcile();
    }, 2_000);
  }

  // Set up informer
  const listFn = async (): Promise<k8s.KubernetesListObject<SeedDomain>> =>
    custom.listClusterCustomObject({
      group: CRD_GROUP,
      version: CRD_VERSION,
      plural: CRD_PLURAL,
    }) as Promise<k8s.KubernetesListObject<SeedDomain>>;

  const informer = k8s.makeInformer<SeedDomain>(
    kc,
    `/apis/${CRD_GROUP}/${CRD_VERSION}/${CRD_PLURAL}`,
    listFn,
  );

  informer.on("add", () => scheduleReconcile());
  informer.on("update", () => scheduleReconcile());
  informer.on("delete", () => scheduleReconcile());
  informer.on("error", (err) => {
    log(COMPONENT, `informer error: ${err}`);
    setTimeout(() => informer.start(), 5_000);
  });
  informer.on("connect", () => {
    log(COMPONENT, "informer connected");
  });

  informer.start();

  // Periodic reconcile every 60s — domains in non-terminal states need
  // to be driven through the state machine
  setInterval(() => reconcile(), 60_000);

  // Initial reconcile
  reconcile();

  log(COMPONENT, "controller started (watching SeedDomains)");
}
