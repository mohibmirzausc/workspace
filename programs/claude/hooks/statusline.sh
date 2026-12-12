#!/bin/bash

input=$(cat)

IFS=$'\x1f' read -r model ctx_pct current_dir project_dir added removed tokens_in tokens_out cost five_hour seven_day < <(
  printf '%s' "$input" | jq -r '
    def short: if . >= 1000000 then ((. / 100000 | floor) / 10 | tostring) + "M"
               elif . >= 1000 then ((. / 1000 | floor) | tostring) + "k"
               else (. | floor | tostring) end;
    def pct: if type == "number" then (. | round | tostring) else "" end;
    (.context_window // {}) as $cw
    | [
        ((.model.display_name // .model.id // "?") | sub("^Claude "; "")),
        (if ($cw.used_percentage | type) == "number" then $cw.used_percentage | pct
         elif (($cw.total_input_tokens // 0) > 0 and ($cw.context_window_size // 0) > 0)
           then ($cw.total_input_tokens * 100 / $cw.context_window_size) | pct
         else "" end),
        (.workspace.current_dir // .cwd // ""),
        (.workspace.project_dir // ""),
        (.cost.total_lines_added // 0 | tostring),
        (.cost.total_lines_removed // 0 | tostring),
        (if ($cw.total_input_tokens // 0) > 0 then $cw.total_input_tokens | short else "" end),
        (if ($cw.total_output_tokens // 0) > 0 then $cw.total_output_tokens | short else "" end),
        (if (.cost.total_cost_usd // 0) > 0 then (.cost.total_cost_usd * 100 | round) / 100 | tostring else "" end),
        (.rate_limits.five_hour.used_percentage | pct),
        (.rate_limits.seven_day.used_percentage | pct)
      ]
    | join("\u001f")
  ' 2>/dev/null
)

dim=$'\033[2m'
reset=$'\033[0m'
sep=" ${dim}•${reset} "

level_color() {
  local value=$1 warn=$2 high=$3
  if [ "$value" -ge "$high" ]; then printf '\033[31m'
  elif [ "$value" -ge "$warn" ]; then printf '\033[33m'
  else printf '\033[36m'
  fi
}

if [ -n "$project_dir" ] && [ "$current_dir" != "$project_dir" ] && [ "${current_dir#"$project_dir"/}" != "$current_dir" ]; then
  place="${current_dir#"$project_dir"/}"
else
  place=$(basename "${current_dir:-?}")
fi

out=$(printf '\033[32m[%s]\033[0m' "${model:-?}")

if [ -n "$ctx_pct" ] && [ "$ctx_pct" -gt 0 ]; then
  out+=" $(level_color "$ctx_pct" 50 75)${ctx_pct}%${reset}"
fi

out+="${sep}\033[37m${place}${reset}"

if [ "${added:-0}" -gt 0 ] || [ "${removed:-0}" -gt 0 ]; then
  changes=""
  [ "$added" -gt 0 ] && changes+=$'\033[32m'"+${added}${reset}"
  [ "$added" -gt 0 ] && [ "$removed" -gt 0 ] && changes+=" "
  [ "$removed" -gt 0 ] && changes+=$'\033[31m'"-${removed}${reset}"
  out+="${sep}${changes}"
fi

if [ -n "$tokens_in" ] || [ -n "$tokens_out" ]; then
  out+="${sep}${dim}↑${reset}${tokens_in:-0} ${dim}↓${reset}${tokens_out:-0}"
fi

if [ -n "$cost" ]; then
  out+="${sep}\033[33m$(printf '$%.2f' "$cost")${reset}"
fi

limits=""
if [ -n "$five_hour" ]; then
  limits+="${dim}5h${reset} $(level_color "$five_hour" 50 80)${five_hour}%${reset}"
fi
if [ -n "$seven_day" ]; then
  [ -n "$limits" ] && limits+=" "
  limits+="${dim}7d${reset} $(level_color "$seven_day" 50 80)${seven_day}%${reset}"
fi
[ -n "$limits" ] && out+="${sep}${limits}"

printf '%b' "$out"
