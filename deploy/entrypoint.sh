#!/bin/sh
# Starts a service of the desk as an ordinary user.
#
# A host hands the container its volume owned by root. The service's directory on it is given to
# the user `node`, and the service then runs as that user: it holds a key, and has no need to be root.
set -eu

data="${DESK_DATA_DIR:-/data}"
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$data"
  chown -R node:node "$data"
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
