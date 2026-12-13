#!/usr/bin/env bash
# sops-tpm-check.sh <toplevel> <tpm-state-dir> <swtpm-bin-dir> [plugin-pkg]   (run as root on a seed node)
# plugin-pkg: use this age-plugin-tpm instead of the toplevel's (compat testing).
#
# Runs the instance toplevel's own sops-install-secrets (same binary, same
# plugin PATH, same manifest) against a SCRATCH COPY of the instance's TPM
# state, in a private mount namespace. Output paths are redirected into the
# scratch dir. Prints only secret names and sizes, never contents.
set -euo pipefail
top="$1"; state_dir="$2"; swtpm_bin="$3"; plugin_override="${4:-}"
act="$top/activate"
sis="$(grep -o '/nix/store/[a-z0-9]*-sops-install-secrets[^/]*/bin/sops-install-secrets' "$act" | head -1)"
manifest="$(grep -o '/nix/store/[a-z0-9]*-manifest\.json' "$act" | head -1)"
plugin_path="$(sed -n "s|^ *export PATH='\(/nix/store/[^']*age-plugin-tpm[^']*\)'.*|\1|p" "$act" | head -1)"
[ -x "$sis" ] && [ -f "$manifest" ] && [ -n "$plugin_path" ] || { echo "could not find sops-install-secrets/manifest/plugin in $act" >&2; exit 2; }
[ -n "$plugin_override" ] && plugin_path="$plugin_override/bin"
echo "sops-install-secrets: $sis"
echo "plugin PATH:          $plugin_path"

scratch="$(mktemp -d /tmp/sops-tpm-check.XXXXXXXX)"; chmod 700 "$scratch"
swtpm_pid=""
cleanup() { [ -n "$swtpm_pid" ] && { kill "$swtpm_pid" 2>/dev/null || true; wait "$swtpm_pid" 2>/dev/null || true; }; rm -rf "$scratch"; }
trap cleanup EXIT

mkdir "$scratch/state"
cp "$state_dir/tpm2-00.permall" "$scratch/state/"
ident="$state_dir/guest/age-identity"; [ -f "$ident" ] || ident="$state_dir/age-identity"
cp "$ident" "$scratch/age-identity"

modprobe tpm_vtpm_proxy
dev=""
for attempt in $(seq 20); do
  "$swtpm_bin/swtpm" chardev --vtpm-proxy --tpm2 --tpmstate dir="$scratch/state" \
    --ctrl type=unixio,path="$scratch/ctrl.sock" --log file="$scratch/swtpm.log",level=1 > "$scratch/swtpm.out" 2>&1 &
  swtpm_pid=$!
  for _ in $(seq 100); do
    dev="$(sed -n 's|^New TPM device: /dev/tpm\([0-9][0-9]*\) .*|\1|p' "$scratch/swtpm.out")"
    [ -n "$dev" ] && break; kill -0 "$swtpm_pid" 2>/dev/null || break; sleep 0.1
  done
  [ -n "$dev" ] || { echo "vtpm-proxy failed: $(cat "$scratch/swtpm.out")" >&2; exit 3; }
  { [ "$dev" = 0 ] || [ -e /dev/tpmrm0 ]; } && break
  kill "$swtpm_pid" 2>/dev/null || true; wait "$swtpm_pid" 2>/dev/null || true; swtpm_pid=""; sleep 0.5
done
rmdev="/dev/tpmrm$dev"
for _ in $(seq 50); do [ -c "$rmdev" ] && break; sleep 0.1; done
echo "scratch TPM: $rmdev"

jq --arg s "$scratch" '
  .ageKeyFile = ($s + "/age-identity")
  | .secretsMountPoint = ($s + "/secrets.d")
  | .symlinkPath = ($s + "/secrets")
  | .secrets |= map(.path = ($s + "/secrets/" + .name) | .owner = null | .group = null | .uid = 0 | .gid = 0)
  | .templates |= map(.path = ($s + "/secrets/rendered/" + .name))' "$manifest" > "$scratch/manifest.json"

cat > "$scratch/run.sh" <<'EOS'
set -u
exec < /dev/null
rmdev="$1"; scratch="$2"; sis="$3"; plugin_path="$4"
[ "$rmdev" = /dev/tpmrm0 ] || mount --bind "$rmdev" /dev/tpmrm0
mkdir -p "$scratch/secrets.d"
timeout -k 5 120 env HOME=/var/empty PATH="$plugin_path" "$sis" "$scratch/manifest.json"
rc=$?
for f in "$scratch"/secrets/*; do
  [ -f "$f" ] && printf 'SIZE %s %s\n' "$(basename "$f")" "$(stat -Lc %s "$f")"
done
exit $rc
EOS
set +e
timeout -k 5 180 setsid --wait unshare --mount --propagation private -- \
  bash "$scratch/run.sh" "$rmdev" "$scratch" "$sis" "$plugin_path" < /dev/null > "$scratch/run.out" 2> "$scratch/run.err"
rc=$?
set -e
echo "sops-install-secrets exit: $rc"
# Log lines name secrets, not values; strip anything that isn't a log line just in case.
grep -iE 'error|fail|cannot|no such|denied|not found|identity|recipient' "$scratch/run.err" | cut -c1-200 | head -20 || true
echo "expected secrets: $(jq -r '[.secrets[].name] | join(" ")' "$scratch/manifest.json")"
grep '^SIZE ' "$scratch/run.out" | sed 's/^SIZE /  decrypted: /; s/ \([0-9]*\)$/ (\1 bytes)/' || echo "  no secret files produced"
exit "$rc"
