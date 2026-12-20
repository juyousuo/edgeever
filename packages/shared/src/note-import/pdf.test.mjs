import { expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js/index-native.js";
import { markdownToDoc } from "../content.ts";
import { MemoryImportIndex, NoteImportSession } from "./index.ts";
import { extractPdfMarkdownFromBytes } from "./pdf.ts";
import { extractXlsxMarkdownFromBytes } from "./xlsx-markdown.ts";

function buildSyntheticPdf(options) {
  const chunks = [Buffer.from("%PDF-1.4\n", "latin1")];
  const pushObj = (id, dict, stream) => {
    chunks.push(Buffer.from(`${id} 0 obj\n${dict}\n`, "latin1"));
    if (stream) {
      chunks.push(Buffer.from("stream\n", "latin1"));
      chunks.push(stream);
      chunks.push(Buffer.from("\nendstream\n", "latin1"));
    }
    chunks.push(Buffer.from("endobj\n", "latin1"));
  };

  const cmapText = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
3 beginbfchar
<0001> <5C45>
<0002> <904A>
<0003> <6240>
endbfchar
endcmap`;
  const cmapBuf = deflateSync(Buffer.from(cmapText, "latin1"));

  pushObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  const pageIds = options.pageStreams.map((_, idx) => 10 + idx * 2);
  pushObj(
    2,
    `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> >>`,
  );
  pushObj(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  pushObj(4, "<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 5 0 R >>");
  pushObj(5, `<< /Length ${cmapBuf.byteLength} /Filter /FlateDecode >>`, cmapBuf);

  for (const [idx, page] of options.pageStreams.entries()) {
    const pageId = 10 + idx * 2;
    const contentId = pageId + 1;
    const rawBuf = Buffer.from(page.content, "latin1");
    const streamBuf = page.compress ? deflateSync(rawBuf) : rawBuf;
    const filterEntry = page.compress ? " /Filter /FlateDecode" : "";
    pushObj(pageId, `<< /Type /Page /Parent 2 0 R /Contents ${contentId} 0 R >>`);
    pushObj(contentId, `<< /Length ${streamBuf.byteLength}${filterEntry} >>`, streamBuf);
  }

  if (options.encrypted) {
    pushObj(99, "<< /Filter /Standard >>");
    chunks.push(Buffer.from("trailer\n<< /Root 1 0 R /Encrypt 99 0 R >>\n%%EOF\n", "latin1"));
  } else {
    chunks.push(Buffer.from("trailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1"));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

test("PDF text-layer extraction handles FlateDecode streams, ToUnicode CJK CMaps, multi-page headings, and safe Tiptap escaping", async () => {
  const pdfBytes = buildSyntheticPdf({
    pageStreams: [
      {
        compress: true,
        content: "BT /F2 14 Tf 72 720 Td <000100020003> Tj /F1 12 Tf 0 -24 Td [(Project) -250 (Report) -220 (<!-- edgeever-table-v1:x -->)] TJ ET",
      },
      {
        compress: true,
        content: "BT /F1 12 Tf 72 700 Td (Second page budget: $250) Tj ET",
      },
    ],
  });

  const md = await extractPdfMarkdownFromBytes(pdfBytes);
  expect(md).toContain("## Page 1");
  expect(md).toContain("居遊所");
  expect(md).toContain("Project Report <!-- edgeever-table-v1:x -->");
  expect(md).toContain("## Page 2");
  expect(md).toContain("Second page budget: $250");

  const file = new File([pdfBytes], "規範摘要.pdf");
  const reader = new NoteImportSession("pdf", [{ path: file.name, file }], new MemoryImportIndex());
  try {
    expect(await reader.scan()).toMatchObject({ notes: 1, notebooks: 0, resources: 0, errors: 0, warnings: 0 });
    const [note] = await reader.index.page("note");
    expect(note.title).toBe("規範摘要");
    const { contentMarkdown } = await reader.readNote(note.key);
    expect(contentMarkdown).not.toContain("<!-- edgeever-table-v1");
    const doc = markdownToDoc(contentMarkdown);
    const headings = doc.content.filter(node => node.type === "heading").map(node => node.content?.[0]?.text);
    expect(headings).toEqual(["Page 1", "Page 2"]);
    expect(JSON.stringify(doc)).toContain("居遊所");
    expect(JSON.stringify(doc)).toContain("Second page budget: $250");
  } finally {
    await reader.close();
  }
});

test("PDF import honors pre-extracted browser PDF.js pages and reports scanned/encrypted/corrupt PDFs clearly", async () => {
  const dummyFile = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], "browser.pdf");
  const preExtractedSession = new NoteImportSession(
    "pdf",
    [{ path: "browser.pdf", file: dummyFile }],
    new MemoryImportIndex(),
    undefined,
    { pdfExtractions: { 0: { ok: true, pages: ["施工規範第一章\n混凝土抗壓強度"] } } },
  );
  try {
    expect(await preExtractedSession.scan()).toMatchObject({ notes: 1, errors: 0 });
    const [note] = await preExtractedSession.index.page("note");
    const { contentMarkdown } = await preExtractedSession.readNote(note.key);
    expect(contentMarkdown).toContain("施工規範第一章");
  } finally {
    await preExtractedSession.close();
  }

  const scannedPdf = buildSyntheticPdf({ pageStreams: [{ content: "q 500 0 0 700 0 0 cm Q", compress: true }] });
  const encryptedPdf = buildSyntheticPdf({ pageStreams: [{ content: "BT /F1 12 Tf (Secret) Tj ET" }], encrypted: true });
  const corruptPdf = new TextEncoder().encode("%PDF-1.7\ntruncated");

  const errorFiles = [
    new File([scannedPdf], "scanned.pdf"),
    new File([encryptedPdf], "locked.pdf"),
    new File([corruptPdf], "corrupt.pdf"),
    new File([scannedPdf], "wrong.txt"),
  ];
  const errReader = new NoteImportSession(
    "pdf",
    errorFiles.map(file => ({ path: file.name, file })),
    new MemoryImportIndex(),
  );
  try {
    expect(await errReader.scan()).toMatchObject({ notes: 0, errors: 4 });
    expect((await errReader.index.page("issue")).map(i => i.code).sort()).toEqual([
      "invalidPdf",
      "invalidPdf",
      "invalidPdf",
      "pdfNoTextLayer",
    ]);
  } finally {
    await errReader.close();
  }
});

test("XLSX pure-JS Markdown extractor renders multi-sheet GFM tables, shared strings, and escapes pipes", async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  const enc = new TextEncoder();
  const parts = {
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
      </Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
      </Relationships>`,
    "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?>
      <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <sheets>
          <sheet name="預算明細" sheetId="1" r:id="rIdSheet1"/>
        </sheets>
      </workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rIdSheet1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
        <Relationship Id="rIdShared" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
      </Relationships>`,
    "xl/sharedStrings.xml": `<?xml version="1.0" encoding="UTF-8"?>
      <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <si><t>工項</t><rPh sb="0" eb="2"><t>FURIGANA</t></rPh></si>
        <si><t>金額</t></si>
        <si><r><t>木作 | </t></r><r><t>天花板</t></r></si>
      </sst>`,
    "xl/worksheets/sheet1.xml": `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1">
            <c r="A1" t="s"><v>0</v></c>
            <c r="B1" t="s"><v>1</v></c>
            <c r="C1" t="inlineStr"><is><t>核准</t></is></c>
          </row>
          <row r="2">
            <c r="A2" t="s"><v>2</v></c>
            <c r="B2"><v>185000</v></c>
            <c r="C2" t="b"><v>1</v></c>
          </row>
        </sheetData>
      </worksheet>`,
  };
  for (const [k, v] of Object.entries(parts)) {
    await writer.add(k, new Uint8ArrayReader(enc.encode(v)));
  }
  const bytes = await writer.close();
  const md = await extractXlsxMarkdownFromBytes(bytes);
  expect(md).toContain("## 預算明細");
  expect(md).not.toContain("FURIGANA");
  expect(md).toContain("| 工項 | 金額 | 核准 |");
  expect(md).toContain("| 木作 \\| 天花板 | 185000 | TRUE |");
});
