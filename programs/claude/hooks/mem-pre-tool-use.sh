#!/bin/bash
set -u

jq_bin=/usr/bin/jq
perl_bin=/usr/bin/perl
total_budget=20
cleanup_reserve=3
mem_window=$((total_budget - cleanup_reserve))
parse_window=$((total_budget - 2))
parser_fallback_slice=3
input_jq_window=$((parse_window - parser_fallback_slice))
output_cap=1048576
perl_cmd=(/usr/bin/env -u PERL_UNICODE -u PERL5OPT -u PERL5LIB -u PERLLIB -u PERL5DB -u PERLIO "$perl_bin" -C0)

reader='
use strict;
use Time::HiRes qw(time);
my $window = shift @ARGV;
my $start = time;
my $end = $start + $window;
binmode STDIN;
binmode STDOUT;
$| = 1;
printf "%.6f\n", $start;
while (1) {
  my $left = $end - time;
  exit 3 if $left <= 0;
  my $rin = "";
  vec($rin, 0, 1) = 1;
  my $ready = select(my $rout = $rin, undef, undef, $left);
  next if $ready < 0 && $!{EINTR};
  exit 4 if $ready < 0;
  next if $ready == 0;
  my $got = sysread(STDIN, my $chunk, 65536);
  if (!defined $got) {
    next if $!{EINTR};
    exit 4;
  }
  exit 0 if $got == 0;
  print $chunk;
}
'

json_check='
use strict;
use warnings;
use JSON::PP;
use B;
my ($mode, $rewrite) = @ARGV;
binmode STDIN;
binmode STDOUT;
my $text = do { local $/; <STDIN> };
exit 1 unless defined $text;
my $codec = JSON::PP->new->utf8->canonical->allow_bignum;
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
    is_string($value->{agent_type}) && index($value->{agent_type}, "probe-reviewer") == 0,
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
binmode STDOUT;
my $end = $start + $window;
if ($end - time <= 0) {
  print "timeout\n";
  exit 0;
}
pipe(my $reader, my $writer) or exit 126;
binmode $reader;
binmode $writer;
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

supervise() {
  local data=$1 window=$2 result lead
  shift 2
  sup_outcome=""
  sup_output=""
  if [ ! -x "$perl_bin" ]; then
    sup_output=$(printf '%s' "$data" | "$@" 2>/dev/null)
    sup_outcome="exit $?"
    return 0
  fi
  result=$(printf '%s' "$data" | "${perl_cmd[@]}" -e "$supervisor" "$start_time" "$window" "$output_cap" "$@" 2>/dev/null) || return 1
  lead=${result:0:64}
  sup_outcome=${lead%%$'\n'*}
  sup_output=${result:$((${#sup_outcome} + 1))}
  return 0
}

read_without_perl() {
  local end=$((SECONDS + mem_window)) byte status
  input=""
  while :; do
    byte=""
    IFS= read -r -d '' -t $((end - SECONDS)) -n 1 byte
    status=$?
    input+=$byte
    if [ "$SECONDS" -ge "$end" ]; then
      read_state=deadline
      return 0
    fi
    [ "$status" -ne 0 ] && return 0
  done
}

classify_input() {
  flags=""
  classify_unknown=1
  if [ -x "$jq_bin" ]; then
    if supervise "$input" "$input_jq_window" "$jq_bin" -s -r '
      if length == 1 and (.[0] | type) == "object" then
        .[0] | [((.agent_type | type) == "string" and (.agent_type | startswith("probe-reviewer"))), (.tool_name == "SubagentHandback"), (.tool_name == "Bash")]
        | map(if . then "1" else "0" end) | join("")
      else error("not exactly one object") end' && [ "$sup_outcome" = "exit 0" ]; then
      flags=$sup_output
    fi
  fi
  case "$flags" in
    [01][01][01]) ;;
    *)
      flags=""
      if [ -x "$perl_bin" ] && supervise "$input" "$parse_window" "${perl_cmd[@]}" -e "$json_check" classify; then
        case "$sup_outcome" in
          "exit 0") flags=$sup_output ;;
          "exit 1") classify_unknown=0 ;;
        esac
      fi
      ;;
  esac
}

read_state=complete
start_time=""
input=""
if [ -x "$perl_bin" ]; then
  raw=$("${perl_cmd[@]}" -e "$reader" "$mem_window" 2>/dev/null)
  reader_status=$?
  lead=${raw:0:64}
  header=${lead%%$'\n'*}
  case "$header" in
    *[!0-9.]*|"") input=$raw ;;
    *)
      start_time=$header
      input=${raw:$((${#header} + 1))}
      ;;
  esac
  case "$reader_status" in
    0) ;;
    3) read_state=deadline ;;
    *) read_state=failed ;;
  esac
  [ -z "$start_time" ] && read_state=failed
else
  read_without_perl
fi

if [ "$read_state" = failed ]; then
  mentions_probe "$input"
  fail "the hook input could not be read completely" warn
fi

classify_input
case "$flags" in
  [01][01][01])
    [ "${flags:0:1}" = 1 ] && is_probe=1
    [ "${flags:1:1}" = 1 ] && is_handback=1
    [ "${flags:2:1}" = 1 ] && is_bash=1
    ;;
  *)
    mentions_probe "$input"
    [ "$read_state" = deadline ] && fail "the hook input was not complete within the ${total_budget}s hook budget" warn
    [ "$classify_unknown" -eq 1 ] && fail "the hook input could not be classified and could not be checked" warn
    fail "the hook input is not exactly one JSON object and could not be checked" warn
    ;;
esac

[ "$is_handback" -eq 1 ] && exit 0

guarded=$is_probe

if [ "$read_state" = deadline ]; then
  fail "the hook input was not complete within the ${total_budget}s hook budget" warn
fi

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

if ! supervise "$input" "$mem_window" "$mem_bin" hook claude pre-tool-use; then
  fail "the mem supervisor could not run" warn
fi
outcome=$sup_outcome
output=$sup_output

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
  if supervise "$output" "$parse_window" "$jq_bin" -s -c --argjson rewrite "$allow_rewrite" '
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
    else empty end' && [ "$sup_outcome" = "exit 0" ]; then
    canonical=$sup_output
    canonical_parsed=1
  fi
fi
if [ "$canonical_parsed" -eq 0 ]; then
  if supervise "$output" "$parse_window" "${perl_cmd[@]}" -e "$json_check" canonical "$allow_rewrite" && [ "$sup_outcome" = "exit 0" ]; then
    canonical=$sup_output
  fi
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
