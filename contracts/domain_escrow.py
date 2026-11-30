# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

from genlayer import *
import hashlib
import json
import re
import typing

MIN_BOND_BPS = 2000  # Seller must lock >= 20% of purchase price as performance bond
SLASH_BOND_BPS = 5000  # On failed handover, 50% of seller's bond goes to buyer as compensation


@gl.evm.contract_interface
class _Wallet:
    class View:
        pass

    class Write:
        pass


def canonical_json(data: typing.Any) -> str:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class DomainEscrow(gl.Contract):
    """
    Trustless Native-GEN Domain & Web-Asset Handover Escrow backed by DNSVerifier.

    - Seller posts a listing bound to a PENDING check_id on DNSVerifier and locks a >= 20% GEN bond.
    - Buyer locks the exact purchase price in GEN (LISTED -> FUNDED).
    - Once DNSVerifier seals the handover check, settle_handover() reads the verdict synchronously:
        * VERIFIED -> Seller receives purchase price + full seller bond via pull-payment ledger.
        * NOT_PROPAGATED / RESOLVER_CONFLICT / CLAUSE_FAILED -> Buyer receives 100% purchase price
          refund PLUS 50% slash of Seller's performance bond; Seller receives remaining bond.
    - Enforces strict conservation invariant and checks-effects-interactions pull-payment withdrawals.
    """

    owner: Address
    verifier: Address
    deal_counter: u256
    total_deposited_wei: u256
    total_withdrawn_wei: u256
    total_locked_wei: u256
    total_withdrawable_wei: u256
    deals: TreeMap[str, str]
    deal_ids: DynArray[str]
    withdrawable: TreeMap[Address, u256]

    def __init__(self, verifier_address: str):
        self.owner = gl.message.sender_address
        self.verifier = Address(verifier_address)
        self.deal_counter = u256(0)
        self.total_deposited_wei = u256(0)
        self.total_withdrawn_wei = u256(0)
        self.total_locked_wei = u256(0)
        self.total_withdrawable_wei = u256(0)

    def _read_verifier_check(self, check_id: str) -> dict:
        raw = gl.get_contract_at(self.verifier).view().get_check_json(check_id)
        if not raw:
            raise ValueError(f"DNSVerifier check not found: {check_id}")
        return json.loads(raw)

    def _credit(self, recipient: Address, amount_wei: int) -> None:
        if amount_wei <= 0:
            return
        prev = int(self.withdrawable.get(recipient, u256(0)))
        self.withdrawable[recipient] = u256(prev + amount_wei)
        self.total_withdrawable_wei = u256(int(self.total_withdrawable_wei) + amount_wei)

    @gl.public.write.payable
    def create_listing(
        self,
        check_id: str,
        price_wei: int,
        designated_buyer: str = "",
    ) -> str:
        """Seller creates an escrow listing bound to a PENDING DNSVerifier check and locks >= 20% bond."""
        if price_wei <= 0:
            raise ValueError("price_wei must be strictly positive")
        min_bond = (int(price_wei) * MIN_BOND_BPS + 9999) // 10_000
        bond_wei = int(gl.message.value)
        if bond_wei < min_bond:
            raise ValueError(f"Seller bond {bond_wei} wei is below required 20% minimum ({min_bond} wei)")

        clean_buyer = designated_buyer.strip()
        if clean_buyer and not re.match(r"^0x[0-9a-fA-F]{40}$", clean_buyer):
            raise ValueError("designated_buyer must be empty or a valid 0x EVM address")

        seller = str(gl.message.sender_address)
        if clean_buyer and clean_buyer.lower() == seller.lower():
            raise ValueError("Seller cannot be designated_buyer")

        check = self._read_verifier_check(check_id)
        if check.get("status") != "PENDING":
            raise ValueError(f"Check {check_id} must be PENDING when listing (got {check.get('status')})")

        self.deal_counter = u256(int(self.deal_counter) + 1)
        deal_id = f"DL-{int(self.deal_counter):04d}"

        deal = {
            "deal_id": deal_id,
            "check_id": check_id,
            "domain": check["domain"],
            "record_type": check["record_type"],
            "expected_token": check["expected_token"],
            "seller": seller,
            "buyer": clean_buyer,
            "price_wei": int(price_wei),
            "seller_bond_wei": bond_wei,
            "status": "LISTED",
            "seller_payout_wei": 0,
            "buyer_payout_wei": 0,
            "settlement_digest": "",
        }
        self.deals[deal_id] = canonical_json(deal)
        self.deal_ids.append(deal_id)

        self.total_deposited_wei = u256(int(self.total_deposited_wei) + bond_wei)
        self.total_locked_wei = u256(int(self.total_locked_wei) + bond_wei)
        return deal_id

    @gl.public.write.payable
    def fund_escrow(self, deal_id: str) -> str:
        """Buyer locks exact purchase price in native GEN into escrow."""
        raw = self.deals.get(deal_id, "")
        if not raw:
            raise ValueError(f"Deal not found: {deal_id}")
        deal = json.loads(raw)
        if deal["status"] != "LISTED":
            raise ValueError(f"Deal {deal_id} is not LISTED ({deal['status']})")

        buyer = str(gl.message.sender_address)
        if buyer.lower() == deal["seller"].lower():
            raise ValueError("Seller cannot fund own escrow listing")
        if deal["buyer"] and deal["buyer"].lower() != buyer.lower():
            raise ValueError("Only the designated buyer wallet can fund this deal")

        # Prevent funding after check already sealed
        check = self._read_verifier_check(deal["check_id"])
        if check.get("status") != "PENDING":
            raise ValueError(f"Cannot fund deal: verifier check {deal['check_id']} is already {check.get('status')}")

        sent_wei = int(gl.message.value)
        if sent_wei != int(deal["price_wei"]):
            raise ValueError(f"Must send exact price_wei ({deal['price_wei']} wei), got {sent_wei}")

        deal["buyer"] = buyer
        deal["status"] = "FUNDED"
        self.deals[deal_id] = canonical_json(deal)

        self.total_deposited_wei = u256(int(self.total_deposited_wei) + sent_wei)
        self.total_locked_wei = u256(int(self.total_locked_wei) + sent_wei)
        return "FUNDED"

    @gl.public.write
    def cancel_unfunded(self, deal_id: str) -> str:
        """Seller cancels an unfunded LISTED deal and reclaims full seller bond into pull-payment ledger."""
        raw = self.deals.get(deal_id, "")
        if not raw:
            raise ValueError(f"Deal not found: {deal_id}")
        deal = json.loads(raw)
        if deal["status"] != "LISTED":
            raise ValueError("Only unfunded LISTED deals can be cancelled")
        caller = str(gl.message.sender_address)
        if caller.lower() != deal["seller"].lower():
            raise ValueError("Only the seller can cancel an unfunded listing")

        bond = int(deal["seller_bond_wei"])
        deal["status"] = "CANCELLED"
        deal["seller_payout_wei"] = bond
        deal["settlement_digest"] = sha256_hex(canonical_json(deal))
        self.deals[deal_id] = canonical_json(deal)

        self.total_locked_wei = u256(int(self.total_locked_wei) - bond)
        self._credit(Address(deal["seller"]), bond)
        return "CANCELLED"

    @gl.public.write
    def settle_handover(self, deal_id: str) -> str:
        """
        Settle a FUNDED deal against the finalized DNSVerifier check:
        - VERIFIED -> Seller receives price + full bond.
        - NOT_PROPAGATED / RESOLVER_CONFLICT / CLAUSE_FAILED -> Buyer receives price + 50% bond slash;
          Seller receives remaining 50% bond.
        - RESOLVER_UNAVAILABLE -> No-fault refund (Buyer gets price, Seller gets full bond).
        """
        raw = self.deals.get(deal_id, "")
        if not raw:
            raise ValueError(f"Deal not found: {deal_id}")
        deal = json.loads(raw)
        if deal["status"] != "FUNDED":
            raise ValueError(f"Deal {deal_id} is not FUNDED ({deal['status']})")

        check = self._read_verifier_check(deal["check_id"])
        check_status = check.get("status", "PENDING")
        if check_status == "PENDING":
            raise ValueError(f"DNSVerifier check {deal['check_id']} is still PENDING")

        price = int(deal["price_wei"])
        bond = int(deal["seller_bond_wei"])
        total_deal_wei = price + bond

        if check_status == "VERIFIED":
            seller_pay = price + bond
            buyer_pay = 0
            new_status = "COMPLETED"
        elif check_status == "RESOLVER_UNAVAILABLE":
            seller_pay = bond
            buyer_pay = price
            new_status = "REFUNDED_NO_FAULT"
        else:
            slash = (bond * SLASH_BOND_BPS) // 10_000
            buyer_pay = price + slash
            seller_pay = bond - slash
            new_status = "DEFAULTED_SLASHED"

        deal["status"] = new_status
        deal["verifier_status"] = check_status
        deal["verifier_digest"] = check.get("verification_digest", "")
        deal["seller_payout_wei"] = seller_pay
        deal["buyer_payout_wei"] = buyer_pay
        deal["settlement_digest"] = sha256_hex(canonical_json(deal))
        self.deals[deal_id] = canonical_json(deal)

        self.total_locked_wei = u256(int(self.total_locked_wei) - total_deal_wei)
        self._credit(Address(deal["seller"]), seller_pay)
        self._credit(Address(deal["buyer"]), buyer_pay)
        return new_status

    @gl.public.write
    def withdraw(self) -> int:
        """Pull-payment withdrawal: checks-effects-interactions via _Wallet.emit_transfer."""
        caller = gl.message.sender_address
        amount_wei = int(self.withdrawable.get(caller, u256(0)))
        if amount_wei <= 0:
            raise ValueError("No withdrawable balance for caller")

        self.withdrawable[caller] = u256(0)
        self.total_withdrawable_wei = u256(int(self.total_withdrawable_wei) - amount_wei)
        self.total_withdrawn_wei = u256(int(self.total_withdrawn_wei) + amount_wei)

        _Wallet(caller).emit_transfer(value=u256(amount_wei))
        return amount_wei

    @gl.public.view
    def get_deal(self, deal_id: str) -> typing.Any:
        raw = self.deals.get(deal_id, "")
        return json.loads(raw) if raw else {}

    @gl.public.view
    def list_deals(self) -> typing.Any:
        out = []
        for did in self.deal_ids:
            raw = self.deals.get(did, "")
            if raw:
                out.append(json.loads(raw))
        return out

    @gl.public.view
    def get_withdrawable(self, account: str) -> int:
        return int(self.withdrawable.get(Address(account), u256(0)))

    @gl.public.view
    def get_accounting_invariant(self) -> typing.Any:
        deposited = int(self.total_deposited_wei)
        withdrawn = int(self.total_withdrawn_wei)
        locked = int(self.total_locked_wei)
        pending_withdraw = int(self.total_withdrawable_wei)
        return {
            "verifier": str(self.verifier),
            "deal_count": int(self.deal_counter),
            "total_deposited_wei": deposited,
            "total_withdrawn_wei": withdrawn,
            "total_locked_wei": locked,
            "total_withdrawable_wei": pending_withdraw,
            "invariant_balanced": (deposited - withdrawn) == (locked + pending_withdraw),
        }
