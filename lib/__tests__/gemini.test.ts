import { describe, it, expect } from "vitest";
import { GoogleGenerativeAIFetchError } from "@google/generative-ai";
import { computeFoodCost, normalizeExtraction, withRetry } from "@/lib/gemini";

const noSleep = { sleep: async () => {} };
const fetchError = (status: number) => new GoogleGenerativeAIFetchError(`[${status}]`, status);

describe("withRetry", () => {
  it("retries a 503 and returns the eventual result", async () => {
    let calls = 0;
    const result = await withRetry(async () => {
      calls++;
      if (calls < 3) throw fetchError(503);
      return "ok";
    }, noSleep);
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  it("gives up after the attempt limit", async () => {
    let calls = 0;
    await expect(withRetry(async () => { calls++; throw fetchError(429); }, { ...noSleep, attempts: 4 })).rejects.toThrow("[429]");
    expect(calls).toBe(4);
  });

  it("does not retry a non-transient error", async () => {
    let calls = 0;
    await expect(withRetry(async () => { calls++; throw fetchError(400); }, noSleep)).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

describe("normalizeExtraction", () => {
  it("fills omitted nullable fields and rounds float noise", () => {
    const n = normalizeExtraction({
      vendorName: "My company",
      lineItems: [{ description: "Coffee", quantity: 50, unitPrice: 10.005000000000003 } as never],
      totalAmount: 1470,
      isHandwritten: true,
      confidence: 0.98,
    });
    expect(n.lineItems[0]).toEqual({ description: "Coffee", quantity: 50, unitPrice: 10.01, lineTotal: null });
    expect(n.subtotal).toBeNull();
    expect(n.invoiceDateRaw).toBeNull();
    expect(n.currency).toBe("USD");
  });
});

describe("computeFoodCost", () => {
  it("sums quantity x cost-per-unit across ingredients", () => {
    const cost = computeFoodCost([
      { quantity: 0.2, costPerUnit: 40 }, // Tomato
      { quantity: 0.15, costPerUnit: 550 }, // Mozzarella
    ]);
    expect(cost).toBeCloseTo(0.2 * 40 + 0.15 * 550);
  });

  it("returns 0 for an empty recipe", () => {
    expect(computeFoodCost([])).toBe(0);
  });
});
