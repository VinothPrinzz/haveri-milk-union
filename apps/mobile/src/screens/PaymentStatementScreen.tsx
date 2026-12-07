import React, { useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  RefreshControl,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import DateTimePicker from "@react-native-community/datetimepicker";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { colors, fonts, shadows } from "../lib/theme";
import { useStatement, type StatementRow } from "../hooks/useStatement";

/**
 * PaymentStatementScreen — the dealer's statement of account.
 *
 * Replaces the old payment-history list on Profile. Shows every bill
 * (indent / gate pass), payment, wallet top-up, refund and credit / debit
 * note in the chosen period, with the opening balance, a running balance
 * on each line and the closing balance — the same figures the union's
 * Finance team sees on Dealer Statements.
 *
 * Period: a month (‹ › to step) or any custom From / To dates.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function ymd(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function fromYmd(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y!, (m ?? 1) - 1, d ?? 1);
}
function fmtDate(s: string): string {
  const d = fromYmd(s);
  return `${String(d.getDate()).padStart(2, "0")} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}
function inr(n: number): string {
  return "₹" + Math.abs(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
/** Balance with its side: Cr = in funds, Dr = owes the union. */
function bal(n: number): string {
  if (Math.abs(n) < 0.005) return "₹0.00";
  return `${inr(n)} ${n > 0 ? "Cr" : "Dr"}`;
}

const KIND_LABEL: Record<StatementRow["kind"], string> = {
  invoice: "Bill",
  payment: "Payment",
  topup: "Wallet top-up",
  refund: "Refund",
  adjustment: "Adjustment",
};

type Mode = "month" | "custom";

export default function PaymentStatementScreen({ onBack }: { onBack: () => void }) {
  const insets = useSafeAreaInsets();
  const today = new Date();
  const [mode, setMode] = useState<Mode>("month");
  const [month, setMonth] = useState({ y: today.getFullYear(), m: today.getMonth() });
  const [custom, setCustom] = useState(() => ({
    from: ymd(new Date(today.getFullYear(), today.getMonth(), 1)),
    to: ymd(today),
  }));
  const [picker, setPicker] = useState<"from" | "to" | null>(null);

  const { from, to } = useMemo(() => {
    if (mode === "custom") return custom;
    const first = new Date(month.y, month.m, 1);
    const last = new Date(month.y, month.m + 1, 0);
    return { from: ymd(first), to: ymd(last > today ? today : last) };
  }, [mode, month, custom]); // eslint-disable-line react-hooks/exhaustive-deps

  const { data, isLoading, isError, refetch, isRefetching } = useStatement(from, to);

  const isCurrentMonth = month.y === today.getFullYear() && month.m === today.getMonth();
  const stepMonth = (delta: number) =>
    setMonth(({ y, m }) => {
      const d = new Date(y, m + delta, 1);
      return { y: d.getFullYear(), m: d.getMonth() };
    });

  // Newest first on screen; the running balance stays the one after each line.
  const rows = useMemo(() => [...(data?.rows ?? [])].reverse(), [data]);

  const header = (
    <View>
      {/* Period */}
      <View style={styles.segment}>
        {(["month", "custom"] as Mode[]).map((m) => (
          <TouchableOpacity
            key={m}
            style={[styles.segBtn, mode === m && styles.segBtnActive]}
            onPress={() => setMode(m)}
            activeOpacity={0.8}
          >
            <Text style={[styles.segText, mode === m && styles.segTextActive]}>
              {m === "month" ? "Monthly" : "Custom dates"}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {mode === "month" ? (
        <View style={styles.monthRow}>
          <TouchableOpacity style={styles.stepBtn} onPress={() => stepMonth(-1)} accessibilityLabel="Previous month">
            <Text style={styles.stepText}>‹</Text>
          </TouchableOpacity>
          <Text style={styles.monthText}>{MONTHS[month.m]} {month.y}</Text>
          <TouchableOpacity
            style={[styles.stepBtn, isCurrentMonth && styles.stepBtnDisabled]}
            onPress={() => !isCurrentMonth && stepMonth(1)}
            disabled={isCurrentMonth}
            accessibilityLabel="Next month"
          >
            <Text style={styles.stepText}>›</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <View style={styles.dateRow}>
          <TouchableOpacity style={styles.dateBox} onPress={() => setPicker("from")} activeOpacity={0.8}>
            <Text style={styles.dateLabel}>From</Text>
            <Text style={styles.dateValue}>{fmtDate(custom.from)}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.dateBox} onPress={() => setPicker("to")} activeOpacity={0.8}>
            <Text style={styles.dateLabel}>To</Text>
            <Text style={styles.dateValue}>{fmtDate(custom.to)}</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Summary */}
      {data && (
        <View style={styles.summary}>
          <SummaryLine label="Opening balance" value={bal(data.openingBalance)} />
          <SummaryLine label="Bills (Dr)" value={inr(data.totals.debits)} tone="dr" />
          <SummaryLine label="Payments & credits (Cr)" value={inr(data.totals.credits)} tone="cr" />
          <View style={styles.summaryDivider} />
          <SummaryLine label="Closing balance" value={bal(data.totals.closingBalance)} strong />
        </View>
      )}

      {data && rows.length > 0 && (
        <Text style={styles.sectionTitle}>Transactions · {fmtDate(from)} – {fmtDate(to)}</Text>
      )}
    </View>
  );

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        <TouchableOpacity onPress={onBack} style={styles.back} accessibilityLabel="Back">
          <Text style={styles.backText}>←</Text>
        </TouchableOpacity>
        <Text style={styles.title}>Payment Statement</Text>
      </View>

      {isLoading ? (
        <View style={styles.center}>{header}<ActivityIndicator color={colors.primary} style={{ marginTop: 24 }} /></View>
      ) : isError ? (
        <View style={styles.center}>
          {header}
          <Text style={styles.emptyText}>Couldn't load the statement. Pull down to retry.</Text>
        </View>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(r) => r.id}
          ListHeaderComponent={header}
          contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={refetch} />}
          ListEmptyComponent={
            <View style={styles.empty}>
              <Text style={styles.emptyEmoji}>📒</Text>
              <Text style={styles.emptyTitle}>No transactions</Text>
              <Text style={styles.emptyText}>Nothing was billed or paid in this period.</Text>
            </View>
          }
          renderItem={({ item }) => <Row row={item} />}
        />
      )}

      {picker && (
        <DateTimePicker
          value={fromYmd(picker === "from" ? custom.from : custom.to)}
          mode="date"
          minimumDate={picker === "to" ? fromYmd(custom.from) : undefined}
          maximumDate={picker === "from" ? fromYmd(custom.to) : today}
          onChange={(event, d) => {
            const which = picker;
            setPicker(null);
            if (event.type === "set" && d) {
              setCustom((c) => ({ ...c, [which]: ymd(d) }));
            }
          }}
        />
      )}
    </View>
  );
}

function SummaryLine({ label, value, tone, strong }: {
  label: string; value: string; tone?: "dr" | "cr"; strong?: boolean;
}) {
  return (
    <View style={styles.summaryLine}>
      <Text style={[styles.summaryLabel, strong && styles.summaryStrong]}>{label}</Text>
      <Text
        style={[
          styles.summaryValue,
          tone === "dr" && { color: colors.destructive ?? "#DC2626" },
          tone === "cr" && { color: colors.success },
          strong && styles.summaryStrong,
        ]}
      >
        {value}
      </Text>
    </View>
  );
}

function Row({ row }: { row: StatementRow }) {
  const isCr = row.type === "credit";
  return (
    <View style={styles.row}>
      <View style={{ flex: 1, paddingRight: 10 }}>
        <Text style={styles.rowKind}>
          {KIND_LABEL[row.kind]}{row.mode ? ` · ${row.mode.toUpperCase()}` : ""}
        </Text>
        <Text style={styles.rowSub} numberOfLines={2}>
          {fmtDate(row.date)}{row.voucherNo ? ` · ${row.voucherNo}` : ""}
          {row.particulars ? `\n${row.particulars}` : ""}
        </Text>
      </View>
      <View style={{ alignItems: "flex-end" }}>
        <Text style={[styles.rowAmt, { color: isCr ? colors.success : colors.foreground }]}>
          {isCr ? "+ " : "− "}{inr(row.amount)}
        </Text>
        <Text style={styles.rowBal}>Bal {bal(row.balanceAfter)}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: 14, paddingVertical: 12 },
  back: { width: 36, height: 36, alignItems: "center", justifyContent: "center", marginRight: 6 },
  backText: { fontSize: 22, color: colors.foreground },
  title: { fontFamily: fonts.bold, fontSize: 18, color: colors.foreground },
  center: { flex: 1 },

  segment: {
    flexDirection: "row",
    marginHorizontal: 14,
    backgroundColor: colors.card,
    borderRadius: 12,
    padding: 4,
    ...shadows.sm,
  },
  segBtn: { flex: 1, paddingVertical: 9, borderRadius: 9, alignItems: "center" },
  segBtnActive: { backgroundColor: colors.primary },
  segText: { fontFamily: fonts.semibold, fontSize: 13, color: colors.ink2 },
  segTextActive: { color: "#fff" },

  monthRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginHorizontal: 14,
    marginTop: 12,
  },
  stepBtn: {
    width: 40, height: 40, borderRadius: 10, backgroundColor: colors.card,
    alignItems: "center", justifyContent: "center", ...shadows.sm,
  },
  stepBtnDisabled: { opacity: 0.35 },
  stepText: { fontSize: 22, color: colors.foreground, fontFamily: fonts.semibold },
  monthText: { fontFamily: fonts.bold, fontSize: 16, color: colors.foreground },

  dateRow: { flexDirection: "row", gap: 10, marginHorizontal: 14, marginTop: 12 },
  dateBox: { flex: 1, backgroundColor: colors.card, borderRadius: 10, padding: 10, ...shadows.sm },
  dateLabel: { fontFamily: fonts.medium ?? fonts.regular, fontSize: 11, color: colors.mutedForeground },
  dateValue: { fontFamily: fonts.semibold, fontSize: 14, color: colors.foreground, marginTop: 2 },

  summary: {
    backgroundColor: colors.card,
    borderRadius: 14,
    marginHorizontal: 14,
    marginTop: 14,
    padding: 14,
    ...shadows.sm,
  },
  summaryLine: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 4 },
  summaryLabel: { fontFamily: fonts.regular, fontSize: 13, color: colors.ink2 },
  summaryValue: { fontFamily: fonts.semibold, fontSize: 13, color: colors.foreground },
  summaryStrong: { fontFamily: fonts.bold, fontSize: 15, color: colors.foreground },
  summaryDivider: { height: 1, backgroundColor: colors.ink5, marginVertical: 6 },

  sectionTitle: {
    fontFamily: fonts.bold,
    fontSize: 12,
    color: colors.mutedForeground,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginHorizontal: 14,
    marginTop: 18,
    marginBottom: 6,
  },
  row: {
    flexDirection: "row",
    backgroundColor: colors.card,
    marginHorizontal: 14,
    marginBottom: 8,
    borderRadius: 12,
    padding: 12,
    ...shadows.sm,
  },
  rowKind: { fontFamily: fonts.semibold, fontSize: 14, color: colors.foreground },
  rowSub: { fontFamily: fonts.regular, fontSize: 12, color: colors.mutedForeground, marginTop: 2 },
  rowAmt: { fontFamily: fonts.bold, fontSize: 14 },
  rowBal: { fontFamily: fonts.regular, fontSize: 11, color: colors.mutedForeground, marginTop: 2 },

  empty: { alignItems: "center", paddingTop: 40, paddingHorizontal: 24 },
  emptyEmoji: { fontSize: 36, marginBottom: 8 },
  emptyTitle: { fontFamily: fonts.bold, fontSize: 15, color: colors.foreground },
  emptyText: { fontFamily: fonts.regular, fontSize: 13, color: colors.mutedForeground, textAlign: "center", marginTop: 4 },
});
