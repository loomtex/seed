# Fixed addressing for the AWS arm64 test (subnet-0f0bdd13d574f0429,
# 10.90.0.0/24, us-east-2a). Instances are launched with these private IPs.
{
  nodes = {
    arm-1 = "10.90.0.11";   # k3s server (cluster-init) + seed controller
    arm-2 = "10.90.0.12";   # k3s agent
  };
  frr = "10.90.0.5";        # BGP peer standing in for the upstream router
  # MetalLB pool address. AWS only delivers to addresses on an ENI and the
  # role can't disable source/dest checks, so it is also a secondary private
  # IP on arm-1: BGP is checked on the control plane (FRR learns it from
  # both nodes), data path only towards arm-1.
  lbIp = "10.90.0.100";
  myASN = 64512;
  peerASN = 64513;
}
