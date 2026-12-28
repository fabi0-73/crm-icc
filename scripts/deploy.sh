#!/usr/bin/env bash
# Deploy the committed state (git HEAD) to the VPS.
#
# Usage (Git Bash):
#   ICC_SSH_PASS='...' scripts/deploy.sh          # password auth via PuTTY tools
#   ICC_SSH_KEY=~/.ssh/icc_vps_ed25519 scripts/deploy.sh   # key auth via OpenSSH
#
# The server's .env.local is never touched (it is not in the archive).
set -euo pipefail

HOST="${ICC_HOST:-72.62.42.52}"
USER="${ICC_USER:-root}"
APP_DIR="/srv/apps/crm-icc"
SERVICE="crm-icc"
BUNDLE="deploy-bundle.tgz"

cd "$(git rev-parse --show-toplevel)"

if ! git diff --quiet HEAD -- . ':!*.md'; then
  echo "warning: uncommitted changes are NOT deployed (git archive uses HEAD)" >&2
fi

git archive --format=tar.gz -o "$BUNDLE" HEAD
echo "bundle: $(du -h "$BUNDLE" | cut -f1)"

# The build's identity, so /api/version answers "what is live?" with the
# commit. Computed here because the server gets a tar archive, not a git repo.
BUILD_ID=$(git rev-parse --short HEAD)

if [ -n "${ICC_SSH_KEY:-}" ]; then
  SCP=(scp -i "$ICC_SSH_KEY" -o BatchMode=yes)
  SSH=(ssh -i "$ICC_SSH_KEY" -o BatchMode=yes)
elif [ -n "${ICC_SSH_PASS:-}" ]; then
  SCP=("/c/Program Files/PuTTY/pscp.exe" -batch -pw "$ICC_SSH_PASS")
  SSH=("/c/Program Files/PuTTY/plink.exe" -batch -ssh -pw "$ICC_SSH_PASS")
else
  echo "error: set ICC_SSH_KEY or ICC_SSH_PASS" >&2
  exit 1
fi

"${SCP[@]}" "$BUNDLE" "$USER@$HOST:/tmp/$BUNDLE"

"${SSH[@]}" "$USER@$HOST" "
  set -euo pipefail
  cd $APP_DIR
  # Unpack beside the live tree first. A failed extract must not delete
  # the running source. The live .next stays until the new build succeeds.
  rm -rf /tmp/crm-unpack
  mkdir -p /tmp/crm-unpack
  tar xzf /tmp/$BUNDLE -C /tmp/crm-unpack
  rm -f /tmp/$BUNDLE
  if [ ! -d /tmp/crm-unpack/src ] || [ ! -d /tmp/crm-unpack/supabase ]; then
    echo 'UNPACK FAILED — live source left in place'
    rm -rf /tmp/crm-unpack
    exit 1
  fi
  rm -rf src supabase scripts docs public ops
  cp -a /tmp/crm-unpack/. $APP_DIR/
  rm -rf /tmp/crm-unpack
  npm ci --no-audit --no-fund
  rm -rf .next-build
  # Build beside the live tree. The running server keeps reading .next
  # until this build finishes and the directories are swapped.
  if ! NEXT_DIST_DIR=.next-build BUILD_ID='$BUILD_ID' npx next build > /tmp/crm-next-build.log 2>&1; then
    echo 'BUILD FAILED — live .next left in place'
    tail -20 /tmp/crm-next-build.log
    rm -rf .next-build
    exit 1
  fi
  tail -5 /tmp/crm-next-build.log
  rm -rf .next-prev
  if [ -d .next ]; then mv .next .next-prev; fi
  mv .next-build .next
  rm -rf .next-prev
  # keep files owned by the service user once it exists (Step 6 hardening)
  id -u crmicc >/dev/null 2>&1 && chown -R crmicc: $APP_DIR
  systemctl restart $SERVICE
  # Next.js can take >3s to boot; poll instead of failing on the first try.
  code=000
  for i in \$(seq 1 15); do
    sleep 2
    code=\$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3010/ || true)
    if [ \"\$code\" = 307 ] || [ \"\$code\" = 200 ]; then break; fi
  done
  echo \"health: HTTP \$code\"
  [ \"\$code\" = 307 ] || [ \"\$code\" = 200 ] || { echo 'DEPLOY FAILED health check'; exit 1; }
"

rm -f "$BUNDLE"
echo "deployed $(git rev-parse --short HEAD) to $HOST"
