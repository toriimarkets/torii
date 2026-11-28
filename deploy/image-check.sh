#!/usr/bin/env bash
# Checks the image of the services: what is in it, that a service starts in it as an ordinary user
# on a volume the host owns, that it ends when it is told to, and that it starts again on what it
# wrote. CI runs this after it has built the image.
#
#   deploy/image-check.sh <image>
set -euo pipefail

image="${1:?usage: deploy/image-check.sh <image>}"
name="desk-image-check-$$"
volume="${name}-data"
port=18081

cleanup() {
  docker rm --force "$name" > /dev/null 2>&1 || true
  docker volume rm "$volume" > /dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
  docker logs "$name" 2>&1 | tail -n 40 || true
  echo "FAILED: $1" >&2
  exit 1
}

# Waits until the simulator refuses a call for want of a token: it listens, and it asks who calls.
answers() {
  local status=""
  for _ in $(seq 1 60); do
    status="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 1 \
      --request POST --data '[]' "http://127.0.0.1:${port}/rpc/feed.snapshot" || true)"
    if [ "$status" = "401" ]; then return 0; fi
    if [ "$(docker inspect --format '{{.State.Running}}' "$name")" != "true" ]; then
      fail "the service stopped"
    fi
    sleep 0.5
  done
  fail "the service did not answer"
}

echo "1. Nothing private is in the image, and nothing a service does not run."
docker run --rm --entrypoint sh "$image" -c '
  for path in /app/.env /app/.git /app/docs-private /app/apps/web/src /app/contracts/src; do
    if [ -e "$path" ]; then echo "found $path" >&2; exit 1; fi
  done
  if find /app -name ".env*" -not -path "*/node_modules/*" | grep -q .; then
    echo "found an environment file" >&2; exit 1
  fi
'

echo "2. The simulator starts as an ordinary user, on a volume that root owns."
# The hash of a token that nobody holds. The service wants the list, and this check calls nothing.
hash="$(printf 'image-check' | sha256sum | cut -d' ' -f1)"
docker volume create "$volume" > /dev/null
docker run --detach --name "$name" --volume "${volume}:/data" \
  --env "TOKEN_HASHES=engine:${hash},kernel:${hash},recon:${hash},operator:${hash}" \
  --env SIM_SEED=a-seed-for-the-image-check \
  --publish "127.0.0.1:${port}:8081" \
  "$image" node services/stack/src/process/simulator.ts > /dev/null
answers
uid="$(docker exec "$name" stat -c %u /proc/1)"
if [ "$uid" = "0" ]; then fail "the service runs as root"; fi
docker exec "$name" sh -c 'test -n "$(find /data -mindepth 1 -user node | head -n 1)"' \
  || fail "the service wrote nothing of its own to the volume"

echo "3. It ends when it is told to."
docker stop --time 10 "$name" > /dev/null
code="$(docker inspect --format '{{.State.ExitCode}}' "$name")"
if [ "$code" != "0" ]; then fail "the service ended with code ${code}"; fi
docker logs "$name" 2>&1 | grep --quiet 'the process was told to end' \
  || fail "the service did not say that it was told to end"

echo "4. It starts again on what it wrote."
docker start "$name" > /dev/null
answers

echo "The image passes."
