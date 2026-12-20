import { extractDocxMarkdownFromBytes } from "./docx";
import { extractPdfMarkdownFromBytes } from "./pdf";
import { extractPptxMarkdownFromBytes } from "./pptx";
import { extractXlsxMarkdownFromBytes } from "./xlsx-markdown";

export type SupportedDocumentMarkdownFormat = "docx" | "pptx" | "xlsx" | "pdf";

export async function extractDocumentMarkdown(input: {
  bytes: Uint8Array;
  format: SupportedDocumentMarkdownFormat;
  signal?: AbortSignal;
}): Promise<string> {
  switch (input.format) {
    case "docx":
      return await extractDocxMarkdownFromBytes(input.bytes, input.signal);
    case "pptx":
      return await extractPptxMarkdownFromBytes(input.bytes, input.signal);
    case "xlsx":
      return await extractXlsxMarkdownFromBytes(input.bytes, input.signal);
    case "pdf":
      return await extractPdfMarkdownFromBytes(input.bytes, input.signal);
  }
}
