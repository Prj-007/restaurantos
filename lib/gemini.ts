import {
  GoogleGenerativeAI,
  GoogleGenerativeAIFetchError,
  SchemaType,
  type GenerativeModel,
  type ResponseSchema,
} from "@google/generative-ai";
import { roundMoney } from "@/lib/invoiceChecks";

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY as string);

// Gemini regularly answers 503 "model is experiencing high demand" (and 429/500) under load.
// These are transient, so every call retries with exponential backoff + jitter before
// surfacing the error to the user.
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 4;

export function isRetryableGeminiError(err: unknown): boolean {
  if (err instanceof GoogleGenerativeAIFetchError) {
    return err.status === undefined || RETRYABLE_STATUS.has(err.status);
  }
  // Network failures (fetch rejects with a TypeError) are worth retrying too.
  return err instanceof TypeError;
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  { attempts = MAX_ATTEMPTS, baseDelayMs = 1000, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)) } = {}
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= attempts || !isRetryableGeminiError(err)) throw err;
      await sleep(baseDelayMs * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5));
    }
  }
}

function generate(model: GenerativeModel, request: Parameters<GenerativeModel["generateContent"]>[0]) {
  return withRetry(() => model.generateContent(request));
}

// Gemini writes JSON keys in alphabetical order unless told otherwise, which for line items
// means emitting lineTotal before quantity/unitPrice — in testing that order made it drop
// line totals and invent prices like 480.01. propertyOrdering (accepted by the API but not
// yet typed in this SDK version) makes it read each row left to right instead.
type OrderedSchema = ResponseSchema & { propertyOrdering?: string[] };

// Structured output schema — Gemini is forced to return exactly this shape,
// so we never have to hand-parse free-text OCR output.
const lineItemSchema: OrderedSchema = {
  type: SchemaType.OBJECT,
  properties: {
    description: { type: SchemaType.STRING },
    quantity: { type: SchemaType.NUMBER, nullable: true },
    unitPrice: { type: SchemaType.NUMBER, nullable: true, description: "Rate per unit exactly as printed" },
    lineTotal: { type: SchemaType.NUMBER, nullable: true, description: "Amount for this row exactly as printed" },
  },
  required: ["description", "quantity", "unitPrice", "lineTotal"],
  propertyOrdering: ["description", "quantity", "unitPrice", "lineTotal"],
};

const invoiceSchema: OrderedSchema = {
  type: SchemaType.OBJECT,
  properties: {
    vendorName: { type: SchemaType.STRING, description: "Seller / supplier company name" },
    invoiceNumber: { type: SchemaType.STRING, nullable: true },
    invoiceDate: { type: SchemaType.STRING, nullable: true, description: "ISO 8601 date, e.g. 2026-02-20" },
    invoiceDateRaw: { type: SchemaType.STRING, nullable: true, description: "The invoice date exactly as printed/written, e.g. 3/12/26" },
    currency: { type: SchemaType.STRING, description: "3-letter currency code, best guess, default USD" },
    lineItems: { type: SchemaType.ARRAY, items: lineItemSchema },
    subtotal: { type: SchemaType.NUMBER, nullable: true },
    taxAmount: { type: SchemaType.NUMBER, nullable: true },
    totalAmount: { type: SchemaType.NUMBER, nullable: true },
    isHandwritten: { type: SchemaType.BOOLEAN, description: "true if the invoice text is handwritten rather than printed/typed" },
    confidence: { type: SchemaType.NUMBER, description: "0-1 self-assessed confidence in the extraction accuracy" },
  },
  required: ["vendorName", "lineItems", "totalAmount", "isHandwritten", "confidence"],
  propertyOrdering: [
    "vendorName", "invoiceNumber", "invoiceDateRaw", "invoiceDate", "currency",
    "lineItems", "subtotal", "taxAmount", "totalAmount", "isHandwritten", "confidence",
  ],
};

export type ExtractedInvoice = {
  vendorName: string;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  invoiceDateRaw: string | null;
  currency: string;
  lineItems: { description: string; quantity: number | null; unitPrice: number | null; lineTotal: number | null }[];
  subtotal: number | null;
  taxAmount: number | null;
  totalAmount: number | null;
  isHandwritten: boolean;
  confidence: number;
};

const EXTRACTION_PROMPT = `You are an accounts-payable clerk extracting structured data from a supplier invoice image or PDF page. The invoice may be printed/typed, handwritten, or a printed form filled in by hand — read handwriting carefully, character by character, before giving up on a field. Extract:
- vendor/seller company name (the supplier, not the "Bill to" customer)
- invoice number (if present), exactly as printed
- invoice date: give it exactly as written in invoiceDateRaw, and converted to ISO 8601 YYYY-MM-DD in invoiceDate
- currency (infer from symbols and context: ₹, Rs, "/-" or a GSTIN mean INR; £ or a UK VAT number mean GBP; € means EUR; $ means USD unless the address says otherwise; default "USD")
- every line item with description, quantity, unit price, and line total (use null for any sub-field you truly cannot read)
- subtotal, tax amount (sum of all tax lines, e.g. CGST + SGST), and grand total
- whether the invoice is handwritten
- your own confidence (0-1) in the overall extraction

Date rules: for numeric dates like 03/12/26, decide day-first vs month-first from the invoice's country. India, the UK, Europe, the Middle East, Australia and most of the world write DAY first (03/12/26 = 3 December 2026); only US invoices write month first. Use the supplier address, phone code, tax ID (GSTIN, VAT number) or currency to decide. A two-digit year means 20xx.

Number rules: copy every number exactly as printed — never recalculate or "correct" an amount so that it adds up, because a supplier's arithmetic error is exactly what the reviewer needs to see. Never derive a missing value from the others (do not compute a line total from quantity x price); leave it null. Return plain numbers with at most 2 decimal places and no currency symbols or thousands separators (1,25,000.50 -> 125000.5).

Confidence: 0.95+ only if the invoice is clearly printed and every value was read without doubt; 0.85-0.94 for clear handwriting; lower whenever any value was uncertain.

Return ONLY the structured data. If a numeric field is illegible or absent, use null rather than guessing.`;

export async function extractInvoice(fileBuffer: Buffer, mimeType: string): Promise<ExtractedInvoice> {
  const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: invoiceSchema,
      // Extraction should be as repeatable as possible; creativity only adds misreads.
      temperature: 0,
    },
  });

  const result = await generate(model, [
    { text: EXTRACTION_PROMPT },
    { inlineData: { data: fileBuffer.toString("base64"), mimeType } },
  ]);

  return normalizeExtraction(JSON.parse(result.response.text()));
}

// Gemini omits nullable fields instead of sending null, and occasionally returns float noise
// such as 10.005000000000003, so fill in the gaps and round every amount to 2 decimals.
export function normalizeExtraction(raw: Partial<ExtractedInvoice>): ExtractedInvoice {
  const num = (v: unknown) => (typeof v === "number" ? roundMoney(v) : null);
  return {
    vendorName: raw.vendorName ?? "",
    invoiceNumber: raw.invoiceNumber ?? null,
    invoiceDate: raw.invoiceDate ?? null,
    invoiceDateRaw: raw.invoiceDateRaw ?? null,
    currency: raw.currency || "USD",
    lineItems: (raw.lineItems ?? []).map((li) => ({
      description: li.description ?? "",
      quantity: typeof li.quantity === "number" ? li.quantity : null,
      unitPrice: num(li.unitPrice),
      lineTotal: num(li.lineTotal),
    })),
    subtotal: num(raw.subtotal),
    taxAmount: num(raw.taxAmount),
    totalAmount: num(raw.totalAmount),
    isHandwritten: raw.isHandwritten ?? false,
    confidence: typeof raw.confidence === "number" ? raw.confidence : 0,
  };
}

// --- AI feature #2: menu pricing suggestion --------------------------------

export type PricingSuggestion = {
  suggestedPrice: number;
  estimatedFoodCost: number;
  estimatedMarginPercent: number;
  rationale: string;
};

// Pure so it's independently testable (no Gemini call): sum of quantity x
// cost-per-unit across a recipe's ingredients.
export function computeFoodCost(ingredients: { quantity: number; costPerUnit: number }[]): number {
  return ingredients.reduce((sum, i) => sum + i.quantity * i.costPerUnit, 0);
}

export async function suggestMenuPrice(input: {
  menuItemName: string;
  currentPrice: number;
  ingredients: { name: string; quantity: number; unit: string; costPerUnit: number }[];
}): Promise<PricingSuggestion> {
  const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: pricingSchema,
    },
  });

  const foodCost = computeFoodCost(input.ingredients);

  const prompt = `A restaurant menu item "${input.menuItemName}" is currently priced at ${input.currentPrice}.
Its recipe cost breakdown (raw ingredient cost per serving) is:
${input.ingredients.map((i) => `- ${i.name}: ${i.quantity} ${i.unit} x ${i.costPerUnit}/${i.unit}`).join("\n")}
Computed total food cost per serving: ${foodCost.toFixed(2)}.

Standard restaurant industry practice targets a food cost of roughly 28-35% of menu price. Suggest an optimal menu price, restate the food cost, compute the resulting margin percent, and give a one to two sentence rationale a restaurant owner would understand.`;

  const result = await generate(model, prompt);
  return JSON.parse(result.response.text()) as PricingSuggestion;
}

const pricingSchema: ResponseSchema = {
  type: SchemaType.OBJECT,
  properties: {
    suggestedPrice: { type: SchemaType.NUMBER },
    estimatedFoodCost: { type: SchemaType.NUMBER },
    estimatedMarginPercent: { type: SchemaType.NUMBER },
    rationale: { type: SchemaType.STRING },
  },
  required: ["suggestedPrice", "estimatedFoodCost", "estimatedMarginPercent", "rationale"],
};

// --- AI feature #3: ingredient shortage prediction + reorder quantities ----

export type ShortageAnalysis = {
  predictions: {
    ingredientName: string;
    daysUntilShortage: number | null;
    urgency: "critical" | "soon" | "monitor";
    recommendedReorderQuantity: number;
    reasoning: string;
  }[];
  summary: string;
};

const shortageSchema: ResponseSchema = {
  type: SchemaType.OBJECT,
  properties: {
    predictions: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          ingredientName: { type: SchemaType.STRING },
          daysUntilShortage: { type: SchemaType.NUMBER, nullable: true, description: "Estimated days until stock hits zero at current usage rate; null if not estimable" },
          urgency: { type: SchemaType.STRING, enum: ["critical", "soon", "monitor"], format: "enum" },
          recommendedReorderQuantity: { type: SchemaType.NUMBER, description: "How much to reorder now, in the ingredient's unit" },
          reasoning: { type: SchemaType.STRING },
        },
        required: ["ingredientName", "urgency", "recommendedReorderQuantity", "reasoning"],
      },
    },
    summary: { type: SchemaType.STRING },
  },
  required: ["predictions", "summary"],
};

// Predicts which ingredients will run short and how much to reorder, from
// current stock levels, reorder thresholds, and recent consumption implied
// by recent orders (menu items sold -> recipe ingredient quantities used).
export async function analyzeShortagesAndReorder(input: {
  ingredients: { name: string; unit: string; currentStock: number; reorderThreshold: number; recentUsage: number }[];
}): Promise<ShortageAnalysis> {
  const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    generationConfig: { responseMimeType: "application/json", responseSchema: shortageSchema },
  });

  const prompt = `You are inventory-planning for a restaurant. For each ingredient below, predict how many days until it runs out at its recent usage rate, classify urgency (critical = under 3 days or already at/below reorder threshold, soon = under 10 days, monitor = otherwise), and recommend a reorder quantity that would cover roughly 14 days of usage plus a safety buffer.

Ingredients (name, unit, currentStock, reorderThreshold, recentUsage = amount consumed in the last 7 days):
${input.ingredients.map((i) => `- ${i.name}: unit=${i.unit}, currentStock=${i.currentStock}, reorderThreshold=${i.reorderThreshold}, recentUsage(7d)=${i.recentUsage}`).join("\n")}

Give a short overall summary too.`;

  const result = await generate(model, prompt);
  return JSON.parse(result.response.text()) as ShortageAnalysis;
}

// --- AI feature #4: food preparation time estimate --------------------------

export type PrepTimeEstimate = {
  estimatedMinutes: number;
  complexity: "simple" | "moderate" | "complex";
  reasoning: string;
};

const prepTimeSchema: ResponseSchema = {
  type: SchemaType.OBJECT,
  properties: {
    estimatedMinutes: { type: SchemaType.NUMBER },
    complexity: { type: SchemaType.STRING, enum: ["simple", "moderate", "complex"], format: "enum" },
    reasoning: { type: SchemaType.STRING },
  },
  required: ["estimatedMinutes", "complexity", "reasoning"],
};

export async function estimatePrepTime(input: {
  menuItemName: string;
  category: string;
  ingredients: { name: string; quantity: number; unit: string }[];
}): Promise<PrepTimeEstimate> {
  const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    generationConfig: { responseMimeType: "application/json", responseSchema: prepTimeSchema },
  });

  const prompt = `Estimate realistic kitchen preparation + cook time (in minutes, from order placed to plated) for this restaurant menu item, for a typical mid-size restaurant kitchen during service (not from scratch/prep-ahead time).

Menu item: "${input.menuItemName}" (category: ${input.category})
Ingredients: ${input.ingredients.map((i) => `${i.quantity} ${i.unit} ${i.name}`).join(", ") || "not specified"}

Classify complexity and give a one-sentence reasoning.`;

  const result = await generate(model, prompt);
  return JSON.parse(result.response.text()) as PrepTimeEstimate;
}

// --- AI feature #5: ingredient waste analysis --------------------------------

export type WasteAnalysis = {
  topOffenders: { ingredientName: string; totalWasted: number; unit: string; estimatedCost: number }[];
  recommendations: string[];
  summary: string;
};

const wasteAnalysisSchema: ResponseSchema = {
  type: SchemaType.OBJECT,
  properties: {
    topOffenders: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          ingredientName: { type: SchemaType.STRING },
          totalWasted: { type: SchemaType.NUMBER },
          unit: { type: SchemaType.STRING },
          estimatedCost: { type: SchemaType.NUMBER },
        },
        required: ["ingredientName", "totalWasted", "unit", "estimatedCost"],
      },
    },
    recommendations: { type: SchemaType.ARRAY, items: { type: SchemaType.STRING } },
    summary: { type: SchemaType.STRING },
  },
  required: ["topOffenders", "recommendations", "summary"],
};

export async function analyzeWaste(input: {
  wasteLogs: { ingredientName: string; unit: string; quantity: number; costPerUnit: number; reason: string | null; date: string }[];
}): Promise<WasteAnalysis> {
  const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    generationConfig: { responseMimeType: "application/json", responseSchema: wasteAnalysisSchema },
  });

  const prompt = `Analyze this restaurant's logged ingredient waste over the recent period and identify the top offenders by estimated cost impact (quantity x costPerUnit), plus 3-5 concrete, actionable recommendations to reduce waste (e.g. portioning, storage, ordering frequency, prep timing) grounded in the actual logged reasons where possible.

Waste log entries (ingredient, unit, quantity wasted, cost per unit, reason, date):
${input.wasteLogs.map((w) => `- ${w.ingredientName}: ${w.quantity} ${w.unit} @ ${w.costPerUnit}/${w.unit}, reason="${w.reason ?? "unspecified"}", date=${w.date}`).join("\n")}

Give a short overall summary too.`;

  const result = await generate(model, prompt);
  return JSON.parse(result.response.text()) as WasteAnalysis;
}
