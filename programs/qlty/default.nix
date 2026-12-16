{ lib, stdenvNoCC, fetchurl }:

let
  version = "0.681.0";
  targets = {
    aarch64-darwin = {
      triple = "aarch64-apple-darwin";
      sha256 = "11e47f15eaf1b4e0c569da61099457bb8e08d06a4cc52a2cf8f0b4381e861946";
    };
    x86_64-darwin = {
      triple = "x86_64-apple-darwin";
      sha256 = "3c7d688cc117798f7435dd4fa3869b3401438ccb87173d880bbf73b97d212d83";
    };
  };
  target = targets.${stdenvNoCC.hostPlatform.system};
in
stdenvNoCC.mkDerivation {
  pname = "qlty";
  inherit version;
  src = fetchurl {
    url = "https://github.com/qltysh/qlty/releases/download/v${version}/qlty-${target.triple}.tar.xz";
    inherit (target) sha256;
  };
  sourceRoot = "qlty-${target.triple}";
  dontConfigure = true;
  dontBuild = true;
  dontStrip = true;
  installPhase = ''
    runHook preInstall
    install -Dm755 qlty $out/libexec/qlty/qlty
    install -Dm644 LICENSE.md $out/share/doc/qlty/LICENSE.md
    runHook postInstall
  '';
  meta = {
    description = "Qlty CLI, used only by code-hygiene for offline structure checks";
    homepage = "https://github.com/qltysh/qlty";
    license = lib.licenses.bsl11;
    platforms = builtins.attrNames targets;
  };
}
