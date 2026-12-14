#!/usr/bin/env bash
# Make the apiserver answer the controller's status writes in one namespace
# with real 429s (API Priority and Fairness), to test the retry paths live.
# Run on a node (kubectl uses the local apiserver):
#
#   apf-429.sh up <ns>             # FlowSchema + zero-seat PriorityLevel + holder RBAC
#   apf-429.sh hold <ns> <secs>    # on EVERY node: keep the level busy for <secs>
#   apf-429.sh down <ns>           # remove everything `up` created
#
# A zero-seat level alone rejects nothing: APF always dispatches a request
# when nothing in its level is executing. `hold` keeps one request executing
# at all times: a user `seed-429-holder` LISTs SeedDNSRecords at a future
# resourceVersion, which the watch cache holds ~3 s and then answers 504,
# in tight curl loops through a local `kubectl proxy`. While it runs, the
# controller's `update seeddnsrecords/status` and `seeddomains/status` in
# <ns> get 429 (APF sends Retry-After ~32 s under this load). Nothing else
# the controller, host agent or pool manager does (same ServiceAccount) is
# matched. Create a stale status (kubectl patch --subresource=status) to make
# the controller write.
set -euo pipefail

cmd=${1:?usage: apf-429.sh up|hold|down <namespace> [seconds]}
ns=${2:?namespace (a demo instance's, from the state file's Cluster facts)}

manifests() {
  cat <<EOF
apiVersion: flowcontrol.apiserver.k8s.io/v1
kind: PriorityLevelConfiguration
metadata:
  name: seed-429-test
spec:
  type: Limited
  limited:
    nominalConcurrencyShares: 0
    lendablePercent: 0
    borrowingLimitPercent: 0
    limitResponse:
      type: Reject
---
apiVersion: flowcontrol.apiserver.k8s.io/v1
kind: FlowSchema
metadata:
  name: seed-429-test
spec:
  priorityLevelConfiguration:
    name: seed-429-test
  matchingPrecedence: 1000
  distinguisherMethod:
    type: ByUser
  rules:
  - subjects:
    - kind: ServiceAccount
      serviceAccount:
        namespace: seed-system
        name: seed-controller
    resourceRules:
    - verbs: ["update"]
      apiGroups: ["seed.loom.farm"]
      resources: ["seeddnsrecords/status", "seeddomains/status"]
      namespaces: ["$ns"]
  - subjects:
    - kind: User
      user:
        name: seed-429-holder
    resourceRules:
    - verbs: ["list"]
      apiGroups: ["seed.loom.farm"]
      resources: ["seeddnsrecords"]
      namespaces: ["$ns"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: seed-429-holder
  namespace: $ns
rules:
- apiGroups: ["seed.loom.farm"]
  resources: ["seeddnsrecords"]
  verbs: ["list"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: seed-429-holder
  namespace: $ns
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: seed-429-holder
subjects:
- apiGroup: rbac.authorization.k8s.io
  kind: User
  name: seed-429-holder
EOF
}

case $cmd in
  up)   manifests | kubectl apply -f - ;;
  down) manifests | kubectl delete --ignore-not-found -f - ;;
  hold)
    secs=${3:?seconds}
    end=$(( $(date +%s) + secs ))
    u=/apis/seed.loom.farm/v1alpha1/namespaces/$ns/seeddnsrecords
    rv=$(kubectl get --raw "$u?limit=1" | jq -r .metadata.resourceVersion)
    big=$((rv + 100000000))
    port=8429
    kubectl proxy --port=$port --as=seed-429-holder >/dev/null 2>&1 &
    proxy=$!
    trap 'kill $proxy 2>/dev/null' EXIT
    sleep 1
    loops=()
    for _ in 1 2 3 4 5 6; do
      ( while [ "$(date +%s)" -lt "$end" ]; do
          curl -s -o /dev/null -m 10 "http://127.0.0.1:$port$u?resourceVersion=$big&resourceVersionMatch=NotOlderThan" || true
        done ) &
      loops+=($!)
    done
    wait "${loops[@]}"
    ;;
  *) echo "unknown command: $cmd" >&2; exit 2 ;;
esac
