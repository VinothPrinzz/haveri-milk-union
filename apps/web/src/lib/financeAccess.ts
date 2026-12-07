// apps/web/src/lib/financeAccess.ts
// Who may change anything in the Finance module: Finance (accountant) and
// super_admin. Mirrors finance.manage in apps/api/src/middleware/admin-auth.ts,
// which is strict there (the call_desk super role does not get it).
// Everyone else who can open Finance reads only.
import { useAuth } from "@/lib/auth";

export const FINANCE_EDIT_ROLES = new Set(["accountant", "super_admin"]);

export function useCanEditFinance(): boolean {
  const { user } = useAuth();
  return FINANCE_EDIT_ROLES.has(user?.role ?? "");
}

// Record Payment (Payments Overview) is also open to the Indent desk.
// Mirrors payments.record in admin-auth.ts.
export const PAYMENT_RECORD_ROLES = new Set(["accountant", "super_admin", "call_desk"]);

export function useCanRecordPayment(): boolean {
  const { user } = useAuth();
  return PAYMENT_RECORD_ROLES.has(user?.role ?? "");
}

// Finance-login-only actions (no super_admin): posting / reversing leakage
// incentive credit notes, and editing / deleting a payment receipt.
// Mirrors requireExactRole("accountant") on those API routes.
export function useIsFinanceUser(): boolean {
  const { user } = useAuth();
  return user?.role === "accountant";
}

export const FINANCE_READ_ONLY_NOTE = "You have read-only access. Only Finance users can make changes here.";
