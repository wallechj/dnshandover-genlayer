# DNSHandover — Trustless Domain & Web-Asset Handover Escrow on GenLayer

**DNSHandover** is a dual-contract GenLayer application that replaces 5–15% centralized domain escrow brokers with **dual-resolver DNS-over-HTTPS consensus**, **native `GEN` seller performance bonds**, **automatic slashing on failed handover**, and a **pull-payment withdrawal ledger**.

## Two-Contract Architecture

1. **`contracts/dns_verifier.py` (`DNSVerifier`)**:
   - **Stage 1 (`gl.eq_principle.strict_eq`)**: Independent validators query two geographically distinct RFC 8484 JSON DoH resolvers (`dns.google/resolve` and `dns.alidns.com/resolve`) for `TXT`, `NS`, `A`, or `CNAME` propagation of the agreed handover token. Disagreement between resolvers fails closed to `RESOLVER_CONFLICT`.
   - **Stage 2 (Optional Bilateral Clause Check)**: When `landing_url` and 1–4 content clauses are attached, validators evaluate every clause in **both forward and reversed presentation order** and intersect the bitmasks (`m_fwd & m_rev`) to cancel position bias before sealing `VERIFIED`.
2. **`contracts/domain_escrow.py` (`DomainEscrow`)**:
   - Reads finalized verification records synchronously via `gl.get_contract_at(self.verifier).view().get_check_json(check_id)`.
   - Seller locks a `>= 20%` native `GEN` performance bond (`create_listing`); Buyer locks exact purchase price (`fund_escrow`).
   - Settlement (`settle_handover`):
     - `VERIFIED` -> Seller receives purchase price + full seller bond (`COMPLETED`).
     - `NOT_PROPAGATED` / `RESOLVER_CONFLICT` / `CLAUSE_FAILED` -> Buyer receives 100% price refund **+ 50% slash of seller bond** (`DEFAULTED_SLASHED`).
     - `RESOLVER_UNAVAILABLE` -> No-fault full refund to both parties (`REFUNDED_NO_FAULT`).
   - Checks-effects-interactions pull-payment withdrawals via `@gl.evm.contract_interface class _Wallet` (`emit_transfer`) and auditable `get_accounting_invariant()`.

## Live Deployment (GenLayer StudioNet · Chain ID 61999)

- **DNSVerifier**: `0x18bf1ac992b0F439A824CcE984B21B5a170d8C38` ([Explorer](https://explorer-studio.genlayer.com/address/0x18bf1ac992b0F439A824CcE984B21B5a170d8C38))
- **DomainEscrow**: `0xF3599ACA9C91539997fa957C1Ee0DAd14faC8A95` ([Explorer](https://explorer-studio.genlayer.com/address/0xF3599ACA9C91539997fa957C1Ee0DAd14faC8A95))
- **Live Verified StudioNet Runs (17/17 `MAJORITY_AGREE / SUCCESS`)**:
  - **Deal 1 (`DL-0001` Positive Handover)**: `github.com` TXT `v=spf1` verified across Google + AliDNS (`0xafb86e44...`) -> `COMPLETED`, Seller withdrew `1.2000 GEN` (`0xdc8870c1...`).
  - **Deal 2 (`DL-0002` Failed Handover & Slashing)**: nonexistent TXT token -> `NOT_PROPAGATED` (`0x18ac7ac3...`) -> `DEFAULTED_SLASHED` (`0xcc440273...`), Buyer withdrew `1.1000 GEN` (1.0 price + 0.1 slash, `0x1d016520...`), Seller withdrew `0.1000 GEN` remainder (`0xf694be4c...`).
  - **Deal 3 (`DL-0003` Live Open Listing)**: Left `LISTED` (`0.5 GEN` price / `0.1 GEN` bond) for immediate interactive testing via the app's built-in Seller/Buyer temporary accounts.
  - **Conservation Invariant**: `invariant_balanced: true` (`2.5 GEN` deposited = `2.4 GEN` withdrawn + `0.1 GEN` locked in `DL-0003`).

## Local Tests

```bash
python3 tests/test_dnshandover.py
```

All 4 comprehensive unit & adversarial tests pass.

## License

MIT
