import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "DNSHandover — Trustless Domain & Web-Asset Escrow on GenLayer",
  description:
    "Dual-resolver DoH (Google + AliDNS) domain handover escrow with native GEN seller bonds, slashing, and pull-payment ledger on GenLayer.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="antialiased">{children}</body>
    </html>
  );
}
