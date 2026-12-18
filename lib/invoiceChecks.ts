// Pure arithmetic/consistency checks on an extracted invoice. Gemini's self-reported
// confidence is not reliable on its own (it has reported 98% on a draft with wrong unit
// prices), so these checks run on every extraction, cap the confidence shown to the
// reviewer, and re-run in the browser as the reviewer edits the draft.

export type CheckableLineItem = {
  description: string;
  quantity: number | null;
  unitPrice: number | null;
  lineTotal: number | null;
};

export type CheckableInvoice = {
  vendorName: string | null;
  invoiceDate: string | null;
  invoiceDateRaw?: string | null;
  lineItems: CheckableLineItem[];
  subtotal: number | null;
  taxAmount: number | null;
  totalAmount: number | null;
  confidence: number;
};

export type InvoiceIssue = {
  // Index into lineItems when the issue belongs to one row; null for invoice-level issues.
  line: number | null;
  severity: "error" | "warning";
  message: string;
};

// Printed invoices round totals to the nearest rupee/dollar, so a difference of up to 1 is
// legitimate; anything larger is a misread or a billing error the reviewer should see.
const TOLERANCE = 1;

const close = (a: number, b: number) => Math.abs(a - b) <= TOLERANCE;
const money = (n: number) => n.toFixed(2);

// Strips float noise like 10.005000000000003 that Gemini occasionally returns.
export function roundMoney(n: number | null): number | null {
  return n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function checkInvoice(inv: CheckableInvoice): InvoiceIssue[] {
  const issues: InvoiceIssue[] = [];
  const add = (line: number | null, severity: InvoiceIssue["severity"], message: string) =>
    issues.push({ line, severity, message });

  if (!inv.vendorName?.trim()) add(null, "error", "Vendor name is missing.");
  if (inv.totalAmount == null) add(null, "error", "Total amount could not be read.");

  if (!inv.invoiceDate) {
    add(null, "warning", "Invoice date could not be read.");
  } else {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(inv.invoiceDate);
    if (!m || Number.isNaN(Date.parse(inv.invoiceDate))) {
      add(null, "error", `Invoice date "${inv.invoiceDate}" is not a valid date.`);
    } else {
      const [, y, mo, d] = m;
      const raw = inv.invoiceDateRaw?.trim() ?? "";
      // A purely numeric date like 03/12/26 where both parts could be the month is ambiguous.
      if (/^\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4}$/.test(raw) && Number(mo) <= 12 && Number(d) <= 12 && mo !== d) {
        add(null, "warning",
          `Date "${raw}" is ambiguous: read as ${Number(d)} ${MONTHS[Number(mo) - 1]} ${y}. ` +
          `It could also be ${Number(mo)} ${MONTHS[Number(d) - 1]} ${y}.`);
      }
    }
  }

  if (inv.lineItems.length === 0) add(null, "error", "No line items were extracted.");
  inv.lineItems.forEach((li, i) => {
    const { quantity: q, unitPrice: p, lineTotal: t } = li;
    if (t == null) {
      add(i, "error", `Line ${i + 1} (${li.description || "?"}): amount could not be read.`);
    } else if (q != null && p != null && !close(q * p, t)) {
      add(i, "error",
        `Line ${i + 1} (${li.description || "?"}): ${q} × ${p} = ${money(q * p)}, but the amount reads ${money(t)}.`);
    }
  });

  const amounts = inv.lineItems.map((li) => li.lineTotal);
  const allKnown = amounts.length > 0 && amounts.every((a) => a != null);
  const lineSum = amounts.reduce<number>((s, a) => s + (a ?? 0), 0);
  const { subtotal, taxAmount, totalAmount } = inv;

  if (subtotal != null && allKnown && !close(lineSum, subtotal)) {
    add(null, "error", `Line items add up to ${money(lineSum)}, but the subtotal reads ${money(subtotal)}.`);
  }
  if (totalAmount != null) {
    const base = subtotal ?? (allKnown ? lineSum : null);
    if (base != null && !close(base + (taxAmount ?? 0), totalAmount)) {
      add(null, "error",
        `${money(base)} + tax ${money(taxAmount ?? 0)} = ${money(base + (taxAmount ?? 0))}, ` +
        `but the total reads ${money(totalAmount)}.`);
    }
  }
  return issues;
}

// Caps the model's confidence by what the checks found: any arithmetic error means the
// draft is wrong somewhere, regardless of how sure the model claimed to be.
export function adjustedConfidence(modelConfidence: number, issues: InvoiceIssue[]): number {
  const c = Number.isFinite(modelConfidence) ? Math.min(Math.max(modelConfidence, 0), 1) : 0;
  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.length - errors;
  if (errors > 0) return Math.min(c, 0.5);
  if (warnings > 0) return Math.min(c, 0.8);
  return c;
}
