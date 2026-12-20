# Every test machine: NixOS on EC2 (Graviton, UEFI), ada over SSH.
{ modulesPath, lib, ... }:
{
  imports = [ "${modulesPath}/virtualisation/amazon-image.nix" ];

  nixpkgs.hostPlatform = "aarch64-linux";

  users.users.ada = {
    isNormalUser = true;
    extraGroups = [ "wheel" ];
    openssh.authorizedKeys.keys = [
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH4wKwiX1fnwB/U4Mc7JT4ddMExopexk0DUSd7Du12Sp ada@signi"
    ];
  };
  security.sudo.wheelNeedsPassword = false;
  nix.settings = {
    trusted-users = [ "root" "ada" ];
    experimental-features = [ "nix-command" "flakes" ];
  };

  services.openssh.settings.PermitRootLogin = lib.mkForce "prohibit-password";

  time.timeZone = "America/Denver";
  system.stateVersion = "26.11";
}
