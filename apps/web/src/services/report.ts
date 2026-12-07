import { get } from "@/lib/apiClient";

// ── Shared types ──
export interface ProductLite {
  id: string;
  reportAlias: string;
  sortOrder: number;
  /** Per-pack volume in the product's macro unit — present on reports that
   *  render quantities as Ltr (milk) / Kg (curd) instead of packet counts. */
  packSize?: number;
  /** Product unit (L / kg / ml / g / …); drives the Ltr/Kg conversion. */
  unit?: string;
}

/** Which rail a report reads: cash (the default), credit, or both. */
export type SaleType = "cash" | "credit" | "all";

export interface RouteLite {
  id: string;
  code: string;
  name: string;
}

// ═══════════════════════════════════════════════════════════════
// A1. Route Sheet
// ═══════════════════════════════════════════════════════════════
export interface RouteSheetAcrossProduct {
  id: string;
  code: string;
  reportAlias: string;
  category: string;
  packetsCrate: number;
  packSize: number;
  unit: string;
  abstractPosition: number;
}
 
export interface RouteSheetOtherProduct {
  id: string;
  code: string;
  reportAlias: string;
  category: string;
  packetsCrate: number;
  packSize: number;
  unit: string;
}
 
export interface RouteSheetCustomer {
  sl: number;
  id: string;
  code: string;
  name: string;
  isEmployee?: boolean;
  /** Short badge printed after the name (e.g. "EMP", or the adhoc source
   *  on the ADHOC route); falls back to "EMP" for employees. */
  tag?: string | null;
  /** Credit-institution customer (customer_type 'Credit Inst-*'): amount is
   *  billed monthly, shown as "(credit)" and excluded from the cash total. */
  isCredit?: boolean;
  acrossQty: Record<string, number>;
  othersText: string;
  othersQty: number;
  netAmount: number;
  crates: number;
  /** Loose packets over the whole crates shown (nearest-crate split). */
  cratePktPlus: number;
  /** Packets short of the whole crates shown (nearest-crate split). */
  cratePktMinus: number;
}

export interface RouteSheetAbstractItem {
  productId: string;
  alias: string;
  sortOrder: number;
  packetsCrate: number;
  packSize: number;
  unit: string;
  category: string;
  crates: number;
  packets: number;
  kgLtr: number;
  amount: number;
  pktPlus: number;
  pktMinus: number;
  /** Rate billed on this row (line total ÷ qty, GST included). */
  rate?: number | null;
  /** "old" / "new" when the product went out at more than one rate that day; else null. */
  rateLabel?: "old" | "new" | null;
  /** Second (or later) rate row of the same product: crates sit on the first row. */
  continued?: boolean;
  /** When the revision behind a split took effect (YYYY-MM-DD). */
  revisedOn?: string | null;
}
 
export interface RouteSheetAbstract {
  items: RouteSheetAbstractItem[];
  totals: {
    packets: number;
    kgLtr: number;
    amount: number;
    crates: number;
    pktPlus: number;
    pktMinus: number;
  };
}
 
export interface RouteSheetRoute {
  id: string;
  code: string;
  name: string;
  /** The ADHOC bucket: sales that named no route (no contractor, no times). */
  isAdhoc?: boolean;
  contractor: {
    id: string | null;
    name: string | null;
    vehicleNumber: string | null;
  };
  dispatchTime: string | null;
  batchName: string | null;
  batchCode: string | null;
  customers: RouteSheetCustomer[];
  totals: {
    acrossQty: Record<string, number>;
    othersQty: number;
    /** Cash total — excludes credit-institution customers. */
    netAmount: number;
    /** Sum of credit-institution customers' amounts (billed monthly). */
    creditAmount: number;
    crates: number;
    cratePktPlus: number;
    cratePktMinus: number;
    totalAcrossQty: number;
    totalAllQty: number;
  };
  abstract: RouteSheetAbstract;
}
 
export interface RouteSheetResponse {
  date: string;
  batch: {
    id: string;
    name: string;
    batchNumber: string | null;
    dispatchTime: string | null;
  } | null;
  acrossProducts: RouteSheetAcrossProduct[];
  otherProducts: RouteSheetOtherProduct[];
  routes: RouteSheetRoute[];
}
 
export const fetchRouteSheet = (params: {
  date: string;
  batchId?: string;
  routeId?: string;   // all routes
}) => get<RouteSheetResponse>("/reports/route-sheet", params);

// ═══════════════════════════════════════════════════════════════
// A2. Gate Pass Report
// ═══════════════════════════════════════════════════════════════
export interface GatePassRow {
  gpNo: string;
  date: string;
  agentName: string;
  routeName: string;
  items: Array<{ name: string; qty: number }>;
  itemsText: string;
  amount: number;
}

export interface GatePassResponse {
  rows: GatePassRow[];
  totalAmount: number;
  total: number;
  page: number;
  limit: number;
  totalPages?: number;
}

export const fetchGatePassReport = (params: {
  date: string;
  batchId?: string;
  routeId?: string;
}) => get<RouteSheetResponse>("/reports/gate-pass", params);

// ═══════════════════════════════════════════════════════════════
// A3. Route Indent Status — who on each route has placed an indent today
// ═══════════════════════════════════════════════════════════════
export interface IndentStatusCounts {
  assigned: number;
  placed: number;
  notPlaced: number;
  indents: number;
  qty: number;
  amount: number;
}

export interface IndentStatusDealer {
  dealerId: string;
  code: string;
  name: string;
  phone: string;
  /** On the route's roster (dealer_routes); false = placed here without it. */
  assigned: boolean;
  placed: boolean;
  indents: number;
  qty: number;
  amount: number;
  /** "YYYY-MM-DD HH:MM" IST of the first confirmed indent. */
  firstPlacedAt: string | null;
  /** Why a dealer is still Not placed: payment_required / draft / cancelled. */
  openStatus: string | null;
}

export interface IndentStatusRoute {
  id: string;
  code: string;
  name: string;
  retired: boolean;
  counts: IndentStatusCounts;
  dealers: IndentStatusDealer[];
}

export interface IndentStatusResponse {
  date: string;
  routes: IndentStatusRoute[];
  totals: IndentStatusCounts;
}

export const fetchIndentStatus = (params: { date: string; routeId?: string }) =>
  get<IndentStatusResponse>("/reports/indent-status", params);

// ═══════════════════════════════════════════════════════════════
// B1. Daily Sales Statement
// ═══════════════════════════════════════════════════════════════
export interface DailyStatementRow {
  date: string;
  qty: Record<string, number>;
  totalAmount: number;
}

export interface DailyStatementGroup {
  key: "milk" | "curd" | "lassi";
  label: string;
  products: ProductLite[];
  rows: DailyStatementRow[];
  totals: { qty: Record<string, number>; totalAmount: number };
}

export interface DailyStatementResponse {
  from: string;
  to: string;
  dates: string[];
  groups: DailyStatementGroup[];
}

export const fetchDailyStatement = (params: { from: string; to: string }) =>
  get<DailyStatementResponse>("/reports/sales-reports/daily-statement", params);

// ═══════════════════════════════════════════════════════════════
// B2. Day / Route Wise Cash Sales
// ═══════════════════════════════════════════════════════════════
export interface DayRouteCashResponse {
  from: string;
  to: string;
  dates: string[];
  routes: RouteLite[];
  matrix: Record<string, Record<string, number>>; // date → routeId → amount
  routeTotals: Record<string, number>;
  dayTotals: Record<string, number>;
  grandTotal: number;
}

export const fetchDayRouteCash = (params: { from: string; to: string }) =>
  get<DayRouteCashResponse>("/reports/sales-reports/day-route-cash", params);

// ═══════════════════════════════════════════════════════════════
// B3. Officer Wise Sales (Qty)
// ═══════════════════════════════════════════════════════════════
export interface OfficerWiseResponse {
  from: string;
  to: string;
  products: ProductLite[];
  officers: Array<{ id: string; name: string }>;
  matrix: Record<string, Record<string, number>>; // productId → officerId → qty
  officerTotals: Record<string, number>;
  productTotals: Record<string, number>;
  grandTotal: number;
}

export const fetchOfficerWise = (params: { from: string; to: string }) =>
  get<OfficerWiseResponse>("/reports/sales-reports/officer-wise", params);

// ═══════════════════════════════════════════════════════════════
// B4 + B6. Cash Sales + Sales Register (same shape)
// ═══════════════════════════════════════════════════════════════
export interface SalesGridRoute {
  id: string;
  code: string;
  name: string;
  contractorName: string | null;
  qty: Record<string, number>;
  amount: Record<string, number>;
  milkAmount: number;
  productAmount: number;
  total: number;
}

export interface SalesGridResponse {
  from: string;
  to: string;
  products: ProductLite[];
  routes: SalesGridRoute[];
  totals: {
    qty: Record<string, number>;
    amount: Record<string, number>;
    milkAmount: number;
    productAmount: number;
    total: number;
  };
}

export const fetchCashSales = (params: { from: string; to: string }) =>
  get<SalesGridResponse>("/reports/sales-reports/cash-sales", params);

export const fetchSalesRegister = (params: { from: string; to: string; saleType?: SaleType }) =>
  get<SalesGridResponse>("/reports/sales-reports/register", params);

// ═══════════════════════════════════════════════════════════════
// B5. Credit Sales — legacy bill format
// ═══════════════════════════════════════════════════════════════
export interface CreditBillProduct {
  /** productId|grossRate: one column per PRICE, so a revised rate prints as
   *  its own column rather than being averaged into one. */
  key: string;
  id: string;
  code: string;
  reportAlias: string;
  category: string;    // e.g. "MILK", "CURD" (uppercase)
  hsn: string;
  session: string;     // delivery session label — "EVE" / "MOR" / "AFT"
  rate: number;
  packSize: number;    // e.g. 500 for "500ml"
  gstPct: number;      // combined GST %
}

export interface CreditBillDailyRow {
  day: string;         // "01" .. "31"
  date: string;        // ISO YYYY-MM-DD
  qty: number[];       // aligned with products[]
  dayTotal: number;
}

export interface CreditBillTotals {
  pkts: number[];
  kgLtr: number[];
  basic: number[];
  cgstPct: number[];
  cgst: number[];
  sgstPct: number[];
  sgst: number[];
  amount: number[];
  basicGrand: number;
  cgstGrand: number;
  sgstGrand: number;
  amountGrand: number;
}

export interface CreditBillCustomer {
  id: string;
  code: string;
  name: string;
  address: string | null;
  city: string | null;
  gstNumber: string | null;
  billNo: string;         // "A2\3\26"
  periodFrom: string;     // "01-03-2026"
  periodTo: string;       // "31-03-2026"
  rateCategory: string | null;
  products: CreditBillProduct[];
  dailyRows: CreditBillDailyRow[];
  totals: CreditBillTotals;
}

export interface CreditSalesResponse {
  from: string;
  to: string;
  periodFrom: string;
  periodTo: string;
  customers: CreditBillCustomer[];
  summary: Array<{ sl: number; code: string; name: string; total: number }>;
  summaryTotal: number;
}

export const fetchCreditSales = (params: { from: string; to: string }) =>
  get<CreditSalesResponse>("/reports/sales-reports/credit-sales", params);

// ═══════════════════════════════════════════════════════════════
// B7. Taluka / Agent Wise
// ═══════════════════════════════════════════════════════════════
export interface TalukaCustomerDetailed {
  id: string;
  sl: number;
  code: string;
  name: string;
  qty: Record<string, number>;
  total: number;
}

export interface TalukaCustomerSummary {
  id: string;
  sl: number;
  code: string;
  name: string;
  cookies20: number;
  butterCookies100: number;
  kodubale180: number;
  paneerNippattu400: number;
  milkTotalQty: number;
  curdTotalQty: number;
  totalAmount: number;
}

export interface TalukaBlock {
  name: string;
  customers: TalukaCustomerDetailed[];
  detailedTotals: { qty: Record<string, number>; total: number };
  summary: TalukaCustomerSummary[];
  summaryTotals: {
    cookies20: number;
    butterCookies100: number;
    kodubale180: number;
    paneerNippattu400: number;
    milkTotalQty: number;
    curdTotalQty: number;
    totalAmount: number;
  };
}

export interface TalukaMilkSummaryRow {
  taluka: string;
  totalMilk: number;
  avgMilk: number;
  totalCurd: number;
  avgCurd: number;
}

export interface TalukaMilkSummary {
  numDays: number;
  rows: TalukaMilkSummaryRow[];
  totals: { totalMilk: number; avgMilk: number; totalCurd: number; avgCurd: number };
}

export interface TalukaAgentResponse {
  from: string;
  to: string;
  products: ProductLite[];
  fixedSummaryProducts: Array<{ code: string; label: string; id: string | null }>;
  talukaMilkSummary: TalukaMilkSummary;
  talukas: TalukaBlock[];
}

export const fetchTalukaAgent = (params: { from: string; to: string }) =>
  get<TalukaAgentResponse>("/reports/sales-reports/taluka-agent", params);

// ═══════════════════════════════════════════════════════════════
// B7b. Taluka Wise Report — milk (Ltrs) & curd (Kgs) by taluka
//   3 pages: milk product matrix, curd product matrix, and a
//   Total/Avg Milk + Total/Avg Curd summary per taluka.
// ═══════════════════════════════════════════════════════════════
export interface TalukaWiseRow {
  taluka: string;
  milkQty: Record<string, number>;  // productId → litres
  curdQty: Record<string, number>;  // productId → kilograms
  otherQty: Record<string, number>; // productId → volume (unit-aware)
  totalMilk: number; // Ltrs
  avgMilk: number;   // Ltrs / day
  totalCurd: number; // Kgs
  avgCurd: number;   // Kgs / day
  totalOther: number; // mixed-unit volume
  avgOther: number;   // per day
}

export interface TalukaWiseResponse {
  from: string;
  to: string;
  numDays: number;
  milkProducts: ProductLite[];
  curdProducts: ProductLite[];
  otherProducts: ProductLite[];
  rows: TalukaWiseRow[];
  totals: {
    milkQty: Record<string, number>;
    curdQty: Record<string, number>;
    otherQty: Record<string, number>;
    totalMilk: number;
    avgMilk: number;
    totalCurd: number;
    avgCurd: number;
    totalOther: number;
    avgOther: number;
  };
}

export const fetchTalukaWise = (params: { from: string; to: string }) =>
  get<TalukaWiseResponse>("/reports/sales-reports/taluka-wise", params);

// ═══════════════════════════════════════════════════════════════
// B7b-2. Product Wise Taluka Sales — products × talukas, filterable
// ═══════════════════════════════════════════════════════════════
/** Column id for sales to dealers with no taluka set. */
export const UNASSIGNED_TALUKA_ID = "00000000-0000-0000-0000-000000000001";

export interface ProductTalukaProduct {
  id: string;
  code: string;
  reportAlias: string;
  name: string;
  categoryName: string;
  packSize: number;
  unit: string;
}

export interface ProductTalukaRow extends Omit<ProductTalukaProduct, "id"> {
  productId: string;
  qty: Record<string, number>;     // talukaId → packets
  vol: Record<string, number>;     // talukaId → Ltr / Kg
  amount: Record<string, number>;  // talukaId → ₹ (GST inclusive)
  totalQty: number;
  totalVol: number;
  totalAmount: number;
  avgQty: number;
  avgVol: number;
}

export interface ProductTalukaResponse {
  from: string;
  to: string;
  numDays: number;
  filters: { categoryId: string | null; productId: string | null; zoneId: string | null };
  talukas: Array<{ id: string; name: string }>;
  products: ProductTalukaProduct[];
  rows: ProductTalukaRow[];
  totals: {
    qty: Record<string, number>;
    vol: Record<string, number>;
    amount: Record<string, number>;
    totalQty: number;
    totalVol: number;
    totalAmount: number;
    avgQty: number;
    avgVol: number;
  };
}

export const fetchProductTaluka = (params: {
  from: string; to: string; categoryId?: string; productId?: string; zoneId?: string;
}) => get<ProductTalukaResponse>("/reports/sales-reports/product-taluka", params);

// ═══════════════════════════════════════════════════════════════
// B7c. Agent Sales — one block per agent (legacy per-customer statement)
// ═══════════════════════════════════════════════════════════════
export interface AgentSalesLine {
  productId: string;
  name: string;
  bucket: "milk" | "curd" | "other";
  rate: number;       // GST-inclusive packet rate
  qtyNo: number;
  qtyVol: number;
  unit: string;
  amount: number;
  margin: number;     // (MRP - rate) x packets
}

export interface AgentSalesVolumes {
  milkLtr: number;
  milkAmount: number;
  curdKg: number;
  curdAmount: number;
  otherQty: number;
  otherAmount: number;
  milkMargin: number;
  curdMargin: number;
  otherMargin: number;
  margin: number;
}

export interface AgentSalesAgent extends AgentSalesVolumes {
  id: string;
  code: string;
  name: string;
  lines: AgentSalesLine[];
  total: number;
}

export interface AgentSalesResponse {
  from: string;
  to: string;
  agents: AgentSalesAgent[];
  totals: AgentSalesVolumes & { total: number };
}

export const fetchAgentSales = (params: { from: string; to: string; dealerId?: string }) =>
  get<AgentSalesResponse>("/reports/sales-reports/agent-sales", params);

// ═══════════════════════════════════════════════════════════════
// B8. Adhoc Sales Abstract
// ═══════════════════════════════════════════════════════════════
export interface AdhocRow {
  id: string;
  date: string;          // YYYY-MM-DD
  billNo: string;
  customerName: string | null;
  payMode: string;
  itemsText: string;
  amount: number;
}

export interface AdhocResponse {
  rows: AdhocRow[];
  totalAmount: number;
  total: number;
  page: number;
  limit: number;
  totalPages?: number;
}

// Fetches every page for the range, so a busy period can't cut rows off the
// report while the grand total (computed server-side) still counts them.
export const fetchAdhocSales = async (params: { from: string; to: string; limit?: number }) => {
  const first = await get<AdhocResponse>("/reports/sales-reports/adhoc", { limit: 100, ...params, page: 1 });
  const rows = [...first.rows];
  for (let page = 2; page <= (first.totalPages ?? 1); page++) {
    const next = await get<AdhocResponse>("/reports/sales-reports/adhoc", { limit: 100, ...params, page });
    rows.push(...next.rows);
  }
  return { ...first, rows, page: 1, totalPages: 1 };
};

// ═══════════════════════════════════════════════════════════════
// B9. GST Sales Statement
// ═══════════════════════════════════════════════════════════════
export interface GstStatementRow {
  sl: number;
  productId: string;
  /** Tagged → A / → B when the product sold at more than one rate. */
  productName: string;
  hsn: string;
  qty: number;
  /** GST-inclusive packet rate the line was billed at. */
  rate: number;
  gstPct: number;
  taxableValue: number;
  cgst: number;
  sgst: number;
  totalTax: number;
  invoiceValue: number;
}

export interface GstStatementResponse {
  from: string;
  to: string;
  rows: GstStatementRow[];
  totals: {
    qty: number;
    taxableValue: number;
    cgst: number;
    sgst: number;
    totalTax: number;
    invoiceValue: number;
  };
}

export const fetchGstStatement = (params: { from: string; to: string; saleType?: SaleType }) =>
  get<GstStatementResponse>("/reports/sales-reports/gst-statement", params);

// ═══════════════════════════════════════════════════════════════
// B10. Employee Subsidy Statement
// ═══════════════════════════════════════════════════════════════
export interface EmployeeSubsidyProduct {
  id: string;
  code: string;
  name: string;
  label: string;
}

export interface EmployeeSubsidyProductRow {
  employeeId: string;
  employeeCode: string | null;
  employeeName: string;
  qty: number;
  totalAmount: number;
}

export interface EmployeeSubsidyCombinedRow {
  employeeId: string;
  employeeCode: string | null;
  employeeName: string;
  perProduct: Record<string, { qty: number; amount: number }>;
  totalAmount: number;
}

export interface EmployeeSubsidyReportResponse {
  from: string;
  to: string;
  products: EmployeeSubsidyProduct[];
  employees: Array<{ id: string; code: string | null; name: string }>;
  perProduct: Record<string, EmployeeSubsidyProductRow[]>;
  combined: EmployeeSubsidyCombinedRow[];
  totals: {
    perProduct: Record<string, number>;
    grandTotal: number;
  };
  /** Per-employee dues: opening, supplied, recovered from salary, closing. */
  recovery: EmployeeSubsidyRecoveryRow[];
  recoveryTotals: { openingDue: number; supplied: number; recovered: number; closingDue: number };
}

export interface EmployeeSubsidyRecoveryRow {
  employeeId: string;
  employeeCode: string | null;
  employeeName: string;
  openingDue: number;
  supplied: number;
  recovered: number;
  closingDue: number;
}

export const fetchEmployeeSubsidyReport = (params: { from: string; to: string }) =>
  get<EmployeeSubsidyReportResponse>(
    "/reports/sales-reports/employee-subsidy",
    params,
  );

// ═══════════════════════════════════════════════════════════════
// B11. VIP Sales (Free Samples)
// ═══════════════════════════════════════════════════════════════
export interface VipSalesRow {
  sl: number;
  date: string;
  gpNo: string;
  vipName: string;
  designation: string | null;
  itemsText: string;
  totalQty: number;
  value: number;
}

export interface VipSalesResponse {
  from: string;
  to: string;
  rows: VipSalesRow[];
  totalQty: number;
  totalValue: number;
}

export const fetchVipSales = (params: { from: string; to: string }) =>
  get<VipSalesResponse>("/reports/sales-reports/vip-sales", params);

// ═══════════════════════════════════════════════════════════════
// B12. City / Village Wise Sales — agent sales by the customer's
// City / Village inside its taluka.
// ═══════════════════════════════════════════════════════════════
export interface VillageWiseCustomer {
  id: string; code: string; name: string;
  milk: number; curd: number; amount: number;
}
export interface VillageWiseGroup {
  taluka: string;
  village: string;          // "NOT SET" when the customer has none
  villageSet: boolean;
  customers: VillageWiseCustomer[];
  totals: { customers: number; milk: number; curd: number; amount: number };
}
export interface VillageWiseResponse {
  from: string; to: string;
  villages: VillageWiseGroup[];
  totals: { villages: number; customers: number; milk: number; curd: number; amount: number };
}
export const fetchVillageWise = (params: { from: string; to: string; zoneId?: string }) =>
  get<VillageWiseResponse>("/reports/sales-reports/village-wise", params);

// ═══════════════════════════════════════════════════════════════
// B13. Agency Report — when each agency started, and how many
// started in the period.
// ═══════════════════════════════════════════════════════════════
export interface AgencyRow {
  id: string; code: string; name: string; phone: string;
  customerType: string; taluka: string; village: string; routeCode: string;
  startDate: string;        // YYYY-MM-DD
  active: boolean;
}
export interface AgencyReportResponse {
  from: string; to: string;
  summary: {
    total: number; active: number; startedInPeriod: number;
    talukas: Array<{ taluka: string; total: number; active: number; started: number }>;
  };
  months: Array<{ month: string; started: number }>; // YYYY-MM
  newAgencies: AgencyRow[];
  register: AgencyRow[];
}
export const fetchAgencyReport = (params: { from: string; to: string; zoneId?: string }) =>
  get<AgencyReportResponse>("/reports/sales-reports/agency", params);

// ═══════════════════════════════════════════════════════════════
// Daily Sales Report — "MILK & CURD SALES REPORT"
// Single-day route × product cross-tab, Evening / Morning groups.
// ═══════════════════════════════════════════════════════════════
export interface DailySalesReportColumn {
  key: string;
  code: string;
  name: string;
  header: string;
  group: string; // "HTM MILK" | "HCM MILK" | "SBM MILK" | "SAMRUDHI" | "CURD" | ""
  bucket: string;     // "milk" | "curd" | "other"
  qtyToUnit: number;  // Ltr (milk) / Kg (curd) per packet
}

export interface DailySalesReportRow {
  id: string | null;
  code: string;
  name: string;
  prevQty: number;    // previous-day total sales volume (milk Ltr + curd Kg + lassi Ltr)
  todayQty: number;   // selected-day total sales volume (milk Ltr + curd Kg + lassi Ltr)
  diff: number;       // todayQty − prevQty
  cols: Record<string, number>; // column key → qty (packets; ×qtyToUnit for Ltr/Kg)
  totalMilk: number;  // total milk (Ltr)
  totalCurd: number;  // total curd (Kg)
  totalGL: number;    // total Good Life qty
}

export interface DailySalesReportGroup {
  key: "night" | "afternoon";
  label: string;
  rows: DailySalesReportRow[];
  subtotal: DailySalesReportRow;
}

export interface DailySalesReportResponse {
  date: string;
  prevDate: string;
  columns: DailySalesReportColumn[];
  groups: DailySalesReportGroup[];
  total: DailySalesReportRow; // HVR grand total
}

export const fetchDailySalesReport = (params: { date: string }) =>
  get<DailySalesReportResponse>("/reports/sales-reports/daily-sales-report", params);

// ═══════════════════════════════════════════════════════════════
// Daily Sales Report MD — the union's fixed nine-line day summary
// (milk, UHT, curd, paneer, butter, ghee, khova, Dharwad peda, white
// peda). Every line is always sent, zero or not: it is a fixed form.
// ═══════════════════════════════════════════════════════════════
export interface DailyMdLine {
  key: string;   // milk | uht | curd | paneer | butter | ghee | khova | dwd_peda | white_peda
  label: string; // "TOTAL MILK" …
  unit: string;  // "LTRS" | "KGS" (as the sheet prints it)
  qty: number;
}

export interface DailyMdResponse {
  date: string; // ISO YYYY-MM-DD
  lines: DailyMdLine[];
}

export const fetchDailyMd = (params: { date: string }) =>
  get<DailyMdResponse>("/reports/sales-reports/daily-md", params);

// ═══════════════════════════════════════════════════════════════
// Monthly Sales Report — "MILK & CURD SALES REPORT" (whole month)
// Same route × product cross-tab as the Daily Sales Report, but summed
// across a calendar month with the previous month as the comparison.
// Reuses the Daily column / row / group shapes.
// ═══════════════════════════════════════════════════════════════
export interface MonthlySalesReportResponse {
  month: string;          // "YYYY-MM"
  prevMonth: string;      // "YYYY-MM"
  monthStart: string;     // ISO YYYY-MM-DD
  monthEnd: string;       // ISO YYYY-MM-DD
  prevMonthStart: string; // ISO YYYY-MM-DD
  prevMonthEnd: string;   // ISO YYYY-MM-DD
  columns: DailySalesReportColumn[];
  groups: DailySalesReportGroup[];
  total: DailySalesReportRow; // HVR grand total
}

export const fetchMonthlySalesReport = (params: { month: string }) =>
  get<MonthlySalesReportResponse>("/reports/sales-reports/monthly-sales-report", params);