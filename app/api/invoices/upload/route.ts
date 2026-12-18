import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { extractInvoice } from "@/lib/gemini";
import { adjustedConfidence, checkInvoice } from "@/lib/invoiceChecks";
import { saveUploadedFile } from "@/lib/storage";

// Accepts one or more files, runs each through Gemini, and returns a draft
// extraction per file. Nothing is written to the database here — the user
// reviews/corrects the draft in the UI and confirms via POST /api/invoices.
// Each draft carries the arithmetic check results, and its confidence is capped by them,
// because Gemini's self-reported confidence alone has proven unreliable.
export async function POST(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const formData = await req.formData();
  const files = formData.getAll("files") as File[];
  if (files.length === 0) {
    return NextResponse.json({ error: "No files uploaded" }, { status: 400 });
  }

  const results = await Promise.all(
    files.map(async (file) => {
      const buffer = Buffer.from(await file.arrayBuffer());
      try {
        const [fileUrl, raw] = await Promise.all([
          saveUploadedFile(buffer, file.name, file.type || "application/octet-stream"),
          extractInvoice(buffer, file.type || "application/octet-stream"),
        ]);
        const issues = checkInvoice(raw);
        const extraction = { ...raw, modelConfidence: raw.confidence, confidence: adjustedConfidence(raw.confidence, issues) };
        return { fileName: file.name, fileUrl, extraction, issues, error: null as string | null };
      } catch (err) {
        return {
          fileName: file.name,
          fileUrl: null,
          extraction: null,
          issues: [],
          error: friendlyError(err),
        };
      }
    })
  );

  return NextResponse.json({ results });
}

function friendlyError(err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  if (/\[(429|500|502|503|504)/.test(message) || /high demand|overloaded/i.test(message)) {
    return "The AI service is busy right now (we retried several times). Please try this file again in a minute.";
  }
  return message || "Extraction failed";
}
