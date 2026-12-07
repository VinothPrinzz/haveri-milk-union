import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pgClient } from "../lib/db.js";
import { adminAuth, requireRole, requireExactRole } from "../middleware/admin-auth.js";
import { paginationSchema, paginationMeta, offsetFromPage } from "../lib/pagination.js";
import { enqueuePDFInvoice, enqueuePushNotification } from "../lib/queue.js";
import { generateInvoicePdfSync } from "../lib/invoice-pdf.js";
import {
  findMinQtyViolations,
  minQtyErrorMessage,
} from "../lib/min-order-qty.js";
import { cancelSupersededSiblings } from "../lib/supersede-orders.js";
import {
  assertOrderNoOversell,
  describeShortfalls,
  getDemandShortfalls,
} from "../lib/stock-check.js";
import { resolveUnitPrice } from "../lib/rate-price.js";
import { istToday } from "../lib/ist-date.js";
import { dealerBalance, rollbackInvoiceAllocations } from "./finance-cheques.js";

type ReceiptAllocation = { invoiceId: string; invoiceNumber: string; amount: number };

// Apply a receipt across the given invoices, oldest due first. Each invoice
// is locked and takes at most its outstanding; the remainder stays on account
// (the ledger credit is the full amount).
async function allocateReceipt(
  tx: typeof pgClient,
  paymentId: string,
  invoiceIds: string[],
  amount: number,
): Promise<{ allocations: ReceiptAllocation[]; unallocated: number }> {
  const invoices: any[] = [];
  for (const invoiceId of invoiceIds) {
    const [row] = await tx`
      SELECT id, invoice_number, due_date, invoice_date,
             total_amount, paid_amount
      FROM invoices WHERE id = ${invoiceId}::uuid
      FOR UPDATE
    `;
    if (row) invoices.push(row);
  }
  const ts = (d: unknown) => (d ? new Date(d as string).getTime() : 0);
  invoices.sort((a, b) =>
    ts(a.due_date ?? a.invoice_date) - ts(b.due_date ?? b.invoice_date)
    || ts(a.invoice_date) - ts(b.invoice_date));

  let remaining = Math.round(amount * 100);   // paise
  const allocations: ReceiptAllocation[] = [];
  for (const inv of invoices) {
    if (remaining <= 0) break;
    const outstanding = Math.round(parseFloat(inv.total_amount) * 100)
                      - Math.round(parseFloat(inv.paid_amount) * 100);
    const applied = Math.min(outstanding, remaining);
    if (applied <= 0) continue;
    remaining -= applied;
    const amt = (applied / 100).toFixed(2);

    await tx`
      INSERT INTO payment_allocations (payment_id, invoice_id, amount)
      VALUES (${paymentId}::uuid, ${inv.id}::uuid, ${amt}::numeric)
    `;
    await tx`
      UPDATE invoices SET
        paid_amount    = paid_amount + ${amt}::numeric,
        payment_status = CASE
          WHEN paid_amount + ${amt}::numeric >= total_amount THEN 'paid'
          ELSE 'partial'
        END
      WHERE id = ${inv.id}::uuid
    `;
    allocations.push({ invoiceId: inv.id, invoiceNumber: inv.invoice_number, amount: applied / 100 });
  }
  return { allocations, unallocated: remaining / 100 };
}

function receiptParticulars(mode: string, allocations: ReceiptAllocation[], unallocated: number): string {
  return allocations.length > 0
    ? `Payment against ${allocations.map(a => a.invoiceNumber).join(", ")} (${mode.toUpperCase()})`
      + (unallocated > 0 ? ` + ₹${unallocated.toFixed(2)} on account` : "")
    : `On-account receipt (${mode.toUpperCase()})`;
}

// ── Correcting a recorded receipt (PATCH / DELETE /payments/:id) ──
// `payments` is shared by every receipts rail — Razorpay captures, counter
// cash, subsidy indents — and only the rows Record Payment wrote may be
// corrected by hand. Those are the ones with an RC- ledger credit keyed to the
// payment id; the gateway rail writes RP- and the counter rails write none.
// Cheques are left to the Cheque Register, which owns their lifecycle.
async function lockManualReceipt(tx: typeof pgClient, id: string) {
  const [payment] = await tx`
    SELECT id, dealer_id, amount, mode, reference, notes, invoice_id,
           to_char(received_date, 'YYYY-MM-DD') AS received_date
      FROM payments WHERE id = ${id}::uuid
       FOR UPDATE
  `;
  if (!payment) return { status: 404, error: "Payment not found" } as const;

  const [credit] = await tx`
    SELECT voucher_no FROM dealer_ledger
     WHERE reference_id = ${id}::uuid AND type = 'credit'
       AND voucher_type = 'Receipt' AND voucher_no LIKE 'RC-%'
     ORDER BY created_at
     LIMIT 1
  `;
  if (!credit) {
    return {
      status: 400,
      error: "Only receipts entered through Record Payment can be edited or deleted",
    } as const;
  }

  const [cheque] = await tx`SELECT 1 FROM cheques WHERE payment_id = ${id}::uuid LIMIT 1`;
  if (payment.mode === "cheque" || cheque) {
    return {
      status: 400,
      error: "Cheque receipts are managed from the Cheque Register — cancel the cheque there instead",
    } as const;
  }

  return { payment, voucherNo: credit.voucher_no as string } as const;
}

// dealer_ledger is append-only, so a receipt is never updated or removed
// there: its credit is cancelled by a matching debit. The reversal is dated
// on the receipt's own day so the two net off in any date-ranged view, and it
// keeps voucher_type 'Receipt' so the Day Book and refund accounting — which
// skip receipts when reading 'adjustment' rows — skip it as well.
// Returns the dealer's balance after the reversal.
async function reverseReceiptLedger(
  tx: typeof pgClient,
  args: {
    dealerId: string; paymentId: string; amount: number; voucherNo: string;
    voucherDate: string; reason: string; performedBy: string;
  },
): Promise<number> {
  const balanceAfter = (await dealerBalance(tx, args.dealerId)) - args.amount;
  const particulars = `Receipt ${args.voucherNo} ${args.reason}`;
  await tx`
    INSERT INTO dealer_ledger (
      dealer_id, type, amount,
      reference_id, reference_type,
      description, balance_after, performed_by,
      voucher_no, voucher_type, particulars, voucher_date
    ) VALUES (
      ${args.dealerId}::uuid, 'debit', ${args.amount.toFixed(2)}::numeric,
      ${args.paymentId}::uuid, 'adjustment'::ledger_ref_type,
      ${particulars}, ${balanceAfter.toFixed(2)}::numeric, ${args.performedBy}::uuid,
      ${`RV-${args.voucherNo.slice(3)}`}, 'Receipt', ${particulars},
      ${args.voucherDate}::date
    )
  `;
  return balanceAfter;
}

export async function financeRoutes(app: FastifyInstance) {
  // ═══ INVOICES ═══

  // GET /api/v1/invoices
  app.get(
    "/api/v1/invoices",
    { preHandler: [adminAuth, requireRole("finance.view")] },
    async (request, reply) => {
      const querySchema = paginationSchema.extend({
        dealer:        z.string().optional(),        // dealer NAME, fuzzy
        dealerId:      z.string().uuid().optional(), // exact dealer, for pickers
        dateFrom:      z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        dateTo:        z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        routeId:       z.string().uuid().optional(),
        paymentStatus: z.enum(["paid","unpaid","partial"]).optional(),
        search:        z.string().optional(),  // matches invoice_number too
        openOnly:      z.enum(["true","false"]).optional(),  // unpaid + partial
      });
      const q = querySchema.parse(request.query);
      const offset = offsetFromPage(q.page, q.limit);

      const dealerSearch  = q.dealer ? `%${q.dealer}%` : null;
      const dealerId      = q.dealerId ?? null;
      const generalSearch = q.search ? `%${q.search}%` : null;
      const dateFrom      = q.dateFrom ?? null;
      const dateTo        = q.dateTo   ? q.dateTo + "T23:59:59Z" : null;
      const routeId       = q.routeId  ?? null;
      const status        = q.paymentStatus ?? null;
      const openOnly      = q.openOnly === "true";
   
      const rows = await pgClient`
        SELECT
          i.id,
          i.invoice_number         AS "invoiceNumber",
          i.order_id               AS "orderId",
          i.invoice_date           AS "invoiceDate",
          i.due_date               AS "dueDate",
          i.taxable_amount         AS "taxableAmount",
          i.cgst,
          i.sgst,
          i.total_tax              AS "totalTax",
          i.total_amount           AS "totalAmount",
          i.paid_amount            AS "paidAmount",
          -- Outstanding on this invoice. Payment pickers key off this, so it
          -- ships from the server rather than being re-derived per caller.
          GREATEST(0, i.total_amount - COALESCE(i.paid_amount, 0)) AS "balanceAmount",
          i.payment_status         AS "paymentStatus",
          i.pdf_url                AS "pdfUrl",
          i.dealer_name            AS "dealerName",
          i.dealer_gst_number      AS "dealerGstNumber",
          d.id                     AS "dealerId",
          d.code                   AS "dealerCode",
          -- invoices.route_id is never populated at creation, so the route
          -- comes from the order's snapshotted route (falling back to the
          -- dealer's primary for pre-0040 orders) — same rule as the invoice
          -- detail endpoint and the PDF renderer.
          COALESCE(o.route_id, ds.route_id, d.route_id) AS "routeId",
          r.code                   AS "routeCode",
          r.name                   AS "routeName",
          -- A counter sale / gate pass invoice points at direct_sales, not
          -- orders, so these three read NULL without the ds fallback.
          COALESCE(o.payment_mode::text, ds.payment_mode::text) AS "paymentMode",
          COALESCE(
            o.item_count,
            (SELECT count(*)::int FROM direct_sale_items dsi
              WHERE dsi.direct_sale_id = ds.id)
          )                        AS "itemCount",
          COALESCE(o.delivery_date, ds.sale_date) AS "deliveryDate",
          -- Overdue days: only for unpaid/partial with a due_date in the past
          CASE
            WHEN i.payment_status <> 'paid' AND i.due_date IS NOT NULL
            THEN GREATEST(0, ((now() AT TIME ZONE 'Asia/Kolkata')::date - i.due_date))
            ELSE 0
          END                      AS "overdueDays"
        FROM invoices i
        JOIN dealers d       ON d.id = i.dealer_id
        -- Play Store demo route: a reviewer's test activity is not the union's
        -- trade and must never reach this report. Mirrors routes/sales-reports.ts.
        AND NOT EXISTS (SELECT 1 FROM routes demo_rt
                         WHERE demo_rt.code = 'DEMO'
                           AND demo_rt.id = d.route_id)
        LEFT JOIN orders o   ON o.id = i.order_id
        LEFT JOIN direct_sales ds ON ds.id = i.order_id
        LEFT JOIN routes r   ON r.id = COALESCE(o.route_id, ds.route_id, d.route_id)
        WHERE (${dealerSearch}::text  IS NULL OR d.name ILIKE ${dealerSearch ?? ''})
          AND (${dealerId}::uuid IS NULL OR i.dealer_id = ${dealerId ?? '00000000-0000-0000-0000-000000000000'}::uuid)
          AND (${generalSearch}::text IS NULL OR
               d.name ILIKE ${generalSearch ?? ''} OR
               i.invoice_number ILIKE ${generalSearch ?? ''})
          AND (${dateFrom}::timestamptz IS NULL OR i.invoice_date >= ${dateFrom ?? '1970-01-01'}::timestamptz)
          AND (${dateTo}::timestamptz   IS NULL OR i.invoice_date <= ${dateTo   ?? '2099-12-31'}::timestamptz)
          AND (${routeId}::uuid IS NULL OR COALESCE(o.route_id, ds.route_id, d.route_id) = ${routeId ?? '00000000-0000-0000-0000-000000000000'}::uuid)
          AND (${status}::text  IS NULL OR i.payment_status = ${status ?? 'unpaid'})
          -- Open = still receivable: unpaid, AND its order / sale was not
          -- cancelled (deleted). A cancelled document keeps its invoice row,
          -- so without this the Record Payment picker offered dead invoices.
          -- Same rule as AR Aging (finance-ar-aging.ts).
          AND (NOT ${openOnly}::boolean OR (
                i.payment_status <> 'paid' AND i.total_amount > i.paid_amount
            AND NOT EXISTS (SELECT 1 FROM direct_sales ds_x
                             WHERE ds_x.id = i.order_id AND ds_x.status = 'cancelled')
            AND NOT EXISTS (SELECT 1 FROM orders o_x
                             WHERE o_x.id = i.order_id AND o_x.status IN ('cancelled', 'draft'))
            AND NOT EXISTS (SELECT 1 FROM employee_orders eo_x
                             WHERE eo_x.id = i.order_id AND eo_x.status IN ('cancelled', 'draft'))
          ))
        ORDER BY i.invoice_date DESC
        LIMIT ${q.limit} OFFSET ${offset}
      `;

      const [countRow] = await pgClient`
        SELECT count(*)::int AS count
        FROM invoices i
        JOIN dealers d       ON d.id = i.dealer_id
        -- Play Store demo route: a reviewer's test activity is not the union's
        -- trade and must never reach this report. Mirrors routes/sales-reports.ts.
        AND NOT EXISTS (SELECT 1 FROM routes demo_rt
                         WHERE demo_rt.code = 'DEMO'
                           AND demo_rt.id = d.route_id)
        LEFT JOIN orders o   ON o.id = i.order_id
        LEFT JOIN direct_sales ds ON ds.id = i.order_id
        WHERE (${dealerSearch}::text  IS NULL OR d.name ILIKE ${dealerSearch ?? ''})
          AND (${dealerId}::uuid IS NULL OR i.dealer_id = ${dealerId ?? '00000000-0000-0000-0000-000000000000'}::uuid)
          AND (${generalSearch}::text IS NULL OR
               d.name ILIKE ${generalSearch ?? ''} OR
               i.invoice_number ILIKE ${generalSearch ?? ''})
          AND (${dateFrom}::timestamptz IS NULL OR i.invoice_date >= ${dateFrom ?? '1970-01-01'}::timestamptz)
          AND (${dateTo}::timestamptz   IS NULL OR i.invoice_date <= ${dateTo   ?? '2099-12-31'}::timestamptz)
          AND (${routeId}::uuid IS NULL OR COALESCE(o.route_id, ds.route_id, d.route_id) = ${routeId ?? '00000000-0000-0000-0000-000000000000'}::uuid)
          AND (${status}::text  IS NULL OR i.payment_status = ${status ?? 'unpaid'})
          -- Open = still receivable: unpaid, AND its order / sale was not
          -- cancelled (deleted). A cancelled document keeps its invoice row,
          -- so without this the Record Payment picker offered dead invoices.
          -- Same rule as AR Aging (finance-ar-aging.ts).
          AND (NOT ${openOnly}::boolean OR (
                i.payment_status <> 'paid' AND i.total_amount > i.paid_amount
            AND NOT EXISTS (SELECT 1 FROM direct_sales ds_x
                             WHERE ds_x.id = i.order_id AND ds_x.status = 'cancelled')
            AND NOT EXISTS (SELECT 1 FROM orders o_x
                             WHERE o_x.id = i.order_id AND o_x.status IN ('cancelled', 'draft'))
            AND NOT EXISTS (SELECT 1 FROM employee_orders eo_x
                             WHERE eo_x.id = i.order_id AND eo_x.status IN ('cancelled', 'draft'))
          ))
      `;
   
      return reply.send({
        data: rows,
        ...paginationMeta(countRow?.count ?? 0, q.page, q.limit),
      });
    }
  );

  // GET /api/v1/invoices/:id — invoice detail with order items
  app.get(
    "/api/v1/invoices/:id",
    { preHandler: [adminAuth, requireRole("finance.view")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
   
      const [invoice] = await pgClient`
        SELECT
          i.id,
          i.invoice_number      AS "invoiceNumber",
          i.order_id            AS "orderId",
          i.invoice_date        AS "invoiceDate",
          i.due_date            AS "dueDate",
          i.taxable_amount      AS "taxableAmount",
          i.cgst,
          i.sgst,
          i.total_tax           AS "totalTax",
          i.total_amount        AS "totalAmount",
          i.paid_amount         AS "paidAmount",
          i.payment_status      AS "paymentStatus",
          i.pdf_url             AS "pdfUrl",
          i.dealer_name         AS "dealerName",
          i.dealer_gst_number   AS "dealerGstNumber",
          i.dealer_address      AS "dealerAddressSnapshot",
          COALESCE(o.route_id, eo.route_id, ds.route_id, d.route_id) AS "routeId",
          -- orderStatus drives the page's "a placed order is settled, so it
          -- reads PAID" fallback. A direct sale is deliberately NOT folded in:
          -- a gate pass taken on credit is 'confirmed' too, and would then
          -- wrongly read PAID. Counter sales carry a real payment_status on the
          -- invoice row instead (see generateDirectSaleInvoicePdfSync).
          COALESCE(o.status, eo.status)            AS "orderStatus",
          COALESCE(o.payment_mode, eo.payment_mode, ds.payment_mode) AS "paymentMode",
          COALESCE(
            o.item_count, eo.item_count,
            (SELECT count(*)::int FROM direct_sale_items dsi
              WHERE dsi.direct_sale_id = ds.id)
          )                                        AS "itemCount",
          COALESCE(o.delivery_date, eo.delivery_date, ds.sale_date) AS "deliveryDate",
          COALESCE(o.subtotal, eo.subtotal, ds.subtotal)        AS "orderSubtotal",
          COALESCE(o.total_gst, eo.total_gst, ds.total_gst)     AS "orderTotalGst",
          COALESCE(o.grand_total, eo.grand_total, ds.grand_total) AS "orderGrandTotal",
          -- Party block (live, not snapshot — use the dealer_* columns on the
          -- invoice itself for the GST number / name as at invoice time).
          -- An employee-subsidy invoice has dealer_id NULL and employee_id set
          -- (migration 0062), so the party fields fall back to the employee.
          CASE WHEN i.employee_id IS NOT NULL THEN 'employee' ELSE 'dealer' END
                                AS "partyType",
          COALESCE(d.id, e.id)  AS "dealerId",
          COALESCE(d.code, e.employee_code) AS "dealerCode",
          COALESCE(d.name, e.name)  AS "currentDealerName",
          COALESCE(d.phone, e.phone) AS "dealerPhone",
          d.gst_number          AS "dealerCurrentGst",
          d.address             AS "dealerAddress",
          d.city                AS "dealerCity",
          d.state               AS "dealerState",
          d.pin_code            AS "dealerPincode",
          -- Route block
          r.code                AS "routeCode",
          r.name                AS "routeName"
        FROM invoices i
        LEFT JOIN dealers d   ON d.id = i.dealer_id
        LEFT JOIN employees e ON e.id = i.employee_id
        LEFT JOIN orders o    ON o.id = i.order_id
        LEFT JOIN employee_orders eo ON eo.id = i.order_id
        -- Third rail: a counter sale / gate pass. invoices.order_id points at
        -- direct_sales.id there, so without this join the header came back with
        -- NULL status / mode / delivery date and the page footed the invoice at
        -- GST-only. Exactly one of these three can match a given invoice.
        LEFT JOIN direct_sales ds ON ds.id = i.order_id
        -- Route is derived from the order's snapshotted route (the route it was
        -- placed for), falling back to the dealer's primary route — mirrors the
        -- server-side PDF renderer. invoices.route_id is not populated for
        -- dealer invoices at creation, so it isn't used here.
        LEFT JOIN routes r ON r.id = COALESCE(o.route_id, eo.route_id, ds.route_id, d.route_id)
        WHERE i.id = ${id}
        LIMIT 1
      `;
      if (!invoice) return reply.status(404).send({ error: "Invoice not found" });
   
      // Line items with HSN + pack size from products (fallbacks for
      // products that have been soft-deleted since the order).
      const items = await pgClient`
        SELECT
          oi.product_id     AS "productId",
          oi.product_name   AS "productName",
          COALESCE(p.hsn_no, '')      AS "hsnNo",
          COALESCE(p.pack_size::text, '') AS "packSize",
          oi.quantity,
          oi.unit_price     AS "unitPrice",
          oi.gst_percent    AS "gstPercent",
          -- CGST/SGST split = half each of total GST
          (oi.gst_amount / 2)::numeric(10,2) AS "cgstAmount",
          (oi.gst_amount / 2)::numeric(10,2) AS "sgstAmount",
          (oi.gst_percent / 2)::numeric(5,2) AS "cgstPercent",
          (oi.gst_percent / 2)::numeric(5,2) AS "sgstPercent",
          oi.gst_amount     AS "gstAmount",
          oi.line_total     AS "lineTotal",
          -- Basic = line subtotal before GST
          (oi.quantity * oi.unit_price)::numeric(10,2) AS "basic"
        FROM order_items oi
        LEFT JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = ${(invoice as any).orderId}
        UNION ALL
        -- Employee-subsidy invoices point at an employee_orders id; only one of
        -- these three branches can match a given invoice.
        SELECT
          eoi.product_id, eoi.product_name,
          COALESCE(p.hsn_no, ''), COALESCE(p.pack_size::text, ''),
          eoi.quantity, eoi.unit_price, eoi.gst_percent,
          (eoi.gst_amount / 2)::numeric(10,2),
          (eoi.gst_amount / 2)::numeric(10,2),
          (eoi.gst_percent / 2)::numeric(5,2),
          (eoi.gst_percent / 2)::numeric(5,2),
          eoi.gst_amount, eoi.line_total,
          (eoi.quantity * eoi.unit_price)::numeric(10,2)
        FROM employee_order_items eoi
        LEFT JOIN products p ON p.id = eoi.product_id
        WHERE eoi.employee_order_id = ${(invoice as any).orderId}
        UNION ALL
        -- Counter sale / gate pass. The page computes the taxable value and the
        -- grand total by summing these lines, so a missing branch here did not
        -- just blank the table — it footed the whole invoice at GST only.
        SELECT
          dsi.product_id, dsi.product_name,
          COALESCE(p.hsn_no, ''), COALESCE(p.pack_size::text, ''),
          dsi.quantity, dsi.unit_price, dsi.gst_percent,
          (dsi.gst_amount / 2)::numeric(10,2),
          (dsi.gst_amount / 2)::numeric(10,2),
          (dsi.gst_percent / 2)::numeric(5,2),
          (dsi.gst_percent / 2)::numeric(5,2),
          dsi.gst_amount, dsi.line_total,
          (dsi.quantity * dsi.unit_price)::numeric(10,2)
        FROM direct_sale_items dsi
        LEFT JOIN products p ON p.id = dsi.product_id
        WHERE dsi.direct_sale_id = ${(invoice as any).orderId}
        ORDER BY "productName"
      `;
   
      // Payments recorded against this invoice (may be empty).
      // `amount` is the part applied to this invoice (a receipt can settle
      // several invoices — see payment_allocations).
      const payments = await pgClient`
        SELECT
          p.id,
          p.received_date    AS "receivedDate",
          pa.amount,
          p.amount           AS "paymentAmount",
          p.mode,
          p.reference,
          p.notes,
          p.created_at       AS "createdAt"
        FROM payments p
        JOIN LATERAL (
          SELECT pa.amount FROM payment_allocations pa
           WHERE pa.payment_id = p.id AND pa.invoice_id = ${id}
          UNION ALL
          -- Receipts linked only via payments.invoice_id (direct sales,
          -- subsidy indents) carry no allocation rows.
          SELECT p.amount
           WHERE p.invoice_id = ${id}
             AND NOT EXISTS (SELECT 1 FROM payment_allocations x WHERE x.payment_id = p.id)
        ) pa ON true
        ORDER BY p.received_date DESC, p.created_at DESC
      `;
   
      return reply.send({ invoice, items, payments });
    }
  );

  // POST /api/v1/invoices/:id/send — (re-)generate PDF and notify dealer
  app.post(
    "/api/v1/invoices/:id/send",
    { preHandler: [adminAuth, requireRole("invoices.send")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      const [inv] = await pgClient`
        SELECT i.id, i.order_id, i.dealer_id, i.invoice_number
        FROM invoices i
        WHERE i.id = ${id}
        LIMIT 1
      `;
      if (!inv) return reply.status(404).send({ error: "Invoice not found" });

      // Re-generate PDF synchronously so the URL is fresh.
      try {
        await generateInvoicePdfSync(inv.order_id as string);
      } catch (err) {
        console.error("[invoices/send] PDF generation failed:", err);
        return reply.status(500).send({ error: "Failed to generate invoice PDF" });
      }

      // Enqueue a push notification to the dealer.
      try {
        await enqueuePushNotification({
          event:    "custom",
          dealerId: inv.dealer_id as string,
          orderId:  inv.order_id  as string,
          title:    "Invoice ready",
          body:     `Your GST invoice ${inv.invoice_number} is ready. Tap to download.`,
        });
      } catch (err) {
        // Non-fatal — PDF is generated, push is best-effort.
        console.warn("[invoices/send] Push notification failed:", err);
      }

      return reply.send({ message: "Invoice sent successfully" });
    }
  );

  // POST /api/v1/invoices/:id/cancel — void an unpaid invoice (no payments linked)
  app.post(
    "/api/v1/invoices/:id/cancel",
    { preHandler: [adminAuth, requireRole("finance.manage")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      const [inv] = await pgClient`
        SELECT id, payment_status, invoice_number
        FROM invoices
        WHERE id = ${id}
        LIMIT 1
      `;
      if (!inv) return reply.status(404).send({ error: "Invoice not found" });

      if (inv.payment_status === "paid") {
        return reply.status(409).send({
          error: "Cannot cancel a paid invoice",
          message: "This invoice has been fully paid and cannot be cancelled.",
        });
      }

      // Block cancel if any payment records exist (partial payments were made).
      const [payCount] = await pgClient`
        SELECT (
          (SELECT count(*) FROM payments WHERE invoice_id = ${id}) +
          (SELECT count(*) FROM payment_allocations WHERE invoice_id = ${id})
        )::int AS count
      `;
      if ((payCount?.count ?? 0) > 0) {
        return reply.status(409).send({
          error: "Cannot cancel invoice with payments",
          message: "One or more payments are recorded against this invoice. Reverse the payments first.",
        });
      }

      await pgClient`DELETE FROM invoices WHERE id = ${id}`;

      return reply.send({ message: `Invoice ${inv.invoice_number} cancelled successfully` });
    }
  );

  // ═══ REPORTS ═══

  // GET /api/v1/reports/sales
  app.get(
    "/api/v1/reports/sales",
    { preHandler: [adminAuth, requireRole("reports.view")] },
    async (request, reply) => {
      const schema = z.object({ dateFrom: z.string().optional(), dateTo: z.string().optional() });
      const query = schema.parse(request.query);

      const [summary] = await pgClient`
        SELECT count(*)::int AS total_orders,
               COALESCE(sum(grand_total), 0)::numeric AS total_revenue,
               COALESCE(avg(grand_total), 0)::numeric AS avg_order_value
        FROM orders WHERE status != 'cancelled'
      `;

      const [dealerCount] = await pgClient`SELECT count(*)::int AS count FROM dealers WHERE active = true AND deleted_at IS NULL`;

      const zoneRevenue = await pgClient`
        SELECT z.name AS zone_name, z.slug, count(o.id)::int AS orders,
               COALESCE(sum(o.grand_total), 0)::numeric AS revenue
        FROM zones z
        LEFT JOIN orders o ON o.zone_id = z.id AND o.status != 'cancelled'
        GROUP BY z.id, z.name, z.slug ORDER BY revenue DESC
      `;

      const topDealers = await pgClient`
        SELECT d.name, z.name AS zone_name, count(o.id)::int AS orders,
               COALESCE(sum(o.grand_total), 0)::numeric AS revenue,
               COALESCE(avg(o.grand_total), 0)::numeric AS avg_order,
               COALESCE(w.balance, 0)::numeric AS wallet_balance
        FROM dealers d
        JOIN zones z ON z.id = d.zone_id
        LEFT JOIN orders o ON o.dealer_id = d.id AND o.status != 'cancelled'
        LEFT JOIN dealer_wallets w ON w.dealer_id = d.id
        -- Soft-deleted dealers still count toward revenue they actually
        -- generated — they are only hidden when they have nothing to show.
        WHERE (d.deleted_at IS NULL OR o.id IS NOT NULL)
        GROUP BY d.id, d.name, z.name, w.balance
        ORDER BY revenue DESC LIMIT 10
      `;

      return reply.send({
        summary: { ...summary, activeDealers: dealerCount?.count ?? 0 },
        zoneRevenue,
        topDealers,
      });
    }
  );

  // GET /api/v1/reports/dealer-wise
  app.get(
    "/api/v1/reports/dealer-wise",
    { preHandler: [adminAuth, requireRole("reports.view")] },
    async (request, reply) => {
      const rows = await pgClient`
        SELECT d.name, z.name AS zone_name, count(o.id)::int AS orders,
               COALESCE(sum(o.grand_total), 0)::numeric AS revenue,
               COALESCE(avg(o.grand_total), 0)::numeric AS avg_order,
               COALESCE(w.balance, 0)::numeric AS wallet_balance
        FROM dealers d
        JOIN zones z ON z.id = d.zone_id
        LEFT JOIN orders o ON o.dealer_id = d.id AND o.status != 'cancelled'
        LEFT JOIN dealer_wallets w ON w.dealer_id = d.id
        -- Deleting a dealer must not delete the revenue they booked: keep
        -- them in the report as long as they have orders behind them.
        WHERE (d.deleted_at IS NULL OR o.id IS NOT NULL)
        GROUP BY d.id, d.name, z.name, w.balance
        ORDER BY revenue DESC
      `;
      return reply.send({ data: rows });
    }
  );

  // GET /api/v1/reports/dispatch
  app.get(
    "/api/v1/reports/dispatch",
    { preHandler: [adminAuth, requireRole("reports.view")] },
    async (request, reply) => {
      const rows = await pgClient`
        SELECT r.name AS route_name, count(ra.id)::int AS trips,
               avg(ra.dealer_count)::int AS avg_dealers,
               sum(ra.item_count)::int AS total_crates,
               count(CASE WHEN ra.status = 'dispatched' OR ra.status = 'delivered' THEN 1 END)::int AS completed
        FROM routes r
        LEFT JOIN route_assignments ra ON ra.route_id = r.id
        -- A deleted route keeps its line for as long as it has trips behind
        -- it: this is a record of dispatches that happened, not of routes that
        -- still run. It drops off once it never dispatched anything.
        WHERE r.code <> 'DEMO'
          AND (r.deleted_at IS NULL
           OR EXISTS (SELECT 1 FROM route_assignments ra2 WHERE ra2.route_id = r.id))
        GROUP BY r.id, r.name ORDER BY r.name
      `;
      return reply.send({ data: rows });
    }
  );

  // GET /api/v1/reports/zone-revenue
  app.get(
    "/api/v1/reports/zone-revenue",
    { preHandler: [adminAuth, requireRole("reports.view")] },
    async (request, reply) => {
      const rows = await pgClient`
        SELECT z.name, z.slug, z.icon, z.color,
               count(DISTINCT d.id)::int AS dealer_count,
               count(o.id)::int AS order_count,
               COALESCE(sum(o.grand_total), 0)::numeric AS revenue
        FROM zones z
        LEFT JOIN dealers d ON d.zone_id = z.id AND d.deleted_at IS NULL
        LEFT JOIN orders o ON o.zone_id = z.id AND o.status != 'cancelled'
        WHERE z.active = true
        GROUP BY z.id, z.name, z.slug, z.icon, z.color
        ORDER BY revenue DESC
      `;
      const totalRevenue = rows.reduce((a: number, r: any) => a + parseFloat(r.revenue), 0);
      return reply.send({ data: rows.map((r: any) => ({ ...r, percentage: totalRevenue > 0 ? Math.round((parseFloat(r.revenue) / totalRevenue) * 100) : 0 })) });
    }
  );

  // GET /api/v1/reports/fgs-movement
  app.get(
    "/api/v1/reports/fgs-movement",
    { preHandler: [adminAuth, requireRole("reports.view")] },
    async (request, reply) => {
      const schema = z.object({ dateFrom: z.string().optional(), dateTo: z.string().optional() });
      const query = schema.parse(request.query);
      const targetDate = (query.dateFrom ?? istToday()) as string;

      // Reads the STORED fgs_stock_log columns verbatim — deliberately left on
      // the raw table rather than fgs_day, so a historical movement report
      // reproduces exactly what was recorded on the day.
      const rows = await pgClient`
        SELECT p.id, p.name, p.icon, c.name AS category_name,
               COALESCE(f.opening, p.stock) AS opening,
               COALESCE(f.received, 0) AS received,
               COALESCE(f.dispatched, 0) AS dispatched,
               COALESCE(f.wastage, 0) AS wastage,
               COALESCE(f.closing, p.stock) AS closing
        FROM products p
        JOIN categories c ON c.id = p.category_id
        LEFT JOIN fgs_stock_log f ON f.product_id = p.id AND f.date = ${targetDate}::date
        WHERE p.deleted_at IS NULL
        ORDER BY p.sort_order
      `;
      return reply.send({ data: rows });
    }
  );

  // ═══ ADMIN-PLACED ORDERS (Call Desk) ═══

  // POST /api/v1/orders/admin-place — place order on behalf of a dealer
  app.post(
    "/api/v1/orders/admin-place",
    { preHandler: [adminAuth, requireRole("orders.create")] },
    async (request, reply) => {
      const schema = z.object({
        dealerId: z.string().uuid(),
        // The delivery route this indent is for. The admin picks it from the
        // dealer's assigned routes (Record Indent page); omitted → the
        // dealer's primary/active route.
        routeId: z.string().uuid().nullable().optional(),
        items: z.array(z.object({ productId: z.string().uuid(), quantity: z.number().int().min(1) })).min(1),
        paymentMode: z.enum(["wallet", "upi", "credit"]).default("upi"),
        paymentReference: z.string().optional(),            // ← NEW
        notes: z.string().optional(),
      });
      const body = schema.parse(request.body);

      // Get dealer zone + primary route
      const [dealer] = await pgClient`SELECT id, zone_id, route_id FROM dealers WHERE id = ${body.dealerId} AND deleted_at IS NULL`;
      if (!dealer) return reply.status(404).send({ error: "Dealer not found" });

      // ── Resolve the order's delivery route ──
      // Default to the dealer's primary route; if the admin picked one, it
      // must be a route the dealer is actually assigned to (dealer_routes) so
      // the order lands on a route that will dispatch it. Snapshotting it on
      // the order keeps dispatch/route-sheets grouping stable even if the
      // dealer's primary route later changes.
      let routeId: string | null = dealer.route_id ?? null;
      if (body.routeId) {
        const [assigned] = await pgClient`
          SELECT 1 FROM dealer_routes
           WHERE dealer_id = ${body.dealerId} AND route_id = ${body.routeId}::uuid
           LIMIT 1
        `;
        const isPrimary = dealer.route_id && String(dealer.route_id) === body.routeId;
        if (!assigned && !isPrimary) {
          return reply.status(400).send({
            error: "Route not assigned",
            message: "The selected route is not assigned to this customer.",
          });
        }
        routeId = body.routeId;
      }

      // Get products
      // mrp + category name feed the rate-category price resolver: a
      // 'Credit Inst-MRP' customer pays MRP on milk. See lib/rate-price.ts.
      const productRows = await pgClient`
        SELECT p.id, p.name,
               p.base_price::text  AS "basePrice",
               p.mrp::text         AS mrp,
               p.gst_percent::text AS "gstPercent",
               p.stock, p.available,
               p.code              AS code,
               c.name              AS "categoryName"
          FROM products p
          JOIN categories c ON c.id = p.category_id
         WHERE p.id = ANY(${body.items.map(i => i.productId)}::uuid[])`;
      const productMap = new Map(productRows.map((p: any) => [p.id, p]));

      // The customer's rate category decides which price each line bills at.
      const [rateRow] = await pgClient`
        SELECT rate_category::text AS "rateCategory"
          FROM dealers WHERE id = ${body.dealerId} LIMIT 1
      `;
      const rateCategory = (rateRow?.rateCategory ?? null) as string | null;

      // Validate + calculate
      let subtotal = 0, totalGst = 0;
      const orderItemsData: any[] = [];
      for (const item of body.items) {
        const product = productMap.get(item.productId);
        if (!product) return reply.status(400).send({ error: `Product ${item.productId} not found` });
        if (!product.available) return reply.status(400).send({ error: `${product.name} unavailable` });
        if (product.stock < item.quantity) return reply.status(400).send({ error: `${product.name}: only ${product.stock} in stock` });
        const price = resolveUnitPrice(product, rateCategory), gstPct = parseFloat(product.gstPercent);
        const lineSub = price * item.quantity, lineGst = lineSub * (gstPct / 100);
        subtotal += lineSub; totalGst += lineGst;
        orderItemsData.push({
          productId: item.productId,
          productName: product.name,
          quantity: item.quantity,
          unitPrice: price.toFixed(2),
          gstPercent: gstPct.toFixed(2),
          gstAmount: lineGst.toFixed(2),
          lineTotal: (lineSub + lineGst).toFixed(2)
        });
      }

      const grandTotal = subtotal + totalGst;

      // Milk + curd order minimum (≥12 L/kg combined). Only the FIRST live
      // order on this route for the delivery date carries it, so a call-desk
      // top-up onto a run the customer has already booked goes straight
      // through. Admin-placed indents land on today IST (the INSERT below
      // leaves delivery_date to its default), which is what the sibling
      // lookup assumes when no date is passed.
      const minQtyViolations = await findMinQtyViolations(body.items, {
        dealerId: body.dealerId,
        routeId,
      });
      if (minQtyViolations.length > 0) {
        return reply.status(400).send({
          error: "Minimum order quantity",
          message: minQtyErrorMessage(minQtyViolations),
          violations: minQtyViolations,
        });
      }

      // UPI Reference validation
      if (body.paymentMode === "upi" && !body.paymentReference?.trim()) {
        return reply.status(400).send({ error: "paymentReference is required for UPI" });
      }

      // Stock pre-check (advisory) — refuse early, before the wallet moves.
      // assertOrderNoOversell inside the transaction is the authority.
      const preShortfalls = await getDemandShortfalls(pgClient, body.items, istToday());
      if (preShortfalls.length > 0) {
        return reply.status(409).send({
          error: "Insufficient stock",
          message: `Not enough stock for: ${describeShortfalls(preShortfalls)}`,
          shortfalls: preShortfalls,
        });
      }

      // Wallet deduction if applicable
      if (body.paymentMode === "wallet") {
        const result = await pgClient`UPDATE dealer_wallets SET balance = balance - ${grandTotal.toFixed(2)}::numeric, updated_at = now() WHERE dealer_id = ${body.dealerId} AND balance >= ${grandTotal.toFixed(2)}::numeric RETURNING balance`;
        if (result.length === 0) return reply.status(402).send({ error: "Insufficient wallet balance" });
      }

      try {
        const result = await pgClient.begin(async (_tx) => {
          const tx = _tx as unknown as typeof pgClient;
          const [order] = await tx`
            INSERT INTO orders (
              dealer_id, zone_id, route_id, status, payment_mode, payment_reference,   -- ← NEW
              subtotal, total_gst, grand_total, item_count, notes, placed_by,
              created_at, updated_at
            )
            VALUES (
              ${body.dealerId}, ${dealer.zone_id}, ${routeId}::uuid, 'confirmed', ${body.paymentMode},
              ${body.paymentReference ?? null},                             -- ← NEW
              ${subtotal.toFixed(2)}::numeric, ${totalGst.toFixed(2)}::numeric,
              ${grandTotal.toFixed(2)}::numeric, ${orderItemsData.length},
              ${body.notes ?? null}, ${request.admin!.userId}, now(), now()
            )
            RETURNING id, created_at
          `;

          for (const item of orderItemsData) {
            await tx`INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, gst_percent, gst_amount, line_total) VALUES (${order!.id}, ${item.productId}, ${item.productName}, ${item.quantity}, ${item.unitPrice}::numeric, ${item.gstPercent}::numeric, ${item.gstAmount}::numeric, ${item.lineTotal}::numeric)`;
          }

          for (const item of body.items) {
            await tx`UPDATE products SET stock = stock - ${item.quantity}, updated_at = now() WHERE id = ${item.productId}`;
          }
          // Latch the deduction so a later cancel restores exactly once. See migration 0049.
          await tx`UPDATE orders SET stock_deducted = true WHERE id = ${order!.id}`;

          // Admin-placed orders settle at placement, so they are inserted
          // 'confirmed' (not 'pending' — dispatch/finance only look at
          // 'confirmed'; see orders.ts). Stamp confirm time + the route-based
          // self-cancel window (LEAST(now + 30 min, route close time for the
          // delivery date)), identical to the Call Desk POST /orders path.
          await tx`
            UPDATE orders
               SET confirmed_at = now(),
                   cancel_window_ends_at = LEAST(
                     now() + interval '30 minutes',
                     COALESCE(
                       (orders.delivery_date + (
                          SELECT tw.close_time FROM time_windows tw
                           WHERE tw.route_id = COALESCE(orders.route_id, d.route_id)
                           ORDER BY tw.close_time DESC LIMIT 1
                        )) AT TIME ZONE 'Asia/Kolkata',
                       now() + interval '30 minutes'
                     )
                   )
              FROM dealers d
             WHERE orders.id = ${order!.id}::uuid
               AND orders.dealer_id = d.id
          `;

          // One live order per (dealer, delivery_date): this is now the day's
          // placed order, so cancel any stranded twin (draft / unpaid) for the
          // same date.
          await cancelSupersededSiblings(tx, order!.id as string);

          // Authoritative, race-safe stock gate — after the supersede above, so
          // a freed sibling's reservation doesn't count against this order.
          await assertOrderNoOversell(tx, order!.id as string);

          if (body.paymentMode === "wallet") {
            const [w] = await tx`SELECT balance FROM dealer_wallets WHERE dealer_id = ${body.dealerId}`;
            await tx`INSERT INTO dealer_ledger (dealer_id, type, amount, reference_id, reference_type, description, balance_after, performed_by) VALUES (${body.dealerId}, 'debit', ${grandTotal.toFixed(2)}::numeric, ${order!.id}, 'order', ${"Call Desk order " + order!.id}, ${w!.balance}::numeric, ${request.admin!.userId})`;
          }

          // Credit-mode orders are debits against the dealer's credit line.
          // No wallet movement; just an audit row + running balance for the
          // credit-available calculation — the same maths the Call Desk
          // POST /orders and standing-indent confirm paths use. Without this
          // the order never reaches the books (Dealer Ledger, outstanding,
          // available balance).
          if (body.paymentMode === "credit") {
            const [bal] = await tx`
              SELECT
                COALESCE(d.opening_balance, 0)
                + COALESCE((SELECT SUM(CASE WHEN dl.type = 'credit'
                                             AND COALESCE(dl.voucher_type,'') <> 'Opening'
                                            THEN dl.amount ELSE 0 END)
                              FROM dealer_ledger dl WHERE dl.dealer_id = d.id), 0)
                - COALESCE((SELECT SUM(CASE WHEN dl.type = 'debit'
                                             AND COALESCE(dl.voucher_type,'') <> 'Opening'
                                            THEN dl.amount ELSE 0 END)
                              FROM dealer_ledger dl WHERE dl.dealer_id = d.id), 0)
                AS bal
              FROM dealers d WHERE d.id = ${body.dealerId}
            `;
            const balanceAfter = parseFloat(bal!.bal) - grandTotal;
            await tx`
              INSERT INTO dealer_ledger
                (dealer_id, type, amount,
                 reference_id, reference_type,
                 voucher_type, voucher_date,
                 description, balance_after, performed_by)
              VALUES
                (${body.dealerId}, 'debit', ${grandTotal.toFixed(2)}::numeric,
                 ${order!.id}, 'order',
                 'Invoice', now()::date,
                 ${"Call Desk credit order " + order!.id},
                 ${balanceAfter.toFixed(2)}::numeric,
                 ${request.admin!.userId})
            `;
          }

          return order;
        });

        // Rest of the success response and PDF generation remains unchanged
        try {
          await enqueuePDFInvoice(result!.id);
        } catch (err) {
          console.warn("[orders] PDF enqueue failed:", err);
        }

        try {
          await enqueuePushNotification({
            event: "order.confirmed",
            dealerId: body.dealerId,
            orderId: result!.id,
          });
        } catch (err) {
          console.warn("[orders] Push enqueue failed:", err);
        }

        let invoiceNumber: string | null = null;
        let invoicePdfUrl: string | null = null;
        try {
          const pdfResult = await generateInvoicePdfSync(result!.id);
          invoicePdfUrl = pdfResult?.pdfUrl ?? null;
          const [inv] = await pgClient`
            SELECT invoice_number FROM invoices WHERE order_id = ${result!.id} LIMIT 1
          `;
          invoiceNumber = inv?.invoice_number ?? null;
        } catch (err) {
          console.error("[admin-place] Invoice generation failed:", err);
        }

        return reply.status(201).send({
          message: "Order placed successfully",
          order: {
            id: result!.id,
            grandTotal: grandTotal.toFixed(2),
            itemCount: orderItemsData.length
          },
          invoiceNumber,
          invoicePdfUrl
        });
      } catch (err) {
        if (body.paymentMode === "wallet") {
          await pgClient`UPDATE dealer_wallets SET balance = balance + ${grandTotal.toFixed(2)}::numeric, updated_at = now() WHERE dealer_id = ${body.dealerId}`;
        }
        throw err;
      }
    }
  );

  // ═══ SETTLEMENTS ═══

  // GET /api/v1/settlements
  app.get(
    "/api/v1/settlements",
    { preHandler: [adminAuth, requireRole("finance.view")] },
    async (request, reply) => {
      const query = paginationSchema.parse(request.query);
      const offset = offsetFromPage(query.page, query.limit);
      const rows = await pgClient`
        SELECT id, settlement_date, total_amount, dealer_count, status, bank_reference, notes, processed_at, created_at
        FROM settlements ORDER BY settlement_date DESC
        LIMIT ${query.limit} OFFSET ${offset}
      `;
      const [countRow] = await pgClient`SELECT count(*)::int AS count FROM settlements`;
      return reply.send({ data: rows, ...paginationMeta(countRow?.count ?? 0, query.page, query.limit) });
    }
  );

  // ═══ OUTSTANDING / DUES ═══

  // GET /api/v1/outstanding
  app.get(
    "/api/v1/outstanding",
    { preHandler: [adminAuth, requireRole("finance.view")] },
    async (request, reply) => {
      const rows = await pgClient`
        SELECT d.id, d.name, d.city, z.name AS zone_name,
               COALESCE(SUM(CASE WHEN o.status IN ('confirmed','dispatched') THEN o.grand_total ELSE 0 END), 0)::numeric AS outstanding,
               COALESCE(SUM(CASE WHEN o.status = 'confirmed' AND o.created_at < now() - interval '3 days' THEN o.grand_total ELSE 0 END), 0)::numeric AS overdue,
               MAX(o.created_at) AS last_order_date,
               CASE
                 WHEN SUM(CASE WHEN o.status = 'confirmed' AND o.created_at < now() - interval '7 days' THEN 1 ELSE 0 END) > 0 THEN 'critical'
                 WHEN SUM(CASE WHEN o.status = 'confirmed' AND o.created_at < now() - interval '3 days' THEN 1 ELSE 0 END) > 0 THEN 'overdue'
                 ELSE 'current'
               END AS payment_status
        FROM dealers d
        JOIN zones z ON z.id = d.zone_id
        LEFT JOIN orders o ON o.dealer_id = d.id AND o.payment_mode = 'credit' AND o.status != 'cancelled'
        WHERE d.deleted_at IS NULL
        GROUP BY d.id, d.name, d.city, z.name
        HAVING SUM(CASE WHEN o.status IN ('confirmed','dispatched') THEN o.grand_total ELSE 0 END) > 0
        ORDER BY outstanding DESC
      `;
      const totalOut = rows.reduce((a: number, r: any) => a + parseFloat(r.outstanding), 0);
      const totalOvd = rows.reduce((a: number, r: any) => a + parseFloat(r.overdue), 0);
      return reply.send({ data: rows, summary: { totalOutstanding: totalOut, totalOverdue: totalOvd } });
    }
  );

  // ═══ PAYMENT OVERVIEW ═══

  // ┌─────────────────────────────────────────────────┐
  // │   GET /api/v1/payments                            │
  // │   Payments Overview list                          │
  // └─────────────────────────────────────────────────┘
  app.get(
    "/api/v1/payments",
    { preHandler: [adminAuth, requireRole("finance.view")] },
    async (request, reply) => {
      const querySchema = paginationSchema.extend({
        dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        dateTo:   z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        mode:     z.enum(["cash","upi","cheque","neft","rtgs","credit","wallet"]).optional(),
        dealerId: z.string().uuid().optional(),
        search:   z.string().optional(),  // dealer name OR invoice number OR reference
      });
      const q = querySchema.parse(request.query);
      const offset = offsetFromPage(q.page, q.limit);
  
      const dateFrom = q.dateFrom ?? null;
      const dateTo   = q.dateTo   ?? null;
      const mode     = q.mode     ?? null;
      const dealerId = q.dealerId ?? null;
      const search   = q.search ? `%${q.search}%` : null;
  
      // Column order in the SELECT matches the UI spec:
      // Received date → Overdue → Customer → Mode → Reference → Amount → Invoice No.
      const rows = await pgClient`
        SELECT
          p.id,
          p.received_date                    AS "receivedDate",
          CASE
            WHEN i.due_date IS NOT NULL AND i.payment_status <> 'paid'
            THEN GREATEST(0, (p.received_date - i.due_date))
            ELSE 0
          END                                AS "overdueDays",
          d.id                               AS "dealerId",
          d.name                             AS "dealerName",
          d.code                             AS "dealerCode",
          p.mode,
          ch.status::text                    AS "chequeStatus",
          CASE
            WHEN p.mode = 'cheque' THEN COALESCE(ch.status::text, 'received')
            ELSE 'completed'
          END                                AS "status",
          p.reference,
          p.amount,
          p.invoice_id                       AS "invoiceId",
          COALESCE(alloc.numbers, i.invoice_number) AS "invoiceNumber",
          p.notes,
          u.name                             AS "receivedByName",
          p.created_at                       AS "createdAt",
          -- A Record Payment receipt that can still be corrected by hand;
          -- same test as lockManualReceipt.
          (p.mode <> 'cheque' AND ch.id IS NULL AND EXISTS (
            SELECT 1 FROM dealer_ledger rl
             WHERE rl.reference_id = p.id AND rl.type = 'credit'
               AND rl.voucher_type = 'Receipt' AND rl.voucher_no LIKE 'RC-%'
          ))                                 AS "editable"
        FROM payments p
        JOIN dealers d        ON d.id = p.dealer_id
        -- Play Store demo route: a reviewer's test activity is not the union's
        -- trade and must never reach this report. Mirrors routes/sales-reports.ts.
        AND NOT EXISTS (SELECT 1 FROM routes demo_rt
                         WHERE demo_rt.code = 'DEMO'
                           AND demo_rt.id = d.route_id)
        LEFT JOIN invoices i  ON i.id = p.invoice_id
        LEFT JOIN users u     ON u.id = p.received_by
        LEFT JOIN cheques ch  ON ch.payment_id = p.id
        LEFT JOIN LATERAL (
          SELECT string_agg(ai.invoice_number, ', ' ORDER BY ai.invoice_date) AS numbers
            FROM payment_allocations pa
            JOIN invoices ai ON ai.id = pa.invoice_id
           WHERE pa.payment_id = p.id
        ) alloc ON true
        WHERE (${dateFrom}::date IS NULL OR p.received_date >= ${dateFrom ?? '1970-01-01'}::date)
          AND (${dateTo}::date   IS NULL OR p.received_date <= ${dateTo   ?? '9999-12-31'}::date)
          AND (${mode}::text     IS NULL OR p.mode = ${mode ?? 'cash'})
          AND (${dealerId}::uuid IS NULL OR p.dealer_id = ${dealerId ?? '00000000-0000-0000-0000-000000000000'}::uuid)
          AND (${search}::text   IS NULL OR
              d.name ILIKE ${search ?? ''} OR
              i.invoice_number ILIKE ${search ?? ''} OR
              EXISTS (SELECT 1 FROM payment_allocations pa
                        JOIN invoices ai ON ai.id = pa.invoice_id
                       WHERE pa.payment_id = p.id
                         AND ai.invoice_number ILIKE ${search ?? ''}) OR
              p.reference ILIKE ${search ?? ''})
        ORDER BY p.received_date DESC, p.created_at DESC
        LIMIT ${q.limit} OFFSET ${offset}
      `;
  
      const [countRow] = await pgClient`
        SELECT count(*)::int AS count
        FROM payments p
        JOIN dealers d        ON d.id = p.dealer_id
        -- Play Store demo route: a reviewer's test activity is not the union's
        -- trade and must never reach this report. Mirrors routes/sales-reports.ts.
        AND NOT EXISTS (SELECT 1 FROM routes demo_rt
                         WHERE demo_rt.code = 'DEMO'
                           AND demo_rt.id = d.route_id)
        LEFT JOIN invoices i  ON i.id = p.invoice_id
        WHERE (${dateFrom}::date IS NULL OR p.received_date >= ${dateFrom ?? '1970-01-01'}::date)
          AND (${dateTo}::date   IS NULL OR p.received_date <= ${dateTo   ?? '9999-12-31'}::date)
          AND (${mode}::text     IS NULL OR p.mode = ${mode ?? 'cash'})
          AND (${dealerId}::uuid IS NULL OR p.dealer_id = ${dealerId ?? '00000000-0000-0000-0000-000000000000'}::uuid)
          AND (${search}::text   IS NULL OR
              d.name ILIKE ${search ?? ''} OR
              i.invoice_number ILIKE ${search ?? ''} OR
              EXISTS (SELECT 1 FROM payment_allocations pa
                        JOIN invoices ai ON ai.id = pa.invoice_id
                       WHERE pa.payment_id = p.id
                         AND ai.invoice_number ILIKE ${search ?? ''}) OR
              p.reference ILIKE ${search ?? ''})
      `;
  
      // Summary for the page header strip. Bounced/cancelled cheques are
      // reversed in the ledger, so they are NOT real money — excluded from the
      // money totals, but still counted as transactions (rows are kept).
      const [summary] = await pgClient`
        SELECT
          COALESCE(SUM(CASE WHEN ch.status IN ('bounced','cancelled')
                            THEN 0 ELSE p.amount END), 0)::numeric AS total_received,
          COUNT(*)::int                        AS total_count,
          COALESCE(SUM(CASE WHEN p.received_date = (now() AT TIME ZONE 'Asia/Kolkata')::date
                             AND (ch.status IS NULL OR ch.status NOT IN ('bounced','cancelled'))
                            THEN p.amount ELSE 0 END), 0)::numeric AS received_today
        FROM payments p
        LEFT JOIN cheques ch ON ch.payment_id = p.id
        WHERE (${dateFrom}::date IS NULL OR p.received_date >= ${dateFrom ?? '1970-01-01'}::date)
          AND (${dateTo}::date   IS NULL OR p.received_date <= ${dateTo   ?? '9999-12-31'}::date)
          AND (${mode}::text     IS NULL OR p.mode = ${mode ?? 'cash'})
          AND (${dealerId}::uuid IS NULL OR p.dealer_id = ${dealerId ?? '00000000-0000-0000-0000-000000000000'}::uuid)
      `;
  
      return reply.send({
        data: rows,
        summary: {
          totalReceived:  parseFloat(summary?.total_received  ?? '0'),
          totalCount:     summary?.total_count ?? 0,
          receivedToday:  parseFloat(summary?.received_today  ?? '0'),
        },
        ...paginationMeta(countRow?.count ?? 0, q.page, q.limit),
      });
    }
  );
  
  
  // ┌─────────────────────────────────────────────────┐
  // │   POST /api/v1/payments                           │
  // │   Record a payment receipt                        │
  // └─────────────────────────────────────────────────┘
  app.post(
    "/api/v1/payments",
    { preHandler: [adminAuth, requireRole("payments.record")] },
    async (request, reply) => {
      const schema = z.object({
        dealerId:     z.string().uuid(),
        amount:       z.number().positive(),
        mode:         z.enum(["cash","upi","cheque","neft","rtgs","credit","wallet"]),
        receivedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        invoiceId:    z.string().uuid().optional().nullable(),
        // Invoices this receipt settles. The amount is applied oldest-due
        // first, capped at each invoice's outstanding; anything left over
        // stays on account. `invoiceId` is the legacy single-invoice form.
        invoiceIds:   z.array(z.string().uuid()).max(1000).optional(),
        reference:    z.string().optional(),
        notes:        z.string().optional(),
        // Cheque lifecycle details (0041). When mode='cheque' a row is
        // created in `cheques` so the Cheque Register can track it. If
        // omitted, a stub is derived from `reference` (legacy callers).
        cheque:       z.object({
          chequeNumber: z.string().min(1),
          chequeDate:   z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          bankName:     z.string().min(1),
          branch:       z.string().optional(),
        }).optional(),
      });
      const body = schema.parse(request.body);
      const receivedDate = body.receivedDate ?? istToday();
  
      // Validate dealer + fetch wallet balance (for ledger balance_after).
      const [dealer] = await pgClient`
        SELECT d.id, d.name, COALESCE(w.balance, 0)::numeric AS wallet_balance
        FROM dealers d
        LEFT JOIN dealer_wallets w ON w.dealer_id = d.id
        WHERE d.id = ${body.dealerId} AND d.deleted_at IS NULL
        LIMIT 1
      `;
      if (!dealer) return reply.status(404).send({ error: "Dealer not found" });
  
      const invoiceIds = [...new Set([
        ...(body.invoiceIds ?? []),
        ...(body.invoiceId ? [body.invoiceId] : []),
      ])];

      // Validate every selected invoice belongs to this dealer and is open.
      // Re-read under lock inside the transaction before allocating.
      for (const invoiceId of invoiceIds) {
        const [row] = await pgClient`
          SELECT i.dealer_id, i.invoice_number, i.total_amount, i.paid_amount,
                 (EXISTS (SELECT 1 FROM direct_sales ds
                           WHERE ds.id = i.order_id AND ds.status = 'cancelled')
                  OR EXISTS (SELECT 1 FROM orders o
                              WHERE o.id = i.order_id AND o.status IN ('cancelled', 'draft'))
                  OR EXISTS (SELECT 1 FROM employee_orders eo
                              WHERE eo.id = i.order_id AND eo.status IN ('cancelled', 'draft'))
                 ) AS cancelled
          FROM invoices i WHERE i.id = ${invoiceId} LIMIT 1
        `;
        if (!row) return reply.status(404).send({ error: "Invoice not found" });
        if (row.cancelled) {
          return reply.status(400).send({ error: `Invoice ${row.invoice_number} belongs to a cancelled order and cannot be settled` });
        }
        if (row.dealer_id !== body.dealerId) {
          return reply.status(400).send({ error: `Invoice ${row.invoice_number} does not belong to this dealer` });
        }
        if (parseFloat(row.total_amount) - parseFloat(row.paid_amount) <= 0) {
          return reply.status(400).send({ error: `Invoice ${row.invoice_number} is already fully paid` });
        }
      }
  
      try {
        const result = await pgClient.begin(async (_tx) => {
          const tx = _tx as unknown as typeof pgClient;
          // (a) Insert payment row.
          const [payment] = await tx`
            INSERT INTO payments (
              dealer_id, received_date, amount, mode, reference,
              invoice_id, received_by, notes
            ) VALUES (
              ${body.dealerId},
              ${receivedDate}::date,
              ${body.amount.toFixed(2)}::numeric,
              ${body.mode},
              ${body.reference ?? null},
              ${invoiceIds.length === 1 ? invoiceIds[0]! : null}::uuid,
              ${request.admin!.userId}::uuid,
              ${body.notes ?? null}
            )
            RETURNING id, received_date, amount, mode
          `;

          if (!payment) throw new Error("Failed to record payment");

          // (a.1) Cheque lifecycle row (0041). Prefer supplied details;
          // fall back to a stub derived from `reference` so the Cheque
          // Register tracks every cheque-mode receipt.
          if (body.mode === "cheque") {
            await tx`
              INSERT INTO cheques (
                payment_id, dealer_id, cheque_number, cheque_date,
                bank_name, branch, amount, status, received_date, received_by
              ) VALUES (
                ${payment.id}::uuid, ${body.dealerId}::uuid,
                ${body.cheque?.chequeNumber ?? (body.reference?.trim() || "")},
                ${(body.cheque?.chequeDate ?? receivedDate)}::date,
                ${body.cheque?.bankName ?? "Unspecified"},
                ${body.cheque?.branch ?? null},
                ${body.amount.toFixed(2)}::numeric,
                'received'::cheque_status,
                ${receivedDate}::date,
                ${request.admin!.userId}::uuid
              )
            `;
          }

          // (a.2) Allocate across the selected invoices, oldest due first.
          const { allocations, unallocated } =
            await allocateReceipt(tx, payment.id, invoiceIds, body.amount);

          // (b) Append to dealer_ledger. voucher_type='Receipt'.
          // reference_type must be a ledger_ref_type enum value —
          // 'wallet_topup' for wallet-mode receipts (updates wallet),
          // 'adjustment' for everything else (on-account credits that
          // don't touch the wallet but do move dealer balance).
          const ledgerRefType =
            body.mode === "wallet" ? "wallet_topup" : "adjustment";
  
          // For wallet-mode receipts, also credit the wallet (keeps
          // parity with existing wallet top-up flow).
          let balanceAfter = parseFloat(dealer.wallet_balance);
          if (body.mode === "wallet") {
            const [w] = await tx`
              UPDATE dealer_wallets SET
                balance = balance + ${body.amount.toFixed(2)}::numeric,
                last_topup_at = now(),
                last_topup_amount = ${body.amount.toFixed(2)}::numeric,
                updated_at = now()
              WHERE dealer_id = ${body.dealerId}
              RETURNING balance
            `;
            if (w) balanceAfter = parseFloat(w.balance);
          } else {
            // For non-wallet receipts, the balance_after tracks the
            // dealer's running outstanding-vs-credit balance, not the
            // wallet. We store it as the wallet balance unchanged, and
            // the ledger reader uses the voucher-based running total
            // separately (see /ledger endpoint, which derives running
            // balance from ordered credits/debits — not from this
            // field — once voucher_type is present).
          }
  
          const voucherNo = allocations.length === 1
            ? `RC-${allocations[0]!.invoiceNumber}-${new Date(receivedDate).getTime().toString().slice(-6)}`
            : `RC-${payment.id.slice(0, 8).toUpperCase()}`;
  
          const particulars = receiptParticulars(body.mode, allocations, unallocated);
  
          await tx`
            INSERT INTO dealer_ledger (
              dealer_id, type, amount,
              reference_id, reference_type,
              description, balance_after,
              performed_by,
              voucher_no, voucher_type, particulars, voucher_date
            ) VALUES (
              ${body.dealerId},
              'credit',
              ${body.amount.toFixed(2)}::numeric,
              ${payment.id}::uuid,
              ${ledgerRefType}::ledger_ref_type,
              ${particulars},
              ${balanceAfter.toFixed(2)}::numeric,
              ${request.admin!.userId}::uuid,
              ${voucherNo},
              'Receipt',
              ${particulars},
              ${receivedDate}::date
            )
          `;
  
          return { payment, voucherNo, allocations, unallocated };
        });
  
        return reply.status(201).send({
          message: "Payment recorded",
          ...result,
        });
      } catch (err) {
        request.log.error(err, "Record payment failed");
        throw err;
      }
    }
  );

  // ┌─────────────────────────────────────────────────┐
  // │   PATCH /api/v1/payments/:id                      │
  // │   Correct a Record Payment receipt                │
  // └─────────────────────────────────────────────────┘
  // Finance (accountant) / super_admin only. Customer and invoices are fixed — a changed
  // amount is re-applied to the same invoices; to move a receipt elsewhere,
  // delete it and record it again.
  app.patch(
    "/api/v1/payments/:id",
    // Editing / deleting a receipt is the Finance login's alone (not super_admin).
    { preHandler: [adminAuth, requireExactRole("accountant")] },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const body = z.object({
        amount:       z.number().positive().optional(),
        mode:         z.enum(["cash","upi","neft","rtgs","credit","wallet"]).optional(),
        receivedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        reference:    z.string().nullable().optional(),
        notes:        z.string().nullable().optional(),
      }).parse(request.body);

      return await pgClient.begin(async (_tx) => {
        const tx = _tx as unknown as typeof pgClient;
        const locked = await lockManualReceipt(tx, id);
        if (!locked.payment) return reply.status(locked.status).send({ error: locked.error });
        const { payment: p, voucherNo } = locked;

        const oldAmount = parseFloat(p.amount);
        const newAmount = body.amount ?? oldAmount;
        const newMode   = body.mode ?? (p.mode as string);
        const newDate   = body.receivedDate ?? (p.received_date as string);
        const reference = body.reference === undefined ? p.reference : (body.reference?.trim() || null);
        const notes     = body.notes === undefined ? p.notes : (body.notes?.trim() || null);

        // A wallet receipt credits dealer_wallets and posts as a top-up; the
        // other modes do neither, so the two can't be swapped by an edit.
        if (newMode !== p.mode && (newMode === "wallet" || p.mode === "wallet")) {
          return reply.status(400).send({
            error: "A receipt can't be switched to or from Wallet — delete it and record it again",
          });
        }

        const deltaPaise = Math.round(newAmount * 100) - Math.round(oldAmount * 100);
        const amountChanged = deltaPaise !== 0;

        if (amountChanged || newMode !== p.mode || newDate !== p.received_date) {
          if (amountChanged && p.mode === "wallet") {
            const delta = (deltaPaise / 100).toFixed(2);
            const [w] = await tx`
              UPDATE dealer_wallets SET
                balance = balance + ${delta}::numeric,
                updated_at = now()
              WHERE dealer_id = ${p.dealer_id}::uuid
                AND balance + ${delta}::numeric >= 0
              RETURNING balance
            `;
            // Reducing a top-up the dealer has already spent.
            if (!w && deltaPaise < 0) {
              return reply.status(400).send({
                error: "The dealer has already spent this wallet top-up — it can't be reduced that far",
              });
            }
          }

          let allocations: ReceiptAllocation[];
          if (amountChanged) {
            const linked = await tx`
              SELECT invoice_id FROM payment_allocations WHERE payment_id = ${id}::uuid
            `;
            const invoiceIds = [...new Set([
              ...linked.map((r: any) => r.invoice_id as string),
              ...(p.invoice_id ? [p.invoice_id as string] : []),
            ])];
            await rollbackInvoiceAllocations(tx, id);
            await tx`DELETE FROM payment_allocations WHERE payment_id = ${id}::uuid`;
            ({ allocations } = await allocateReceipt(tx, id, invoiceIds, newAmount));
          } else {
            const rows = await tx`
              SELECT pa.invoice_id AS "invoiceId", i.invoice_number AS "invoiceNumber",
                     pa.amount::float8 AS amount
                FROM payment_allocations pa
                JOIN invoices i ON i.id = pa.invoice_id
               WHERE pa.payment_id = ${id}::uuid
               ORDER BY COALESCE(i.due_date, i.invoice_date), i.invoice_date
            `;
            allocations = rows as unknown as ReceiptAllocation[];
          }
          const allocatedPaise = allocations.reduce((s, a) => s + Math.round(a.amount * 100), 0);
          const unallocated = (Math.round(newAmount * 100) - allocatedPaise) / 100;

          // Ledger: cancel the old credit, post the corrected one under the
          // same voucher number.
          const balance = await reverseReceiptLedger(tx, {
            dealerId: p.dealer_id, paymentId: id, amount: oldAmount, voucherNo,
            voucherDate: p.received_date, reason: "corrected",
            performedBy: request.admin!.userId,
          });
          const particulars = receiptParticulars(newMode, allocations, unallocated);
          await tx`
            INSERT INTO dealer_ledger (
              dealer_id, type, amount,
              reference_id, reference_type,
              description, balance_after, performed_by,
              voucher_no, voucher_type, particulars, voucher_date
            ) VALUES (
              ${p.dealer_id}::uuid, 'credit', ${newAmount.toFixed(2)}::numeric,
              ${id}::uuid,
              ${newMode === "wallet" ? "wallet_topup" : "adjustment"}::ledger_ref_type,
              ${particulars}, ${(balance + newAmount).toFixed(2)}::numeric,
              ${request.admin!.userId}::uuid,
              ${voucherNo}, 'Receipt', ${particulars}, ${newDate}::date
            )
          `;
        }

        const [updated] = await tx`
          UPDATE payments SET
            amount        = ${newAmount.toFixed(2)}::numeric,
            mode          = ${newMode},
            received_date = ${newDate}::date,
            reference     = ${reference},
            notes         = ${notes},
            updated_at    = now()
          WHERE id = ${id}::uuid
          RETURNING id, received_date, amount, mode, reference, notes
        `;

        request.log.info(
          { paymentId: id, by: request.admin!.userId, from: { amount: p.amount, mode: p.mode, receivedDate: p.received_date } },
          "Payment edited"
        );
        return reply.send({ message: "Payment updated", payment: updated });
      });
    }
  );

  // ┌─────────────────────────────────────────────────┐
  // │   DELETE /api/v1/payments/:id                     │
  // │   Remove a Record Payment receipt                 │
  // └─────────────────────────────────────────────────┘
  // Finance (accountant) / super_admin only. Everything the receipt did comes back out:
  // the invoices it settled are reopened, a wallet top-up is taken back, and
  // the ledger credit is reversed. The payments row itself is removed — it is
  // the one receipts rail the Day Book, Dealer Statements and AR Aging read,
  // and it has no reversal concept of its own.
  app.delete(
    "/api/v1/payments/:id",
    // Editing / deleting a receipt is the Finance login's alone (not super_admin).
    { preHandler: [adminAuth, requireExactRole("accountant")] },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);

      return await pgClient.begin(async (_tx) => {
        const tx = _tx as unknown as typeof pgClient;
        const locked = await lockManualReceipt(tx, id);
        if (!locked.payment) return reply.status(locked.status).send({ error: locked.error });
        const { payment: p, voucherNo } = locked;
        const amount = parseFloat(p.amount);

        if (p.mode === "wallet") {
          const [w] = await tx`
            UPDATE dealer_wallets SET
              balance = balance - ${amount.toFixed(2)}::numeric,
              updated_at = now()
            WHERE dealer_id = ${p.dealer_id}::uuid
              AND balance >= ${amount.toFixed(2)}::numeric
            RETURNING balance
          `;
          if (!w) {
            return reply.status(400).send({
              error: "The dealer has already spent this wallet top-up — it can't be deleted",
            });
          }
        }

        await rollbackInvoiceAllocations(tx, id);
        await reverseReceiptLedger(tx, {
          dealerId: p.dealer_id, paymentId: id, amount, voucherNo,
          voucherDate: p.received_date, reason: "deleted",
          performedBy: request.admin!.userId,
        });
        // payment_allocations rows go with it (ON DELETE CASCADE).
        await tx`DELETE FROM payments WHERE id = ${id}::uuid`;

        request.log.info(
          { paymentId: id, by: request.admin!.userId, dealerId: p.dealer_id, amount: p.amount, mode: p.mode, voucherNo },
          "Payment deleted"
        );
        return reply.send({ message: "Payment deleted", id });
      });
    }
  );

  // GET /api/v1/payments/overview
  app.get(
    "/api/v1/payments/overview",
    { preHandler: [adminAuth, requireRole("finance.view")] },
    async (request, reply) => {
      const querySchema = z.object({
        search: z.string().optional(),
        method: z.string().optional(),
        dateFrom: z.string().optional(),
        dateTo: z.string().optional(),
      });
      const query = querySchema.parse(request.query);
      const searchTerm = query.search ? `%${query.search}%` : null;
      const methodFilter = query.method ?? null;
      const dateFrom = query.dateFrom ?? null;
      const dateTo = query.dateTo ? query.dateTo + "T23:59:59Z" : null;

      const rows = await pgClient`
        SELECT o.id, o.payment_mode, o.grand_total, o.status, o.created_at,
               d.name AS dealer_name
        FROM orders o
        JOIN dealers d ON d.id = o.dealer_id
        -- Play Store demo route: a reviewer's test activity is not the union's
        -- trade and must never reach this report. Mirrors routes/sales-reports.ts.
        AND NOT EXISTS (SELECT 1 FROM routes demo_rt
                         WHERE demo_rt.code = 'DEMO'
                           AND demo_rt.id = COALESCE(o.route_id, d.route_id))
        WHERE o.status != 'cancelled'
          AND (${searchTerm}::text IS NULL OR d.name ILIKE ${searchTerm ?? ''})
          AND (${methodFilter}::text IS NULL OR o.payment_mode::text = ${methodFilter ?? ''})
          AND (${dateFrom}::timestamptz IS NULL OR o.created_at >= ${dateFrom ?? '1970-01-01'}::timestamptz)
          AND (${dateTo}::timestamptz IS NULL OR o.created_at <= ${dateTo ?? '2099-12-31'}::timestamptz)
        ORDER BY o.created_at DESC LIMIT 100
      `;

      const [summary] = await pgClient`
        SELECT COALESCE(SUM(grand_total), 0)::numeric AS total_collected,
               count(*)::int AS total_transactions
        FROM orders WHERE status != 'cancelled'
      `;

      const [walletSum] = await pgClient`SELECT COALESCE(SUM(balance), 0)::numeric AS total FROM dealer_wallets`;

      return reply.send({
        data: rows,
        summary: { totalCollected: summary?.total_collected ?? 0, totalTransactions: summary?.total_transactions ?? 0, totalWalletBalance: walletSum?.total ?? 0 },
      });
    }
  );
}
