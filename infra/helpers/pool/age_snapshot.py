#!/usr/bin/env python3
"""Make a CLH pool snapshot look <seconds> older to the guest.

usage: age_snapshot.py <golden-dir> <vmlinux> <seconds> [--write]

A restored guest (clocksource tsc) leaps forward by (TSC now - cycle_last),
cycle_last being what the timekeeper read last before the snapshot. Lowering
cycle_last by <seconds> worth of cycles adds <seconds> to that leap, exactly
as if the snapshot had waited that long. memory-ranges is the guest RAM
image (single region from guest phys 0; the guest kernel has no KASLR, so
phys = vaddr - 0xffffffff80000000).

Finds struct tk_read_base instances in the timekeeper data by shape
  [clocksource * (kernel ptr)][mask = 2^64-1][cycle_last][mult u32][shift u32]
and shifts every cycle_last found there (tkr_mono, tkr_raw, shadow copies).
The guest TSC counts from guest boot, so the new value wraps (mod 2^64); the
kernel computes the delta mod the clocksource mask, so it still comes out as
real leap + <seconds>.
Dry run unless --write.
"""
import re, struct, subprocess, sys

gdir, vmlinux, seconds = sys.argv[1], sys.argv[2], float(sys.argv[3])
write = "--write" in sys.argv
KBASE = 0xFFFFFFFF80000000

nm = subprocess.run(f"nix shell nixpkgs#binutils -c nm -S {vmlinux}", shell=True,
                    capture_output=True, text=True).stdout
syms = {}
for line in nm.splitlines():
    p = line.split()
    if len(p) == 4 and p[3] in ("tk_core", "timekeeper_data"):
        syms[p[3]] = (int(p[0], 16), int(p[1], 16))
if not syms:
    sys.exit("no tk_core/timekeeper_data symbol")
name, (vaddr, size) = next(iter(syms.items()))
phys = vaddr - KBASE
print(f"{name} at {vaddr:#x} size {size:#x} phys {phys:#x}")

path = f"{gdir}/memory-ranges"
with open(path, "r+b") as f:
    f.seek(phys)
    buf = bytearray(f.read(size))
    hits = []
    for off in range(0, size - 40, 8):
        clock, mask, cyc = struct.unpack_from("<QQQ", buf, off)
        mult, shift = struct.unpack_from("<II", buf, off + 24)
        if (clock >> 47) == 0x1FFFF and mask == 0xFFFFFFFFFFFFFFFF and cyc > 0 and 0 < mult and 0 < shift < 64:
            hits.append((off, cyc, mult, shift))
    if not hits:
        sys.exit("no tk_read_base found")
    for off, cyc, mult, shift in hits:
        cycles_per_ns = (1 << shift) / mult
        delta = int(seconds * 1e9 * cycles_per_ns)
        print(f"  +{off:#x}: cycle_last={cyc} mult={mult} shift={shift} "
              f"({cycles_per_ns * 1e3:.1f} MHz) -> {(cyc - delta) % (1 << 64)} (mod 2^64)")
        if write:
            struct.pack_into("<Q", buf, off + 16, (cyc - delta) % (1 << 64))
    if write:
        f.seek(phys)
        f.write(buf)
        print("written")
