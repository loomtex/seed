#!/usr/bin/env bash
# age-compat-matrix.sh <tpm-state-dir> <swtpm-bin> <age-old> <age-new> <plugin-old> <plugin-new>
# Run as root on a node. Every encryptor x decryptor pair, against a SCRATCH
# copy of an instance's TPM (vtpm-proxy, private mount ns over /dev/tpmrm0).
# The plaintext is a random test string; nothing secret is printed.
set -euo pipefail
state_dir="$1"; swtpm_bin="$2"; AGE_OLD="$3"; AGE_NEW="$4"; PL_OLD="$5"; PL_NEW="$6"

scratch="$(mktemp -d /tmp/age-matrix.XXXXXXXX)"; chmod 700 "$scratch"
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

cat > "$scratch/run.sh" <<'EOS'
set -u
exec < /dev/null
rmdev="$1"; s="$2"; AGE_OLD="$3"; AGE_NEW="$4"; PL_OLD="$5"; PL_NEW="$6"
[ "$rmdev" = /dev/tpmrm0 ] || mount --bind "$rmdev" /dev/tpmrm0
id="$s/age-identity"
r_file="$(sed -n 's/^#[[:space:]]*\(public key\|Recipient\):[[:space:]]*\(age1[a-z0-9]*\).*/\2/p' "$id" | head -1)"
r_tag="$(timeout 60 env PATH="$PL_NEW/bin" age-plugin-tpm -y "$id")"
r_tag_old="$(timeout 60 env PATH="$PL_OLD/bin" age-plugin-tpm -y "$id")"
echo "identity-file recipient type: ${r_file%%1*}1${r_file#*1}" | sed -E 's/(age1[a-z]+1).*/\1…/'
echo "plugin -y (new) type: ${r_tag:0:9}…   same as old -y: $([ "$r_tag" = "$r_tag_old" ] && echo yes || echo NO)"
r_tpm="$(timeout 60 env PATH="$PL_NEW/bin" age-plugin-tpm -y --tpm "$id" 2>/dev/null || true)"
printf 'test-%s\n' "$(od -An -N8 -tx1 /proc/self/stat | tr -d ' \n')$$" > "$s/plain"

enc() { # name age plugin recipient
  if timeout 60 env PATH="$3/bin" "$2/bin/age" -r "$4" -a -o "$s/ct.$1" "$s/plain" 2>"$s/err.$1"; then
    # stanza type from the (public) header
    typ="$(base64 -d < <(sed '1d;$d' "$s/ct.$1") 2>/dev/null | grep -a -m1 '^-> ' | awk '{print $2}')"
    printf '  %-34s OK   stanza=%s\n' "$1" "$typ"
  else
    printf '  %-34s FAIL %s\n' "$1" "$(head -c 160 "$s/err.$1" | tr '\n' ' ')"
  fi
}
echo "== encrypt"
enc "E1 age1.3.2 -r age1tag1"            "$AGE_OLD" "$PL_OLD" "$r_tag"
enc "E3 age1.4.0 -r age1tag1"            "$AGE_NEW" "$PL_NEW" "$r_tag"
if [ -n "$r_file" ] && [ "$r_file" != "$r_tag" ]; then
  enc "E2 age1.3.2+plugin1.0.1 -r file"  "$AGE_OLD" "$PL_OLD" "$r_file"
  enc "E4 age1.4.0+patched -r file"      "$AGE_NEW" "$PL_NEW" "$r_file"
  enc "E5 age1.3.2+patched -r file"      "$AGE_OLD" "$PL_NEW" "$r_file"
  enc "E6 age1.4.0+plugin1.0.1 -r file"  "$AGE_NEW" "$PL_OLD" "$r_file"
fi

dec() { # label age plugin
  local line="  $1:"
  for ct in "$s"/ct.*; do
    n="$(basename "$ct" | cut -c4-5)"
    if out="$(timeout 60 env PATH="$3/bin" "$2/bin/age" -d -i "$id" "$ct" 2>"$s/derr")" && [ "$out" = "$(cat "$s/plain")" ]; then
      line+=" $n=ok"
    else
      line+=" $n=FAIL"; grep -q . "$s/derr" && echo "    [$1 $n] $(grep -v '^$' "$s/derr" | head -2 | cut -c1-150 | tr '\n' ' ')" >> "$s/notes"
    fi
  done
  echo "$line"
}
echo "== decrypt (rows = decryptor, cols = ciphertext)"
: > "$s/notes"
dec "D1 age1.3.2+plugin1.0.1 (guest today)  " "$AGE_OLD" "$PL_OLD"
dec "D2 age1.3.2+patched     (guest phase 1)" "$AGE_OLD" "$PL_NEW"
dec "D3 age1.4.0+patched     (phase 2)      " "$AGE_NEW" "$PL_NEW"
dec "D4 age1.4.0+plugin1.0.1 (never ship)   " "$AGE_NEW" "$PL_OLD"
echo "== notes"; cat "$s/notes"
EOS
set +e
timeout -k 5 600 setsid --wait unshare --mount --propagation private -- \
  bash "$scratch/run.sh" "$rmdev" "$scratch" "$AGE_OLD" "$AGE_NEW" "$PL_OLD" "$PL_NEW" < /dev/null 2>&1
echo "exit: $?"
