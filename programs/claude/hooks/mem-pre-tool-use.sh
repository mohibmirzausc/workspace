#!/bin/bash
set -u

jq_bin=/usr/bin/jq
perl_bin=/usr/bin/perl
head_bin=/usr/bin/head
mem_deadline=20
io_cap=1048576

supervisor='
use strict;
use POSIX ":sys_wait_h";
use Time::HiRes qw(time sleep);
my ($deadline, $cap, @cmd) = @ARGV;
pipe(my $reader, my $writer) or exit 126;
my $pid = fork();
exit 126 unless defined $pid;
if ($pid == 0) {
  setpgrp(0, 0);
  close $reader;
  open(STDOUT, ">&", $writer) or exit 126;
  close $writer;
  exec { $cmd[0] } @cmd;
  exit 127;
}
setpgrp($pid, $pid);
close $writer;
my $end = time + $deadline;
my ($buffer, $eof, $status, $reaped) = ("", 0, 0, 0);
my $stop = sub {
  my $code = shift;
  kill "TERM", -$pid;
  sleep 1;
  kill "KILL", -$pid;
  waitpid($pid, 0) unless $reaped;
  exit $code;
};
while (1) {
  my $left = $end - time;
  $stop->(142) if $left <= 0;
  if (!$eof) {
    my $rin = "";
    vec($rin, fileno($reader), 1) = 1;
    my $ready = select(my $rout = $rin, undef, undef, $left < 0.1 ? $left : 0.1);
    if ($ready > 0) {
      my $got = sysread($reader, my $chunk, 65536);
      if (!defined $got) {
        $eof = 1 unless $!{EINTR};
      } elsif ($got == 0) {
        $eof = 1;
      } else {
        $buffer .= $chunk;
        $stop->(143) if length($buffer) > $cap;
      }
    }
  } else {
    sleep 0.05;
  }
  if (!$reaped && waitpid($pid, WNOHANG) == $pid) {
    $reaped = 1;
    $status = $?;
    kill "KILL", -$pid;
  }
  last if $reaped && $eof;
}
print $buffer;
exit(($status & 127) ? 128 + ($status & 127) : $status >> 8);
'

input=$("$head_bin" -c "$io_cap")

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
    case "$input" in
      *probe-reviewer*) is_probe=1 ;;
    esac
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

if output=$(printf '%s' "$input" | "$perl_bin" -e "$supervisor" "$mem_deadline" "$io_cap" "$mem_bin" hook claude pre-tool-use); then
  :
else
  status=$?
  if [ "$status" -eq 142 ]; then
    fail "mem hook claude pre-tool-use did not answer within ${mem_deadline}s" warn
  fi
  if [ "$status" -eq 143 ]; then
    fail "mem hook claude pre-tool-use printed more than $io_cap bytes" warn
  fi
  fail "mem hook claude pre-tool-use failed with exit $status" warn
fi

if [ -z "$output" ]; then
  [ "$guarded" -eq 0 ] && exit 0
  echo "probe-reviewer: this mem has no probe sandbox; update ~/src/memory" >&2
  exit 2
fi

canonical=""
if [ -x "$jq_bin" ]; then
  allow_rewrite=0
  [ "$guarded" -eq 1 ] && [ "$is_bash" -eq 1 ] && allow_rewrite=1
  canonical=$(printf '%s' "$output" | "$jq_bin" -s -c --argjson rewrite "$allow_rewrite" '
    if length == 1 and (.[0] | type) == "object" then
      .[0].hookSpecificOutput as $h
      | if ($h | type) == "object" and $h.hookEventName == "PreToolUse" then
          if $h.permissionDecision == "deny" and ($h.permissionDecisionReason | type) == "string" then
            {hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: $h.permissionDecisionReason}}
          elif $rewrite == 1 and $h.permissionDecision == "allow" and ($h.updatedInput | type) == "object"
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
if [ "$guarded" -eq 1 ]; then
  echo "probe-reviewer: mem did not return a deny or a sandboxed Bash rewrite for this call, so it is blocked" >&2
  exit 2
fi
fail "mem hook claude pre-tool-use printed output that is not a PreToolUse deny, so it was dropped" warn
