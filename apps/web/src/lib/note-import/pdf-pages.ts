import type { ImportFile, PdfPageExtraction } from "@edgeever/shared/note-import/types";
import { loadPdfJs } from "@/components/pdf/pdfjs-loader";

const isCjkChar = (ch: string | undefined): boolean => {
  if (!ch) return false;
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x20000 && code <= 0x2fa1f)
  );
};

export async function extractBrowserPdfPages(
  files: ImportFile[],
  isCurrent: () => boolean,
  onProgress?: (path: string) => void,
): Promise<Record<number, PdfPageExtraction>> {
  const extractions: Record<number, PdfPageExtraction> = {};
  const pdfjs = await loadPdfJs();
  if (!isCurrent()) return extractions;

  for (const [index, entry] of files.entries()) {
    if (!isCurrent()) break;
    onProgress?.(entry.path);
    if (!/\.pdf$/i.test(entry.path)) continue;

    let loadingTask: ReturnType<typeof pdfjs.getDocument> | undefined;
    try {
      const data = new Uint8Array(await entry.file.arrayBuffer());
      if (!isCurrent()) break;
      loadingTask = pdfjs.getDocument({
        data,
        useSystemFonts: false,
      });
      const doc = await loadingTask.promise;
      const pages: string[] = [];
      for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
        if (!isCurrent()) break;
        const page = await doc.getPage(pageNumber);
        const content = await page.getTextContent();
        const lines: string[] = [];
        let currentLine = "";
        let lastY: number | undefined;
        let lastRight: number | undefined;

        const flushLine = () => {
          const trimmed = currentLine.replace(/[ \t]+/g, " ").trim();
          if (trimmed) lines.push(trimmed);
          currentLine = "";
          lastRight = undefined;
        };

        for (const item of content.items) {
          if (!("str" in item)) continue;
          const str = item.str;
          const tx = item.transform;
          const x = typeof tx?.[4] === "number" ? tx[4] : undefined;
          const y = typeof tx?.[5] === "number" ? tx[5] : undefined;
          const height = typeof item.height === "number" && item.height > 0 ? item.height : 10;

          if (lastY !== undefined && y !== undefined && Math.abs(y - lastY) > Math.max(2, height * 0.45)) {
            flushLine();
          }
          if (y !== undefined) lastY = y;

          if (str) {
            if (
              currentLine &&
              lastRight !== undefined &&
              x !== undefined &&
              x - lastRight > height * 0.25 &&
              !/\s$/.test(currentLine) &&
              !/^\s/.test(str) &&
              !isCjkChar(currentLine.at(-1)) &&
              !isCjkChar(str[0])
            ) {
              currentLine += " ";
            }
            currentLine += str;
            if (x !== undefined) {
              lastRight = x + (typeof item.width === "number" ? item.width : 0);
            }
          }
          if (item.hasEOL) flushLine();
        }
        flushLine();
        page.cleanup();
        pages.push(lines.join("\n"));
      }
      extractions[index] = { ok: true, pages };
    } catch {
      extractions[index] = { ok: false, code: "invalidPdf" };
    } finally {
      await loadingTask?.destroy().catch(() => {});
    }
  }

  return extractions;
}
