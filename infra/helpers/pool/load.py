#!/usr/bin/env python3
"""Pool-manager repro: N cheap execs at a pool manager, `conc` at a time.

usage: load.py <url> <total> <conc> <outdir> <vmlinux> [api-socket-prefix]
Every request's status and duration go to <outdir>/requests.tsv. A watcher
thread looks at the restored CLH VMs on this host every 2 s; one alive longer
than STUCK_S (a normal `true` exec takes ~5 s) gets inspected once with
inspect.py (guest kernel log, vm.info, vCPU activity) into <outdir>/stuck-*.
Run as root (reads /proc/<pid>/mem).
"""
import json, os, subprocess, sys, threading, time, urllib.request

url, total, conc, outdir, vmlinux = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4], sys.argv[5]
sock_prefix = sys.argv[6] if len(sys.argv) > 6 else ""
STUCK_S = 20
os.makedirs(outdir, exist_ok=True)
here = os.path.dirname(os.path.abspath(__file__))
lock = threading.Lock()
counter = iter(range(total))
done = threading.Event()
log = open(f"{outdir}/requests.tsv", "a", buffering=1)


def worker():
    while True:
        with lock:
            i = next(counter, None)
        if i is None:
            return
        body = json.dumps({"command": ["true"], "timeout": 30000}).encode()
        t0 = time.time()
        try:
            req = urllib.request.Request(f"{url}/exec", data=body, headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=400) as r:
                status, text = r.status, r.read().decode()[:120]
        except urllib.error.HTTPError as e:
            status, text = e.code, e.read().decode()[:200]
        except Exception as e:  # noqa
            status, text = 0, str(e)[:200]
        log.write(f"{i}\t{time.strftime('%H:%M:%S', time.gmtime(t0))}\t{status}\t{time.time()-t0:.1f}\t{text}\n")


def clh_vms():
    """(pid, etime, api_socket) of restored CLH VMs."""
    out = []
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            argv = open(f"/proc/{pid}/cmdline", "rb").read().split(b"\0")
        except OSError:
            continue
        if not argv or not argv[0].endswith(b"cloud-hypervisor") or b"--restore" not in argv:
            continue
        sock = argv[argv.index(b"--api-socket") + 1].decode()
        start = int(open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()[19])
        uptime = float(open("/proc/uptime").read().split()[0])
        out.append((int(pid), uptime - start / os.sysconf("SC_CLK_TCK"), sock))
    return out


def watcher():
    seen = set()
    while not done.is_set():
        for pid, age, sock in clh_vms():
            if age > STUCK_S and pid not in seen and sock.startswith(sock_prefix):
                seen.add(pid)
                d = f"{outdir}/stuck-{pid}"
                os.makedirs(d, exist_ok=True)
                subprocess.run([sys.executable, f"{here}/inspect.py", str(pid), sock, vmlinux, d],
                               stdout=open(f"{d}/inspect.out", "w"), stderr=subprocess.STDOUT)
                print(f"STUCK pid={pid} age={age:.0f}s sock={sock} -> {d}", flush=True)
        time.sleep(2)


w = threading.Thread(target=watcher, daemon=True)
w.start()
ts = [threading.Thread(target=worker) for _ in range(conc)]
for t in ts:
    t.start()
for t in ts:
    t.join()
time.sleep(5)
done.set()
print("load done", flush=True)
