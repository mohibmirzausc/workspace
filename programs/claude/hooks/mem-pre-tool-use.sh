#!/usr/bin/env bash
set -u

jq_bin=/usr/bin/jq
perl_bin=/usr/bin/perl
cat_bin=/bin/cat
mem_deadline=20
probe_pattern='"agent_type"[[:space:]]*:[[:space:]]*"probe-reviewer"'

input=$("$cat_bin")

is_probe=0
is_handback=0
is_bash=0
flags=""
if [ -x "$jq_bin" ]; then
  flags=$(printf '%s' "$input" | "$jq_bin" -s -r '
    if length == 1 and (.[0] | type) == "object" then
      .[0] | [(.agent_type == "probe-reviewer"), (.tool_name == "SubagentHandback"), (.tool_name == "Bash")]
      | map(if . then "1" else "0" end) | join("")
    else error("not exactly one object") end' 2>/dev/null) || flags=""
fi
case "$flags" in
  [01][01][01])
    [ "${flags:0:1}" = 1 ] && is_probe=1
    [ "${flags:1:1}" = 1 ] && is_handback=1
    [ "${flags:2:1}" = 1 ] && is_bash=1
    ;;
  *)
    [[ "$input" =~ $probe_pattern ]] && is_probe=1
    ;;
esac

[ "$is_handback" -eq 1 ] && exit 0

guarded=$is_probe

fail() {
  if [ "$guarded" -eq 1 ]; then
    echo "probe-reviewer: $1, so its tool call is blocked (the sandbox cannot be applied)" >&2
    exit 2
  fi
  [ -n "${2:-}" ] && printf '{"systemMessage":"memory guard: %s"}\n' "$1"
  exit 0
}

mem_bin="/etc/profiles/per-user/${USER:-}/bin/mem"
if [ ! -x "$mem_bin" ]; then
  mem_bin=$(command -v mem || true)
fi
if [ -z "$mem_bin" ]; then
  fail "mem is not on PATH"
fi
if [ ! -x "$perl_bin" ]; then
  fail "$perl_bin is missing" warn
fi

output=$(printf '%s' "$input" | "$perl_bin" -e 'alarm shift; exec @ARGV' "$mem_deadline" "$mem_bin" hook claude pre-tool-use)
status=$?
if [ "$status" -ne 0 ]; then
  if [ "$status" -eq 142 ]; then
    fail "mem hook claude pre-tool-use did not answer within ${mem_deadline}s" warn
  fi
  fail "mem hook claude pre-tool-use failed with exit $status" warn
fi

if [ "$guarded" -eq 0 ]; then
  [ -z "$output" ] && exit 0
  if [ -x "$jq_bin" ] && ! printf '%s' "$output" | "$jq_bin" -s -e 'length == 1 and (.[0] | type) == "object"' >/dev/null 2>&1; then
    fail "mem hook claude pre-tool-use printed output that is not one JSON object, so it was dropped" warn
  fi
  printf '%s\n' "$output"
  exit 0
fi

if [ -z "$output" ]; then
  echo "probe-reviewer: this mem has no probe sandbox; update ~/src/memory" >&2
  exit 2
fi

canonical=""
if [ -x "$jq_bin" ]; then
  canonical=$(printf '%s' "$output" | "$jq_bin" -s -c --argjson bash "$is_bash" '
    if length == 1 and (.[0] | type) == "object" then
      .[0].hookSpecificOutput as $h
      | if ($h | type) == "object" and $h.hookEventName == "PreToolUse" then
          if $h.permissionDecision == "deny" and ($h.permissionDecisionReason | type) == "string" then
            {hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: $h.permissionDecisionReason}}
          elif $bash == 1 and $h.permissionDecision == "allow" and ($h.updatedInput | type) == "object"
               and ($h.updatedInput.command | type) == "string"
               and ($h.updatedInput.command | test("\\A\u0027[^\u0027]*/nono\u0027 run ")) then
            {hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: {command: $h.updatedInput.command}}}
          else empty end
        else empty end
    else empty end' 2>/dev/null) || canonical=""
fi
if [ -n "$canonical" ]; then
  printf '%s\n' "$canonical"
  exit 0
fi
echo "probe-reviewer: mem did not return a deny or a sandboxed Bash rewrite for this call, so it is blocked" >&2
exit 2
