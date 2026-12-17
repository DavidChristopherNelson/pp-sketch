#!/usr/bin/env bash
# Query Grafana Cloud's storage directly. Does NOT go through the Grafana UI
# instance: on the free tier that one sleeps, and waking it needs a human
# click. Loki/Mimir/Tempo keep answering while it sleeps (checked 2026-12-17).
#
# Usage: grafana-query.sh <logs|metrics|traces> <api-path> [--data-urlencode name=value]...
#   grafana-query.sh logs loki/api/v1/query_range --data-urlencode 'query={service_name="pp-sketch"}' --data-urlencode 'limit=10'
#   grafana-query.sh metrics api/v1/query --data-urlencode 'query=up'
#   grafana-query.sh traces api/search --data-urlencode 'limit=5'
#
# Env: GRAFANA_READ_TOKEN plus GRAFANA_{LOKI,PROM,TEMPO}_{URL,USER}.
# Prints the scrubbed JSON body. On failure prints one line to stderr and
# exits non-zero. Only --data-urlencode name=value is accepted: the digest LLM
# calls this after reading log text, so it must not be able to add a URL or
# upload a file.
set -euo pipefail

kind="${1:?logs|metrics|traces required}"
path="${2:?api path required, e.g. api/v1/query}"
shift 2

case "$kind" in
  logs)    base="${GRAFANA_LOKI_URL:-}";  user="${GRAFANA_LOKI_USER:-}" ;;
  metrics) base="${GRAFANA_PROM_URL:-}";  user="${GRAFANA_PROM_USER:-}" ;;
  traces)  base="${GRAFANA_TEMPO_URL:-}"; user="${GRAFANA_TEMPO_USER:-}" ;;
  *) echo "unknown source: $kind (use logs, metrics or traces)" >&2; exit 2 ;;
esac
if [[ -z "$base" || -z "$user" || -z "${GRAFANA_READ_TOKEN:-}" ]]; then
  echo "Grafana $kind: a GitHub secret is missing (URL, USER or GRAFANA_READ_TOKEN)" >&2
  exit 2
fi
if [[ ! "$path" =~ ^[A-Za-z0-9_/.-]+$ || "$path" == *..* ]]; then
  echo "invalid api path" >&2; exit 2
fi

base="${base%/}"
base="https://${base#*://}"
if [[ "$kind" == metrics ]]; then
  # Accept the bare host and the remote-write address too.
  base="${base%/push}"
  [[ "$base" == */api/prom || "$base" == */prometheus ]] || base="${base}/api/prom"
fi
if [[ "$kind" == traces ]]; then
  # The portal shows the Tempo address with or without :443 and /tempo.
  base="${base%:443}"
  [[ "$base" == */tempo ]] || base="${base}/tempo"
fi

args=()
while (( $# )); do
  if [[ "$1" != --data-urlencode || ! "${2:-}" =~ ^[A-Za-z_]+= ]]; then
    echo "only --data-urlencode name=value is allowed" >&2; exit 2
  fi
  args+=(--data-urlencode "$2")
  shift 2
done

body=$(mktemp); trap 'rm -f "$body"' EXIT
status=000
for delay in 0 5 15 30; do
  sleep "${GRAFANA_RETRY_DELAY:-$delay}"
  status=$(curl -sS -G --max-time 60 -o "$body" -w '%{http_code}' \
    -u "${user}:${GRAFANA_READ_TOKEN}" ${args[@]+"${args[@]}"} \
    "${base}/${path}" 2>/dev/null || true)
  case "$status" in
    200) "$(dirname "$0")/scrub-pii.sh" < "$body"; exit 0 ;;
    000|429|5??) ;;  # transient: retry
    *) break ;;
  esac
done

case "$status" in
  000) why="could not connect (check the URL secret)" ;;
  401) why="login rejected (token deleted or expired, or wrong USER)" ;;
  403) why="token lacks read permission" ;;
  404) why="wrong address (check the URL secret)" ;;
  429) why="rate limited" ;;
  5??) why="Grafana storage is down" ;;
  *)   why="$(head -c 200 "$body" | tr -d '\n' | "$(dirname "$0")/scrub-pii.sh")" ;;
esac
echo "Grafana $kind: HTTP ${status}, ${why}" >&2
exit 1
