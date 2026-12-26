{
  description = "Latch build and test environment";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";

  outputs =
    { nixpkgs, ... }:
    {
      devShells = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" ] (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          agent = import ./wasm { inherit pkgs; };
          connector = (pkgs.lib.importJSON ./package.json).connector;
          inherit (connector) repo version;
        in
        {
          default = pkgs.mkShellNoCC {
            packages = with pkgs; [
              nodejs_24
              corepack
              gawk
              jq
              tlaplus
              zip
              unzip
            ];
            LATCH_AGENT = agent;
            LATCH_AGENT_VERSION = agent.version;
            GSC_CLIENT = pkgs.fetchurl {
              url = "https://github.com/${repo}/releases/download/${version}/google-smart-card-client-library.js";
              sha256 = connector.clientSha256;
            };
            GSC_LICENSE = pkgs.fetchurl {
              url = "https://raw.githubusercontent.com/${repo}/${version}/LICENSE";
              sha256 = connector.licenseSha256;
            };
            CHROMIUM = pkgs.lib.getExe pkgs.ungoogled-chromium;
            FONTCONFIG_FILE = pkgs.makeFontsConf { fontDirectories = [ pkgs.dejavu_fonts ]; };
          };
        }
      );
    };
}
