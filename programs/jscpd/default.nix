{ pkgs }:

pkgs.buildNpmPackage {
  pname = "jscpd";
  version = "4.3.0";
  src = ./.;
  npmDepsHash = "sha256-WbJ6bUNEWhCkg4tAMXFRSC+OoJcu2q6z3nuqISH2bNE=";
  npmFlags = [ "--ignore-scripts" ];
  dontNpmBuild = true;
  nativeBuildInputs = [ pkgs.makeWrapper ];
  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/jscpd $out/bin
    cp -r node_modules package.json $out/lib/jscpd/
    makeWrapper ${pkgs.nodejs}/bin/node $out/bin/jscpd \
      --add-flags $out/lib/jscpd/node_modules/jscpd/bin/jscpd
    runHook postInstall
  '';
}
