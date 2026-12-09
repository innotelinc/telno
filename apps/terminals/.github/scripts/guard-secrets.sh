#!/usr/bin/env bash
#
# Fail the build if something that holds credentials has been committed.
#
# .gitignore keeps these files out of the tree, but .gitignore only protects people
# who remember it: a forced add, a copy into another name, or a file generated on a
# machine with a different ignore file all get past it. This scans what is actually
# tracked, so the repository itself is checked rather than the intention.
#
# It deliberately contains no secret values of its own — a guard that leaks the
# credential it is guarding against would be worse than no guard.
set -euo pipefail

status=0
report() {
  printf '\n✗ %s\n' "$1"
  shift
  printf '%s\n' "$@" | sed 's/^/    /'
  status=1
}

# Files that are examples or templates are expected to sit in the tree.
template_re='(\.example|\.sample|\.template)$'

# 1. Paths that must never be tracked.
forbidden=$(git ls-files \
  | grep -Ev "$template_re" \
  | grep -Ei '(^|/)\.env($|\.)|(^|/)(lines|provisioning)\.json$|(^|/)\.rea-recon/|(^|/)\.dump-before\.json$|\.log$|(^|/)id_(rsa|dsa|ecdsa|ed25519)$|\.pem$|\.key$' \
  || true)
if [ -n "$forbidden" ]; then
  report "Tracked files that hold credentials or device dumps:" "$forbidden"
fi

# Everything below scans the contents of tracked files.
tracked=$(git ls-files)

# 2. Private keys, in any of their shapes.
keys=$(grep -Ilr -- '-----BEGIN [A-Z ]*PRIVATE KEY-----' $tracked 2>/dev/null || true)
if [ -n "$keys" ]; then
  report "Tracked files containing a private key:" "$keys"
fi

# 3. Device parameter dumps. A Grandstream export lists pvalues one by one, and
#    P4120/P4121 are SIP passwords in the clear on the wire.
dumps=$(grep -Ilr -E '"P(4120|4121)"[[:space:]]*:' $tracked 2>/dev/null || true)
if [ -n "$dumps" ]; then
  report "Tracked device parameter dumps (they carry SIP passwords):" "$dumps"
fi

# 4. An environment file pasted into something else: a line that assigns a real
#    value to a secret-looking name. Placeholders are allowed through, and so are
#    references — a command substitution or an unquoted variable is a value that is
#    worked out at run time, not a credential written into the tree. Without that
#    allowance the guard flags any script that reads a token into a variable, which
#    is exactly what a script handling a token is supposed to do.
leaks=$(grep -Inr -E '^[[:space:]]*(export[[:space:]]+)?[A-Z0-9_]*(PASS|PASSWORD|SECRET|TOKEN|API_KEY|APIKEY|PRIVATE_KEY)[A-Z0-9_]*[[:space:]]*=[[:space:]]*[^[:space:]]+' \
  $(echo "$tracked" | grep -Ev "$template_re" | grep -E '\.(env|sh|ya?ml|json|mjs|js|md|txt)$' || true) 2>/dev/null \
  | grep -Eiv '=(<[^>]*>|"[^"]*(changeme|placeholder|example|your[-_]|xxx|\*\*\*|\$\{|\$[A-Z])[^"]*"|\.\.\.|…|redacted|\$\(|\$[A-Za-z_{])' \
  || true)
if [ -n "$leaks" ]; then
  report "Lines that assign what looks like a real secret:" "$leaks"
fi

if [ "$status" -eq 0 ]; then
  echo "No credential-looking paths or contents in the tracked tree ($(echo "$tracked" | wc -l | tr -d ' ') files)."
fi

exit "$status"
