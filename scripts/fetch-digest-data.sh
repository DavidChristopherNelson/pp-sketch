#!/usr/bin/env bash
# Fetch logs + metrics + GitHub data for a PadhaiPal digest.
# Usage: fetch-digest-data.sh <mode> <window> [user_id]
#   mode    = daily | user-test
#   window  = e.g. 24h, 2h
#   user_id = optional, used only by user-test mode
#
# Env: see grafana-query.sh, plus GH_TOKEN (daily mode).
# Writes /tmp/digest-input.json. If the logs cannot be read, writes the reason
# to /tmp/digest-failure.txt (it goes into the failure email) and exits 1.
# Anything else that fails becomes null and is listed in .missing.
#
# This repo is public, so is this job's output: print counts, never log text.

set -euo pipefail

mode="${1:?mode required}"
window="${2:?window required}"
user_id="${3:-}"

if [[ ! "$window" =~ ^[0-9]+[hmd]$ ]]; then
  echo "window must look like 24h / 30m / 7d" >&2
  exit 1
fi
if [[ -n "$user_id" && ! "$user_id" =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo "user_id may only contain letters, digits, _ and -" >&2
  exit 1
fi

amount="${window%?}"
case "${window: -1}" in
  h) window_sec=$(( amount * 3600 )) ;;
  m) window_sec=$(( amount * 60 )) ;;
  d) window_sec=$(( amount * 86400 )) ;;
esac
now_sec=$(date -u +%s)
start_sec=$(( now_sec - window_sec ))

here="$(cd "$(dirname "$0")" && pwd)"
out="$(mktemp -d)"; trap 'rm -rf "$out"' EXIT
failure=/tmp/digest-failure.txt
rm -f "$failure" /tmp/digest-input.json
missing=()

fail() { echo "$1" | tee "$failure" >&2; exit 1; }

# loki_range <file> <query> <start> <limit> [step]
loki_range() {
  bash "$here/grafana-query.sh" logs loki/api/v1/query_range \
    --data-urlencode "query=$2" --data-urlencode "start=$3" \
    --data-urlencode "end=$now_sec" --data-urlencode "limit=$4" \
    --data-urlencode "direction=backward" \
    ${5:+--data-urlencode "step=$5"} > "$out/$1" 2> "$out/err"
}
loki_instant() {
  bash "$here/grafana-query.sh" logs loki/api/v1/query \
    --data-urlencode "query=$2" --data-urlencode "time=$now_sec" \
    > "$out/$1" 2> "$out/err"
}

# Loki's indexed labels are only {deployment_environment, service_name};
# severity_text is structured metadata, so it goes after the pipe.
services='service_name=~"pp-sketch|wabot-sketch|pp-dashboard"'
# Logged after nearly every reply: the 20 s timeout job finding the message
# already handled. A real miss logs "Inflight window expired" separately.
noise='Timeout fallback NOT delivered.*reason=inflight-expired'
user_filter=''
[[ -n "$user_id" ]] && user_filter=" |= \"${user_id}\""

# select <env regex> <severity regex>
select_logs() {
  printf '{%s,deployment_environment=~"%s"} | severity_text=~"%s" !~ "%s"%s' \
    "$services" "$1" "$2" "$noise" "$user_filter"
}
all='WARN|ERROR|FATAL'
envs='.+'
[[ "$mode" == user-test ]] && envs='staging'
by='sum by (service_name, deployment_environment, severity_text)'

# --- True totals (not capped by the line limit) ---------------------------
loki_instant totals.json "$by (count_over_time($(select_logs "$envs" "$all") [$window]))" \
  || fail "$(cat "$out/err")"
loki_instant noise.json "sum by (deployment_environment) (count_over_time({$services,deployment_environment=~\"$envs\"} |~ \"$noise\" [$window]))" \
  || { missing+=("hidden-warning count"); echo null > "$out/noise.json"; }

# --- Sample lines, fetched per env/severity so noisy staging warnings can
#     never push production errors past the line limit ---------------------
i=0
fetch_lines() { # <env> <severity> <limit>
  i=$(( i + 1 ))
  loki_range "lines-$i.json" "$(select_logs "$1" "$2")" "$start_sec" "$3" \
    || fail "$(cat "$out/err")"
}
if [[ "$mode" == daily ]]; then
  fetch_lines production 'ERROR|FATAL' 5000
  fetch_lines production WARN 3000
fi
fetch_lines staging 'ERROR|FATAL' 1000
fetch_lines staging WARN 1000

# Group lines that differ only by ids/numbers. Quota and credit failures get
# quota:true and sort first; then production, then severity, then count.
jq -c -s --slurpfile totals "$out/totals.json" --slurpfile noise "$out/noise.json" '
  def shape: gsub("\\b[um]_[0-9a-f]{10}\\b";"ID")
    | gsub("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";"ID")
    | gsub("[0-9]+";"N") | .[0:100];
  ([$totals[0].data.result[] | {
      service: .metric.service_name, env: .metric.deployment_environment,
      severity: .metric.severity_text, count: (.value[1] | tonumber)}]
    | sort_by(.env, .severity, -.count)) as $summary
  | {
    total_lines: ([$summary[].count] | add // 0),
    summary: $summary,
    hidden_routine_warnings: ([$noise[0].data.result[]? | {key: (.metric.deployment_environment // "unknown"), value: (.value[1] | tonumber)}] | from_entries),
    sampled_lines: ([.[].data.result[].values | length] | add // 0),
    clusters: (
      [.[].data.result[] | .stream as $s | .values[] | {
          service: ($s.service_name // "unknown"),
          env: ($s.deployment_environment // "unknown"),
          severity: ($s.severity_text // "unknown"),
          log_context: ($s.log_context // null),
          ts_ns: .[0], msg: .[1], shape: (.[1] | shape)}]
      | group_by([.service, .env, .severity, .shape])
      | map({
          service: .[0].service, env: .[0].env, severity: .[0].severity,
          log_context: .[0].log_context, pattern: .[0].shape, count: length,
          quota: (any(.[:5][]; .msg | test("quota_?exceeded|exceeds your quota|insufficient_quota|credit balance is too low|credits? (are |is )?(depleted|exhausted)|payment required|(http|status|returned|code)\\W{0,3}402"; "i"))),
          samples: [.[0:2][] | {ts_ns, msg: .msg[0:300]}]})
      | sort_by((.quota | not), .env != "production",
                ({"FATAL":0,"ERROR":1}[.severity] // 2), -.count)
      | .[0:100])
  }' "$out"/lines-*.json > "$out/primary.json"
echo "logs: $(jq -r '"\(.total_lines) counted, \(.sampled_lines) sampled, \(.clusters|length) groups, \([.clusters[]|select(.quota)]|length) quota groups"' "$out/primary.json")" >&2

# --- Daily only: trends, load-test metrics, GitHub ------------------------
for f in week month runs prs; do echo null > "$out/$f.json"; done
echo null > "$out/loadtest.json"
if [[ "$mode" == daily ]]; then
  loki_range week.json "$by (count_over_time($(select_logs "$envs" "$all") [1h]))" "$(( now_sec - 7 * 86400 ))" 5000 3600 \
    || { missing+=("7-day trend"); echo null > "$out/week.json"; }
  # The free plan only keeps 14 days of logs.
  loki_range month.json "$by (count_over_time($(select_logs "$envs" "$all") [1d]))" "$(( now_sec - 13 * 86400 ))" 5000 86400 \
    || { missing+=("14-day trend"); echo null > "$out/month.json"; }

  e2e='wabot_message_e2e_duration_ms_milliseconds'
  echo '{}' > "$out/loadtest.json"
  metrics_failed=0
  while IFS=';' read -r name q; do
    val=null
    if (( metrics_failed < 2 )); then  # do not sit through retries 8 times
      if bash "$here/grafana-query.sh" metrics api/v1/query \
        --data-urlencode "query=$q" --data-urlencode "time=$now_sec" \
        > "$out/metric.json" 2> "$out/err"; then
        val=$(jq -c '.data.result' "$out/metric.json")
      else
        metrics_failed=$(( metrics_failed + 1 )); cat "$out/err" >&2
      fi
    fi
    jq -c --arg k "$name" --argjson v "$val" '. + {($k): $v}' "$out/loadtest.json" > "$out/lt" && mv "$out/lt" "$out/loadtest.json"
  done <<EOF
e2e_p50_ms;histogram_quantile(0.50, sum by (test_phase, le) (increase(${e2e}_bucket{load_test="true",outcome="delivered"}[${window}])))
e2e_p95_ms;histogram_quantile(0.95, sum by (test_phase, le) (increase(${e2e}_bucket{load_test="true",outcome="delivered"}[${window}])))
e2e_p99_ms;histogram_quantile(0.99, sum by (test_phase, le) (increase(${e2e}_bucket{load_test="true",outcome="delivered"}[${window}])))
e2e_outcomes;sum by (test_phase, outcome) (increase(${e2e}_count{load_test="true"}[${window}]))
wabot_dwell_p95_ms;histogram_quantile(0.95, sum by (queue_name, le) (increase(wabot_bullmq_job_dwell_duration_ms_milliseconds_bucket{load_test="true"}[${window}])))
pp_dwell_p95_ms;histogram_quantile(0.95, sum by (queue_name, le) (increase(pp_bullmq_job_dwell_duration_ms_milliseconds_bucket{load_test="true"}[${window}])))
eventloop_util_max;max by (job) (max_over_time(nodejs_eventloop_utilization_ratio[${window}]))
db_op_p95_ms;histogram_quantile(0.95, sum by (db_operation_name, le) (increase(db_client_operation_duration_seconds_bucket[${window}]))) * 1000
EOF
  (( metrics_failed )) && missing+=("load-test metrics")
  echo "metrics: $(jq -r 'to_entries | map("\(.key)=\(.value | if . == null then "null" else length end)") | join(" ")' "$out/loadtest.json")" >&2

  # Claude may look traces up later; find out now if that would fail.
  bash "$here/grafana-query.sh" traces api/search --data-urlencode "limit=1" > /dev/null 2> "$out/err" \
    || { missing+=("traces"); cat "$out/err" >&2; }

  since_iso=$(date -u -d "@${start_sec}" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "${start_sec}" +%Y-%m-%dT%H:%M:%SZ)
  gh run list --limit 100 --json conclusion,name,createdAt,headBranch,event,databaseId \
    --jq "map(select(.createdAt > \"${since_iso}\"))" > "$out/runs.json" 2>/dev/null \
    || { missing+=("GitHub runs"); echo null > "$out/runs.json"; }
  gh pr list --state open --limit 50 --json number,title,createdAt,updatedAt,author,headRefName > "$out/prs.json" 2>/dev/null \
    || { missing+=("open PRs"); echo null > "$out/prs.json"; }
fi

jq -n \
  --slurpfile p "$out/primary.json" --slurpfile w "$out/week.json" \
  --slurpfile m "$out/month.json" --slurpfile r "$out/runs.json" \
  --slurpfile pr "$out/prs.json" --slurpfile lt "$out/loadtest.json" \
  --arg mode "$mode" --arg window "$window" --arg user_id "$user_id" \
  --arg start "${start_sec}000000000" --arg end "${now_sec}000000000" \
  '{mode: $mode, window: $window, user_id: $user_id, window_start_ns: $start, window_end_ns: $end,
    missing: $ARGS.positional,
    primary_logs: $p[0], week_aggregate: $w[0], month_aggregate: $m[0],
    gh_runs: $r[0], gh_prs: $pr[0], loadtest_metrics: $lt[0]}' \
  --args ${missing[@]+"${missing[@]}"} > /tmp/digest-input.json
echo "wrote digest input: $(wc -c < /tmp/digest-input.json | tr -d ' ') bytes, missing: ${missing[*]-none}" >&2
