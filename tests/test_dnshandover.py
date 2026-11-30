from contextlib import contextmanager
import importlib.util
import json
import sys
import types
from pathlib import Path


@contextmanager
def raises(expected_exc):
    try:
        yield
    except expected_exc:
        return
    raise AssertionError(f"Expected {expected_exc.__name__} to be raised")


def load_dnshandover_env(url_responses=None, llm_outputs=None):
    genlayer_mod = types.ModuleType("genlayer")

    class _MockContract:
        pass

    class _MockTreeMap(dict):
        def __class_getitem__(cls, item):
            return cls

    class _MockDynArray(list):
        def __class_getitem__(cls, item):
            return cls

    class _MockAddress(str):
        pass

    class _MockU256(int):
        pass

    class _MockResponse:
        def __init__(self, status, body_str):
            self.status = status
            self.body = body_str.encode("utf-8")

    state = {
        "sender": "0x1111111111111111111111111111111111111111",
        "value": 0,
        "url_responses": dict(url_responses or {}),
        "llm_outputs": list(llm_outputs or []),
        "contracts": {},
        "transfers": [],
    }

    def mock_get(url):
        entry = state["url_responses"].get(url)
        if entry is None:
            return _MockResponse(404, "not found")
        return _MockResponse(entry[0], entry[1])

    def mock_prompt(prompt):
        if state["llm_outputs"]:
            return state["llm_outputs"].pop(0)
        return "[]"

    class _ContractProxy:
        def __init__(self, addr):
            self.addr = str(addr)

        def view(self):
            return state["contracts"][self.addr]

        def emit_transfer(self, value, on="finalized"):
            state["transfers"].append((self.addr, int(value), on))

    class _PublicNs:
        def __init__(self):
            self.view = lambda fn: fn

        @property
        def write(self):
            def _dec(fn):
                return fn
            _dec.payable = lambda fn: fn
            return _dec

    gl_ns = types.SimpleNamespace()
    gl_ns.Contract = _MockContract
    gl_ns.public = _PublicNs()
    gl_ns.message = types.SimpleNamespace(
        sender_address=_MockAddress(state["sender"]),
        value=_MockU256(0),
    )
    gl_ns.nondet = types.SimpleNamespace(
        web=types.SimpleNamespace(get=mock_get),
        exec_prompt=mock_prompt,
    )
    gl_ns.eq_principle = types.SimpleNamespace(strict_eq=lambda fn: fn())
    gl_ns.get_contract_at = lambda addr: _ContractProxy(addr)
    gl_ns.evm = types.SimpleNamespace(
        contract_interface=lambda cls: (lambda addr: _ContractProxy(addr))
    )

    genlayer_mod.gl = gl_ns
    genlayer_mod.TreeMap = _MockTreeMap
    genlayer_mod.DynArray = _MockDynArray
    genlayer_mod.Address = _MockAddress
    genlayer_mod.u256 = _MockU256
    sys.modules["genlayer"] = genlayer_mod

    root = Path(__file__).resolve().parents[1] / "contracts"
    spec_v = importlib.util.spec_from_file_location("dns_verifier_mod", root / "dns_verifier.py")
    v_mod = importlib.util.module_from_spec(spec_v)
    spec_v.loader.exec_module(v_mod)

    spec_e = importlib.util.spec_from_file_location("domain_escrow_mod", root / "domain_escrow.py")
    e_mod = importlib.util.module_from_spec(spec_e)
    spec_e.loader.exec_module(e_mod)

    verifier = v_mod.DNSVerifier()
    verifier.checks = {}
    verifier.check_ids = []
    v_addr = "0x00000000000000000000000000000000000000BB"
    state["contracts"][v_addr] = verifier

    escrow = e_mod.DomainEscrow(v_addr)
    escrow.deals = {}
    escrow.deal_ids = []
    escrow.withdrawable = {}

    def set_caller(addr, value_wei=0):
        gl_ns.message.sender_address = _MockAddress(addr)
        gl_ns.message.value = _MockU256(value_wei)

    return v_mod, e_mod, verifier, escrow, state, set_caller


DOH_HIT = json.dumps({"Status": 0, "Answer": [{"name": "example.com.", "type": 16, "data": '"v=spf1 genlayer-handover=abc123"'}]})
DOH_MISS = json.dumps({"Status": 0, "Answer": [{"name": "example.com.", "type": 16, "data": '"v=spf1 unrelated"'}]})


def test_verified_handover_pays_seller_and_returns_bond():
    urls = {
        "https://dns.google/resolve?name=example.com&type=TXT": (200, DOH_HIT),
        "https://dns.alidns.com/resolve?name=example.com&type=TXT": (200, DOH_HIT),
    }
    _, _, verifier, escrow, state, set_caller = load_dnshandover_env(urls)
    seller = "0x1111111111111111111111111111111111111111"
    buyer = "0x2222222222222222222222222222222222222222"

    set_caller(seller)
    cid = verifier.register_check("example.com", "TXT", "genlayer-handover=abc123")

    # Bond below 20% rejected
    set_caller(seller, 10**17)
    with raises(ValueError):
        escrow.create_listing(cid, 10**18, buyer)

    # Valid 0.2 GEN bond for 1.0 GEN price
    set_caller(seller, 2 * 10**17)
    did = escrow.create_listing(cid, 10**18, buyer)

    # Wrong buyer rejected
    set_caller("0x3333333333333333333333333333333333333333", 10**18)
    with raises(ValueError):
        escrow.fund_escrow(did)

    # Designated buyer funds exact 1.0 GEN
    set_caller(buyer, 10**18)
    assert escrow.fund_escrow(did) == "FUNDED"

    # Cannot cancel once funded
    set_caller(seller)
    with raises(ValueError):
        escrow.cancel_unfunded(did)

    # Verify DNS on both resolvers and settle
    assert verifier.verify_dns_handover(cid) == "VERIFIED"
    assert escrow.settle_handover(did) == "COMPLETED"
    assert escrow.get_withdrawable(seller) == 12 * 10**17
    assert escrow.get_withdrawable(buyer) == 0

    # Double settle rejected
    with raises(ValueError):
        escrow.settle_handover(did)

    set_caller(seller)
    assert escrow.withdraw() == 12 * 10**17
    assert len(state["transfers"]) == 1
    assert escrow.get_accounting_invariant()["invariant_balanced"] is True


def test_failed_handover_slashes_seller_bond_and_compensates_buyer():
    urls = {
        "https://dns.google/resolve?name=example.com&type=TXT": (200, DOH_MISS),
        "https://dns.alidns.com/resolve?name=example.com&type=TXT": (200, DOH_MISS),
    }
    _, _, verifier, escrow, _, set_caller = load_dnshandover_env(urls)
    seller = "0x1111111111111111111111111111111111111111"
    buyer = "0x2222222222222222222222222222222222222222"

    set_caller(seller)
    cid = verifier.register_check("example.com", "TXT", "genlayer-handover=missing")
    set_caller(seller, 4 * 10**17)
    did = escrow.create_listing(cid, 10**18, "")
    set_caller(buyer, 10**18)
    escrow.fund_escrow(did)

    assert verifier.verify_dns_handover(cid) == "NOT_PROPAGATED"
    assert escrow.settle_handover(did) == "DEFAULTED_SLASHED"
    # Buyer gets 1.0 GEN price + 50% of 0.4 GEN bond = 1.2 GEN; Seller gets 0.2 GEN back
    assert escrow.get_withdrawable(buyer) == 12 * 10**17
    assert escrow.get_withdrawable(seller) == 2 * 10**17
    assert escrow.get_accounting_invariant()["invariant_balanced"] is True


def test_resolver_conflict_fails_closed_and_bilateral_clause_order_swap():
    # Conflict between Google and AliDNS
    urls_conflict = {
        "https://dns.google/resolve?name=example.com&type=TXT": (200, DOH_HIT),
        "https://dns.alidns.com/resolve?name=example.com&type=TXT": (200, DOH_MISS),
    }
    _, _, v_conf, _, _, set_caller = load_dnshandover_env(urls_conflict)
    set_caller("0x1111111111111111111111111111111111111111")
    cid = v_conf.register_check("example.com", "TXT", "genlayer-handover=abc123")
    assert v_conf.verify_dns_handover(cid) == "RESOLVER_CONFLICT"

    # Bilateral clause check: forward says [True, True], reversed says [False, True] -> intersection misses clause 1
    urls_page = {
        "https://dns.google/resolve?name=example.com&type=TXT": (200, DOH_HIT),
        "https://dns.alidns.com/resolve?name=example.com&type=TXT": (200, DOH_HIT),
        "https://example.com/about": (200, "<html><body>Official product page</body></html>"),
    }
    _, _, v_bi, _, _, set_caller2 = load_dnshandover_env(
        urls_page,
        llm_outputs=["[true, true]", "[false, true]"],
    )
    set_caller2("0x1111111111111111111111111111111111111111")
    cid2 = v_bi.register_check(
        "example.com",
        "TXT",
        "genlayer-handover=abc123",
        "https://example.com/about",
        json.dumps(["Shows official brand", "No parked ad page"]),
    )
    assert v_bi.verify_dns_handover(cid2) == "CLAUSE_FAILED"


def test_cancel_unfunded_and_resolver_unavailable_no_fault_refund():
    urls = {
        "https://dns.google/resolve?name=example.com&type=TXT": (503, "err"),
        "https://dns.alidns.com/resolve?name=example.com&type=TXT": (200, DOH_HIT),
    }
    _, _, verifier, escrow, _, set_caller = load_dnshandover_env(urls)
    seller = "0x1111111111111111111111111111111111111111"
    buyer = "0x2222222222222222222222222222222222222222"

    # Unfunded cancel returns 100% bond to seller
    set_caller(seller)
    cid1 = verifier.register_check("example.com", "TXT", "tok1")
    set_caller(seller, 2 * 10**17)
    did1 = escrow.create_listing(cid1, 10**18, "")
    set_caller(seller)
    assert escrow.cancel_unfunded(did1) == "CANCELLED"
    assert escrow.get_withdrawable(seller) == 2 * 10**17

    # Resolver outage triggers no-fault refund (no slash!)
    cid2 = verifier.register_check("example.com", "TXT", "tok2")
    set_caller(seller, 2 * 10**17)
    did2 = escrow.create_listing(cid2, 10**18, "")
    set_caller(buyer, 10**18)
    escrow.fund_escrow(did2)
    assert verifier.verify_dns_handover(cid2) == "RESOLVER_UNAVAILABLE"
    assert escrow.settle_handover(did2) == "REFUNDED_NO_FAULT"
    assert escrow.get_withdrawable(buyer) == 10**18
    assert escrow.get_withdrawable(seller) == 4 * 10**17
    assert escrow.get_accounting_invariant()["invariant_balanced"] is True


if __name__ == "__main__":
    passed = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print(f"PASS {name}")
            passed += 1
    print(f"\nAll {passed} DNSHandover tests passed.")
