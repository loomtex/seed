# Hardware inventory + desired topology for all seed clusters.
# Single source of truth — archetype functions in flake.nix generate
# all nixosConfigurations from this data.
{
  clusters.atl1 = {
    region = "atl";
    timeZone = "America/Denver";
    vpc.subnet = "10.0.0.0/24";
    # VPC interface MTU on the k3s nodes (seed.vpcMtu). Vultr carries up to
    # 8950; raise it on all nodes together (see seed.vpcMtu's description).
    # puncher and stake stay at 1450: they only speak TCP to the nodes.
    vpc.mtu = 1450;
    reservedIpv4 = "96.30.193.227";
    reservedIpv6 = "2001:19f0:5400:20a7::/64";

    bgp = {
      myASN = 4288000272;     # Vultr-assigned account ASN
      peerASN = 20473;        # Vultr public ASN (AS20473) — required for bare metal (64515 is VMs only)
    };

    ceph.fsid = "58ec6b96-5df6-49f2-86c3-182501b0602d";

    stake = {
      plan = "vx1-g-4c-16g-240s";
      type = "vm";
      vpcIp = "10.0.0.2";
    };

    puncher = {
      name = "puncher-atl1-1";
      plan = "vc2-1c-2gb";
      type = "vm";
      vpcIp = "10.0.0.1";
      tangPort = 7654;
    };

    nodes = {
      seed-atl1-1 = {
        type = "bm";
        plan = "vbm-6c-32gb";
        vpcIp = "10.0.0.10";
        # /etc/ssh/ssh_host_ed25519_key.pub (also the source of the node's sops
        # age recipient). Pinned in known_hosts for the nix build pool, so it
        # must be updated whenever the node is reprovisioned with a new host key.
        sshHostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOzJ+UhlD7jy1CClHQGJq1SL749py9PAkarrlC5iSUDl";
        vpcIpv6 = "fd02::10";  # ULA on VPC interface — must not overlap fd00::/56 pod CIDR
        publicIp = "96.30.205.16";
        publicIpv6 = "2001:19f0:5401:05cd:3eec:efff:feb9:888e";
        clusterInit = true;
        controller = true;
        ceph = { osdId = "0"; osdDevice = "/dev/disk/by-path/pci-0000:00:17.0-ata-4"; };
      };
      seed-atl1-2 = {
        type = "bm"; plan = "vbm-6c-32gb";
        vpcIp = "10.0.0.11";
        sshHostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINP5XgWqIf/gHu321MPL/uPYskVany0K3tvazGjsJH4V";
        vpcIpv6 = "fd02::11";
        publicIp = "144.202.24.202";
        publicIpv6 = "2001:19f0:5400:14fc:3eec:efff:feb9:ef16";
        ceph = { osdId = "1"; osdDevice = "/dev/disk/by-path/pci-0000:00:17.0-ata-4"; };
      };
      seed-atl1-3 = {
        type = "bm"; plan = "vbm-6c-32gb";
        vpcIp = "10.0.0.12";
        sshHostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIJMIm0e1MBAogdHi3/GfWtPW6R7NOwpTIE2HVx8yEla";
        vpcIpv6 = "fd02::12";
        publicIp = "155.138.232.75";
        publicIpv6 = "2001:19f0:5400:2052:3eec:efff:feb9:897e";
        ceph = { osdId = "2"; osdDevice = "/dev/disk/by-path/pci-0000:00:17.0-ata-4"; };
      };
    };
  };
}
