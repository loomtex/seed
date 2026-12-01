# Shared secrets for seed-system k8s workloads (controller, host-agent).
# Secrets are deployed as k8s Secrets via sops.templates + extraManifestPaths,
# not as hostPath mounts. This follows the same pattern as Ceph CSI.
{ config, ... }:
{
  sops.secrets."seed/controller/gh-webhook-secret" = {
    sopsFile = ../secrets/seed-system-atl1.yaml;
  };
  sops.secrets."seed/controller/pdns-api-key" = {
    sopsFile = ../secrets/seed-system-atl1.yaml;
  };
  sops.secrets."seed/controller/acme-account-key" = {
    sopsFile = ../secrets/seed-system-atl1.yaml;
  };
  sops.secrets."seed/namesilo-key" = {
    sopsFile = ../secrets/seed-system-atl1.yaml;
  };
  sops.secrets."seed/bgp-password" = {
    sopsFile = ../secrets/seed-system-atl1.yaml;
  };

  sops.templates."seed-controller-secrets.json" = {
    content = builtins.toJSON {
      apiVersion = "v1";
      kind = "Secret";
      metadata = {
        name = "seed-controller-secrets";
        namespace = "seed-system";
      };
      stringData = {
        "gh-webhook-secret" = config.sops.placeholder."seed/controller/gh-webhook-secret";
        "pdns-api-key" = config.sops.placeholder."seed/controller/pdns-api-key";
        "namesilo-api-key" = config.sops.placeholder."seed/namesilo-key";
      };
    };
  };

  # BGP TCP-MD5 password for MetalLB's BGPPeers (passwordSecret). Lives in
  # metallb-system and never passes through the controller.
  sops.templates."seed-bgp-secret.json" = {
    content = builtins.toJSON {
      apiVersion = "v1";
      kind = "Secret";
      type = "kubernetes.io/basic-auth";
      metadata = {
        name = "seed-bgp-password";
        namespace = "metallb-system";
      };
      stringData.password = config.sops.placeholder."seed/bgp-password";
    };
  };
}
