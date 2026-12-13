#!/usr/bin/env bash
# run-dev.sh <bundle> <initramfs> <work-dir> <port> [size]   (as root, on a node)
#
# A second pool manager next to the production one, for testing a branch:
#   <bundle>    the branch's controller package (nix build github:loomtex/seed/<commit>#controller)
#   <initramfs> the branch's pool VM initramfs (…#poolVmInitramfs)
# Kernel, cloud-hypervisor and virtiofsd come from the production pool-manager image.
# Writes <work-dir>.pid; stop it with `kill $(cat <work-dir>.pid)`, never pkill (a
# root pkill on pool-manager.mjs also kills the production manager).
# REUSE=1 in the environment keeps an existing <work-dir>/golden (see aged.sh).
set -eu
bundle=$1 initramfs=$2 wd=$3 port=$4 size=${5:-4}
img=$(kubectl get ds seed-pool-manager -n seed-system -o jsonpath='{.spec.template.spec.containers[0].image}')
img=${img#nix:0}
dep() { nix-store -qR "$img" | grep -E "/[a-z0-9]{32}-$1" | grep -v '\.drv$' | head -1; }
node=$(kubectl get ds seed-pool-manager -n seed-system -o jsonpath='{.spec.template.spec.containers[0].command[0]}')
deps="$wd.deps"
mkdir -p "$deps" "$wd"
ln -sfn "$(dep kata-guest-kernel)" "$deps/kata-guest-kernel"
ln -sfn "$initramfs" "$deps/initramfs"
ln -sfn "$(dep cloud-hypervisor-)" "$deps/cloud-hypervisor"
ln -sfn "$(dep virtiofsd-)" "$deps/virtiofsd"
echo $$ > "$wd.pid"
cd "$bundle/app"
exec env SEED_POOL_DEPS_DIR="$deps" SEED_POOL_WORK_DIR="$wd" ${REUSE:+SEED_POOL_REUSE_GOLDEN=1} \
  SEED_POOL_PORT="$port" SEED_POOL_SIZE="$size" KUBECONFIG=/etc/rancher/k3s/k3s.yaml HOME=/root \
  "$node" pool-manager.mjs
