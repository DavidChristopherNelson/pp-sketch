#!/usr/bin/env bash
# Backup digest without AI, from /tmp/digest-input.json. Used when Claude
# fails, so error totals still go out.
# Usage: plain-digest.sh <reason Claude failed>
set -euo pipefail
jq -r --arg reason "${1:-unknown}" --arg today "$(date -u +%Y-%m-%d)" '
  def esc: gsub("[`|\n]"; " ");
  .primary_logs as $l
  | ([$l.summary[] | select(.env == "production" and .severity != "WARN") | .count] | add // 0) as $prod
  | [$l.clusters[] | select(.quota)] as $quota
  | [.gh_runs[]? | select(.conclusion == "failure")] as $failed
  | (if ([$l.summary[] | select(.severity == "FATAL")] | length) > 0 or $prod > 50 or ($quota | length) > 0
       then "ALERT" else "WARN" end) as $sev
  | "[SEVERITY:\($sev)]",
    "# PadhaiPal digest: \($today)", "",
    "**AI summary unavailable:** \($reason). Raw totals below.", "",
    (if ($quota | length) > 0 then "## Out of quota or credit",
      ($quota[] | "- `\(.service)·\(.env)` ×\(.count): `\(.samples[0].msg[0:200] | esc)`"), "" else empty end),
    "## Totals, last \(.window)", "",
    "| Env | Service | Severity | Count |", "|---|---|---|---|",
    ($l.summary[] | "| \(.env) | \(.service) | \(.severity) | \(.count) |"), "",
    "## Top problems",
    ($l.clusters[0:15][] | "- `\(.service)·\(.env)` \(.severity) ×\(.count): `\(.samples[0].msg[0:200] | esc)`"), "",
    (if ($failed | length) > 0 then "## Failed CI runs", ($failed[] | "- \(.name) @ \(.headBranch)"), "" else empty end),
    (if (.missing | length) > 0 then "Not retrieved: \(.missing | join(", "))." else empty end)
' /tmp/digest-input.json
