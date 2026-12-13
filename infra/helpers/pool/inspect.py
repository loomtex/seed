#!/usr/bin/env python3
"""Inspect a live pool VM: inspect.py <clh-pid> <api-socket> <vmlinux> <outdir>

- CLH's view: vm.info (state, devices) over the API socket.
- vCPU threads: CPU use over 1 s, host kernel stack (halted = kvm_vcpu_block).
- Guest kernel log: __log_buf read out of guest RAM (/proc/<pid>/mem through
  the memfd:ch_ram mapping; the guest kernel has no KASLR, so guest phys =
  vaddr - 0xffffffff80000000), printable runs only.
- Guest RIPs: 3 s of kvm:kvm_exit for this pid, if bpftrace is available.
"""
import os, re, subprocess, sys, time

pid, sock, vmlinux, out = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
# A production pool VM's socket path is the pod's view; on the host the pool
# state dir is /var/lib/seed-pool.
if not os.path.exists(sock) and sock.startswith("/run/seed-pool/"):
    sock = "/var/lib/seed-pool/" + sock[len("/run/seed-pool/"):]


def sh(cmd, **kw):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True, **kw).stdout


print("== vm.info")
print(sh(f"curl -s -m 5 --unix-socket {sock} http://localhost/api/v1/vm.info")[:3000])

print("== threads")
tasks = os.listdir(f"/proc/{pid}/task")
def cpu(t):
    f = open(f"/proc/{pid}/task/{t}/stat").read().rsplit(")", 1)[1].split()
    return int(f[11]) + int(f[12])
a = {t: cpu(t) for t in tasks}
time.sleep(1)
for t in tasks:
    try:
        comm = open(f"/proc/{pid}/task/{t}/comm").read().strip()
        busy = cpu(t) - a[t]
        stack = open(f"/proc/{pid}/task/{t}/stack").read().split("\n")[:4] if comm.startswith("vcpu") else []
        print(f"{t} {comm} ticks/s={busy} {' | '.join(s.split()[-1] for s in stack if s)}")
    except OSError as e:
        print(t, e)

print("== guest log")
nm = sh(f"nix shell nixpkgs#binutils -c nm -S {vmlinux} | grep -E ' (__log_buf|log_buf_len)$'")
print(nm.strip())
m = re.search(r"^([0-9a-f]+) ([0-9a-f]+) \S __log_buf$", nm, re.M)
if m:
    vaddr, size = int(m.group(1), 16), int(m.group(2), 16)
    phys = vaddr - 0xFFFFFFFF80000000
    for line in open(f"/proc/{pid}/maps"):
        if "memfd:ch_ram" not in line:
            continue
        rng, _, off = line.split()[:3]
        lo, hi = (int(x, 16) for x in rng.split("-"))
        off = int(off, 16)
        if off <= phys < off + (hi - lo):
            with open(f"/proc/{pid}/mem", "rb") as mem:
                mem.seek(lo + phys - off)
                buf = mem.read(size)
            open(f"{out}/log_buf.bin", "wb").write(buf)
            runs = re.findall(rb"[\x20-\x7e]{6,}", buf)
            print("\n".join(r.decode() for r in runs[-80:]))
            break
    else:
        print("no ch_ram mapping covers", hex(phys))

print("== guest RIPs (3 s of kvm_exit)")
print(sh(f"timeout 8 nix shell nixpkgs#bpftrace -c bpftrace -e "
         f"'tracepoint:kvm:kvm_exit /pid == {pid}/ {{ @[args->exit_reason, args->guest_rip] = count(); }} "
         f"interval:s:3 {{ exit(); }}' 2>&1 | tail -15"))
