{
  description = "Interactive Pi subagents supervised through Herdr Core";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      each = nixpkgs.lib.genAttrs [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forPkgs = f: each (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forPkgs (
        pkgs:
        let
          typecheck = pkgs.writeShellApplication {
            name = "typecheck";
            runtimeInputs = [ pkgs.typescript ];
            text = ''
              tmp=$(mktemp -d)
              trap 'rm -rf "$tmp"' EXIT
              cp -r src tests package.json tsconfig.json "$tmp/"
              cd "$tmp"
              pi=${pkgs.pi-coding-agent}/lib/node_modules/pi-monorepo
              mkdir -p node_modules/@earendil-works
              ln -s "$pi" node_modules/@earendil-works/pi-coding-agent
              ln -s "$pi/node_modules/@earendil-works/pi-ai" node_modules/@earendil-works/
              ln -s "$pi/node_modules/"{typebox,@types} node_modules/
              tsc
            '';
          };
        in
        {
          inherit typecheck;
          default = pkgs.callPackage ./package.nix { inherit typecheck; };
        }
      );
      formatter = forPkgs (
        pkgs:
        pkgs.treefmt.withConfig {
          settings = {
            tree-root-file = "flake.nix";
            formatter.nixfmt = {
              command = "nixfmt";
              includes = [ "*.nix" ];
            };
            formatter.biome = {
              command = "biome";
              options = [
                "check"
                "--write"
              ];
              includes = [
                "*.ts"
                "*.json"
              ];
            };
          };
          runtimeInputs = [
            pkgs.nixfmt
            pkgs.biome
          ];
        }
      );
      devShells = each (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShellNoCC {
            packages = with pkgs; [
              nodejs_24
              biome
              self.packages.${system}.typecheck
              pi-coding-agent
              herdr-core
            ];
          };
        }
      );
      checks = each (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          inherit (self.packages.${system}) default;
          formatting = pkgs.runCommand "formatting" { } ''
            export HOME=$TMPDIR
            cp -r ${self} repo
            chmod -R u+w repo
            cd repo
            ${self.formatter.${system}}/bin/treefmt --no-cache --fail-on-change --walk fs
            touch $out
          '';
        }
      );
    };
}
