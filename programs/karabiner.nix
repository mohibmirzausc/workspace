{ config, pkgs, lib, ... }:

let
  builtInKeyboardWithoutSwap = productId: {
    identifiers = {
      is_keyboard = true;
      product_id = productId;
      vendor_id = 1452;
    };
    manipulate_caps_lock_led = false;
    simple_modifications = [
      {
        from = { key_code = "left_command"; };
        to = [{ key_code = "left_command"; }];
      }
      {
        from = { key_code = "left_control"; };
        to = [{ key_code = "left_control"; }];
      }
    ];
  };
  capsModifiers = { mandatory = [ "control" "option" "command" ]; optional = [ "shift" "fn" ]; };
  topRowAsMedia = {
    f1 = [ { consumer_key_code = "display_brightness_decrement"; } { apple_vendor_keyboard_key_code = "brightness_down"; } { apple_vendor_top_case_key_code = "brightness_down"; } ];
    f2 = [ { consumer_key_code = "display_brightness_increment"; } { apple_vendor_keyboard_key_code = "brightness_up"; } { apple_vendor_top_case_key_code = "brightness_up"; } ];
    f3 = [ { apple_vendor_keyboard_key_code = "mission_control"; } { apple_vendor_keyboard_key_code = "expose_all"; } ];
    f4 = [ { apple_vendor_keyboard_key_code = "spotlight"; } { apple_vendor_keyboard_key_code = "launchpad"; } ];
    f5 = [ { consumer_key_code = "dictation"; } { apple_vendor_top_case_key_code = "illumination_down"; } ];
  };
  capsTopRowAsF = key: map (media: {
    type = "basic";
    from = media // { modifiers = capsModifiers; };
    to = [{ key_code = key; modifiers = [ "right_control" "right_option" "right_command" "fn" ]; }];
  }) topRowAsMedia.${key};
  capsF5AsMedia = command: mandatory: map (media: {
    type = "basic";
    from = media // { modifiers = { inherit mandatory; optional = [ "fn" ]; }; };
    to = [{ shell_command = command; }];
  }) topRowAsMedia.f5;
in
{
  # Karabiner-Elements configuration
  # Complex modification rules are stored in ~/.config/karabiner/assets/complex_modifications/

  # Swap left Control and Command for external keyboards only
  home.file.".local/share/karabiner/seed.json" = lib.mkIf pkgs.stdenv.isDarwin {
    text = builtins.toJSON {
      profiles = [
        {
          name = "Default profile";
          selected = true;

          # Profile-level: swap left Control and Command (applies to all by default)
          simple_modifications = [
            {
              from = { key_code = "left_control"; };
              to = [{ key_code = "left_command"; }];
            }
            {
              from = { key_code = "left_command"; };
              to = [{ key_code = "left_control"; }];
            }
          ];

          # Complex modifications (enabled rules)
          complex_modifications = {
            rules = [
              {
                description = "Caps Lock → Super (ctrl+opt+cmd, no shift)";
                manipulators = [
                  {
                    type = "basic";
                    from = {
                      key_code = "caps_lock";
                      modifiers = {
                        optional = [ "any" ];
                      };
                    };
                    # ctrl+opt+cmd -- deliberately NOT full hyper. SHIFT IS
                    # EXCLUDED so it stays available as a discriminator:
                    # Caps Lock+N and Caps Lock+Shift+N are then genuinely
                    # different chords (see programs/omniwm/settings.toml, where
                    # they are switch-workspace vs move-window-to-workspace).
                    #
                    # Why this is safe -- the bug #54 fixed was NOT about shift
                    # being present. opt+shift+<letter> is not a plain keystroke
                    # on the US layout: macOS resolves it through the layout into
                    # a special character before any hotkey consumer sees a
                    # letter (opt+shift+g -> "˝", a DEAD KEY that commits no
                    # character, so Raycast recorded a chord it could never
                    # match). The fix was adding CONTROL: ctrl+<letter> yields a
                    # control character and bypasses layout resolution entirely.
                    # Shift was only along for the ride because "hyper"
                    # conventionally means all four modifiers.
                    #
                    # Re-verified with UCKeyTranslate against the live layout --
                    # ctrl+opt+cmd and ctrl+opt+cmd+shift are indistinguishable
                    # in output, and neither produces a dead key:
                    #
                    #   chord          G     J     C     S     digits
                    #   opt+shift      ˝     Ô     Ç     Í     (broken, #54)
                    #   ctrl+opt+cmd   ^G    ^J    ^C    ^S    1 2 3 4
                    #   + shift        ^G    ^J    ^C    ^S    1 2 3 4
                    #
                    # Caps Lock is a pure modifier: no to_if_alone, so a quick
                    # tap emits nothing rather than Escape. Escape stays on its
                    # own key.
                    #
                    # lazy is deliberately NOT set. It existed to stop a fast
                    # Caps Lock+<key> press from resolving Caps Lock as "alone"
                    # and firing Escape while the letter went out bare. With no
                    # alone-branch there is no race to lose, and lazy would only
                    # delay asserting the modifier until another key joins --
                    # which is what drops fast chords.
                    #
                    # right_control carries the chord as the KEY; option and
                    # command ride along as modifiers. (Previously right_shift
                    # was the key -- that is what made "Caps Lock + left shift"
                    # unexpressible, since macOS reports one shift FLAG no
                    # matter how many shift keys are down.)
                    to = [
                      {
                        key_code = "right_control";
                        modifiers = [ "right_option" "right_command" ];
                      }
                    ];
                    # No basic.to_if_alone_timeout_milliseconds either: with no
                    # alone-branch there is no alone-vs-held threshold to pin.
                  }
                ];
              }
              {
                description = "Caps Lock+F1-F4 → real F1-F4 (OmniWM workspaces 6-9)";
                # Without this, Caps Lock+F1 never reaches OmniWM as F1: the top
                # row is in media-key mode (com.apple.keyboard.fnState unset),
                # so Karabiner's fn_function_keys stage turns the physical F1
                # into display_brightness_decrement unless fn is held. Complex
                # modifications run BEFORE fn_function_keys and see the
                # physical key, so this catches F1-F4 while Caps Lock is down
                # and re-emits them with fn attached, which makes the
                # fn_function_keys stage pass them through as real F-keys.
                # OmniWM's hotkey matcher ignores the fn flag, so its
                # "Right Control+Right Option+Right Command+F1" bindings match.
                #
                # The mandatory modifiers are the ones the Caps Lock rule above
                # emits (Karabiner matches modifiers generated by an earlier
                # manipulator). Karabiner strips mandatory modifiers from the
                # output, so they are re-added; shift is optional, so it rides
                # through for the Caps Lock+Shift move-window variants. fn is
                # optional so Caps Lock+fn+F1 keeps working too. Without Caps
                # Lock the top row keeps its media functions.
                manipulators = map (key: {
                  type = "basic";
                  from = {
                    key_code = key;
                    modifiers = {
                      mandatory = [ "control" "option" "command" ];
                      optional = [ "shift" "fn" ];
                    };
                  };
                  to = [{
                    key_code = key;
                    modifiers = [ "right_control" "right_option" "right_command" "fn" ];
                  }];
                }) [ "f1" "f2" "f3" "f4" ]
                ++ lib.concatMap capsTopRowAsF [ "f1" "f2" "f3" "f4" ];
              }
              {
                description = "Caps Lock+6 → OmniWM workspace 11 (+Shift moves the window)";
                # Workspace 11 is the sixth on the external monitor (1-5 are
                # Caps Lock+1-5), so it takes the next digit. Like 10 it has no
                # OmniWM hotkey slot (slots stop at 9, and switchWorkspace.5 is
                # already workspace 6 on Caps Lock+F1), so it goes over IPC the
                # same way as the F5 rule below. Caps Lock+6 is not bound in
                # OmniWM, Hammerspoon or elsewhere in this file; OmniWM's
                # Control+Option+6 (focusColumn.5) is a different chord.
                manipulators = [
                  {
                    type = "basic";
                    from = {
                      key_code = "6";
                      modifiers.mandatory = [ "control" "option" "command" "shift" ];
                    };
                    to = [{ shell_command = "/opt/homebrew/bin/omniwmctl command move-to-workspace 11"; }];
                  }
                  {
                    type = "basic";
                    from = {
                      key_code = "6";
                      modifiers.mandatory = [ "control" "option" "command" ];
                    };
                    to = [{ shell_command = "/opt/homebrew/bin/omniwmctl command switch-workspace 11"; }];
                  }
                ];
              }
              {
                description = "Caps Lock+F5 → OmniWM workspace 10 (+Shift moves the window)";
                # 6-9 are native OmniWM hotkeys (the F1-F4 rule plus
                # programs/omniwm/settings.toml). 10 cannot be: OmniWM builds
                # its switchWorkspace.N / moveToWorkspace.N hotkey slots from
                # the digit keys 1-9 only (ActionCatalog.digitCodes), so an id
                # like switchWorkspace.9 does not exist and would be dropped.
                # Workspace "10" itself is valid, so drive it over IPC.
                #
                # Same modifier matching as the F1-F4 rule. A held modifier that
                # is neither mandatory nor optional blocks a match, so the plain
                # manipulator does not fire when shift is down.
                # Absolute path because shell_command runs with a minimal PATH.
                manipulators = [
                  {
                    type = "basic";
                    from = {
                      key_code = "f5";
                      modifiers = {
                        mandatory = [ "control" "option" "command" "shift" ];
                        optional = [ "fn" ];
                      };
                    };
                    to = [{ shell_command = "/opt/homebrew/bin/omniwmctl command move-to-workspace 10"; }];
                  }
                  {
                    type = "basic";
                    from = {
                      key_code = "f5";
                      modifiers = {
                        mandatory = [ "control" "option" "command" ];
                        optional = [ "fn" ];
                      };
                    };
                    to = [{ shell_command = "/opt/homebrew/bin/omniwmctl command switch-workspace 10"; }];
                  }
                ]
                ++ capsF5AsMedia "/opt/homebrew/bin/omniwmctl command move-to-workspace 10" [ "control" "option" "command" "shift" ]
                ++ capsF5AsMedia "/opt/homebrew/bin/omniwmctl command switch-workspace 10" [ "control" "option" "command" ];
              }
              {
                description = "Caps Lock+U → jump to the Claude session that needs you";
                # Runs programs/cmux/attention.py's `jump`: the newest unread
                # notification of a session waiting for input, else plain
                # `cmux jump-to-unread` (the newest unread of any kind). cmux
                # focuses that window and OmniWM follows focus to its
                # workspace, so this crosses workspaces and monitors.
                #
                # Here rather than in OmniWM because OmniWM hotkeys run only
                # its own actions, not a shell command. Caps+U was free:
                # nothing in omniwm/settings.toml, this file or hammerspoon's
                # init.lua (whose ctrl+alt+cmd binds ARE Caps chords) uses U.
                # An OmniWM binding added for Caps+U later would never fire:
                # this rule consumes the key before OmniWM sees it.
                #
                # Needs cmux's socketControlMode = "automation" (see
                # programs/cmux.nix): Karabiner is not a cmux descendant.
                # Absolute paths because shell_command runs with a minimal PATH.
                manipulators = [
                  {
                    type = "basic";
                    from = {
                      key_code = "u";
                      modifiers.mandatory = [ "control" "option" "command" ];
                    };
                    to = [{ shell_command = "${config.home.profileDirectory}/bin/python3 ${config.home.homeDirectory}/.config/cmux/attention.py jump"; }];
                  }
                ];
              }
              {
                description = "Caps Lock+- = [ ] → OmniWM resize in both niri and dwindle";
                # OmniWM's niri resize (set*Span) and dwindle resize
                # (resizeGrow/Shrink.*) are separate actions, and it refuses to
                # register one chord for two actions: both fail as
                # duplicateBinding. So each key sends two chords -- the niri one
                # it always had, then a Caps Lock+F13-F16 chord (no physical key,
                # so nothing else uses it) bound to the dwindle action in
                # programs/omniwm/settings.toml. OmniWM gates every command on
                # the active workspace's layout (CommandHandler.performCommand ->
                # isLayoutCompatible) and ignores the other one as
                # layout_mismatch, so exactly one resize happens either way.
                #
                # Every workspace is niri now (programs/omniwm.nix), so the
                # dwindle chord is normally a layout_mismatch no-op. It stays
                # because it costs nothing and keeps resize working on a
                # workspace toggled to dwindle live with Opt+Shift+L.
                #
                # Nothing is lost on hold: OmniWM already ignores autorepeat
                # for side-pinned bindings, so these resize once per press
                # before and after this rule.
                manipulators = map (pair: let
                  mods = [ "right_control" "right_option" "right_command" ];
                in {
                  type = "basic";
                  from = {
                    key_code = pair.key;
                    modifiers.mandatory = [ "control" "option" "command" ];
                  };
                  to = [
                    { key_code = pair.key; modifiers = mods; }
                    { key_code = pair.dwindle; modifiers = mods; }
                  ];
                }) [
                  { key = "hyphen"; dwindle = "f13"; }         # shrink horizontally
                  { key = "equal_sign"; dwindle = "f14"; }     # grow horizontally
                  { key = "open_bracket"; dwindle = "f15"; }   # shrink vertically
                  { key = "close_bracket"; dwindle = "f16"; }  # grow vertically
                ];
              }
              {
                description = "Side button → Mission Control";
                manipulators = [
                  {
                    type = "basic";
                    from = {
                      pointing_button = "button4";
                    };
                    # Use the dedicated mission_control key rather than
                    # control+up_arrow: the latter depends on symbolic hotkey 32,
                    # which is absent from com.apple.symbolichotkeys on this
                    # machine (every ID present is enabled=false), so the chord
                    # resolves to nothing. mission_control needs no such binding.
                    to = [
                      {
                        key_code = "mission_control";
                      }
                    ];
                  }
                ];
              }
            ];
          };

          # Device-specific overrides
          devices = [
            # Generic keyboards: cancel the swap with no-op mappings
            {
              identifiers = {
                is_keyboard = true;
              };
              manipulate_caps_lock_led = false;
              simple_modifications = [
                {
                  from = { key_code = "left_command"; };
                  to = [{ key_code = "left_command"; }];
                }
                {
                  from = { key_code = "left_control"; };
                  to = [{ key_code = "left_control"; }];
                }
              ];
            }
            (builtInKeyboardWithoutSwap 641)
            (builtInKeyboardWithoutSwap 834)
            # Mouse device with wheel flip
            {
              identifiers = {
                is_pointing_device = true;
                product_id = 64518; # Tecknet Wireless Rechargeable Mouse Model: TK-MS009 (change if different mouse is used)
                vendor_id = 13652; 
              };
              ignore = false;
              mouse_flip_horizontal_wheel = true;
              mouse_flip_vertical_wheel = true;
            }
            # Logitech MX Anywhere 2S (Bluetooth LE): deliberately NOT grabbed.
            # Its scroll flip, tilt wheel and side button all live in
            # programs/linearmouse.json instead, because the tilt cannot be
            # done here: over BLE it emits horizontal scroll (HID AC Pan), not
            # a button, repeating every ~100ms from the first event -- even a
            # quick tap sends two. Karabiner cannot take a wheel event as a
            # `from`, and a scroll->key mapping would fire a hotkey per event.
            # LinearMouse instead diverts the tilt over HID++ (controls 0x5B /
            # 0x5D), turning it into one press/release (the action fires on
            # release). Side effect: the tilt no longer scrolls horizontally.
            # That needs LinearMouse to reach the physical device and see its
            # raw events; grabbing it here (ignore = false) is untested but
            # likely breaks the mapping, so it is pinned to today's behaviour.
            {
              identifiers = {
                is_keyboard = true;
                is_pointing_device = true;
                product_id = 45082;
                vendor_id = 1133;
              };
              ignore = true;
            }
          ];

          virtual_hid_keyboard = {
            keyboard_type_v2 = "ansi";
          };
        }
      ];
    };
  };

  home.file.".config/karabiner/assets/complex_modifications/mouse_side_button.json" = lib.mkIf pkgs.stdenv.isDarwin {
    text = builtins.toJSON {
      title = "Mouse Side Button Modifications";
      rules = [
        {
          description = "Side button → Mission Control";
          manipulators = [
            {
              type = "basic";
              from = {
                pointing_button = "button4";
              };
              # Keep in sync with the inline rule above.
              to = [
                {
                  key_code = "mission_control";
                }
              ];
            }
          ];
        }
      ];
    };
  };

  home.activation.installKarabinerConfig = lib.mkIf pkgs.stdenv.isDarwin
    (lib.hm.dag.entryAfter [ "linkGeneration" ] ''
      KB_DIR="$HOME/.config/karabiner"
      KB_FILE="$KB_DIR/karabiner.json"
      KB_SEED="${config.home.file.".local/share/karabiner/seed.json".source}"
      KB_STAMP="$KB_DIR/.seed-hash"

      $DRY_RUN_CMD mkdir -p "$KB_DIR"

      if [ -L "$KB_FILE" ]; then
        $DRY_RUN_CMD rm "$KB_FILE"
      fi

      SEED_HASH="$(${pkgs.coreutils}/bin/sha256sum "$KB_SEED" | ${pkgs.coreutils}/bin/cut -d' ' -f1)"
      PREV_HASH=""
      if [ -f "$KB_STAMP" ]; then
        PREV_HASH="$(${pkgs.coreutils}/bin/cat "$KB_STAMP")"
      fi

      if [ ! -f "$KB_FILE" ] || [ "$SEED_HASH" != "$PREV_HASH" ]; then
        if [ -f "$KB_FILE" ]; then
          CUR_HASH="$(${pkgs.coreutils}/bin/sha256sum "$KB_FILE" | ${pkgs.coreutils}/bin/cut -d' ' -f1)"
          if [ "$CUR_HASH" != "$PREV_HASH" ] && [ "$CUR_HASH" != "$SEED_HASH" ]; then
            KB_BACKUP="$KB_FILE.bak-$(${pkgs.coreutils}/bin/date +%Y%m%d-%H%M%S)"
            $DRY_RUN_CMD ${pkgs.coreutils}/bin/cp -p "$KB_FILE" "$KB_BACKUP"
            echo "karabiner: karabiner.json changed since the last install; saved it as $KB_BACKUP before installing the new config" >&2
          fi
        fi
        $DRY_RUN_CMD ${pkgs.coreutils}/bin/install -m 600 "$KB_SEED" "$KB_FILE"
        if [ -z "$DRY_RUN_CMD" ]; then
          printf '%s\n' "$SEED_HASH" > "$KB_STAMP"
        else
          echo "would write $KB_STAMP"
        fi
      fi
    '');

  home.activation.reloadKarabiner = lib.mkIf pkgs.stdenv.isDarwin
    (lib.hm.dag.entryAfter [ "installKarabinerConfig" ] ''
      KB_AGENT="gui/$(id -u)/org.pqrs.service.agent.Karabiner-Console-User-Server"

      # Only if Karabiner is actually installed and the agent is loaded --
      # otherwise this is a no-op (e.g. a fresh machine before the cask lands).
      if /bin/launchctl print "$KB_AGENT" >/dev/null 2>&1; then
        $DRY_RUN_CMD /bin/launchctl kickstart -k "$KB_AGENT" || \
          echo "warning: could not reload Karabiner; its config may be stale until restart"
      fi
    '');
}

