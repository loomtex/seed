// DNS reconciler — watches SeedDNSRecord CRDs and syncs records to PowerDNS.
//
// Mark-sweep approach: every rrset we REPLACE gets a "seed:sdr" comment tag.
// After applying desired records, we sweep pdns for any rrsets with our tag
// that no SeedDNSRecord claims — catching orphans from deleted CRDs and
// previous controller generations.
//
// The sweep keys off CRD existence, not record state: a record that exists
// but can't be published right now (domain not ZoneReady, no LB IP, pdns
// error) keeps whatever is in pdns. Its state says which:
//   Synced  — published and current
//   Held    — in pdns, not refreshed (last published value kept)
//   Pending — not in pdns, can't be published yet
//   Error   — never publishable (blacklisted name)
//
// Bootstrap records (SOA, NS, glue) use "seed:bootstrap" tag and are managed
// by pdns-sync-zones — we never touch those.

import * as k8s from "@kubernetes/client-node";
import { log, stableStringify, withApiRetry, replaceCustomStatus, isNotFound, TransientApiError } from "../shared/kube.js";
import { readFile } from "node:fs/promises";
import { recordNameViolation } from "./dns-names.js";
import type { SeedDNSRecord, SeedDNSRecordState, SeedDNSRecordStatus, SeedDomain } from "../shared/types.js";

const CRD_GROUP = "seed.loom.farm";
const CRD_VERSION = "v1alpha1";
const CRD_PLURAL = "seeddnsrecords";

/**
 * Blacklisted DNS name suffixes — never sync these to pdns.
 * Records with blacklisted names get an error status on the CRD.
 */
const DNS_NAME_BLACKLIST = [
  ".cluster.local.",
  ".svc.cluster.local.",
  ".local.",
  ".internal.",
];

/** Check if a DNS name matches any blacklisted suffix. */
function isDNSNameBlacklisted(fqdn: string): boolean {
  const normalized = fqdn.endsWith(".") ? fqdn : `${fqdn}.`;
  return DNS_NAME_BLACKLIST.some((suffix) => normalized.endsWith(suffix));
}

interface RRSet {
  name: string;
  type: string;
  ttl: number;
  changetype: "REPLACE" | "DELETE";
  records: { content: string; disabled: boolean }[];
  comments?: { content: string; account: string; modified_at: number }[];
}

/** Comment tag stamped on every rrset managed by the controller. */
const COMMENT_TAG = "seed:sdr";
const COMMENT_ACCOUNT = "seed-controller";

/** An rrset as listed by the pdns zone API. */
export interface PdnsRRSet {
  name: string;
  type: string;
  comments?: { content: string }[];
}

export function recordKey(name: string, type: string): string {
  return `${name}|${type}`;
}

/** Keys of the rrsets in a zone listing that carry our comment tag. */
export function taggedKeys(rrsets: PdnsRRSet[]): Set<string> {
  return new Set(
    rrsets
      .filter((r) => r.comments?.some((c) => c.content === COMMENT_TAG))
      .map((r) => recordKey(r.name, r.type)),
  );
}

/** An orphan must stay an orphan this long (two passes) before it's swept. */
export const SWEEP_CONFIRM_MS = 60_000;
/** API retry budget inside one DNS pass; past it the pass aborts and retries. */
const PASS_API_BUDGET_MS = 30_000;
const PASS_RETRY_MS = 30_000;

/**
 * Which sweep candidates to delete now. A candidate is deleted only once it
 * has been a candidate for at least `confirmMs` (seen by an earlier pass), so
 * one bad SeedDNSRecord listing can't delete records. `pending` (zone|key →
 * first seen) is updated in place: new candidates are added, ones that are no
 * longer candidates are dropped.
 */
export function confirmSweep(
  zone: string,
  candidates: { name: string; type: string }[],
  pending: Map<string, number>,
  now: number,
  confirmMs = SWEEP_CONFIRM_MS,
): { name: string; type: string }[] {
  const prefix = `${zone}|`;
  const current = new Set(candidates.map((c) => prefix + recordKey(c.name, c.type)));
  for (const k of [...pending.keys()]) {
    if (k.startsWith(prefix) && !current.has(k)) pending.delete(k);
  }
  const due: { name: string; type: string }[] = [];
  for (const c of candidates) {
    const k = prefix + recordKey(c.name, c.type);
    const first = pending.get(k);
    if (first === undefined) pending.set(k, now);
    else if (now - first >= confirmMs) due.push(c);
  }
  return due;
}

/** Tagged rrsets that no SeedDNSRecord claims (`keep`): the ones to delete. */
export function planSweep(rrsets: PdnsRRSet[], keep: Set<string>): { name: string; type: string }[] {
  return rrsets
    .filter((r) => r.comments?.some((c) => c.content === COMMENT_TAG))
    .filter((r) => !keep.has(recordKey(r.name, r.type)))
    .map((r) => ({ name: r.name, type: r.type }));
}

/**
 * State of a record that couldn't be published this pass. `inPdns` is
 * undefined when the zone couldn't be listed; then nothing was swept either,
 * so a previously published record is still Held.
 */
export function blockedState(
  inPdns: boolean | undefined,
  prev: SeedDNSRecordState | undefined,
): SeedDNSRecordState {
  if (inPdns === undefined) return prev === "Synced" || prev === "Held" ? "Held" : "Pending";
  return inPdns ? "Held" : "Pending";
}

/** Why a domainRef'd record can't be published, given its domain's phase. */
export function domainBlockedReason(domain: string, phase: string | undefined): string {
  if (phase === undefined) return `no SeedDomain ${domain} in this namespace`;
  if (phase === "Degraded") return `domain ${domain} is Degraded`;
  return `waiting for domain ${domain} zone (phase: ${phase})`;
}

/** Load the pdns API key from a file path. */
export async function loadPdnsApiKey(keyFile: string): Promise<string> {
  const key = (await readFile(keyFile, "utf-8")).trim();
  if (!key) throw new Error(`Empty pdns API key file: ${keyFile}`);
  return key;
}

/**
 * Resolve a SeedDNSRecord's effective records.
 * For static records, returns spec.records directly.
 * For sourceRef records, reads the Service's LoadBalancer ingress IP.
 */
async function resolveRecords(
  core: k8s.CoreV1Api,
  record: SeedDNSRecord,
): Promise<{ content: string }[] | null> {
  if (record.spec.records && record.spec.records.length > 0) {
    return record.spec.records;
  }

  if (record.spec.sourceRef) {
    const ns = record.metadata?.namespace;
    if (!ns) return null;
    // Only a missing Service means "no IP yet". Any other error (a 429
    // during a write burst) aborts the pass: guessing would flip the record
    // to Held/Pending for no reason.
    let svc: k8s.V1Service;
    try {
      svc = await withApiRetry(`read Service ${ns}/${record.spec.sourceRef.name}`,
        () => core.readNamespacedService({ name: record.spec.sourceRef!.name, namespace: ns }),
        PASS_API_BUDGET_MS);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
    const ingress = svc.status?.loadBalancer?.ingress;
    if (ingress && ingress.length > 0) {
      const ips = ingress.map((i) => i.ip).filter((ip): ip is string => !!ip);
      if (ips.length > 0) {
        return ips.map((ip) => ({ content: ip }));
      }
    }
    return null; // IP not yet assigned
  }

  return null;
}

/**
 * Start the DNS reconciler.
 * Watches SeedDNSRecord CRDs across all namespaces, resolves records,
 * and syncs to PowerDNS via its HTTP API.
 */
export function startDNSReconciler(
  kc: k8s.KubeConfig,
  core: k8s.CoreV1Api,
  custom: k8s.CustomObjectsApi,
  pdnsApiUrl: string,
  pdnsApiKey: string,
  pdnsZone: string,
  instanceDomain: string,
): void {
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let rerun = false;
  // zone|name|type → when it was first seen as a sweep candidate.
  const pendingSweep = new Map<string, number>();

  /**
   * Load all SeedDomains: "namespace|domain name" → phase. Keyed by namespace
   * so a record can only use a domain its own namespace declares. A missing
   * CRD means no domains; any other error aborts the pass (an empty map would
   * hold every domainRef record with a wrong reason).
   */
  async function loadDomainPhases(): Promise<Map<string, string>> {
    const phases = new Map<string, string>();
    let items: SeedDomain[];
    try {
      const result = await withApiRetry("list SeedDomains", () => custom.listClusterCustomObject({
        group: CRD_GROUP,
        version: CRD_VERSION,
        plural: "seeddomains",
      }), PASS_API_BUDGET_MS) as { items: SeedDomain[] };
      items = result.items;
    } catch (err) {
      if (isNotFound(err)) return phases;
      throw err;
    }
    for (const domain of items) {
      phases.set(`${domain.metadata?.namespace ?? ""}|${domain.spec.name}`, domain.status?.phase ?? "Pending");
    }
    return phases;
  }

  /** Determine which pdns zone a record belongs to. */
  function zoneForRecord(record: SeedDNSRecord): string {
    if (record.spec.domainRef?.name) {
      const domain = record.spec.domainRef.name;
      return domain.endsWith(".") ? domain : `${domain}.`;
    }
    return pdnsZone;
  }

  /** One pass at a time; a trigger during a pass runs one more pass after it. */
  async function reconcile(): Promise<void> {
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    try {
      do {
        rerun = false;
        await reconcilePass();
      } while (rerun);
    } finally {
      running = false;
    }
  }

  async function reconcilePass(): Promise<void> {
    try {
      // List all SeedDNSRecords across all namespaces
      const result = await withApiRetry("list SeedDNSRecords", () => custom.listClusterCustomObject({
        group: CRD_GROUP,
        version: CRD_VERSION,
        plural: CRD_PLURAL,
      }), PASS_API_BUDGET_MS) as { items: SeedDNSRecord[] };

      // Load domain phases for domainRef checks
      const domainPhases = await loadDomainPhases();

      const records = result.items;
      const rrsetsByZone = new Map<string, RRSet[]>();
      // zone → keys of every rrset with a SeedDNSRecord, publishable or not.
      // The sweep never deletes these.
      const keepByZone = new Map<string, Set<string>>();
      const published: { record: SeedDNSRecord; zone: string; resolved: { content: string }[] }[] = [];
      const blocked: { record: SeedDNSRecord; zone: string; key: string; reason: string }[] = [];
      const statusUpdates: { record: SeedDNSRecord; status: SeedDNSRecordStatus }[] = [];

      for (const record of records) {
        const key = recordKey(record.spec.name, record.spec.type);

        // Check blacklist — set error status and skip
        if (isDNSNameBlacklisted(record.spec.name)) {
          statusUpdates.push({
            record,
            status: {
              state: "Error",
              synced: false,
              message: `blacklisted domain: ${record.spec.name} — internal domains cannot have external DNS records`,
              lastSyncedAt: record.status?.lastSyncedAt || "",
            },
          });
          continue;
        }

        // Ownership: a namespace may only publish under its own instance
        // subtree or a domain it declares. Violations are never published
        // and not protected from the sweep.
        const violation = recordNameViolation(
          record.spec.name,
          record.metadata?.namespace ?? "",
          record.spec.domainRef?.name,
          instanceDomain,
        );
        if (violation) {
          statusUpdates.push({
            record,
            status: {
              state: "Error",
              synced: false,
              message: `not allowed: ${violation}`,
              lastSyncedAt: record.status?.lastSyncedAt || "",
            },
          });
          continue;
        }

        const zone = zoneForRecord(record);
        if (!keepByZone.has(zone)) keepByZone.set(zone, new Set());
        keepByZone.get(zone)!.add(key);

        // Check domainRef — the record's own namespace must have the domain
        // ZoneReady (a Degraded domain's records are held, not refreshed)
        if (record.spec.domainRef?.name) {
          const domainName = record.spec.domainRef.name;
          const phase = domainPhases.get(`${record.metadata?.namespace ?? ""}|${domainName}`);
          if (phase !== "ZoneReady") {
            blocked.push({ record, zone, key, reason: domainBlockedReason(domainName, phase) });
            continue;
          }
        }

        const resolved = await resolveRecords(core, record);
        if (!resolved || resolved.length === 0) {
          blocked.push({
            record,
            zone,
            key,
            reason: record.spec.sourceRef
              ? `waiting for LoadBalancer IP on Service/${record.spec.sourceRef.name}`
              : "no records to sync",
          });
          continue;
        }

        if (!rrsetsByZone.has(zone)) rrsetsByZone.set(zone, []);
        rrsetsByZone.get(zone)!.push({
          name: record.spec.name,
          type: record.spec.type,
          ttl: record.spec.ttl,
          changetype: "REPLACE",
          records: resolved.map((r) => ({ content: r.content, disabled: false })),
          comments: [{ content: COMMENT_TAG, account: COMMENT_ACCOUNT, modified_at: Math.floor(Date.now() / 1000) }],
        });
        published.push({ record, zone, resolved });
      }

      // Apply to pdns — one PATCH per zone (REPLACE phase)
      const failedZones = new Set<string>();
      let totalReplaced = 0;
      for (const [zone, rrsets] of rrsetsByZone) {
        if (rrsets.length === 0) continue;
        const url = `${pdnsApiUrl}/api/v1/servers/localhost/zones/${zone}`;
        try {
          const resp = await fetch(url, {
            method: "PATCH",
            headers: {
              "X-API-Key": pdnsApiKey,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ rrsets }),
          });
          if (!resp.ok) {
            const body = await resp.text();
            log("dns", `pdns API error for zone ${zone} (${resp.status}): ${body}`);
            failedZones.add(zone);
            continue;
          }
        } catch (err) {
          log("dns", `pdns API error for zone ${zone}: ${err}`);
          failedZones.add(zone);
          continue;
        }

        totalReplaced += rrsets.length;
      }

      if (totalReplaced > 0) {
        log("dns", `synced ${totalReplaced} record(s) across ${rrsetsByZone.size - failedZones.size} zone(s)`);
      }

      for (const { record, zone, resolved } of published) {
        if (failedZones.has(zone)) {
          blocked.push({
            record,
            zone,
            key: recordKey(record.spec.name, record.spec.type),
            reason: `pdns update failed for zone ${zone}`,
          });
          continue;
        }
        statusUpdates.push({
          record,
          status: {
            state: "Synced",
            synced: true,
            resolvedRecords: resolved,
            message: "",
            lastSyncedAt: new Date().toISOString(),
          },
        });
      }

      // Sweep: DELETE tagged rrsets that no SeedDNSRecord claims. Records that
      // exist but can't be published right now are in keepByZone, so a
      // registrar/pdns/LB problem leaves their rrsets alone. Also learn which
      // tagged rrsets are present, to tell Held from Pending.
      // Deletion needs two passes to agree (confirmSweep), and an empty
      // SeedDNSRecord list never sweeps: it's far more likely a bad listing
      // than every record deleted at once (clean up by hand if it's real).
      const allZones = new Set([pdnsZone, ...keepByZone.keys()]);
      const presentByZone = new Map<string, Set<string>>();
      const sweepAllowed = records.length > 0;
      let totalSwept = 0;
      for (const zone of allZones) {
        const keep = keepByZone.get(zone) ?? new Set<string>();
        try {
          const zoneResp = await fetch(
            `${pdnsApiUrl}/api/v1/servers/localhost/zones/${zone}?rrsets=true`,
            { headers: { "X-API-Key": pdnsApiKey } },
          );
          if (!zoneResp.ok) continue;
          const zoneData = await zoneResp.json() as { rrsets: PdnsRRSet[] };
          presentByZone.set(zone, taggedKeys(zoneData.rrsets));

          const candidates = planSweep(zoneData.rrsets, keep);
          if (!sweepAllowed) {
            if (candidates.length > 0) {
              log("dns", `not sweeping ${candidates.length} tagged rrset(s) in ${zone}: the SeedDNSRecord list is empty`);
            }
            continue;
          }
          const due = confirmSweep(zone, candidates, pendingSweep, Date.now());
          if (candidates.length > due.length) {
            log("dns", `${candidates.length - due.length} orphan candidate(s) in ${zone} waiting for a second pass`);
          }
          const toDelete: RRSet[] = due.map((k) => {
            log("dns", `sweeping orphan ${k.type} ${k.name} from ${zone}`);
            return { name: k.name, type: k.type, ttl: 0, changetype: "DELETE", records: [] };
          });

          if (toDelete.length > 0) {
            const del = await fetch(`${pdnsApiUrl}/api/v1/servers/localhost/zones/${zone}`, {
              method: "PATCH",
              headers: { "X-API-Key": pdnsApiKey, "Content-Type": "application/json" },
              body: JSON.stringify({ rrsets: toDelete }),
            });
            if (!del.ok) {
              log("dns", `sweep delete in ${zone} failed (${del.status}): ${(await del.text()).slice(0, 300)}`);
              continue;
            }
            for (const k of due) pendingSweep.delete(`${zone}|${recordKey(k.name, k.type)}`);
            totalSwept += toDelete.length;
          }
        } catch (err) {
          log("dns", `sweep error for zone ${zone}: ${err}`);
        }
      }
      if (totalSwept > 0) {
        log("dns", `swept ${totalSwept} orphaned record(s)`);
      }

      for (const { record, zone, key, reason } of blocked) {
        const state = blockedState(presentByZone.get(zone)?.has(key), record.status?.state);
        statusUpdates.push({
          record,
          status: {
            state,
            synced: false,
            ...(state === "Held" && record.status?.resolvedRecords
              ? { resolvedRecords: record.status.resolvedRecords }
              : {}),
            message: state === "Held" ? `held (last published value kept): ${reason}` : reason,
            lastSyncedAt: record.status?.lastSyncedAt || "",
          },
        });
      }

      // Update CRD statuses — skip no-op updates to avoid informer feedback loop.
      // Compare state, synced, message, and resolvedRecords; ignore lastSyncedAt.
      for (const { record, status } of statusUpdates) {
        const name = record.metadata?.name;
        const ns = record.metadata?.namespace;
        if (!name || !ns) continue;

        // Skip if status hasn't meaningfully changed
        const prev = record.status;
        if (prev
          && prev.state === status.state
          && prev.synced === status.synced
          && prev.message === status.message
          && stableStringify(prev.resolvedRecords) === stableStringify(status.resolvedRecords)) {
          continue;
        }

        try {
          await replaceCustomStatus(custom, {
            group: CRD_GROUP, version: CRD_VERSION, plural: CRD_PLURAL, namespace: ns, name,
          }, status, PASS_API_BUDGET_MS);
        } catch (err) {
          if (isNotFound(err)) continue; // record deleted since the listing
          // The API is still refusing after the retry budget: the rest would
          // fail the same way. Statuses are recomputed from scratch, so a
          // later pass writes whatever is still stale.
          log("dns", `status update failed for ${name}, retrying the pass in ${PASS_RETRY_MS / 1000}s: ${err}`);
          retryLater();
          return;
        }
      }
    } catch (err) {
      log("dns", `reconcile error${err instanceof TransientApiError ? " (API unavailable)" : ""}, retrying in ${PASS_RETRY_MS / 1000}s: ${err}`);
      retryLater();
    }
  }

  /** Run another pass in PASS_RETRY_MS unless one is already scheduled sooner. */
  function retryLater(): void {
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      reconcile();
    }, PASS_RETRY_MS);
  }

  function scheduleReconcile(): void {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      reconcile();
    }, 2_000);
  }

  // Set up informer for SeedDNSRecords
  const listFn = async (): Promise<k8s.KubernetesListObject<SeedDNSRecord>> =>
    custom.listClusterCustomObject({
      group: CRD_GROUP,
      version: CRD_VERSION,
      plural: CRD_PLURAL,
    }) as Promise<k8s.KubernetesListObject<SeedDNSRecord>>;

  const informer = k8s.makeInformer<SeedDNSRecord>(
    kc,
    `/apis/${CRD_GROUP}/${CRD_VERSION}/${CRD_PLURAL}`,
    listFn,
  );

  informer.on("add", () => scheduleReconcile());
  informer.on("update", () => scheduleReconcile());
  informer.on("delete", () => scheduleReconcile());
  informer.on("error", (err) => {
    log("dns", `informer error: ${err}`);
    setTimeout(() => informer.start(), 5_000);
  });
  informer.on("connect", () => {
    log("dns", "informer connected");
  });

  informer.start();

  // Watch SeedDomains — re-reconcile when domain phases change (e.g. ZoneReady)
  const domainListFn = async (): Promise<k8s.KubernetesListObject<SeedDomain>> =>
    custom.listClusterCustomObject({
      group: CRD_GROUP,
      version: CRD_VERSION,
      plural: "seeddomains",
    }) as Promise<k8s.KubernetesListObject<SeedDomain>>;

  const domainInformer = k8s.makeInformer<SeedDomain>(
    kc,
    `/apis/${CRD_GROUP}/${CRD_VERSION}/seeddomains`,
    domainListFn,
  );

  domainInformer.on("update", () => scheduleReconcile());
  domainInformer.on("error", (err) => {
    log("dns", `domain informer error: ${err}`);
    setTimeout(() => domainInformer.start(), 5_000);
  });

  domainInformer.start();

  // Also watch Services for LoadBalancer IP assignments
  const svcListFn = async (): Promise<k8s.KubernetesListObject<k8s.V1Service>> =>
    core.listServiceForAllNamespaces({
      labelSelector: "seed.loom.farm/service-type=ingress",
    }) as Promise<k8s.KubernetesListObject<k8s.V1Service>>;

  const svcInformer = k8s.makeInformer<k8s.V1Service>(
    kc,
    `/api/v1/services`,
    svcListFn,
    "seed.loom.farm/service-type=ingress",
  );

  svcInformer.on("update", () => scheduleReconcile());
  svcInformer.on("error", (err) => {
    log("dns", `service informer error: ${err}`);
    setTimeout(() => svcInformer.start(), 5_000);
  });

  svcInformer.start();

  // Periodic full-sync every 120s (safety net for pdns restarts)
  setInterval(() => reconcile(), 120_000);

  // Initial reconcile
  reconcile();

  log("dns", "reconciler started (watching SeedDNSRecords + ingress Services)");
}
