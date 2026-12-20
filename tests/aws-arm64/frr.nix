# Stand-in for the upstream BGP router (AWS doesn't peer with instances).
# Accepts the MetalLB sessions from both nodes and installs what they announce.
{ pkgs, net, ... }:
{
  services.frr = {
    bgpd.enable = true;
    config = ''
      router bgp ${toString net.peerASN}
        bgp router-id ${net.frr}
        no bgp ebgp-requires-policy
        neighbor seed peer-group
        neighbor seed remote-as ${toString net.myASN}
        neighbor seed ebgp-multihop 4
        neighbor ${net.nodes.arm-1} peer-group seed
        neighbor ${net.nodes.arm-2} peer-group seed
        address-family ipv4 unicast
          neighbor seed activate
        exit-address-family
    '';
  };
  networking.firewall.allowedTCPPorts = [ 22 179 ];
  environment.systemPackages = [ pkgs.curl pkgs.tcpdump ];
}
