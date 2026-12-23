{
  description = "GSC 384 build and test environment";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";

  outputs =
    { nixpkgs, ... }:
    {
      devShells = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" ] (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShellNoCC {
            packages = with pkgs; [
              nodejs_24
              corepack
              gawk
              jq
              zip
              unzip
            ];
            GSC_AGENT = import ./wasm { inherit pkgs; };
            CHROMIUM = pkgs.lib.getExe pkgs.ungoogled-chromium;
            FONTCONFIG_FILE = pkgs.makeFontsConf { fontDirectories = [ pkgs.dejavu_fonts ]; };
          };
        }
      );
    };
}
