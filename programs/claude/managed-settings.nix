{ lib, replaceVars }:

replaceVars ./managed-settings.json {
  memPreToolUseScript = "${./hooks/mem-pre-tool-use.sh}";
  claudeGuardsStore = "${import ./guards-store.nix { inherit lib; }}";
}
