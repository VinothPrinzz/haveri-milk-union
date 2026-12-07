// apps/web/src/pages/finance/LeakageIncentivePage.tsx
// ════════════════════════════════════════════════════════════════════
// Finance → Milk Leakage Incentive  (/finance/leakage-incentive)
//
// One printable page per taluk, in the union's sheet layout:
//   Sl · Code · Customer Name · Milk Total (Ltr) ·
//   Total milk as incentive @ 1.5 litre/1000 litres of milk ·
//   Rate per litre of milk · Total Incentive Amount
// plus an all-taluk summary page when there is more than one taluk.
//
// Taluk / Agency Type filters narrow what is shown, printed, exported AND
// posted. Agency Type is a multi-select over dealers.agency_type (Day
// Counter, Agent, Parlour, ...).
//
// "Post Credit Notes" issues one credit note per agent still pending among
// the filtered agents (finance.manage), so a period can be settled in several
// runs, e.g. Day Counters first, then Parlours. Credited agents show their
// stored figures and voucher numbers; "Reverse Run" undoes one run so its
// agents can be posted again.
// ════════════════════════════════════════════════════════════════════
import { useMemo, useState, type ReactNode } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Field, fmtINR, fmtNum } from "@/components/PageHeader";
import { F9SearchSelect, F9SearchMultiSelect, type F9Option } from "@/components/F9SearchSelect";
import ReportShell, { ReportPrintMeta, type Exporter } from "@/components/ReportShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { FilePlus2, History, RotateCcw, Settings2 } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toCsv } from "@/lib/exporters";
import { todayIST } from "@/lib/istDate";
import {
  fetchLeakageIncentiveSettings, saveLeakageIncentiveSettings,
  fetchLeakageIncentiveReport, fetchLeakageIncentiveRuns,
  postLeakageIncentiveRun, reverseLeakageIncentiveRun,
  type LeakageIncentiveReport, type LeakageIncentiveRow, type LeakageIncentiveRunSummary, type LeakageIncentiveSettings,
} from "@/services/api";
import { useCanEditFinance, useIsFinanceUser } from "@/lib/financeAccess";
import { AGENCY_TYPES, agencyTypeLabel } from "@/lib/agencyTypes";

// Edits: Finance and super_admin only (lib/financeAccess).

const fmtDMY = (iso: string) => {
  const [y, m, d] = (iso ?? "").split("-");
  return y && m && d ? `${d}-${m}-${y}` : (iso ?? "");
};
const fmtPeriod = (from: string, to: string) => `${fmtDMY(from)} to ${fmtDMY(to)}`;
const fmtLtr = (n: number) => Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const fmt2 = (n: number) => fmtNum(n, 2);
const ruleText = (r: { litresPer1000: number; ratePerLitre: number }) =>
  `${r.litresPer1000} L per 1000 L × ${fmtINR(r.ratePerLitre)}/L`;
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const round3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;

/** Does the statement have any credited / blocked agent (shows the CN column)? */
const hasStatus = (r: LeakageIncentiveReport) =>
  r.talukas.some(t => t.rows.some(x => x.status !== "pending"));
/** What the Credit Note No. column says for one agent. */
const statusText = (r: LeakageIncentiveRow) =>
  r.status === "credited" ? `${r.voucherNo ?? ""}${r.reversed ? " (reversed)" : ""}`
  : r.status === "blocked" && r.blockedBy ? `In run ${fmtPeriod(r.blockedBy.periodFrom, r.blockedBy.periodTo)}`
  : "";

/**
 * The report narrowed to one taluk and/or some agency types, with taluk and grand
 * totals worked out again for what is left (same rules as the API's
 * groupByTaluka: amounts summed, incentive litres from the summed milk).
 */
function filterReport(report: LeakageIncentiveReport, taluk: string, agencyTypes: string[]): LeakageIncentiveReport {
  if (!taluk && agencyTypes.length === 0) return report;
  const types = new Set(agencyTypes);
  const per1000 = report.rule.litresPer1000;
  const talukas = report.talukas
    .filter(t => !taluk || t.name === taluk)
    .map(t => {
      const rows = t.rows.filter(r => types.size === 0 || types.has(r.agencyType)).map((r, i) => ({ ...r, sl: i + 1 }));
      const milk = rows.reduce((s, r) => s + r.milkLitres, 0);
      return {
        ...t,
        rows,
        totals: {
          milkLitres: round3(milk),
          incentiveLitres: round3(milk * per1000 / 1000),
          amount: round2(rows.reduce((s, r) => s + r.amount, 0)),
        },
      };
    })
    .filter(t => t.rows.length > 0);
  const all = talukas.flatMap(t => t.rows);
  const milk = all.reduce((s, r) => s + r.milkLitres, 0);
  return {
    ...report,
    talukas,
    totals: {
      milkLitres: round3(milk),
      incentiveLitres: round3(milk * per1000 / 1000),
      amount: round2(all.reduce((s, r) => s + r.amount, 0)),
      dealerCount: all.filter(r => r.amount > 0).length,
    },
  };
}

/** First and last day of the month before `iso`. */
function previousMonth(iso: string): { from: string; to: string } {
  const [y, m] = iso.split("-").map(Number);
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const last = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  const mm = String(pm).padStart(2, "0");
  return { from: `${py}-${mm}-01`, to: `${py}-${mm}-${String(last).padStart(2, "0")}` };
}

export default function LeakageIncentivePage() {
  const canEdit = useCanEditFinance();
  const isFinance = useIsFinanceUser();
  const qc = useQueryClient();

  const today = todayIST();
  const initial = useMemo(() => previousMonth(today), [today]);
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [generated, setGenerated] = useState(false);
  const [dialog, setDialog] = useState<null | "settings" | "post" | "reverse" | "history">(null);
  // View filters: taluk name (as grouped on the statement), agency types
  // (dealers.agency_type values; empty = all).
  const [taluk, setTaluk] = useState("");
  const [agencyTypes, setAgencyTypes] = useState<string[]>([]);

  const { data: settings } = useQuery({
    queryKey: ["leakage-incentive-settings"],
    queryFn: fetchLeakageIncentiveSettings,
  });

  const { data, isFetching, refetch } = useQuery<LeakageIncentiveReport>({
    queryKey: ["leakage-incentive-report", from, to],
    queryFn: () => fetchLeakageIncentiveReport({ from, to }),
    enabled: false,
  });
  // Only trust the report for the period it was generated for.
  const fullReport = data && data.from === from && data.to === to ? data : undefined;
  // What is shown / printed / exported / posted. The status line uses
  // fullReport (the whole period).
  const report = useMemo(
    () => (fullReport ? filterReport(fullReport, taluk, agencyTypes) : undefined),
    [fullReport, taluk, agencyTypes],
  );
  const filtered = !!taluk || agencyTypes.length > 0;

  const talukOptions: F9Option[] = useMemo(
    () => (fullReport?.talukas ?? []).map(t => ({ value: t.name, label: t.name, sublabel: `${t.rows.length} agents` })),
    [fullReport],
  );
  // Every agency type, with how many agents of it are on this statement
  // (within the picked taluk).
  const agencyTypeOptions: F9Option[] = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of fullReport?.talukas ?? []) {
      if (taluk && t.name !== taluk) continue;
      for (const r of t.rows) counts.set(r.agencyType, (counts.get(r.agencyType) ?? 0) + 1);
    }
    return AGENCY_TYPES.map(a => ({
      value: a.value,
      label: a.label,
      sublabel: fullReport ? `${counts.get(a.value) ?? 0} agents` : undefined,
    }));
  }, [fullReport, taluk]);
  const talukLabel = taluk || "All taluks";
  const agencyLabel = agencyTypes.length
    ? AGENCY_TYPES.filter(a => agencyTypes.includes(a.value)).map(a => a.label).join(", ")
    : "All agency types";

  const handleGenerate = async () => {
    if (from > to) { toast.error("'From' must be on or before 'To'"); return; }
    await refetch();
    setGenerated(true);
  };
  const afterChange = () => {
    qc.invalidateQueries({ queryKey: ["leakage-incentive-runs"] });
    qc.invalidateQueries({ queryKey: ["adjustments"] });
    if (generated) refetch();
  };

  const rule = report?.rule ?? settings;
  const multiTaluk = (report?.talukas.length ?? 0) > 1;
  const showStatus = !!report && hasStatus(report);
  // The pending agents among those shown: what "Post Credit Notes" credits.
  const pendingRows = useMemo(
    () => (report?.talukas ?? []).flatMap(t => t.rows.filter(r => r.status === "pending")),
    [report],
  );
  const pendingAmount = round2(pendingRows.reduce((s, r) => s + r.amount, 0));
  const scopeNote = filtered ? `${talukLabel} · ${agencyLabel}` : null;

  const pages: ReactNode[] = report
    ? [
        ...report.talukas.map(t => (
          <TalukaPage key={t.name} report={report} taluka={t} />
        )),
        ...(multiTaluk ? [<SummaryPage key="__summary" report={report} />] : []),
      ]
    : [];
  const pageLabel = (i: number) =>
    report && i < report.talukas.length ? report.talukas[i].name : "All taluks";

  const exporters: Exporter[] = report ? [{
    label: "CSV",
    filename: `leakage-incentive_${from}_${to}.csv`,
    mimeType: "text/csv",
    build: () => {
      const r = report.rule;
      const out: (string | number | null)[][] = [
        ["Milk Leakage Incentive", fmtPeriod(from, to), ruleText(r), ...(filtered ? [`${talukLabel} · ${agencyLabel}`] : [])],
      ];
      for (const t of report.talukas) {
        out.push([], [`${t.name} Taluk`]);
        out.push([
          "Sl", "Code", "Customer Name", "Agency Type", "Milk Total (Ltr)",
          `Total milk as incentive @ ${r.litresPer1000} litre/1000 litres of milk`,
          "Rate per litre of milk", "Total Incentive Amount",
          ...(showStatus ? ["Credit Note No."] : []),
        ]);
        t.rows.forEach(row => out.push([
          row.sl, row.code, row.name, agencyTypeLabel(row.agencyType), row.milkLitres, fmt2(row.incentiveLitres),
          r.ratePerLitre.toFixed(2), row.amount.toFixed(2),
          ...(showStatus ? [statusText(row)] : []),
        ]));
        out.push([
          "", "", "TOTAL", "", t.totals.milkLitres, fmt2(t.totals.incentiveLitres),
          r.ratePerLitre.toFixed(2), t.totals.amount.toFixed(2),
        ]);
      }
      if (multiTaluk) {
        out.push([], ["All taluks"], ["Taluk", "Agents", "Milk Total (Ltr)", "Incentive (Ltr)", "Amount"]);
        report.talukas.forEach(t => out.push([
          t.name, t.rows.length, t.totals.milkLitres, fmt2(t.totals.incentiveLitres), t.totals.amount.toFixed(2),
        ]));
        out.push([
          "TOTAL", report.talukas.reduce((s, t) => s + t.rows.length, 0),
          report.totals.milkLitres, fmt2(report.totals.incentiveLitres), report.totals.amount.toFixed(2),
        ]);
      }
      return toCsv(out);
    },
  }] : [];

  const canPost = isFinance && generated && !!fullReport && pendingAmount > 0 && to <= today;

  return (
    <>
      <ReportShell
        title="Milk Leakage Incentive"
        subtitle="Taluk-wise leakage incentive on milk lifted, settled as one credit note per agent"
        printOrientation="portrait"
        filters={
          <>
            <div>
              <label className="text-[11px] uppercase tracking-wide text-muted-foreground block mb-1">From</label>
              <Input type="date" value={from} onChange={e => setFrom(e.target.value)} className="erp-input w-40" />
            </div>
            <div>
              <label className="text-[11px] uppercase tracking-wide text-muted-foreground block mb-1">To</label>
              <Input type="date" value={to} onChange={e => setTo(e.target.value)} className="erp-input w-40" />
            </div>
            <div>
              <label className="text-[11px] uppercase tracking-wide text-muted-foreground block mb-1">Taluk</label>
              <div className="w-44">
                <F9SearchSelect
                  value={taluk}
                  onChange={v => setTaluk(v ?? "")}
                  options={talukOptions}
                  allowAll
                  allLabel="All taluks"
                  placeholder={fullReport ? "All taluks" : "Generate first"}
                />
              </div>
            </div>
            <div>
              <label className="text-[11px] uppercase tracking-wide text-muted-foreground block mb-1">Agency Type</label>
              <div className="w-64">
                <F9SearchMultiSelect
                  values={agencyTypes}
                  onChange={setAgencyTypes}
                  options={agencyTypeOptions}
                  placeholder="All agency types"
                  modalTitle="Select agency types"
                />
              </div>
            </div>
            <div className="self-end text-[12px] text-muted-foreground pb-1.5">
              {settings ? <>Rule: <span className="text-foreground font-medium">{ruleText(settings)}</span></> : "Loading rule…"}
            </div>
            {canEdit && (
              <Button size="sm" variant="outline" className="h-8 self-end" onClick={() => setDialog("settings")}>
                <Settings2 className="h-3.5 w-3.5 mr-1.5" /> Edit Rule
              </Button>
            )}
            <Button size="sm" variant="outline" className="h-8 self-end" onClick={() => setDialog("history")}>
              <History className="h-3.5 w-3.5 mr-1.5" /> History
            </Button>
            {canPost && (
              <Button size="sm" className="h-8 self-end" onClick={() => setDialog("post")}>
                <FilePlus2 className="h-3.5 w-3.5 mr-1.5" /> Post Credit Notes
              </Button>
            )}
            {isFinance && !!fullReport?.runs.length && (
              <Button size="sm" variant="outline" className="h-8 self-end text-destructive" onClick={() => setDialog("reverse")}>
                <RotateCcw className="h-3.5 w-3.5 mr-1.5" /> Reverse Run
              </Button>
            )}
            {generated && fullReport && <StatusNote report={fullReport} today={today} />}
          </>
        }
        onGenerate={handleGenerate}
        exporters={exporters}
        printMeta={
          <ReportPrintMeta
            title="Milk Leakage Incentive"
            rows={[
              { label: "Period", value: fmtPeriod(from, to) },
              ...(rule ? [{ label: "Rule", value: ruleText(rule) }] : []),
              ...(filtered ? [{ label: "Showing", value: `${talukLabel} · ${agencyLabel}` }] : []),
            ]}
          />
        }
        state={{
          generated,
          loading: isFetching && !report,
          pages,
          pageLabel,
          emptyMessage: filtered ? "No agent matches the taluk / agency type filter" : "No agent sales in this period",
        }}
      />

      {dialog === "settings" && settings && (
        <SettingsDialog settings={settings} onClose={() => setDialog(null)} onSaved={() => {
          qc.invalidateQueries({ queryKey: ["leakage-incentive-settings"] });
          if (generated) refetch();
        }} />
      )}
      {dialog === "post" && fullReport && (
        <PostDialog
          from={fullReport.from} to={fullReport.to} rule={fullReport.rule} rows={pendingRows}
          scopeNote={scopeNote} today={today} onClose={() => setDialog(null)} onDone={afterChange}
        />
      )}
      {dialog === "reverse" && !!fullReport?.runs.length && (
        <ReverseDialog runs={fullReport.runs} onClose={() => setDialog(null)} onDone={afterChange} />
      )}
      {dialog === "history" && (
        <HistoryDialog
          onClose={() => setDialog(null)}
          onOpen={(r) => { setFrom(r.periodFrom); setTo(r.periodTo); setTaluk(""); setAgencyTypes([]); setGenerated(false); setDialog(null); }}
        />
      )}
    </>
  );
}

// ─── Status line in the filter bar ─────────────────────────────────
function StatusNote({ report, today }: { report: LeakageIncentiveReport; today: string }) {
  const parts: ReactNode[] = [];
  let tone = "text-muted-foreground";
  const { credited, pending } = report;
  if (credited.dealerCount > 0) {
    tone = "text-success";
    parts.push(<>Credited: {credited.dealerCount} agents, {fmtINR(credited.amount)} in {report.runs.length} run{report.runs.length === 1 ? "" : "s"}</>);
    if (Math.abs(credited.liveAmount - credited.amount) > 0.005) {
      tone = "text-warning";
      parts.push(<>sales have changed since: today's figures for them give {fmtINR(credited.liveAmount)}</>);
    }
  }
  if (pending.dealerCount > 0) {
    parts.push(report.to > today
      ? <>Period not over yet: credit notes can be posted after {fmtDMY(report.to)}</>
      : <>Not credited yet: {pending.dealerCount} agents, {fmtINR(pending.amount)}</>);
  } else if (credited.dealerCount > 0) {
    parts.push(<>every agent credited</>);
  }
  if (report.overlappingRuns.length) {
    const r = report.overlappingRuns[0];
    tone = "text-warning";
    parts.push(<>some agents are already credited in a run for {fmtPeriod(r.periodFrom, r.periodTo)}</>);
  }
  if (!parts.length) parts.push(<>No agent sales in this period</>);
  return (
    <div className={`self-end pb-1.5 text-[12px] ${tone}`}>
      {parts.map((p, i) => <span key={i}>{i > 0 ? ". " : ""}{p}</span>)}.
    </div>
  );
}

// ─── Printable pages ───────────────────────────────────────────────
// Report tables force one-line headers (index.css), so long headers break with <br />.
const th = "border border-border py-1.5 px-2 font-bold align-bottom";
const td = "border border-border py-1 px-2";

function TalukaPage({ report, taluka }: {
  report: LeakageIncentiveReport;
  taluka: LeakageIncentiveReport["talukas"][number];
}) {
  const { rule } = report;
  const showStatus = hasStatus(report);
  return (
    <div>
      <p className="text-center text-[13px] font-bold mb-2">{taluka.name} Taluk</p>
      <table className="w-full text-[11px] border-collapse">
        <thead>
          <tr className="bg-muted/50">
            <th className={`${th} text-right`}>Sl</th>
            <th className={`${th} text-left`}>Code</th>
            <th className={`${th} text-left`}>Customer Name</th>
            <th className={`${th} text-right`}>Milk Total<br />(Ltr)</th>
            <th className={`${th} text-right`}>Total milk as<br />incentive @ {rule.litresPer1000}<br />litre/1000 litres<br />of milk</th>
            <th className={`${th} text-right`}>Rate per<br />litre of<br />milk</th>
            <th className={`${th} text-right`}>Total<br />Incentive<br />Amount</th>
            {showStatus && <th className={`${th} text-left`}>Credit<br />Note No.</th>}
          </tr>
        </thead>
        <tbody>
          {taluka.rows.map(r => (
            <tr key={r.dealerId}>
              <td className={`${td} text-right num`}>{r.sl}</td>
              <td className={td}>{r.code}</td>
              <td className={td}>{r.name}</td>
              <td className={`${td} text-right num`}>{fmtLtr(r.milkLitres)}</td>
              <td className={`${td} text-right num`}>{fmt2(r.incentiveLitres)}</td>
              <td className={`${td} text-right num`}>{fmt2(rule.ratePerLitre)}</td>
              <td className={`${td} text-right num`}>{fmt2(r.amount)}</td>
              {showStatus && (
                <td className={`${td} ${r.reversed ? "line-through text-muted-foreground" : r.status === "blocked" ? "text-muted-foreground" : ""}`}>
                  {statusText(r)}
                </td>
              )}
            </tr>
          ))}
          <tr className="font-bold bg-muted/30">
            <td className={td} />
            <td className={td} />
            <td className={td}>TOTAL</td>
            <td className={`${td} text-right num`}>{fmtLtr(taluka.totals.milkLitres)}</td>
            <td className={`${td} text-right num`}>{fmt2(taluka.totals.incentiveLitres)}</td>
            <td className={`${td} text-right num`}>{fmt2(rule.ratePerLitre)}</td>
            <td className={`${td} text-right num`}>{fmt2(taluka.totals.amount)}</td>
            {showStatus && <td className={td} />}
          </tr>
        </tbody>
      </table>
      <p className="text-[10px] text-muted-foreground mt-1.5">
        Total Incentive Amount is the sum of the agents' amounts, i.e. what is credited.
      </p>
    </div>
  );
}

function SummaryPage({ report }: { report: LeakageIncentiveReport }) {
  return (
    <div>
      <p className="text-center text-[13px] font-bold mb-2">All Taluks: Summary</p>
      <table className="w-full text-[11px] border-collapse">
        <thead>
          <tr className="bg-muted/50">
            <th className={`${th} text-left`}>Taluk</th>
            <th className={`${th} text-right`}>Agents</th>
            <th className={`${th} text-right`}>Milk Total<br />(Ltr)</th>
            <th className={`${th} text-right`}>Incentive<br />(Ltr)</th>
            <th className={`${th} text-right`}>Total Incentive<br />Amount</th>
          </tr>
        </thead>
        <tbody>
          {report.talukas.map(t => (
            <tr key={t.name}>
              <td className={td}>{t.name}</td>
              <td className={`${td} text-right num`}>{t.rows.length}</td>
              <td className={`${td} text-right num`}>{fmtLtr(t.totals.milkLitres)}</td>
              <td className={`${td} text-right num`}>{fmt2(t.totals.incentiveLitres)}</td>
              <td className={`${td} text-right num`}>{fmt2(t.totals.amount)}</td>
            </tr>
          ))}
          <tr className="font-bold bg-muted/30">
            <td className={td}>TOTAL</td>
            <td className={`${td} text-right num`}>{report.talukas.reduce((s, t) => s + t.rows.length, 0)}</td>
            <td className={`${td} text-right num`}>{fmtLtr(report.totals.milkLitres)}</td>
            <td className={`${td} text-right num`}>{fmt2(report.totals.incentiveLitres)}</td>
            <td className={`${td} text-right num`}>{fmt2(report.totals.amount)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

// ─── Dialogs ───────────────────────────────────────────────────────
function SettingsDialog({ settings, onClose, onSaved }: {
  settings: LeakageIncentiveSettings;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [litres, setLitres] = useState(String(settings.litresPer1000));
  const [rate, setRate] = useState(String(settings.ratePerLitre));
  const [codes, setCodes] = useState<Set<string>>(new Set(settings.productCodes));
  const mut = useMutation({
    mutationFn: () => saveLeakageIncentiveSettings({
      litresPer1000: Number(litres), ratePerLitre: Number(rate), productCodes: Array.from(codes),
    }),
    onSuccess: () => { toast.success("Rule saved"); onSaved(); onClose(); },
    onError: (e: any) => toast.error(e?.message ?? "Failed"),
  });
  const toggle = (code: string) => setCodes(prev => {
    const next = new Set(prev);
    if (next.has(code)) next.delete(code); else next.add(code);
    return next;
  });
  const valid = Number(litres) > 0 && Number(rate) > 0 && codes.size > 0;
  return (
    <Dialog open onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>Leakage Incentive Rule</DialogTitle></DialogHeader>
        <div className="space-y-3 text-[13px]">
          <div className="grid grid-cols-2 gap-3">
            <Field label="Litres per 1000 L of milk" required>
              <Input type="number" step="0.001" min="0" value={litres} onChange={e => setLitres(e.target.value)} className="erp-input" />
            </Field>
            <Field label="Rate per litre (₹)" required>
              <Input type="number" step="0.01" min="0" value={rate} onChange={e => setRate(e.target.value)} className="erp-input" />
            </Field>
          </div>
          <Field label="Products counted as milk" hint={`${codes.size} selected`}>
            <div className="max-h-64 overflow-auto border border-border rounded p-1">
              {settings.products.map(p => (
                <label key={p.code} className="flex items-center gap-2 px-2 py-1 hover:bg-muted/50 cursor-pointer">
                  <input type="checkbox" checked={codes.has(p.code)} onChange={() => toggle(p.code)} />
                  <span className="flex-1">{p.name}</span>
                  <span className="text-[11px] text-muted-foreground">{p.code}</span>
                </label>
              ))}
            </div>
          </Field>
          <p className="text-[11.5px] text-muted-foreground">
            Changes apply to statements generated from now on. Credit notes already posted keep the rule they were posted with.
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" className="h-8" onClick={onClose}>Cancel</Button>
          <Button size="sm" className="h-8" disabled={!valid || mut.isPending} onClick={() => mut.mutate()}>
            {mut.isPending ? "Saving…" : "Save Rule"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PostDialog({ from, to, rule, rows, scopeNote, today, onClose, onDone }: {
  from: string; to: string; rule: LeakageIncentiveReport["rule"];
  rows: LeakageIncentiveRow[]; scopeNote: string | null; today: string;
  onClose: () => void; onDone: () => void;
}) {
  const [voucherDate, setVoucherDate] = useState(today);
  const amount = round2(rows.reduce((s, r) => s + r.amount, 0));
  const count = rows.filter(r => r.amount > 0).length;
  const mut = useMutation({
    mutationFn: () => postLeakageIncentiveRun({
      from, to, voucherDate, dealerIds: rows.map(r => r.dealerId), scopeNote, expectedAmount: amount,
    }),
    onSuccess: (r) => { toast.success(r.message); onDone(); onClose(); },
    onError: (e: any) => toast.error(e?.message ?? "Failed"),
  });
  return (
    <Dialog open onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle>Post Leakage Incentive Credit Notes</DialogTitle></DialogHeader>
        <div className="space-y-3 text-[13px]">
          <div className="rounded border border-border p-3 space-y-1">
            <div>Period: <b>{fmtPeriod(from, to)}</b></div>
            <div>Agents: <b>{scopeNote ?? "All taluks · All agency types"}</b></div>
            <div>Rule: <b>{ruleText(rule)}</b></div>
            <div>Credit notes: <b>{count}</b> agents, total <b>{fmtINR(amount)}</b></div>
          </div>
          <Field label="Voucher date" required>
            <Input type="date" value={voucherDate} onChange={e => setVoucherDate(e.target.value)} className="erp-input w-44" />
          </Field>
          <p className="text-[11.5px] text-muted-foreground">
            Only the agents shown by the current filter who are not yet credited for this period are credited.
            They then stay locked for this period; reverse the run to correct it.
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" className="h-8" onClick={onClose}>Cancel</Button>
          <Button size="sm" className="h-8" disabled={!voucherDate || count === 0 || mut.isPending} onClick={() => mut.mutate()}>
            {mut.isPending ? "Posting…" : `Post ${count} Credit Notes`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ReverseDialog({ runs, onClose, onDone }: {
  runs: LeakageIncentiveRunSummary[]; onClose: () => void; onDone: () => void;
}) {
  const [runId, setRunId] = useState(runs[0].id);
  const run = runs.find(r => r.id === runId) ?? runs[0];
  const [reasonText, setReasonText] = useState("");
  const mut = useMutation({
    mutationFn: () => reverseLeakageIncentiveRun(run.id, { reasonText }),
    onSuccess: (r) => { toast.success(r.message); onDone(); onClose(); },
    onError: (e: any) => toast.error(e?.message ?? "Failed"),
  });
  return (
    <Dialog open onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle>Reverse Leakage Incentive Run</DialogTitle></DialogHeader>
        <div className="space-y-3 text-[13px]">
          {runs.length > 1 ? (
            <Field label="Run" required>
              <Select value={runId} onValueChange={setRunId}>
                <SelectTrigger className="erp-input"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {runs.map(r => (
                    <SelectItem key={r.id} value={r.id}>
                      {r.scopeNote ?? "All agents"} · {r.dealerCount} CNs · {fmtINR(r.totalAmount)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          ) : null}
          <div className="text-muted-foreground">
            {fmtPeriod(run.periodFrom, run.periodTo)} · {run.scopeNote ?? "All agents"} · {run.dealerCount} credit notes · {fmtINR(run.totalAmount)}
          </div>
          <p className="text-[12px]">
            Every credit note in this run is reversed with a matching debit on the agent's account. Its agents can then be posted again.
          </p>
          <Field label="Reason for reversal" required hint="min 5 chars">
            <Textarea value={reasonText} onChange={e => setReasonText(e.target.value)} className="erp-input min-h-[60px]" />
          </Field>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" className="h-8" onClick={onClose}>Cancel</Button>
          <Button size="sm" variant="destructive" className="h-8"
            disabled={reasonText.trim().length < 5 || mut.isPending} onClick={() => mut.mutate()}>
            {mut.isPending ? "Reversing…" : "Reverse Run"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function HistoryDialog({ onClose, onOpen }: {
  onClose: () => void; onOpen: (r: LeakageIncentiveRunSummary) => void;
}) {
  const { data: runs = [], isLoading } = useQuery({
    queryKey: ["leakage-incentive-runs"],
    queryFn: fetchLeakageIncentiveRuns,
  });
  return (
    <Dialog open onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="max-w-3xl">
        <DialogHeader><DialogTitle>Leakage Incentive Runs</DialogTitle></DialogHeader>
        <div className="max-h-[60vh] overflow-auto">
          <table className="erp-table w-full text-[12px]">
            <thead>
              <tr>
                <th>Period</th><th>Agents covered</th><th>Voucher date</th><th className="text-right">Agents</th>
                <th className="text-right">Amount</th><th>Rule</th><th>Status</th><th>By</th><th />
              </tr>
            </thead>
            <tbody>
              {isLoading && <tr><td colSpan={9} className="text-center text-muted-foreground py-4">Loading…</td></tr>}
              {!isLoading && runs.length === 0 && (
                <tr><td colSpan={9} className="text-center text-muted-foreground py-4">No runs posted yet</td></tr>
              )}
              {runs.map(r => (
                <tr key={r.id}>
                  <td>{fmtPeriod(r.periodFrom, r.periodTo)}</td>
                  <td>{r.scopeNote ?? "All agents"}</td>
                  <td>{fmtDMY(r.voucherDate)}</td>
                  <td className="text-right num">{r.dealerCount}</td>
                  <td className="text-right num">{fmtINR(r.totalAmount)}</td>
                  <td>{ruleText(r)}</td>
                  <td title={r.reverseReason ?? undefined}>
                    {r.status === "posted"
                      ? <span className="text-success">Posted</span>
                      : <span className="text-destructive">Reversed</span>}
                  </td>
                  <td>{r.status === "posted" ? r.createdByName : r.reversedByName}</td>
                  <td>
                    {r.status === "posted" && (
                      <Button size="sm" variant="outline" className="h-7" onClick={() => onOpen(r)}>Open</Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </DialogContent>
    </Dialog>
  );
}
