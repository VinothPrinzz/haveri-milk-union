// apps/web/src/lib/agencyTypes.ts
// The union's agency classification (dealers.agency_type, migration 0088).
// Independent of the customer Type (Retail-Dealer / Credit Inst-… ), which
// drives pricing. Order here is the order shown in pickers.
export const AGENCY_TYPES = [
  { value: "day_counter",        label: "Day Counter" },
  { value: "agent",              label: "Agent" },
  { value: "parlour",            label: "Parlour" },
  { value: "franchise",          label: "Franchise" },
  { value: "credit_institution", label: "Credit Institution" },
  { value: "others",             label: "Others" },
] as const;

export type AgencyType = (typeof AGENCY_TYPES)[number]["value"];

export const agencyTypeLabel = (v: string | null | undefined): string =>
  AGENCY_TYPES.find(t => t.value === v)?.label ?? (v ?? "");
