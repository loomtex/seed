# Reports what the guest sees: architecture, kernel, CPU, vTPM and the TPM
# age identity created by seed-tpm-init.
{ pkgs, ... }:
{
  seed.size = "s";
  seed.expose.http = 80;

  services.nginx = {
    enable = true;
    virtualHosts.default = {
      listen = [ { addr = "0.0.0.0"; port = 80; } ];
      root = "/run/hello";
    };
  };

  systemd.services.hello-report = {
    wantedBy = [ "multi-user.target" ];
    after = [ "seed-tpm-init.service" ];
    wants = [ "seed-tpm-init.service" ];
    before = [ "nginx.service" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      RuntimeDirectory = "hello";
      RuntimeDirectoryPreserve = true;
      RuntimeDirectoryMode = "0755";
    };
    path = [ pkgs.coreutils pkgs.gnugrep pkgs.util-linux ];
    script = ''
      {
        echo "host: $(hostname)"
        echo "arch: $(uname -m)"
        echo "kernel: $(uname -r)"
        echo "cpus: $(nproc)"
        grep -m1 -E 'CPU part|model name' /proc/cpuinfo || true
        echo "mem: $(grep MemTotal /proc/meminfo)"
        if [ -e /dev/tpm0 ]; then echo "tpm: /dev/tpm0 present"; else echo "tpm: MISSING"; fi
        grep -h '^# Recipient' /seed/tpm/age-identity 2>/dev/null | sed 's/^# /tpm-age-/' || echo "tpm-age-recipient: none"
      } > /run/hello/index.html
    '';
  };
}
