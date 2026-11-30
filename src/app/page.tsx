"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Coins,
  ExternalLink,
  Globe,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  Wallet,
} from "lucide-react";
import {
  connectInjectedWallet,
  createTempRole,
  formatError,
  formatGen,
  fundStudioAccount,
  getNativeBalanceWei,
  isValidAddress,
  NetworkKey,
  parseGenToWei,
  readContractView,
  RoleSigner,
  TxLifecycleState,
  writeWithSigner,
} from "@/lib/genlayer";

const DEFAULT_VERIFIER = (process.env.NEXT_PUBLIC_DNS_VERIFIER_ADDRESS ||
  "0x18bf1ac992b0F439A824CcE984B21B5a170d8C38") as `0x${string}`;
const DEFAULT_ESCROW = (process.env.NEXT_PUBLIC_DOMAIN_ESCROW_ADDRESS ||
  "0xF3599ACA9C91539997fa957C1Ee0DAd14faC8A95") as `0x${string}`;

interface DNSCheck {
  check_id: string;
  domain: string;
  record_type: string;
  expected_token: string;
  status: string;
  reason: string;
  verification_digest: string;
}

interface DealRecord {
  deal_id: string;
  check_id: string;
  domain: string;
  record_type: string;
  expected_token: string;
  seller: string;
  buyer: string;
  price_wei: string | number;
  seller_bond_wei: string | number;
  status: string;
  verifier_status?: string;
  seller_payout_wei: string | number;
  buyer_payout_wei: string | number;
  settlement_digest: string;
}

interface Invariant {
  verifier: string;
  deal_count: number;
  total_deposited_wei: string | number;
  total_withdrawn_wei: string | number;
  total_locked_wei: string | number;
  total_withdrawable_wei: string | number;
  invariant_balanced: boolean;
}

export default function DNSHandoverPage() {
  const [network] = useState<NetworkKey>("studionet");
  const [verifierAddr, setVerifierAddr] = useState<string>(DEFAULT_VERIFIER);
  const [escrowAddr, setEscrowAddr] = useState<string>(DEFAULT_ESCROW);

  const [roles, setRoles] = useState<RoleSigner[]>([]);
  const [activeRoleId, setActiveRoleId] = useState<string>("seller");
  const [nativeBalances, setNativeBalances] = useState<Record<string, bigint>>({});
  const [withdrawableBalances, setWithdrawableBalances] = useState<Record<string, bigint>>({});

  const [checks, setChecks] = useState<DNSCheck[]>([]);
  const [deals, setDeals] = useState<DealRecord[]>([]);
  const [invariant, setInvariant] = useState<Invariant | null>(null);
  const [loading, setLoading] = useState(false);

  const [txState, setTxState] = useState<TxLifecycleState>({
    stage: "idle",
    action: "",
    message: "Switch between Seller and Buyer temporary accounts (or connect wallet) to test live DNS handover escrow.",
  });

  // Create Listing form
  const [domain, setDomain] = useState("github.com");
  const [recordType, setRecordType] = useState<"TXT" | "NS" | "A" | "CNAME">("TXT");
  const [expectedToken, setExpectedToken] = useState("v=spf1");
  const [priceGen, setPriceGen] = useState("0.5");
  const [bondGen, setBondGen] = useState("0.1");
  const [designatedBuyer, setDesignatedBuyer] = useState("");

  // Live DoH preview
  const [preview, setPreview] = useState<Record<string, unknown> | null>(null);
  const [previewing, setPreviewing] = useState(false);

  useEffect(() => {
    setRoles([
      createTempRole("seller", "Seller (Temp)", "dnshandover"),
      createTempRole("buyer", "Buyer (Temp)", "dnshandover"),
    ]);
  }, []);

  const activeSigner = roles.find((r) => r.id === activeRoleId) || roles[0] || null;

  const refreshAll = useCallback(async () => {
    if (!isValidAddress(verifierAddr) || !isValidAddress(escrowAddr)) return;
    setLoading(true);
    try {
      const [cks, dls, inv] = await Promise.all([
        readContractView<DNSCheck[]>(network, verifierAddr, "list_checks"),
        readContractView<DealRecord[]>(network, escrowAddr, "list_deals"),
        readContractView<Invariant>(network, escrowAddr, "get_accounting_invariant"),
      ]);
      setChecks(Array.isArray(cks) ? cks : []);
      setDeals(Array.isArray(dls) ? dls : []);
      setInvariant(inv || null);

      if (roles.length > 0) {
        const nm: Record<string, bigint> = {};
        const wm: Record<string, bigint> = {};
        await Promise.all(
          roles.map(async (r) => {
            const [nb, wb] = await Promise.all([
              getNativeBalanceWei(r.address),
              readContractView<string | number>(network, escrowAddr, "get_withdrawable", [r.address]),
            ]);
            nm[r.id] = nb;
            wm[r.id] = BigInt(wb || 0);
          })
        );
        setNativeBalances(nm);
        setWithdrawableBalances(wm);
      }
    } catch (err) {
      setTxState({ stage: "error", action: "Sync", message: formatError(err) });
    } finally {
      setLoading(false);
    }
  }, [network, verifierAddr, escrowAddr, roles]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  async function handleFundRole(role: RoleSigner) {
    setTxState({ stage: "preparing", action: `Fund ${role.label}`, message: `Funding ${role.address} with 25 test GEN...` });
    try {
      const bal = await fundStudioAccount(role.address, 25);
      setNativeBalances((p) => ({ ...p, [role.id]: bal }));
      setTxState({ stage: "finalized", action: `Fund ${role.label}`, message: `Funded! Balance: ${formatGen(bal)}` });
    } catch (err) {
      setTxState({ stage: "error", action: "Faucet", message: formatError(err) });
    }
  }

  async function handleConnectWallet() {
    try {
      const w = await connectInjectedWallet();
      setRoles((p) => [...p.filter((r) => r.id !== "wallet"), w]);
      setActiveRoleId("wallet");
    } catch (err) {
      setTxState({ stage: "error", action: "Connect Wallet", message: formatError(err) });
    }
  }

  async function handleCreateListing() {
    if (!activeSigner || !isValidAddress(verifierAddr) || !isValidAddress(escrowAddr)) return;
    try {
      await writeWithSigner({
        network,
        contractAddress: verifierAddr,
        signer: activeSigner,
        functionName: "register_check",
        args: [domain, recordType, expectedToken, "", "[]"],
        actionLabel: "Step 1/2: Register DNSVerifier Check",
        onProgress: setTxState,
      });
      const updated = await readContractView<DNSCheck[]>(network, verifierAddr, "list_checks");
      const latest = updated[updated.length - 1];
      if (!latest) throw new Error("Failed to locate newly registered DNS check");

      await writeWithSigner({
        network,
        contractAddress: escrowAddr,
        signer: activeSigner,
        functionName: "create_listing",
        args: [latest.check_id, parseGenToWei(priceGen), designatedBuyer.trim()],
        valueWei: parseGenToWei(bondGen),
        actionLabel: `Step 2/2: Create Listing & Lock ${bondGen} GEN Bond`,
        onProgress: setTxState,
      });
      await refreshAll();
    } catch (err) {
      setTxState({ stage: "error", action: "Create Listing", message: formatError(err) });
    }
  }

  async function runAction(address: `0x${string}`, fn: string, args: unknown[], valueWei: bigint, label: string) {
    if (!activeSigner) return;
    try {
      await writeWithSigner({
        network,
        contractAddress: address,
        signer: activeSigner,
        functionName: fn,
        args,
        valueWei,
        actionLabel: label,
        onProgress: setTxState,
      });
      await refreshAll();
    } catch (err) {
      setTxState({ stage: "error", action: label, message: formatError(err) });
    }
  }

  async function handlePreviewDns() {
    setPreviewing(true);
    try {
      const r = await fetch(
        `/api/dns-preview?domain=${encodeURIComponent(domain)}&type=${encodeURIComponent(recordType)}&token=${encodeURIComponent(expectedToken)}`
      );
      setPreview((await r.json()) as Record<string, unknown>);
    } finally {
      setPreviewing(false);
    }
  }

  const badge = (st: string) => {
    switch (st) {
      case "LISTED":
        return "bg-cyan-500/15 text-cyan-300 border-cyan-500/40";
      case "FUNDED":
        return "bg-amber-500/15 text-amber-300 border-amber-500/40";
      case "COMPLETED":
      case "VERIFIED":
        return "bg-emerald-500/15 text-emerald-300 border-emerald-500/40";
      case "DEFAULTED_SLASHED":
      case "NOT_PROPAGATED":
        return "bg-rose-500/15 text-rose-300 border-rose-500/40";
      default:
        return "bg-slate-500/15 text-slate-300 border-slate-500/40";
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-950/90 backdrop-blur sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-500 to-cyan-500 flex items-center justify-center text-white font-black">
              DH
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg font-bold text-white">DNSHandover</h1>
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                  Trustless Domain Escrow
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Dual-Resolver DoH (Google + AliDNS) Verification · Native GEN Seller Bonds, Slashing &amp; Pull-Payment Ledger
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <button
              onClick={() => void refreshAll()}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 hover:border-slate-500 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              Sync Chain
            </button>
            <button
              onClick={() => void handleConnectWallet()}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-white font-semibold cursor-pointer"
            >
              <Wallet className="w-3.5 h-3.5" />
              Connect Wallet
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6">
        {/* Contract Cards & Invariant */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5 space-y-1">
            <div className="text-slate-400 flex items-center justify-between">
              <span>DNSVerifier (StudioNet)</span>
              <a
                href={`https://explorer-studio.genlayer.com/address/${verifierAddr}`}
                target="_blank"
                rel="noreferrer"
                className="text-cyan-400 hover:underline inline-flex items-center gap-1"
              >
                Explorer <ExternalLink className="w-3 h-3" />
              </a>
            </div>
            <input
              value={verifierAddr}
              onChange={(e) => setVerifierAddr(e.target.value.trim())}
              className="w-full font-mono text-[11px] bg-slate-950 border border-slate-800 rounded px-2 py-1 text-slate-200"
            />
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5 space-y-1">
            <div className="text-slate-400 flex items-center justify-between">
              <span>DomainEscrow (StudioNet)</span>
              <a
                href={`https://explorer-studio.genlayer.com/address/${escrowAddr}`}
                target="_blank"
                rel="noreferrer"
                className="text-cyan-400 hover:underline inline-flex items-center gap-1"
              >
                Explorer <ExternalLink className="w-3 h-3" />
              </a>
            </div>
            <input
              value={escrowAddr}
              onChange={(e) => setEscrowAddr(e.target.value.trim())}
              className="w-full font-mono text-[11px] bg-slate-950 border border-slate-800 rounded px-2 py-1 text-slate-200"
            />
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5 space-y-1">
            <div className="text-slate-400">Escrow GEN Accounting</div>
            <div className="font-mono text-sm font-bold text-white">
              {invariant ? formatGen(invariant.total_deposited_wei) : "—"} deposited
            </div>
            <div className="text-[11px] text-slate-400">
              Locked: {invariant ? formatGen(invariant.total_locked_wei) : "—"} · Withdrawn:{" "}
              {invariant ? formatGen(invariant.total_withdrawn_wei) : "—"}
            </div>
          </div>
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/20 p-3.5 space-y-1">
            <div className="text-emerald-300 flex items-center gap-1.5 font-semibold">
              <ShieldCheck className="w-4 h-4" /> Wei Conservation Invariant
            </div>
            <div className="font-mono text-sm font-bold text-emerald-200">
              {invariant?.invariant_balanced ? "BALANCED (0 wei leak)" : "Syncing..."}
            </div>
            <div className="text-[11px] text-slate-400">
              Pending Pull-Withdrawals: {invariant ? formatGen(invariant.total_withdrawable_wei) : "—"}
            </div>
          </div>
        </div>

        {/* Multi-Role Temporary Accounts */}
        <section className="rounded-2xl border border-indigo-500/30 bg-slate-900/80 p-5 space-y-3">
          <h2 className="text-sm font-bold text-white flex items-center gap-2">
            <UserCheck className="w-4 h-4 text-indigo-400" />
            Zero-Friction Seller &amp; Buyer Temporary Accounts (Instant Test GEN)
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {roles.map((role) => {
              const selected = activeSigner?.id === role.id;
              const wd = withdrawableBalances[role.id] || 0n;
              return (
                <div
                  key={role.id}
                  className={`rounded-xl border p-3.5 text-xs space-y-2 ${
                    selected ? "border-indigo-400 bg-indigo-950/30" : "border-slate-800 bg-slate-950/70"
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-white">{role.label}</span>
                    <button
                      onClick={() => setActiveRoleId(role.id)}
                      className={`px-2 py-0.5 rounded text-[11px] font-semibold cursor-pointer ${
                        selected ? "bg-indigo-400 text-slate-950" : "bg-slate-800 text-slate-300 hover:bg-slate-700"
                      }`}
                    >
                      {selected ? "Active" : "Use Role"}
                    </button>
                  </div>
                  <div className="font-mono text-[11px] text-slate-400">
                    {role.address.slice(0, 10)}...{role.address.slice(-6)}
                  </div>
                  <div className="flex justify-between text-[11px]">
                    <span className="text-slate-400">Wallet GEN:</span>
                    <span className="font-mono text-slate-200">{formatGen(nativeBalances[role.id] || 0n)}</span>
                  </div>
                  <div className="flex justify-between text-[11px]">
                    <span className="text-emerald-400">Pull-Payment Ledger:</span>
                    <span className="font-mono font-semibold text-emerald-300">{formatGen(wd)}</span>
                  </div>
                  <div className="flex gap-2 pt-1">
                    <button
                      onClick={() => void handleFundRole(role)}
                      className="flex-1 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 font-semibold cursor-pointer"
                    >
                      Get 25 Test GEN
                    </button>
                    {wd > 0n && (
                      <button
                        onClick={() => {
                          setActiveRoleId(role.id);
                          void writeWithSigner({
                            network,
                            contractAddress: escrowAddr as `0x${string}`,
                            signer: role,
                            functionName: "withdraw",
                            args: [],
                            actionLabel: `${role.label}: Withdraw GEN`,
                            onProgress: setTxState,
                          }).then(() => refreshAll());
                        }}
                        className="flex-1 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold cursor-pointer"
                      >
                        Withdraw
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Status Banner */}
        <div
          className={`rounded-xl border px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-2 ${
            txState.stage === "error"
              ? "border-rose-500/40 bg-rose-950/30 text-rose-200"
              : txState.stage === "finalized"
              ? "border-emerald-500/40 bg-emerald-950/30 text-emerald-200"
              : "border-slate-800 bg-slate-900/70 text-slate-200"
          }`}
        >
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 shrink-0" />
            <span className="font-semibold">{txState.action || "Ready"}:</span>
            <span>{txState.message}</span>
          </div>
          {txState.hash && (
            <a
              href={`https://explorer-studio.genlayer.com/tx/${txState.hash}`}
              target="_blank"
              rel="noreferrer"
              className="font-mono text-cyan-300 hover:underline inline-flex items-center gap-1"
            >
              {txState.hash.slice(0, 12)}... <ExternalLink className="w-3 h-3" />
            </a>
          )}
        </div>

        {/* Create Listing + Live DoH Pre-Flight */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <Globe className="w-4 h-4 text-cyan-400" />
              1. Seller: Register DNS Handover &amp; Lock Performance Bond (≥ 20%)
            </h2>
            <div className="grid grid-cols-2 gap-3 text-xs">
              <label className="space-y-1">
                <span className="text-slate-400">Domain (FQDN)</span>
                <input
                  value={domain}
                  onChange={(e) => setDomain(e.target.value)}
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 font-mono text-slate-100"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">DNS Record Type</span>
                <select
                  value={recordType}
                  onChange={(e) => setRecordType(e.target.value as "TXT" | "NS" | "A" | "CNAME")}
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-slate-100"
                >
                  <option value="TXT">TXT (Verification Token)</option>
                  <option value="NS">NS (Nameserver Handover)</option>
                  <option value="CNAME">CNAME</option>
                  <option value="A">A</option>
                </select>
              </label>
            </div>
            <label className="block space-y-1 text-xs">
              <span className="text-slate-400">Expected DNS Record / Token</span>
              <input
                value={expectedToken}
                onChange={(e) => setExpectedToken(e.target.value)}
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 font-mono text-slate-100"
              />
            </label>
            <div className="grid grid-cols-3 gap-3 text-xs">
              <label className="space-y-1">
                <span className="text-slate-400">Price (GEN)</span>
                <input
                  value={priceGen}
                  onChange={(e) => setPriceGen(e.target.value)}
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 font-mono text-slate-100"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Seller Bond (≥20%)</span>
                <input
                  value={bondGen}
                  onChange={(e) => setBondGen(e.target.value)}
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 font-mono text-slate-100"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Buyer (opt)</span>
                <input
                  value={designatedBuyer}
                  onChange={(e) => setDesignatedBuyer(e.target.value)}
                  placeholder="blank = open"
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 font-mono text-slate-100"
                />
              </label>
            </div>
            <div className="flex gap-2">
              <button
                onClick={() => void handleCreateListing()}
                className="flex-1 py-2.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-bold cursor-pointer"
              >
                Create Listing &amp; Lock {bondGen} GEN Bond ({activeSigner?.label})
              </button>
              <button
                onClick={() => void handlePreviewDns()}
                className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer"
              >
                {previewing ? "..." : "Live DoH Pre-Flight"}
              </button>
            </div>
            {preview && (
              <pre className="rounded-lg bg-slate-950 border border-slate-800 p-3 text-[11px] font-mono text-cyan-300 overflow-x-auto max-h-48">
                {JSON.stringify(preview, null, 2)}
              </pre>
            )}
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-3 text-xs">
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-emerald-400" />
              Game-Theoretic Bond &amp; Settlement Rules
            </h2>
            <ul className="space-y-2 text-slate-300 list-disc pl-4">
              <li>
                <strong>Anti-Griefing Seller Bond:</strong> Sellers must lock at least <strong>20% of the sale price</strong> in native GEN when creating a listing.
              </li>
              <li>
                <strong>Dual-Resolver Consensus (`strict_eq`):</strong> GenLayer validators independently query both <code>dns.google/resolve</code> and <code>dns.alidns.com/resolve</code> and must reach exact agreement on propagation.
              </li>
              <li>
                <strong>VERIFIED Handover:</strong> Seller receives 100% of purchase price + full seller bond back via the pull-payment ledger.
              </li>
              <li>
                <strong>NOT_PROPAGATED / RESOLVER_CONFLICT:</strong> Buyer receives <strong>100% refund + 50% slash of seller&apos;s bond</strong> as compensation; seller reclaims the remaining 50% bond.
              </li>
              <li>
                <strong>Pull-Payment Isolation:</strong> Zero push transfers during settlement; every participant calls <code>withdraw()</code> using checks-effects-interactions via <code>_Wallet.emit_transfer</code>.
              </li>
            </ul>
          </div>
        </div>

        {/* Live Escrow Deals */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
          <h2 className="text-sm font-bold text-white flex items-center gap-2">
            <Coins className="w-4 h-4 text-emerald-400" />
            2. Live On-Chain Domain Escrow Deals ({deals.length})
          </h2>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {deals.map((d) => {
              const chk = checks.find((c) => c.check_id === d.check_id);
              return (
                <div key={d.deal_id} className="rounded-xl border border-slate-800 bg-slate-950/80 p-4 space-y-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="font-bold text-white font-mono">
                        {d.deal_id} · {d.domain} ({d.record_type})
                      </div>
                      <div className="font-mono text-[11px] text-slate-400">
                        Check: {d.check_id} ({chk?.status || "PENDING"}) · Token: <code>{d.expected_token}</code>
                      </div>
                    </div>
                    <span className={`px-2 py-0.5 rounded-full border font-semibold ${badge(d.status)}`}>
                      {d.status}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2 font-mono text-[11px] bg-slate-900/90 border border-slate-800 rounded-lg p-2.5">
                    <div>Price: {formatGen(d.price_wei)}</div>
                    <div>Seller Bond: {formatGen(d.seller_bond_wei)}</div>
                    <div>Seller Payout: {formatGen(d.seller_payout_wei)}</div>
                    <div>Buyer Payout: {formatGen(d.buyer_payout_wei)}</div>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {d.status === "LISTED" && (
                      <>
                        <button
                          onClick={() =>
                            void runAction(
                              escrowAddr as `0x${string}`,
                              "fund_escrow",
                              [d.deal_id],
                              BigInt(d.price_wei),
                              `Fund ${d.deal_id} (${formatGen(d.price_wei)})`
                            )
                          }
                          className="px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold cursor-pointer"
                        >
                          Buyer: Lock {formatGen(d.price_wei)} Escrow
                        </button>
                        <button
                          onClick={() =>
                            void runAction(escrowAddr as `0x${string}`, "cancel_unfunded", [d.deal_id], 0n, `Cancel ${d.deal_id}`)
                          }
                          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                        >
                          Seller: Cancel &amp; Reclaim Bond
                        </button>
                      </>
                    )}
                    {d.status === "FUNDED" && chk?.status === "PENDING" && (
                      <button
                        onClick={() =>
                          void runAction(
                            verifierAddr as `0x${string}`,
                            "verify_dns_handover",
                            [d.check_id],
                            0n,
                            `Verify ${d.check_id} on Google + AliDNS`
                          )
                        }
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-white font-semibold cursor-pointer"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" /> Run Dual-DoH Verification
                      </button>
                    )}
                    {d.status === "FUNDED" && chk && chk.status !== "PENDING" && (
                      <button
                        onClick={() =>
                          void runAction(escrowAddr as `0x${string}`, "settle_handover", [d.deal_id], 0n, `Settle ${d.deal_id}`)
                        }
                        className="px-3 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold cursor-pointer"
                      >
                        Settle Escrow ({chk.status})
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </main>
    </div>
  );
}
