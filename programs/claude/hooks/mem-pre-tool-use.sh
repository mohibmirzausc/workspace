#!/bin/bash
set -u

jq_bin=/usr/bin/jq
perl_bin=/usr/bin/perl
cat_bin=/bin/cat
total_budget=20
cleanup_reserve=3
mem_window=$((total_budget - cleanup_reserve))
output_cap=1048576

reader='
use strict;
use Time::HiRes qw(time);
my $window = shift @ARGV;
my $start = time;
my $end = $start + $window;
my $buffer = "";
my $complete = 0;
while (1) {
  my $left = $end - time;
  last if $left <= 0;
  my $rin = "";
  vec($rin, 0, 1) = 1;
  my $ready = select(my $rout = $rin, undef, undef, $left);
  next if $ready < 0 && $!{EINTR};
  last if $ready < 0;
  next if $ready == 0;
  my $got = sysread(STDIN, my $chunk, 65536);
  if (!defined $got) {
    next if $!{EINTR};
    last;
  }
  if ($got == 0) {
    $complete = 1;
    last;
  }
  $buffer .= $chunk;
}
printf "%s %.6f\n", $complete ? "complete" : "incomplete", $start;
print $buffer;
'

json_check='
use strict;
use warnings;
use JSON::PP;
use B;
my ($mode, $rewrite) = @ARGV;
my $text = do { local $/; binmode STDIN; <STDIN> };
exit 1 unless defined $text;
my $codec = JSON::PP->new->utf8->canonical;
my $value = eval { $codec->decode($text) };
exit 1 unless ref $value eq "HASH";
sub is_string {
  my $candidate = shift;
  return 0 if !defined $candidate || ref $candidate;
  my $flags = B::svref_2object(\$candidate)->FLAGS;
  return (($flags & B::SVf_POK) && !($flags & (B::SVf_IOK | B::SVf_NOK))) ? 1 : 0;
}
sub is_exactly {
  my ($candidate, $expected) = @_;
  return is_string($candidate) && $candidate eq $expected;
}
if ($mode eq "classify") {
  print join("", map { $_ ? "1" : "0" } (
    is_exactly($value->{agent_type}, "probe-reviewer"),
    is_exactly($value->{tool_name}, "SubagentHandback"),
    is_exactly($value->{tool_name}, "Bash"),
  ));
  exit 0;
}
my $hook = $value->{hookSpecificOutput};
exit 1 unless ref $hook eq "HASH" && is_exactly($hook->{hookEventName}, "PreToolUse");
if (is_exactly($hook->{permissionDecision}, "deny") && is_string($hook->{permissionDecisionReason})) {
  print $codec->encode({hookSpecificOutput => {hookEventName => "PreToolUse", permissionDecision => "deny", permissionDecisionReason => $hook->{permissionDecisionReason}}});
  exit 0;
}
if ($rewrite eq "1" && is_exactly($hook->{permissionDecision}, "allow") && ref $hook->{updatedInput} eq "HASH") {
  my $command = $hook->{updatedInput}{command};
  if (is_string($command) && $command =~ m{\A\x27[^\x27]*/nono\x27 run }) {
    print $codec->encode({hookSpecificOutput => {hookEventName => "PreToolUse", permissionDecision => "allow", updatedInput => {command => $command}}});
    exit 0;
  }
}
exit 1;
'

supervisor='
use strict;
use POSIX ":sys_wait_h";
use Time::HiRes qw(time sleep);
my ($start, $window, $cap, @cmd) = @ARGV;
pipe(my $reader, my $writer) or exit 126;
my $pid = fork();
exit 126 unless defined $pid;
if ($pid == 0) {
  setpgrp(0, 0);
  close $reader;
  open(STDOUT, ">&", $writer) or exit 126;
  open(STDERR, ">", "/dev/null") or exit 126;
  close $writer;
  exec { $cmd[0] } @cmd;
  exit 127;
}
setpgrp($pid, $pid);
close $writer;
my $end = $start + $window;
my ($buffer, $eof, $status, $reaped) = ("", 0, 0, 0);
my $stop = sub {
  my $outcome = shift;
  kill "TERM", -$pid;
  sleep 1;
  kill "KILL", -$pid;
  waitpid($pid, 0) unless $reaped;
  print "$outcome\n";
  exit 0;
};
while (1) {
  my $left = $end - time;
  $stop->("timeout") if $left <= 0;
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
        $stop->("overflow") if length($buffer) > $cap;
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
print(($status & 127) ? "signal " . ($status & 127) : "exit " . ($status >> 8));
print "\n$buffer";
exit 0;
'

is_probe=0
is_handback=0
is_bash=0
guarded=0

fail() {
  if [ "$guarded" -eq 1 ]; then
    echo "probe-reviewer: $1, so its tool call is blocked (the sandbox cannot be applied)" >&2
    exit 2
  fi
  [ -n "${2:-}" ] && printf '{"systemMessage":"memory guard: %s"}\n' "$1"
  exit 0
}

mentions_probe() {
  case "$1" in
    *probe-reviewer*) guarded=1 ;;
  esac
}

read_state=complete
start_time=""
if [ -x "$perl_bin" ]; then
  raw=$("$perl_bin" -e "$reader" "$mem_window" 2>/dev/null) || raw=""
  lead=${raw:0:64}
  header=${lead%%$'\n'*}
  input=${raw:$((${#header} + 1))}
  read_state=${header%% *}
  start_time=${header#* }
else
  input=$("$cat_bin")
fi

if [ "$read_state" != complete ]; then
  mentions_probe "$input"
  fail "the hook input was not complete within the ${total_budget}s hook budget" warn
fi

flags=""
if [ -x "$jq_bin" ]; then
  flags=$(printf '%s' "$input" | "$jq_bin" -s -r '
    if length == 1 and (.[0] | type) == "object" then
      .[0] | [(.agent_type == "probe-reviewer"), (.tool_name == "SubagentHandback"), (.tool_name == "Bash")]
      | map(if . then "1" else "0" end) | join("")
    else error("not exactly one object") end' 2>/dev/null) || flags=""
fi
case "$flags" in
  [01][01][01]) ;;
  *)
    flags=""
    if [ -x "$perl_bin" ]; then
      flags=$(printf '%s' "$input" | "$perl_bin" -e "$json_check" classify 2>/dev/null) || flags=""
    fi
    ;;
esac
case "$flags" in
  [01][01][01])
    [ "${flags:0:1}" = 1 ] && is_probe=1
    [ "${flags:1:1}" = 1 ] && is_handback=1
    [ "${flags:2:1}" = 1 ] && is_bash=1
    ;;
  *)
    mentions_probe "$input"
    fail "the hook input is not exactly one JSON object and could not be checked" warn
    ;;
esac

[ "$is_handback" -eq 1 ] && exit 0

guarded=$is_probe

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

if supervised=$(printf '%s' "$input" | "$perl_bin" -e "$supervisor" "$start_time" "$mem_window" "$output_cap" "$mem_bin" hook claude pre-tool-use 2>/dev/null); then
  :
else
  fail "the mem supervisor could not run" warn
fi
lead=${supervised:0:64}
outcome=${lead%%$'\n'*}
output=${supervised:$((${#outcome} + 1))}

case "$outcome" in
  "exit 0") ;;
  timeout)
    fail "mem hook claude pre-tool-use did not answer within the ${total_budget}s hook budget" warn
    ;;
  overflow)
    fail "mem hook claude pre-tool-use printed more than $output_cap bytes" warn
    ;;
  "signal "*)
    fail "mem hook claude pre-tool-use was terminated by ${outcome#signal }" warn
    ;;
  "exit "*)
    fail "mem hook claude pre-tool-use failed with exit ${outcome#exit }" warn
    ;;
  *)
    fail "the mem supervisor returned no outcome" warn
    ;;
esac

if [ -z "$output" ]; then
  [ "$guarded" -eq 0 ] && exit 0
  echo "probe-reviewer: this mem has no probe sandbox; update ~/src/memory" >&2
  exit 2
fi

allow_rewrite=0
[ "$guarded" -eq 1 ] && [ "$is_bash" -eq 1 ] && allow_rewrite=1
canonical=""
canonical_parsed=0
if [ -x "$jq_bin" ]; then
  if canonical=$(printf '%s' "$output" | "$jq_bin" -s -c --argjson rewrite "$allow_rewrite" '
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
    else empty end' 2>/dev/null); then
    canonical_parsed=1
  else
    canonical=""
  fi
fi
if [ "$canonical_parsed" -eq 0 ]; then
  canonical=$(printf '%s' "$output" | "$perl_bin" -e "$json_check" canonical "$allow_rewrite" 2>/dev/null) || canonical=""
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
