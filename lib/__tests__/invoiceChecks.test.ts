import { describe, it, expect } from "vitest";
import { adjustedConfidence, checkInvoice, roundMoney, type CheckableInvoice } from "@/lib/invoiceChecks";

const base = (): CheckableInvoice => ({
  vendorName: "Metro Beverage Distributors",
  invoiceDate: "2026-11-14",
  invoiceDateRaw: "14/11/2026",
  lineItems: [
    { description: "Coca-Cola", quantity: 6, unitPrice: 480, lineTotal: 2880 },
    { description: "Red Bull", quantity: 48, unitPrice: 105, lineTotal: 5040 },
  ],
  subtotal: 7920,
  taxAmount: 950.4,
  totalAmount: 8870.4,
  confidence: 0.99,
});

describe("checkInvoice", () => {
  it("passes a consistent invoice", () => {
    expect(checkInvoice(base())).toEqual([]);
  });

  it("flags the misread seen in testing: 98% confidence with wrong prices and no totals", () => {
    const inv: CheckableInvoice = {
      ...base(),
      invoiceDateRaw: "February 20, 2026",
      lineItems: [
        { description: "Coffee", quantity: 50, unitPrice: 10.01, lineTotal: null },
        { description: "Cups", quantity: 100, unitPrice: 9.01, lineTotal: null },
      ],
      subtotal: 1400,
      taxAmount: 70,
      totalAmount: 1470,
      confidence: 0.98,
    };
    const issues = checkInvoice(inv);
    expect(issues.filter((i) => i.line === 0 || i.line === 1)).toHaveLength(2);
    expect(adjustedConfidence(inv.confidence, issues)).toBeLessThanOrEqual(0.5);
  });

  it("flags a line whose quantity x price does not match, on that line only", () => {
    const inv = base();
    inv.lineItems[1] = { description: "Onion", quantity: 20, unitPrice: 28, lineTotal: 580 };
    inv.subtotal = 3460;
    inv.taxAmount = 0;
    inv.totalAmount = 3460;
    const issues = checkInvoice(inv);
    expect(issues).toHaveLength(1);
    expect(issues[0].line).toBe(1);
    expect(issues[0].message).toContain("20 × 28 = 560.00");
  });

  it("does not let a large invoice hide an error inside a percentage tolerance", () => {
    const inv = { ...base(), lineItems: [{ description: "Paneer", quantity: 100, unitPrice: 1000, lineTotal: 100000 }], subtotal: 100000, taxAmount: 0, totalAmount: 100400 };
    expect(checkInvoice(inv).some((i) => i.message.includes("total reads"))).toBe(true);
  });

  it("tolerates round-off of up to 1", () => {
    expect(checkInvoice({ ...base(), totalAmount: 8870 })).toEqual([]);
  });

  it("warns when a numeric date could be read either way", () => {
    const issues = checkInvoice({ ...base(), invoiceDate: "2026-12-03", invoiceDateRaw: "3/12/26" });
    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe("warning");
    expect(issues[0].message).toContain("3 Dec 2026");
    expect(issues[0].message).toContain("12 Mar 2026");
  });

  it("does not warn when the date cannot be ambiguous", () => {
    expect(checkInvoice({ ...base(), invoiceDate: "2026-11-14", invoiceDateRaw: "14/11/2026" })).toEqual([]);
    expect(checkInvoice({ ...base(), invoiceDate: "2026-02-20", invoiceDateRaw: "20 Feb 2026" })).toEqual([]);
  });

  it("reports missing essentials", () => {
    const issues = checkInvoice({ ...base(), vendorName: "", totalAmount: null, invoiceDate: null, lineItems: [] , subtotal: null});
    const text = issues.map((i) => i.message).join(" ");
    expect(text).toContain("Vendor name");
    expect(text).toContain("Total amount");
    expect(text).toContain("date");
    expect(text).toContain("No line items");
  });
});

describe("adjustedConfidence", () => {
  it("keeps the model's confidence when checks pass", () => {
    expect(adjustedConfidence(0.93, [])).toBe(0.93);
  });
  it("caps at 0.8 for warnings and 0.5 for errors", () => {
    expect(adjustedConfidence(0.99, [{ line: null, severity: "warning", message: "" }])).toBe(0.8);
    expect(adjustedConfidence(0.99, [{ line: 0, severity: "error", message: "" }])).toBe(0.5);
  });
});

describe("roundMoney", () => {
  it("strips float noise", () => {
    expect(roundMoney(10.005000000000003)).toBe(10.01);
    expect(roundMoney(25.5)).toBe(25.5);
    expect(roundMoney(null)).toBeNull();
  });
});
