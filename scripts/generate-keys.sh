#!/usr/bin/env bash
# Generates a testnet key for every role into .env, a token for every service that calls
# another one, and a seed for the simulated market, without ever printing one of them.
#
#   pnpm keys:generate
#
# A role that already has a key keeps it, so the script is safe to run again.
# Only addresses are printed. To replace a key, delete its two lines from .env first.
#
# These keys are for Base Sepolia only. They must never hold anything of value.
set -euo pipefail

# Command tracing would print every key this script handles.
case "$-" in
  *x*)
    echo "generate-keys: refusing to run with command tracing (-x) on." >&2
    exit 1
    ;;
esac

# Files this script creates are readable by their owner only.
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT/.env}"
BOT_COUNT="${BOT_COUNT:-8}"

if ! command -v cast >/dev/null 2>&1; then
  echo "generate-keys: cast is not on PATH. Install Foundry first." >&2
  exit 1
fi

ROLES=(DEPLOYER RISK_SIGNER DESK_SIGNER RELAYER ATTESTOR GUARDIAN ADMIN)
bot=1
while [ "$bot" -le "$BOT_COUNT" ]; do
  ROLES+=("BOT_$bot")
  bot=$((bot + 1))
done

if [ ! -f "$ENV_FILE" ]; then
  if [ -f "$ROOT/.env.example" ]; then
    cp "$ROOT/.env.example" "$ENV_FILE"
  else
    : >"$ENV_FILE"
  fi
fi
chmod 600 "$ENV_FILE"

# Sets NAME=VALUE in the env file: in place if the name is there, at the end if not.
# printf is a shell builtin, so the value never appears in a process list.
set_var() {
  local name="$1" value="$2" line found=0 tmp
  tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" == "$name="* ]]; then
      printf '%s=%s\n' "$name" "$value" >>"$tmp"
      found=1
    else
      printf '%s\n' "$line" >>"$tmp"
    fi
  done <"$ENV_FILE"
  if [ "$found" -eq 0 ]; then
    printf '%s=%s\n' "$name" "$value" >>"$tmp"
  fi
  mv "$tmp" "$ENV_FILE"
}

ADDRESS_PATTERN='"address":[[:space:]]*"(0x[0-9a-fA-F]{40})"'
KEY_PATTERN='"private_key":[[:space:]]*"(0x[0-9a-fA-F]{64})"'

# Makes one key pair and leaves it in NEW_ADDRESS and NEW_KEY. The output of cast is
# captured and parsed inside the shell. It is never echoed, not even in an error.
new_key() {
  local output
  output="$(cast wallet new --json)"
  if [[ "$output" =~ $ADDRESS_PATTERN ]]; then
    NEW_ADDRESS="${BASH_REMATCH[1]}"
  else
    echo "generate-keys: could not read an address from cast." >&2
    exit 1
  fi
  if [[ "$output" =~ $KEY_PATTERN ]]; then
    NEW_KEY="${BASH_REMATCH[1]}"
  else
    echo "generate-keys: could not read a key from cast." >&2
    exit 1
  fi
}

printf '%-12s  %-42s  %s\n' "role" "address" ""
for role in "${ROLES[@]}"; do
  if grep -Eq "^${role}_PRIVATE_KEY=.+" "$ENV_FILE"; then
    address="$(sed -n "s/^${role}_ADDRESS=//p" "$ENV_FILE" | head -n 1)"
    printf '%-12s  %-42s  %s\n' "$role" "${address:-address not recorded}" "kept"
  else
    new_key
    set_var "${role}_ADDRESS" "$NEW_ADDRESS"
    set_var "${role}_PRIVATE_KEY" "$NEW_KEY"
    printf '%-12s  %-42s  %s\n' "$role" "$NEW_ADDRESS" "new"
  fi
done
unset NEW_KEY

# A token for each service that calls another one, and one for the operator who runs the drills.
# A token is 32 random bytes. Like a key, it is written to the file and never printed.
TOKENS=(ENGINE KERNEL RECON OPERATOR)
echo
printf '%-12s  %s\n' "token" ""
for who in "${TOKENS[@]}"; do
  if grep -Eq "^${who}_TOKEN=.+" "$ENV_FILE"; then
    printf '%-12s  %s\n' "$who" "kept"
  else
    NEW_TOKEN="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    if [ "${#NEW_TOKEN}" -ne 64 ]; then
      echo "generate-keys: could not make a token." >&2
      exit 1
    fi
    set_var "${who}_TOKEN" "$NEW_TOKEN"
    printf '%-12s  %s\n' "$who" "new"
  fi
done
unset NEW_TOKEN

# The seed of the simulated market. Whoever knows it knows the prices to come, so a desk that is
# public runs on a random one. The seed of the example file is replaced. Any other seed is kept:
# a market keeps its seed for as long as its deployment lives.
echo
if grep -Eq "^SIM_SEED=.+" "$ENV_FILE" && ! grep -Eq "^SIM_SEED=desk$" "$ENV_FILE"; then
  printf '%-12s  %s\n' "market seed" "kept"
else
  NEW_SEED="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  if [ "${#NEW_SEED}" -ne 64 ]; then
    echo "generate-keys: could not make a seed." >&2
    exit 1
  fi
  set_var "SIM_SEED" "$NEW_SEED"
  printf '%-12s  %s\n' "market seed" "new"
fi
unset NEW_SEED

echo
echo "The keys, the tokens and the seed are in $ENV_FILE, readable by you only. Base Sepolia only."
