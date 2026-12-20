{ pkgs }:

pkgs.buildNpmPackage {
  pname = "stryker";
  version = "10.1.1";
  src = ./.;
  npmDepsHash = "sha256-ecr/JGtGzUvvpPHeka32/PxA+nkfxP15tQo0hbGysHM=";
  npmFlags = [ "--ignore-scripts" ];
  dontNpmBuild = true;
  nativeBuildInputs = [ pkgs.makeWrapper ];
  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/stryker $out/bin
    cp -r node_modules package.json $out/lib/stryker/
    makeWrapper ${pkgs.nodejs}/bin/node $out/bin/stryker \
      --add-flags $out/lib/stryker/node_modules/@stryker-mutator/core/bin/stryker.js
    runHook postInstall
  '';
}
