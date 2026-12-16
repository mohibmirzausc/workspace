{ config, pkgs, lib, ... }:

# Shottr — scrolling/full-page screenshots, OCR, annotations.
#
# This is a nix-darwin module (not home-manager): it touches system.defaults
# and homebrew.casks, which only exist in the darwin module context. Imported
# from darwin.nix.
{
  homebrew.casks = [
    "shottr"  # Scrolling/full-page screenshots, OCR, annotations
  ];

  system.defaults.CustomUserPreferences = {
    # Disable the macOS screenshot shortcuts so Shottr can own ⌘⇧3 / ⌘⇧4.
    # (⌘⇧5 recording toolbar is left enabled; ⌘⇧2 isn't a macOS default.)
    # Merged with the symbolichotkeys disabled in darwin.nix.
    "com.apple.symbolichotkeys" = {
      AppleSymbolicHotKeys = {
        "28" = { enabled = false; };  # Save full screen as file (⌘⇧3)
        "29" = { enabled = false; };  # Copy full screen to clipboard (⌃⌘⇧3)
        "30" = { enabled = false; };  # Save selected area as file (⌘⇧4)
        "31" = { enabled = false; };  # Copy selected area to clipboard (⌃⌘⇧4)
      };
    };
  };
}
