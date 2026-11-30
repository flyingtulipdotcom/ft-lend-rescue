# Flying Tulip Lending Position Recovery Helper

Generic, open-source, 100% client-side static web helper for rescuing a Flying Tulip Lending (`PositionsManager`) position on Ethereum Mainnet from a compromised wallet directly to a clean recipient wallet in one atomic block.

## Security Model
- **Zero backend, zero telemetry, zero stored keys.** All signing runs locally in browser memory via `viem`.
- **No case data** is ever committed to this repository or deployed to GitHub Pages.
- **Exact on-chain calls:**
  - `PositionsManager.repayFor(compromised, debtAsset, maxUint256)` from the clean sponsor wallet (clears 100% of accrued debt, pulling only the exact `fullDebt`).
  - Exact gas ETH transfer from sponsor to compromised wallet (`withdrawCount * 350_000 * maxFeePerGas`).
  - `PositionsManager.withdraw(compromised, collateralAsset, exactAvail, recipient)` directly to the clean recipient wallet.
- Submitted atomically via `eth_sendBundle` to a protected Ethereum block builder (`https://rpc.titanbuilder.xyz`).

## Development

```bash
bun install
bun test
bun run build
```
