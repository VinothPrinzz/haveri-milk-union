import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";

export interface StatementRow {
  id: string;
  date: string; // YYYY-MM-DD
  kind: "invoice" | "payment" | "topup" | "refund" | "adjustment";
  voucherNo: string | null;
  particulars: string | null;
  type: "debit" | "credit";
  amount: number;
  mode: string | null;
  /** Positive = in funds (Cr), negative = owes the union (Dr). */
  balanceAfter: number;
}

export interface DealerStatement {
  period: { from: string; to: string };
  openingBalance: number;
  totals: {
    invoices: number;
    payments: number;
    topups: number;
    refunds: number;
    adjustmentsDr: number;
    adjustmentsCr: number;
    debits: number;
    credits: number;
    closingBalance: number;
  };
  rows: StatementRow[];
}

/** The dealer's statement of account for a period (GET /api/v1/dealer/statement). */
export function useStatement(from: string, to: string) {
  return useQuery({
    queryKey: ["dealer", "statement", from, to],
    queryFn: () => api.get<DealerStatement>("/api/v1/dealer/statement", { from, to }),
    staleTime: 60_000,
  });
}
