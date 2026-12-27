{
  lib,
  stdenvNoCC,
  nodejs_24,
  biome,
  pi-coding-agent,
  herdr-core,
  typecheck,
}:
stdenvNoCC.mkDerivation {
  pname = "pi-herdr-subagents";
  version = (builtins.fromJSON (builtins.readFile ./package.json)).version;
  src = ./.;
  nativeCheckInputs = [
    nodejs_24
    biome
    pi-coding-agent
    herdr-core
    typecheck
  ];
  doCheck = true;
  checkPhase = ''
    runHook preCheck
    export HOME=$TMPDIR
    typecheck
    biome check src tests package.json
    node --test tests/*.test.ts
    runHook postCheck
  '';
  installPhase = ''
    runHook preInstall
    mkdir -p $out
    cp -r package.json src skills README.md USAGE.md LICENSE $out/
    runHook postInstall
  '';
  meta.license = lib.licenses.mit;
}
