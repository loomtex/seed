// Kubernetes client setup and helpers.

import * as k8s from "@kubernetes/client-node";
import { createHash } from "node:crypto";

/** Load k8s config from cluster (in-pod) or default kubeconfig. */
export function loadKubeConfig(): k8s.KubeConfig {
  const kc = new k8s.KubeConfig();
  try {
    kc.loadFromCluster();
  } catch {
    kc.loadFromDefault();
  }
  return kc;
}

/** Create standard API clients from a KubeConfig. */
export function makeClients(kc: k8s.KubeConfig) {
  return {
    core: kc.makeApiClient(k8s.CoreV1Api),
    apps: kc.makeApiClient(k8s.AppsV1Api),
    batch: kc.makeApiClient(k8s.BatchV1Api),
    custom: kc.makeApiClient(k8s.CustomObjectsApi),
    node: kc.makeApiClient(k8s.NodeV1Api),
  };
}

export type KubeClients = ReturnType<typeof makeClients>;

/**
 * Derive a deterministic k8s-safe namespace from a flake URI.
 * Format: s-<12 chars of base32(sha256(uri))>
 * Matches the bash implementation in controller.sh.
 */
export function deriveNamespace(flakeUri: string): string {
  const hash = createHash("sha256").update(flakeUri).digest("hex");
  // Take first 20 hex chars (matching `cut -c1-20`), then base32-encode the
  // ASCII text of those hex chars (matching bash `basenc --base32`), take 12.
  const hex20 = hash.slice(0, 20);
  const buf = Buffer.from(hex20); // ASCII text bytes, NOT hex-decoded binary
  const base32 = encodeBase32(buf).toLowerCase().slice(0, 12);
  return `s-${base32}`;
}

/** RFC 4648 base32 encoding (no padding). */
function encodeBase32(data: Buffer): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let result = "";
  let bits = 0;
  let value = 0;
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      result += alphabet[(value >>> bits) & 0x1f];
    }
  }
  if (bits > 0) {
    result += alphabet[(value << (5 - bits)) & 0x1f];
  }
  return result;
}

/**
 * Derive a deterministic k8s-safe namespace from an IPNS CID (seed identity).
 * Format: s-<12 chars of base32(sha256(cid))>
 * Same algorithm as deriveNamespace but keyed on the identity CID.
 */
export function deriveNamespaceFromIdentity(ipnsCid: string): string {
  const hash = createHash("sha256").update(ipnsCid).digest("hex");
  const hex20 = hash.slice(0, 20);
  const buf = Buffer.from(hex20);
  const base32 = encodeBase32(buf).toLowerCase().slice(0, 12);
  return `s-${base32}`;
}

/**
 * Compute a generation hash from a sorted map of instance→storepath.
 * Returns the first 12 hex chars of sha256.
 */
export function computeGeneration(
  instances: Map<string, string>,
): string {
  const sorted = [...instances.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, path]) => `${name}=${path}`)
    .join("\n");
  const input = sorted + (sorted.length > 0 ? "\n" : "");
  return createHash("sha256").update(input).digest("hex").slice(0, 12);
}

/** Record a k8s Event against a custom resource. */
export async function recordEvent(
  core: k8s.CoreV1Api,
  involvedObject: {
    apiVersion: string;
    kind: string;
    name: string;
    namespace: string;
    uid?: string;
  },
  type: "Normal" | "Warning",
  reason: string,
  message: string,
): Promise<void> {
  const now = new Date().toISOString();
  try {
    await core.createNamespacedEvent({
      namespace: involvedObject.namespace,
      body: {
        apiVersion: "v1",
        kind: "Event",
        metadata: {
          generateName: `${involvedObject.name}.`,
          namespace: involvedObject.namespace,
        },
        involvedObject: {
          apiVersion: involvedObject.apiVersion,
          kind: involvedObject.kind,
          name: involvedObject.name,
          namespace: involvedObject.namespace,
          uid: involvedObject.uid,
        },
        type,
        reason,
        message,
        firstTimestamp: new Date(now),
        lastTimestamp: new Date(now),
        reportingComponent: "seed-controller",
        reportingInstance: "seed-controller",
      },
    });
  } catch {
    // Best-effort — don't fail the reconcile over an event
  }
}

/** Simple structured logger. */
export function log(
  component: string,
  message: string,
  context?: string,
): void {
  const ts = new Date().toISOString();
  const prefix = context ? `[${component}] [${context}]` : `[${component}]`;
  console.log(`${prefix} ${ts} ${message}`);
}

/**
 * Wait for a condition with polling.
 * Returns true if condition was met, false on timeout.
 */
export async function waitFor(
  condition: () => Promise<boolean>,
  intervalMs: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await sleep(intervalMs);
  }
  return false;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wrap a reconcile pass so only one runs at a time. A call while a pass is
 * running doesn't start a second one; it makes exactly one more pass run
 * after the current one (however many calls arrived), so nothing that
 * changed mid-pass is missed. The returned promise settles when the pass the
 * call started (or the one it queued) is done; callers usually don't wait.
 * A pass that throws doesn't stop the queued rerun.
 */
export function singlePass(pass: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let rerun = false;
  return () => {
    if (running) {
      rerun = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          rerun = false;
          try {
            await pass();
          } catch (err) {
            // passes catch their own errors; this is a backstop so a bug
            // can't become an unhandled rejection or drop the queued rerun
            log("kube", `reconcile pass threw: ${err}`);
          }
        } while (rerun);
      } finally {
        running = null;
      }
    })();
    return running;
  };
}

/** HTTP status from a k8s client error, or undefined (network error, bug, etc.). */
export function apiErrorCode(err: unknown): number | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : undefined;
}

export function isNotFound(err: unknown): boolean {
  return apiErrorCode(err) === 404;
}

/** Read an object, returning null on 404. Any other error propagates. */
export async function getOrNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/** Swallow a 404 (e.g. deleting something already gone); rethrow anything else. */
export function ignoreNotFound(err: unknown): void {
  if (!isNotFound(err)) throw err;
}

/**
 * Worth retrying: 429 (throttling / watch cache "(re)initializing"), 5xx,
 * 409 (stale resourceVersion — the retried op re-reads), and network errors
 * (Node sets a string code like ECONNRESET). Validation errors, 403s and
 * plain bugs are not.
 */
export function isRetryableApiError(err: unknown): boolean {
  const code = apiErrorCode(err);
  if (code !== undefined) return code === 409 || code === 429 || code >= 500;
  const sysCode = (err as { code?: unknown } | null)?.code;
  return typeof sysCode === "string" && sysCode.startsWith("E");
}

/** A retryable API error that outlasted withApiRetry's budget. */
export class TransientApiError extends Error {}

/**
 * How long the server asked us to wait, in ms: the Retry-After header, or a
 * Status body's details.retryAfterSeconds (the apiserver's 429 "storage is
 * (re)initializing" sends both). Undefined if it said nothing usable.
 */
export function retryAfterMs(err: unknown): number | undefined {
  const e = err as { headers?: Record<string, unknown>; body?: unknown } | null;
  const header = e?.headers?.["retry-after"] ?? e?.headers?.["Retry-After"];
  const fromHeader = typeof header === "string" ? Number(header) : typeof header === "number" ? header : NaN;
  if (Number.isFinite(fromHeader) && fromHeader >= 0) return fromHeader * 1000;
  let body = e?.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = undefined; }
  }
  const secs = (body as { details?: { retryAfterSeconds?: unknown } } | undefined)?.details?.retryAfterSeconds;
  return typeof secs === "number" && secs >= 0 ? secs * 1000 : undefined;
}

/**
 * Run a k8s API operation, retrying retryable errors with backoff for up to
 * `budgetMs` (default ~2 minutes). A server-requested Retry-After is honored
 * when it's longer than the backoff step. The op should be a whole
 * read-then-write step so a 409 retry re-reads. Throws the original error if
 * it isn't retryable, or TransientApiError once the budget runs out.
 */
export async function withApiRetry<T>(desc: string, op: () => Promise<T>, budgetMs = 120_000): Promise<T> {
  const deadline = Date.now() + budgetMs;
  for (let step = 1000; ; step = Math.min(step * 2, 15_000)) {
    try {
      return await op();
    } catch (err) {
      if (!isRetryableApiError(err)) throw err;
      const delay = Math.max(step, retryAfterMs(err) ?? 0);
      if (Date.now() + delay > deadline) {
        throw new TransientApiError(`${desc}: ${err}`, { cause: err });
      }
      log("kube", `${desc} failed, retrying in ${delay / 1000}s: ${err}`);
      await sleep(delay);
    }
  }
}

/** Where a custom object lives (namespace omitted for cluster-scoped kinds). */
export interface CustomObjectRef {
  group: string;
  version: string;
  plural: string;
  name: string;
  namespace?: string;
}

/**
 * Replace a custom object's status: read, set status, replaceStatus, as one
 * withApiRetry step (a 409 or 429 retry re-reads). A status write that gives
 * up is lost until the caller recomputes it, so callers re-run later rather
 * than assume it landed.
 */
export async function replaceCustomStatus<S>(
  custom: k8s.CustomObjectsApi,
  ref: CustomObjectRef,
  status: S,
  budgetMs?: number,
): Promise<void> {
  const where = `${ref.plural}/${ref.namespace ? `${ref.namespace}/` : ""}${ref.name}`;
  await withApiRetry(`status update ${where}`, async () => {
    const { namespace, ...base } = ref;
    if (namespace) {
      const existing = await custom.getNamespacedCustomObject({ ...base, namespace }) as { status?: S };
      existing.status = status;
      await custom.replaceNamespacedCustomObjectStatus({ ...base, namespace, body: existing });
    } else {
      const existing = await custom.getClusterCustomObject(base) as { status?: S };
      existing.status = status;
      await custom.replaceClusterCustomObjectStatus({ ...base, body: existing });
    }
  }, budgetMs);
}

/**
 * JSON.stringify with deterministic key ordering.
 * Prevents false diffs when comparing k8s objects whose keys
 * appear in different insertion order (server vs client).
 */
export function stableStringify(obj: unknown): string {
  if (obj === null || obj === undefined || typeof obj !== "object") {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return "[" + obj.map(stableStringify).join(",") + "]";
  }
  const keys = Object.keys(obj as Record<string, unknown>).sort();
  return (
    "{" +
    keys
      .map(
        (k) =>
          JSON.stringify(k) +
          ":" +
          stableStringify((obj as Record<string, unknown>)[k]),
      )
      .join(",") +
    "}"
  );
}

/**
 * Apply a resource using create-or-update.
 */
export async function applyResource(
  core: k8s.CoreV1Api,
  kind: "Service" | "PersistentVolumeClaim" | "Namespace",
  namespace: string,
  manifest: k8s.V1Service | k8s.V1PersistentVolumeClaim | k8s.V1Namespace,
): Promise<void> {
  const name = manifest.metadata?.name;
  if (!name) throw new Error(`${kind} manifest missing metadata.name`);

  try {
    switch (kind) {
      case "Service": {
        const existing = await getOrNull(() => core.readNamespacedService({ name, namespace }));

        if (existing) {
          // Deep-clone to avoid mutating the original manifest (which may be
          // reused by drift-correction watches — mutating it accumulates stale
          // server-managed fields and causes an infinite correction loop).
          const svc = structuredClone(manifest as k8s.V1Service);
          const desiredPorts = svc.spec?.ports;
          // Overlay desired onto existing to preserve ALL server-managed fields
          // (clusterIP, clusterIPs, nodePort, sessionAffinity, internalTrafficPolicy,
          //  allocateLoadBalancerNodePorts, healthCheckNodePort, etc.)
          // This prevents replace → generation bump → watch infinite loop.
          svc.metadata = { ...existing.metadata, ...svc.metadata };
          svc.metadata.resourceVersion = existing.metadata?.resourceVersion;
          svc.spec = { ...existing.spec, ...svc.spec };
          // Restore nodePort assignments from existing (matched by port name)
          if (existing.spec?.ports && desiredPorts) {
            const existingPorts = new Map(
              existing.spec.ports.map((p) => [p.name ?? `${p.port}/${p.protocol}`, p.nodePort]),
            );
            for (const p of svc.spec.ports!) {
              const key = p.name ?? `${p.port}/${p.protocol}`;
              const np = existingPorts.get(key);
              if (np !== undefined) p.nodePort = np;
            }
          }
          // Skip replace if neither spec nor labels changed — prevents
          // generation bump → informer event → re-apply feedback loop.
          // Labels must be compared too: generation label changes even when
          // this service's spec is identical (another instance changed).
          const specSame = stableStringify(svc.spec) === stableStringify(existing.spec);
          const labelsSame = stableStringify(svc.metadata?.labels) === stableStringify(existing.metadata?.labels);
          if (specSame && labelsSame) return;
          await core.replaceNamespacedService({ name, namespace, body: svc });
        } else {
          await core.createNamespacedService({ namespace, body: manifest as k8s.V1Service });
        }
        break;
      }
      case "PersistentVolumeClaim":
        // PVC exists — immutable, skip
        if (await getOrNull(() => core.readNamespacedPersistentVolumeClaim({ name, namespace }))) return;
        await core.createNamespacedPersistentVolumeClaim({
          namespace,
          body: manifest as k8s.V1PersistentVolumeClaim,
        });
        break;
      case "Namespace":
        if (await getOrNull(() => core.readNamespace({ name }))) return;
        await core.createNamespace({ body: manifest as k8s.V1Namespace });
        break;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Keep the status code so callers can tell retryable errors apart.
    throw Object.assign(new Error(`Failed to apply ${kind} ${name}: ${msg}`, { cause: err }), {
      code: (err as { code?: unknown } | null)?.code,
    });
  }
}

/**
 * Apply a Deployment — create if missing, update if spec changed.
 * k8s handles pod replacement via the Deployment controller.
 */
export async function applyDeployment(
  apps: k8s.AppsV1Api,
  namespace: string,
  deployment: k8s.V1Deployment,
): Promise<void> {
  const name = deployment.metadata?.name;
  if (!name) throw new Error("Deployment manifest missing metadata.name");

  // Separate read from write — a replace 409 (stale resourceVersion during
  // rollout) must not fall through to create, which would 409 AlreadyExists.
  const existing = await getOrNull(() => apps.readNamespacedDeployment({ name, namespace }));

  if (existing) {
    // Skip replace if neither spec nor labels changed — prevents feedback loop.
    // Labels must be compared too: when another instance in the same namespace
    // changes, the generation hash updates for all resources even if this
    // deployment's spec is identical.
    const specMatch = stableStringify(deployment.spec) === stableStringify(existing.spec);
    const labelsMatch = stableStringify(deployment.metadata?.labels) === stableStringify(existing.metadata?.labels);
    if (specMatch && labelsMatch) return;
    const body = structuredClone(deployment);
    body.metadata!.resourceVersion = existing.metadata?.resourceVersion;
    await apps.replaceNamespacedDeployment({ name, namespace, body });
  } else {
    const body = structuredClone(deployment);
    delete body.metadata?.resourceVersion;
    await apps.createNamespacedDeployment({ namespace, body });
  }
}
