{ config, pkgs, lib, ... }:

# OmniWM -- scrollable-tiling window manager for macOS 26+ (https://omniwm.app/).
# Installed as a Homebrew cask in darwin.nix.
#
# Layout model is "niri" (see general.defaultLayoutType): windows live in
# COLUMNS on an infinite horizontal strip and you scroll through them, rather
# than a binary-split tree like yabai/Amethyst. niri.visibleContainerCount
# controls how many columns are on screen at once. Every workspace is niri
# (per-workspace layoutType in the seed). A traditional split layout
# ("dwindle") is still configured and reachable at runtime via Opt+Shift+L,
# but no workspace uses it: its tiles cannot be resized the way niri columns
# can, and a live toggle is reset to niri by the next seed change.
#
# Workspaces are split by monitor, and by the key that reaches them:
# Caps Lock+1-6 -> workspaces 1-5 and 11 on the external monitor, Caps
# Lock+F1-F5 -> 6-10 on the laptop screen. Caps Lock+1-5 and F1-F4 reach 1-9
# through OmniWM's own hotkeys (for F1-F4, Karabiner un-media-keys the top row
# while Caps Lock is held), and F5 -> 10 and 6 -> 11 go through Karabiner +
# omniwmctl because OmniWM has no hotkey slot past 9 (see the rules in
# programs/karabiner.nix). 11 is numbered past 10 rather than renumbering
# 6-10, so existing windows, labels and keys stay put.
# The displayNames of 6-11 default to their key ("F1"-"F5", and "6" for 11)
# because OmniWM's workspace bar shows the label INSTEAD of the number, so the
# bar names the key to press. The triage skill keeps that prefix when it
# labels a workspace ("F1 dotfiles", "6 alloc"). 11's label "6" is only a
# label: commands given a number (switch-workspace 6) always mean the workspace
# NUMBER, but `omniwmctl query ... --workspace 6` matches display names too, so
# it would return both 6 and 11.
#
# The split uses OmniWM's monitor ROLES, not display ids: 1-5 and 11 are
# monitorAssignment "secondary", 6-10 "main", and [[monitors.ranking]] pins
# the built-in display as Main. The row matches by name (no displayUUID), so
# it is not tied to this one machine; a Mac whose built-in screen reports a
# different name just skips it and falls back to macOS's main display. So a
# single external monitor is Secondary, whichever display macOS calls main
# (a second external would be Tertiary, which no workspace uses). With no
# external attached Secondary resolves to nothing, and OmniWM falls back to the
# nearest connected display (WorkspaceManager.effectiveMonitor), so 1-5 and 11
# join 6-10 on the laptop rather than vanishing. In clamshell mode the ranking
# row is skipped and all eleven land on the external.
#
# The settings live in ./omniwm/settings.toml rather than as a Nix attrset
# because OmniWM owns this file's schema (schemaVersion = 4) and writes ~1000
# lines of it, including one [[hotkeys]] block per bindable command (188 of
# them, 67 bound). Round-tripping that through Nix buys nothing and would drift
# from upstream's key ids on every release, so the TOML is tracked verbatim.
#
# INSTALLED AS A MUTABLE COPY, NOT A SYMLINK -- this matters.
#
# OmniWM rewrites this file whenever you change anything in its Settings UI.
# Managing it via home.file makes ~/.config/omniwm/settings.toml a read-only
# symlink into the nix store, which the app cannot write to -- and OmniWM does
# not warn or error when the save fails. It keeps the new values in memory and
# they look applied until the process exits, at which point they are gone. That
# silently destroyed a batch of real settings changes once already.
#
# So this follows the same activation-script pattern as the LinearMouse config
# in home.nix (home.activation.installLinearMouseConfig): the seed is copied in
# as a writable file, re-copied only when the tracked seed's hash changes, and
# a legacy symlink at that path is replaced. GUI changes therefore persist, and
# the repo still reproduces a known-good baseline on a fresh machine.
#
# Workflow for changing settings: tune in the GUI, then copy the result back
#
#     cp ~/.config/omniwm/settings.toml programs/omniwm/settings.toml
#
# and commit. Editing the tracked seed directly also works -- the hash change
# is what triggers the re-copy on the next rebuild -- EXCEPT for the
# displayName of workspaces 2-11 (carve-out below). When copying the live file
# back, drop the changes to that key first: they are triage's runtime labels
# ("F1 dotfiles"), not config. Also drop every [[routing.arrangements]] block:
# they hold this machine's monitor display UUIDs.
#
# The file is tracked in full, except [[routing.arrangements]], including the
# sections that look machine-written.
# Do not be tempted to "clean up" the array-of-table sections:
#
#   [[workspaces]]  Looks like runtime state (UUID `id` per entry) but carries
#                   real configuration: the custom workspace displayNames and,
#                   more importantly, each workspace's monitorAssignment ("main"
#                   vs "secondary"). Stripping this silently loses the emoji
#                   names and un-pins the multi-monitor layout.
#   [[appRules]]    Per-app minimum window sizes. These do appear to be probed
#                   by the app rather than hand-set, but they are kept anyway:
#                   they are harmless, and the cost of guessing wrong here is
#                   losing settings. Intentional rules (float/tile/
#                   assign-to-workspace) can be added alongside them -- see
#                   `omniwmctl rule add`.
#   [[monitors.ranking]]  Hand-written, not machine state: pins the built-in
#                   display as Main, which the monitor split above depends on.
#                   Reordering monitors in OmniWM's Settings rewrites it with
#                   this machine's displayUUID; drop that before copying back.
#
# In short: OmniWM mixes config and derived state in one file with no marker
# distinguishing them, so the safe default is to track everything verbatim.
#
# Besides [[routing.arrangements]], carried over the same way, the displayName
# of workspaces 2-11 is runtime state owned by
# the triage skill (project labels like "F1 dotfiles"). When the seed is
# re-installed, it is carried over from the live file instead of reset, so a
# rebuild never undoes a triage run. To change it, edit the live file or re-run
# triage, not the seed. layoutType is NOT carried over (it was while triage
# picked dwindle for small projects): layouts come from the seed.

let
  # Carries the pool workspaces' runtime labels (set by the triage skill) into
  # a re-installed seed. See programs/omniwm/keep-workspace-state.py.
  keepWorkspaceState = pkgs.writeShellScript "omniwm-keep-workspace-state" ''
    exec ${pkgs.python3.withPackages (ps: [ ps.tomlkit ])}/bin/python3 \
      ${./omniwm/keep-workspace-state.py} "$@"
  '';

  keepLuauRouting = pkgs.writeShellScript "omniwm-keep-luau-routing" ''
    exec ${pkgs.python3}/bin/python3 ${./omniwm/keep-luau-routing.py} "$@"
  '';
in
{
  home.activation.installOmniwmConfig = lib.mkIf pkgs.stdenv.isDarwin
    (lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      OW_DIR="$HOME/.config/omniwm"
      OW_FILE="$OW_DIR/settings.toml"
      OW_SEED="${./omniwm/settings.toml}"
      OW_STAMP="$OW_DIR/.seed-hash"

      $DRY_RUN_CMD mkdir -p "$OW_DIR"

      # Replace a legacy read-only symlink (from when this was managed via
      # home.file) with a writable copy of the seed.
      if [ -L "$OW_FILE" ]; then
        $DRY_RUN_CMD rm "$OW_FILE"
      fi

      SEED_HASH="$(${pkgs.coreutils}/bin/sha256sum "$OW_SEED" | ${pkgs.coreutils}/bin/cut -d' ' -f1)"
      PREV_HASH=""
      if [ -f "$OW_STAMP" ]; then
        PREV_HASH="$(${pkgs.coreutils}/bin/cat "$OW_STAMP")"
      fi

      # Only overwrite when the tracked seed itself changed, so settings saved
      # from OmniWM's UI survive unrelated rebuilds.
      #
      # Even then, the pool workspaces (2-11) keep their live displayName:
      # those are the triage skill's runtime project labels, and a seed change
      # elsewhere must not reset them. If the merge
      # fails for any reason, fall back to the plain seed. Losing labels is
      # recoverable (re-run triage); a broken settings file is not.
      if [ ! -f "$OW_FILE" ] || [ "$SEED_HASH" != "$PREV_HASH" ]; then
        OW_NEW="$OW_SEED"
        OW_MERGED=""
        if [ -n "$DRY_RUN_CMD" ]; then
          echo "would install $OW_SEED to $OW_FILE, keeping workspace 2-11 labels"
        else
          if [ -f "$OW_FILE" ]; then
            OW_MERGED="$(${pkgs.coreutils}/bin/mktemp)"
            # stderr only, so a failure is one warning line, not a traceback.
            if OW_ERR="$(${keepWorkspaceState} "$OW_SEED" "$OW_FILE" 2>&1 >"$OW_MERGED")"; then
              OW_NEW="$OW_MERGED"
            else
              echo "warning: could not keep OmniWM workspace labels ($(printf '%s\n' "$OW_ERR" | ${pkgs.coreutils}/bin/tail -n 1)); installing the plain seed"
            fi
          fi
          # Remove the temp file even if install fails (set -e would skip it).
          ${pkgs.coreutils}/bin/install -m 644 "$OW_NEW" "$OW_FILE" \
            || { ${pkgs.coreutils}/bin/rm -f "$OW_MERGED"; false; }
          ${pkgs.coreutils}/bin/rm -f "$OW_MERGED"
        fi
        if [ -z "$DRY_RUN_CMD" ]; then
          printf '%s\n' "$SEED_HASH" > "$OW_STAMP"
        else
          echo "would write $OW_STAMP"
        fi
      fi
    '');
  home.activation.installOmniwmLuau = lib.mkIf pkgs.stdenv.isDarwin
    (lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      OL_DIR="$HOME/.config/omniwm"
      OL_FILE="$OL_DIR/settings.luau"
      OL_SEED="${./omniwm/settings.luau}"
      OL_STAMP="$OL_DIR/.seed-hash-luau"

      $DRY_RUN_CMD mkdir -p "$OL_DIR"

      if [ -L "$OL_FILE" ]; then
        if [ -n "$DRY_RUN_CMD" ]; then
          echo "would replace the symlink $OL_FILE with a copy of its target"
        elif [ -f "$OL_FILE" ]; then
          OL_REAL="$(${pkgs.coreutils}/bin/mktemp "$OL_DIR/.settings.luau.XXXXXX")"
          ${pkgs.coreutils}/bin/cp -L "$OL_FILE" "$OL_REAL"
          ${pkgs.coreutils}/bin/mv -f "$OL_REAL" "$OL_FILE"
        else
          ${pkgs.coreutils}/bin/rm "$OL_FILE"
        fi
      fi

      OL_SEED_HASH="$(${pkgs.coreutils}/bin/sha256sum "$OL_SEED" | ${pkgs.coreutils}/bin/cut -d' ' -f1)"
      OL_PREV_HASH=""
      if [ -f "$OL_STAMP" ]; then
        OL_PREV_HASH="$(${pkgs.coreutils}/bin/cat "$OL_STAMP")"
      fi

      OL_TOML="$OL_DIR/settings.toml"
      if [ ! -f "$OL_FILE" ] && [ -f "$OL_TOML" ] && ${pkgs.gnugrep}/bin/grep -q '^\[\[routing\.arrangements\]\]' "$OL_TOML"; then
        echo "omniwm: no settings.luau yet, and settings.toml has this machine's monitor arrangements: leaving the conversion to OmniWM 0.9's first launch; the seed is installed at the next rebuild, keeping them"
      elif [ ! -f "$OL_FILE" ] || [ "$OL_SEED_HASH" != "$OL_PREV_HASH" ]; then
        if [ -n "$DRY_RUN_CMD" ]; then
          echo "would install $OL_SEED to $OL_FILE, keeping this machine's monitor arrangements"
          echo "would write $OL_STAMP"
        else
          OL_NEW="$OL_SEED"
          OL_MERGED=""
          if [ -f "$OL_FILE" ]; then
            OL_MERGED="$(${pkgs.coreutils}/bin/mktemp)"
            if OL_ERR="$(${keepLuauRouting} "$OL_SEED" "$OL_FILE" 2>&1 >"$OL_MERGED")"; then
              OL_NEW="$OL_MERGED"
            else
              echo "warning: could not keep OmniWM monitor arrangements ($(printf '%s\n' "$OL_ERR" | ${pkgs.coreutils}/bin/tail -n 1)); installing the plain seed"
            fi
            if ! ${pkgs.diffutils}/bin/cmp -s "$OL_FILE" "$OL_NEW"; then
              OL_BACKUP="$OL_FILE.bak-$(${pkgs.coreutils}/bin/date +%Y%m%d-%H%M%S)"
              ${pkgs.coreutils}/bin/cp -p "$OL_FILE" "$OL_BACKUP"
              echo "omniwm: saved the current settings.luau as $OL_BACKUP before installing the new seed"
            fi
          fi
          ${pkgs.coreutils}/bin/install -m 600 "$OL_NEW" "$OL_FILE" \
            || { ${pkgs.coreutils}/bin/rm -f "$OL_MERGED"; false; }
          ${pkgs.coreutils}/bin/rm -f "$OL_MERGED"
          printf '%s\n' "$OL_SEED_HASH" > "$OL_STAMP"
        fi
      fi
    '');

  home.activation.installOmniwmShell = lib.mkIf pkgs.stdenv.isDarwin
    (lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      OS_DIR="$HOME/.config/omniwm/shell"
      OS_FILE="$OS_DIR/shell.luau"
      OS_SEED="${./omniwm/shell.luau}"
      OS_STAMP="$OS_DIR/.seed-hash-shell"
      OS_PROFILE_DIR="$OS_DIR/graphite"
      OS_PROFILE_SEED="${./omniwm/shell-graphite}"

      OS_ROOT_HASH="$(${pkgs.coreutils}/bin/sha256sum "$OS_SEED" | ${pkgs.coreutils}/bin/cut -d' ' -f1)"
      OS_PROFILE_HASH="$(cd "$OS_PROFILE_SEED" && ${pkgs.findutils}/bin/find . -type f | LC_ALL=C ${pkgs.coreutils}/bin/sort | ${pkgs.findutils}/bin/xargs ${pkgs.coreutils}/bin/sha256sum | ${pkgs.coreutils}/bin/sha256sum | ${pkgs.coreutils}/bin/cut -d' ' -f1)"
      OS_SEED_HASH="$OS_ROOT_HASH-$OS_PROFILE_HASH"
      OS_PREV_HASH=""
      if [ -f "$OS_STAMP" ]; then
        OS_PREV_HASH="$(${pkgs.coreutils}/bin/cat "$OS_STAMP")"
      fi

      if [ ! -f "$OS_FILE" ] || [ "$OS_SEED_HASH" != "$OS_PREV_HASH" ]; then
        if [ -n "$DRY_RUN_CMD" ]; then
          echo "would install $OS_SEED to $OS_FILE and $OS_PROFILE_SEED to $OS_PROFILE_DIR"
        else
          ${pkgs.coreutils}/bin/mkdir -p "$OS_DIR"
          if [ -L "$OS_FILE" ]; then
            if [ -f "$OS_FILE" ]; then
              OS_REAL="$(${pkgs.coreutils}/bin/mktemp "$OS_DIR/.shell.luau.XXXXXX")"
              ${pkgs.coreutils}/bin/cp -L "$OS_FILE" "$OS_REAL"
              ${pkgs.coreutils}/bin/mv -f "$OS_REAL" "$OS_FILE"
            else
              ${pkgs.coreutils}/bin/rm "$OS_FILE"
            fi
          fi
          if [ -f "$OS_FILE" ] && ! ${pkgs.diffutils}/bin/cmp -s "$OS_FILE" "$OS_SEED"; then
            OS_BACKUP="$OS_FILE.bak-$(${pkgs.coreutils}/bin/date +%Y%m%d-%H%M%S)"
            ${pkgs.coreutils}/bin/cp -p "$OS_FILE" "$OS_BACKUP"
            echo "omniwm: saved the current shell.luau as $OS_BACKUP before installing the new seed"
          fi
          ${pkgs.coreutils}/bin/install -m 644 "$OS_SEED" "$OS_FILE"
          if [ -L "$OS_PROFILE_DIR" ] || ! [ -d "$OS_PROFILE_DIR" ] || ! ${pkgs.diffutils}/bin/diff -r -q "$OS_PROFILE_DIR" "$OS_PROFILE_SEED" >/dev/null 2>&1; then
            OS_PROFILE_NEW="$(${pkgs.coreutils}/bin/mktemp -d "$OS_DIR/.graphite.XXXXXX")"
            ${pkgs.coreutils}/bin/cp -R --no-preserve=mode "$OS_PROFILE_SEED"/. "$OS_PROFILE_NEW"/
            ${pkgs.coreutils}/bin/chmod 755 "$OS_PROFILE_NEW"
            if [ -e "$OS_PROFILE_DIR" ] || [ -L "$OS_PROFILE_DIR" ]; then
              OS_PROFILE_BACKUP="$OS_PROFILE_DIR.bak-$(${pkgs.coreutils}/bin/date +%Y%m%d-%H%M%S)"
              ${pkgs.coreutils}/bin/mv "$OS_PROFILE_DIR" "$OS_PROFILE_BACKUP"
              echo "omniwm: moved the current graphite shell profile to $OS_PROFILE_BACKUP before installing the new seed"
            fi
            ${pkgs.coreutils}/bin/mv "$OS_PROFILE_NEW" "$OS_PROFILE_DIR"
          fi
          printf '%s\n' "$OS_SEED_HASH" > "$OS_STAMP"
        fi
      fi
    '');
}
