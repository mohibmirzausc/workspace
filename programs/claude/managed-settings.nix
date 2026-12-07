{ replaceVars }:

replaceVars ./managed-settings.json {
  memPreToolUseScript = "${./hooks/mem-pre-tool-use.sh}";
}
