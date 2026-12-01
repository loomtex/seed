// DNS name ownership rules, shared by the DNS reconciler (records) and the
// domain controller (SeedDomain claims). Pure functions only.
//
// A namespace may publish:
//   - names under its own <namespace>.<instanceDomain> subtree (no domainRef)
//   - names at or under a domain it declares (domainRef)
// and nothing else. A SeedDomain may not overlap (equal, ancestor or
// descendant) another namespace's older claim, and nobody may claim the
// instance domain or anything under it — otherwise a tenant could create a
// more specific zone on our authoritative server and override platform names.

/** Lowercase FQDN with a trailing dot. */
export function fqdn(name: string): string {
  const n = name.toLowerCase();
  return n.endsWith(".") ? n : `${n}.`;
}

/** `name` is `domain` or a subdomain of it. */
export function isAtOrUnder(name: string, domain: string): boolean {
  const n = fqdn(name);
  const d = fqdn(domain);
  return n === d || n.endsWith(`.${d}`);
}

/**
 * Why a record in `namespace` may not publish `name`, or null if it may.
 * `domainRef` is assumed to be a domain the namespace owns; the reconciler
 * checks that separately (SeedDomain phase lookup is namespace-scoped).
 */
export function recordNameViolation(
  name: string,
  namespace: string,
  domainRef: string | undefined,
  instanceDomain: string,
): string | null {
  const n = fqdn(name);
  const inst = fqdn(instanceDomain);

  if (n !== inst && isAtOrUnder(n, inst)) {
    const own = fqdn(`${namespace}.${inst}`);
    if (!isAtOrUnder(n, own)) {
      return `${n} is under ${inst} but outside this namespace's ${own}`;
    }
    if (domainRef) {
      return `${n} is under ${inst}; names there must not set a domainRef`;
    }
    return null;
  }

  if (!domainRef) {
    return `${n} needs a domainRef to a domain this namespace declares`;
  }
  if (!isAtOrUnder(n, domainRef)) {
    return `${n} is not in domain ${fqdn(domainRef)}`;
  }
  return null;
}

export interface DomainClaim {
  /** Unique key for the SeedDomain object, e.g. "namespace/name". */
  key: string;
  namespace: string;
  domain: string;
  created: string;
}

/**
 * Claims that may not proceed, with the reason. A claim is rejected if it's
 * at or under the instance domain, or if it overlaps an older claim from
 * another namespace (ties broken by key, so the result is deterministic).
 */
export function domainClaimViolations(
  claims: DomainClaim[],
  instanceDomain: string,
): Map<string, string> {
  const violations = new Map<string, string>();
  const reserved = (c: DomainClaim): boolean => isAtOrUnder(c.domain, instanceDomain);
  const older = (a: DomainClaim, b: DomainClaim): boolean =>
    a.created < b.created || (a.created === b.created && a.key < b.key);

  for (const claim of claims) {
    if (reserved(claim)) {
      violations.set(claim.key,
        `${fqdn(claim.domain)} is reserved: it is at or under the instance domain ${fqdn(instanceDomain)}`);
      continue;
    }
    const blocker = claims.find((other) =>
      other.namespace !== claim.namespace
      && !reserved(other)
      && (isAtOrUnder(claim.domain, other.domain) || isAtOrUnder(other.domain, claim.domain))
      && older(other, claim));
    if (blocker) {
      violations.set(claim.key,
        `domain ${fqdn(claim.domain)} overlaps ${fqdn(blocker.domain)}, already claimed by namespace ${blocker.namespace}`);
    }
  }
  return violations;
}
