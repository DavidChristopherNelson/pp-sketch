#!/usr/bin/env bash
# Filter: removes WhatsApp message ids (base64 with the phone number inside)
# and Indian phone numbers from stdin. Backstop only: the apps hash both
# before logging (toLogId in src/otel/pii.ts).
set -euo pipefail
exec perl -pe '
  s/wamid\.[A-Za-z0-9+\/=_-]+/wamid.REDACTED/g;
  s/HBgM[A-Za-z0-9+\/=_-]{12,}/REDACTED/g;
  s/(recipient=)\+?\d{8,15}/$1REDACTED/g;
  s/(?<![\d.])\+?91[6-9]\d{9}(?!\d)/PHONE_REDACTED/g;
'
