# Aval dashboard

Next.js + shadcn/ui + viem. Reads the hook's state through `AvalLens` and its events, polling every 3 s.

```bash
pnpm install
pnpm dev          # syncs ABIs (agent/src/abis.ts) and deployments/*.json first
```

Env (optional): `NEXT_PUBLIC_CHAIN_ID` (default 31337), `NEXT_PUBLIC_RPC_URL` (default http://127.0.0.1:8545),
`NEXT_PUBLIC_FROM_BLOCK` (first block to read events from; set to the deploy block on testnets).

Local demo: start anvil, run `script/Deploy.s.sol`, then `cd agent && pnpm simulate` while the dashboard is open.
