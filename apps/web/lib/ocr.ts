export interface ExtractedReceiptData {
  vendorName?: string;
  date?: string;
  totalAmount?: number;
  taxAmount?: number;
  lineItems?: Array<{ description: string; amount: number; qty?: number }>;
  categorySuggestion?: string; // e.g. Office Supplies, Meals & Entertainment, Software, Travel
  confidenceScore: number; // 0.00 to 1.00
}

/**
 * Extracts structured data from a receipt image or PDF file.
 * Uses Claude Vision if ANTHROPIC_API_KEY is set, otherwise NVIDIA's free hosted vision model
 * (NVIDIA_API_KEY). If neither can read the file, returns no data at confidence 0 for manual entry.
 */
export async function extractReceiptData(
  fileBuffer: Buffer,
  mimeType: string,
  fileName: string
): Promise<ExtractedReceiptData> {
  const apiKey = process.env.ANTHROPIC_API_KEY;

  if (apiKey) {
    try {
      const base64Image = fileBuffer.toString("base64");
      const isPdf = mimeType === "application/pdf";
      
      const mediaType = isPdf ? "application/pdf" : (mimeType as any);

      const prompt = `Analyze this receipt/invoice document and extract the financial data into JSON format.
Return ONLY valid JSON matching this schema:
{
  "vendorName": string or null,
  "date": "YYYY-MM-DD" or null,
  "totalAmount": number or null,
  "taxAmount": number or null,
  "categorySuggestion": string (e.g., "Office Supplies", "Meals & Entertainment", "Software & Subscriptions", "Travel", "Utilities"),
  "lineItems": [{"description": string, "amount": number}],
  "confidenceScore": number between 0.50 and 0.99
}`;

      const contentBlock = isPdf
        ? {
            type: "document",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: base64Image,
            },
          }
        : {
            type: "image",
            source: {
              type: "base64",
              media_type: mediaType,
              data: base64Image,
            },
          };

      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "claude-3-5-sonnet-20241022",
          max_tokens: 1000,
          messages: [
            {
              role: "user",
              content: [contentBlock, { type: "text", text: prompt }],
            },
          ],
        }),
      });

      if (response.ok) {
        const data = await response.json();
        const textResponse = data.content?.[0]?.text;
        if (textResponse) {
          const jsonMatch = textResponse.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch[0]);
            return {
              vendorName: parsed.vendorName || "Unknown Vendor",
              date: parsed.date || new Date().toISOString().slice(0, 10),
              totalAmount: typeof parsed.totalAmount === "number" ? parsed.totalAmount : 0,
              taxAmount: typeof parsed.taxAmount === "number" ? parsed.taxAmount : 0,
              categorySuggestion: parsed.categorySuggestion || "Office Supplies",
              lineItems: parsed.lineItems || [],
              confidenceScore: typeof parsed.confidenceScore === "number" ? parsed.confidenceScore : 0.88,
            };
          }
        }
      }
    } catch (err) {
      console.warn("Claude Vision API extraction error, falling back to heuristic parser:", err);
    }
  }

  // Free path: NVIDIA's hosted vision model, on the NVIDIA_API_KEY Vita already uses. Images only —
  // the endpoint doesn't take PDFs. Measured 2026-12-16: ~1.3s, exact on a printed receipt.
  if (process.env.NVIDIA_API_KEY && mimeType.startsWith("image/")) {
    const result = await extractWithNvidiaVision(process.env.NVIDIA_API_KEY, fileBuffer, mimeType);
    if (result) return result;
  }

  // Nothing could read the file. Return no data with zero confidence so the receipt is flagged for
  // manual entry. (This used to invent a vendor and amount from the file name — fabricated figures
  // that could end up in the books; remediation D-05.)
  console.warn(`[ocr] no OCR provider could read ${fileName} (${mimeType}); flagging for manual entry.`);
  return { confidenceScore: 0 };
}

const NVIDIA_CHAT_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
const NVIDIA_VISION_MODEL = process.env.NVIDIA_VISION_MODEL || "nvidia/nemotron-3.5-super-vl-120b-a12b";

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) / 100 : undefined);

async function extractWithNvidiaVision(apiKey: string, fileBuffer: Buffer, mimeType: string): Promise<ExtractedReceiptData | null> {
  const prompt = `Extract this receipt or invoice. Reply with JSON only, no prose:
{"vendorName": string|null, "date": "YYYY-MM-DD"|null, "totalAmount": number|null, "taxAmount": number|null,
 "categorySuggestion": one of "Office Supplies","Meals & Entertainment","Software & Subscriptions","Travel","Utilities","Other",
 "lineItems": [{"description": string, "amount": number}]}
Amounts are plain numbers in the receipt's currency. Use null for anything you can't read; never guess.`;
  try {
    const res = await fetch(NVIDIA_CHAT_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: NVIDIA_VISION_MODEL,
        temperature: 0,
        max_tokens: 1000,
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:${mimeType};base64,${fileBuffer.toString("base64")}` } },
              { type: "text", text: prompt },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      console.warn(`[ocr] NVIDIA vision returned ${res.status}: ${(await res.text().catch(() => "")).slice(0, 160)}`);
      return null;
    }
    const text: unknown = (await res.json())?.choices?.[0]?.message?.content;
    const json = typeof text === "string" ? text.match(/\{[\s\S]*\}/)?.[0] : undefined;
    if (!json) return null;
    const parsed = JSON.parse(json);

    const totalAmount = num(parsed.totalAmount);
    const taxAmount = num(parsed.taxAmount) ?? 0;
    const lineItems = Array.isArray(parsed.lineItems)
      ? parsed.lineItems
          .map((l: { description?: unknown; amount?: unknown }) => ({ description: String(l?.description ?? "").trim(), amount: num(l?.amount) ?? NaN }))
          .filter((l: { description: string; amount: number }) => l.description && Number.isFinite(l.amount))
      : [];
    const date = typeof parsed.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : undefined;

    // Confidence comes from arithmetic, not from the model grading itself: a receipt whose lines plus
    // tax add up to the total was very likely read correctly.
    let confidenceScore = 0.6;
    if (totalAmount && totalAmount > 0) {
      const lineSum = lineItems.reduce((s: number, l: { amount: number }) => s + l.amount, 0);
      const foots = lineItems.length > 0 && Math.abs(lineSum + taxAmount - totalAmount) <= 0.02;
      confidenceScore = foots && parsed.vendorName && date ? 0.95 : 0.8;
    }

    return {
      vendorName: typeof parsed.vendorName === "string" && parsed.vendorName.trim() ? parsed.vendorName.trim() : undefined,
      date,
      totalAmount,
      taxAmount,
      categorySuggestion: typeof parsed.categorySuggestion === "string" ? parsed.categorySuggestion : undefined,
      lineItems,
      confidenceScore,
    };
  } catch (err) {
    console.warn("[ocr] NVIDIA vision extraction failed:", err);
    return null;
  }
}
