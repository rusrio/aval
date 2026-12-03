#!/usr/bin/env bash
# Local end-to-end demo: fresh anvil chain, contracts, dashboard, and (optionally) the agent simulation.
#
#   scripts/local-demo.sh              # anvil + deploy + app; then keeps running (Ctrl-C stops everything)
#   SIMULATE=1 scripts/local-demo.sh   # same, and runs `pnpm simulate` in agent/ once the app is up
#   EPOCHS=6 SIMULATE=1 scripts/local-demo.sh
#
# Logs: .demo-logs/{anvil,deploy,app,simulate}.log
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOGS="$ROOT/.demo-logs"
RPC="http://127.0.0.1:8545"
APP="http://localhost:3000"
# anvil's well-known test account #0 (local chain only)
DEPLOYER_KEY="0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"

mkdir -p "$LOGS"
step() { printf '\n\033[1m▶ %s\033[0m\n' "$*"; }
fail() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

cleanup() {
  local pids
  pids="$(jobs -p)"
  if [ -n "$pids" ]; then
    printf '\nStopping anvil and the app…\n'
    kill $pids 2>/dev/null || true
    wait 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

# Check listeners instead of connecting: on WSL a connect to a closed port can hang instead of failing.
for port in 8545 3000; do
  if ss -ltn 2>/dev/null | grep -qE "[:.]$port\s"; then
    fail "port $port is already in use: stop the previous anvil / dev server first"
  fi
done

step "Starting a fresh anvil chain"
anvil --code-size-limit 50000 >"$LOGS/anvil.log" 2>&1 &
for _ in $(seq 1 30); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 1; done
cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 || fail "anvil did not start (see $LOGS/anvil.log)"

step "Deploying mocks, AvalHook, AvalLens, pool and the two demo vaults"
(cd "$ROOT" && forge script script/Deploy.s.sol --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" --broadcast \
  >"$LOGS/deploy.log" 2>&1) || fail "deploy failed (see $LOGS/deploy.log)"
grep -E '"(hook|lens|vaultA|vaultB)"' "$ROOT/deployments/31337.json" | sed 's/^/   /'

step "Installing JS dependencies and regenerating ABIs"
(cd "$ROOT/agent" && pnpm install --frozen-lockfile --silent && node scripts/gen-abi.mjs >/dev/null)
(cd "$ROOT/app" && pnpm install --frozen-lockfile --silent)

step "Starting the app"
(cd "$ROOT/app" && pnpm dev --port 3000 >"$LOGS/app.log" 2>&1) &
for _ in $(seq 1 90); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' "$APP" 2>/dev/null)" = "200" ] && break
  sleep 1
done
[ "$(curl -s -o /dev/null -w '%{http_code}' "$APP")" = "200" ] || fail "app did not start (see $LOGS/app.log)"

cat <<EOF

✓ Ready
   App:    $APP
   Chain:  $RPC (chainId 31337)
   Logs:   $LOGS/

   In the app, use "Use local test account" (no wallet needed), then "Test tokens".
   Run the agents' simulation from another terminal:  cd agent && pnpm simulate
EOF

if [ "${SIMULATE:-0}" = "1" ]; then
  step "Running the simulation (${EPOCHS:-10} epochs)"
  (cd "$ROOT/agent" && pnpm -s simulate 2>&1 | tee "$LOGS/simulate.log")
fi

printf '\nPress Ctrl-C to stop anvil and the app.\n'
wait
