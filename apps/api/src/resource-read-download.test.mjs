import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js/index-native.js";
import { sha256 } from "./hash-utils.ts";
import { fetchEdgeEverApp } from "./index.ts";
import { COMPANION_MCP_TOOLS } from "./companion-tool-catalog.ts";
import { MAX_DOCUMENT_EXTRACT_BYTES, MAX_INLINE_IMAGE_BYTES } from "./resource-read-service.ts";
import { RESOURCE_DOWNLOAD_OPEN_LIMIT } from "./resource-download-service.ts";
import { createSelfHostedStorageAdapter } from "./self-hosted-storage-adapter.ts";

const ORIGIN = "https://notes.example.com";
const READ_TOKEN = "edgeever_resource_read_only_token";
const FULL_TOKEN = "edgeever_resource_full_access_token";
const RESTRICTED_TOKEN = "edgeever_resource_restricted_nb_token";
const NO_RESOURCE_SCOPE_TOKEN = "edgeever_resource_no_res_scope_token";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
const executionContext = { waitUntil: () => undefined, passThroughOnException: () => undefined };

const temporaryDirectories = [];
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const createInstance = async (extraEnvironment = {}) => {
  const directory = await mkdtemp(`${tmpdir()}/edgeever-resource-read-download-`);
  temporaryDirectories.push(directory);
  const sqlite = new Database(join(directory, "edgeever.sqlite"), { create: true });
  sqlite.exec("PRAGMA foreign_keys = ON");
  const migrationDirectory = new URL("../../../migrations/", import.meta.url);
  for (const name of (await readdir(migrationDirectory)).filter((value) => value.endsWith(".sql")).sort()) {
    sqlite.exec(await readFile(new URL(name, migrationDirectory), "utf8"));
  }

  sqlite.query("INSERT OR IGNORE INTO workspaces (id, name, is_personal) VALUES ('ws_default', 'Personal', 1)").run();
  sqlite.query("INSERT INTO workspaces (id, name, is_personal) VALUES ('ws_other', 'Other', 1)").run();
  sqlite.query("INSERT INTO notebooks (id, workspace_id, name) VALUES ('nb_allowed', 'ws_default', 'Allowed')").run();
  sqlite.query("INSERT INTO notebooks (id, workspace_id, name) VALUES ('nb_private', 'ws_default', 'Private')").run();
  sqlite.query("INSERT INTO notebooks (id, workspace_id, name) VALUES ('nb_other', 'ws_other', 'Other')").run();

  sqlite.query(
    `INSERT INTO api_tokens (id, workspace_id, name, token_hash, scopes_json)
     VALUES ('tok_read', 'ws_default', 'Read', ?, ?)`,
  ).run(await sha256(READ_TOKEN), JSON.stringify(["read:memos", "read:resources"]));
  sqlite.query(
    `INSERT INTO api_tokens (id, workspace_id, name, token_hash, scopes_json)
     VALUES ('tok_full', 'ws_default', 'Full', ?, ?)`,
  ).run(await sha256(FULL_TOKEN), JSON.stringify(["read:memos", "write:memos", "read:resources", "write:resources"]));
  sqlite.query(
    `INSERT INTO api_tokens (id, workspace_id, name, token_hash, scopes_json, notebook_access_json, notebook_access_level)
     VALUES ('tok_restricted', 'ws_default', 'Restricted', ?, ?, ?, 'read')`,
  ).run(
    await sha256(RESTRICTED_TOKEN),
    JSON.stringify(["read:memos", "read:resources"]),
    JSON.stringify([{ notebookId: "nb_allowed", read: true, write: false }]),
  );
  sqlite.query(
    `INSERT INTO api_tokens (id, workspace_id, name, token_hash, scopes_json)
     VALUES ('tok_memos_only', 'ws_default', 'MemosOnly', ?, ?)`,
  ).run(await sha256(NO_RESOURCE_SCOPE_TOKEN), JSON.stringify(["read:memos"]));

  const storage = createSelfHostedStorageAdapter(sqlite, join(directory, "resources"));
  const environment = {
    storage,
    EDGE_EVER_AUTH_PASSWORD: "configured",
    EDGE_EVER_RUNTIME: "self-hosted-bun",
    ...extraEnvironment,
  };
  const fetchApp = (path, init) => fetchEdgeEverApp(
    new Request(path.startsWith("http") ? path : `${ORIGIN}${path}`, init),
    environment,
    executionContext,
  );

  let rpcId = 0;
  const callTool = async (name, args, token = READ_TOKEN) => {
    const response = await fetchApp("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(response.status).toBe(200);
    return (await response.json()).result;
  };

  const insertMemoWithResource = async ({
    workspaceId = "ws_default",
    notebookId = "nb_allowed",
    memoId = `memo_${crypto.randomUUID().slice(0, 8)}`,
    resourceId = `res_${crypto.randomUUID().slice(0, 8)}`,
    kind = "attachment",
    mimeType = "text/plain",
    filename = "sample.txt",
    bytes = Buffer.from("hello"),
    declaredByteSize,
    isDeleted = 0,
  }) => {
    const now = "2026-06-01T00:00:00.000Z";
    sqlite.query(
      `INSERT INTO memos (id, workspace_id, notebook_id, title, excerpt, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', ?, ?)`,
    ).run(memoId, workspaceId, notebookId, `Note ${memoId}`, now, now);
    sqlite.query(
      `INSERT INTO memo_contents (memo_id, content_markdown, content_json, content_text, content_hash, updated_at)
       VALUES (?, '', '{}', '', 'hash', ?)`,
    ).run(memoId, now);
    const objectKey = `workspaces/${workspaceId}/memos/${memoId}/${resourceId}`;
    await storage.resources.put(objectKey, new Uint8Array(bytes), {
      httpMetadata: { contentType: mimeType },
    });
    sqlite.query(
      `INSERT INTO resources (
        id, memo_id, bucket_name, object_key, storage_config_id, kind, mime_type,
        filename, byte_size, sha256, created_at, updated_at, is_deleted
      ) VALUES (?, ?, 'local', ?, 'builtin', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      resourceId,
      memoId,
      objectKey,
      kind,
      mimeType,
      filename,
      declaredByteSize ?? bytes.byteLength,
      "deadbeef",
      now,
      now,
      isDeleted,
    );
    return { memoId, resourceId, objectKey };
  };

  return { sqlite, storage, fetchApp, callTool, insertMemoWithResource };
};

describe("MCP read_resource and create_resource_download_url", () => {
  test("reads raster images as MCP image content blocks without duplicating base64 in metadata", async () => {
    const instance = await createInstance();
    const { resourceId } = await instance.insertMemoWithResource({
      kind: "image",
      mimeType: "image/png",
      filename: "error-screenshot.png",
      bytes: PNG,
    });

    const result = await instance.callTool("read_resource", { resourceId });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      available: true,
      mode: "image",
      resource: { id: resourceId, filename: "error-screenshot.png", mimeType: "image/png" },
    });
    expect(result.structuredContent.image).toBeUndefined();
    expect(result.content).toHaveLength(2);
    expect(result.content[0].text).not.toContain(PNG.toString("base64"));
    expect(result.content[1]).toEqual({
      type: "image",
      data: PNG.toString("base64"),
      mimeType: "image/png",
    });
  });

  test("returns unavailable metadata for oversized images instead of buffering them", async () => {
    const instance = await createInstance();
    const { resourceId } = await instance.insertMemoWithResource({
      kind: "image",
      mimeType: "image/png",
      filename: "huge.png",
      bytes: PNG,
      declaredByteSize: MAX_INLINE_IMAGE_BYTES + 1,
    });

    const result = await instance.callTool("read_resource", { resourceId });
    expect(result.isError).toBe(false);
    expect(result.content).toHaveLength(1);
    expect(result.structuredContent).toMatchObject({
      available: false,
      mode: "unavailable",
      reason: "image_too_large",
      canDownload: true,
      maxBytes: MAX_INLINE_IMAGE_BYTES,
    });
  });

  test("reads and paginates multibyte UTF-8 text attachments cleanly on character boundaries", async () => {
    const instance = await createInstance();
    const fullText = "第一行报错：数据库连接失败🚀\n第二行：重试成功🎉";
    const { resourceId } = await instance.insertMemoWithResource({
      kind: "attachment",
      mimeType: "application/octet-stream",
      filename: "server.log",
      bytes: Buffer.from(fullText, "utf8"),
    });

    const chunks = [];
    let offset = 0;
    for (let guard = 0; guard < 30; guard += 1) {
      const page = await instance.callTool("read_resource", { resourceId, offset, maxBytes: 5 });
      expect(page.isError).toBe(false);
      expect(page.content).toHaveLength(1);
      expect(page.structuredContent.available).toBe(true);
      expect(page.structuredContent.mode).toBe("text");
      chunks.push(page.structuredContent.text);
      if (!page.structuredContent.hasMore) break;
      expect(page.structuredContent.nextOffset).toBeGreaterThan(offset);
      offset = page.structuredContent.nextOffset;
    }
    expect(chunks.join("")).toBe(fullText);

    // Tiny maxBytes (2 bytes) on a 3-byte Chinese character still makes forward progress.
    const tiny = await instance.callTool("read_resource", { resourceId, offset: 0, maxBytes: 2 });
    expect(tiny.isError).toBe(false);
    expect(tiny.structuredContent.text).toBe("第");
    expect(tiny.structuredContent.bytesRead).toBe(3);
    expect(tiny.structuredContent.nextOffset).toBe(3);
  });

  test("reads SVG as UTF-8 text and refuses binary/non-UTF-8/PDF files gracefully", async () => {
    const instance = await createInstance();
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>Architecture</text></svg>';
    const svgRes = await instance.insertMemoWithResource({
      kind: "image",
      mimeType: "image/svg+xml",
      filename: "arch.svg",
      bytes: Buffer.from(svg, "utf8"),
    });
    const svgResult = await instance.callTool("read_resource", { resourceId: svgRes.resourceId });
    expect(svgResult.structuredContent).toMatchObject({ available: true, mode: "text", text: svg });

    const binaryTextRes = await instance.insertMemoWithResource({
      kind: "attachment",
      mimeType: "text/plain",
      filename: "fake.txt",
      bytes: Buffer.from([0x41, 0x00, 0x42, 0x43]),
    });
    const binaryResult = await instance.callTool("read_resource", { resourceId: binaryTextRes.resourceId });
    expect(binaryResult.structuredContent).toMatchObject({
      available: false,
      mode: "unavailable",
      reason: "binary_content",
      canDownload: true,
    });

    const invalidUtf8Res = await instance.insertMemoWithResource({
      kind: "attachment",
      mimeType: "text/plain",
      filename: "gbk.txt",
      bytes: Buffer.from([0xff, 0xfe, 0xfd]),
    });
    const invalidUtf8Result = await instance.callTool("read_resource", { resourceId: invalidUtf8Res.resourceId });
    expect(invalidUtf8Result.structuredContent).toMatchObject({
      available: false,
      mode: "unavailable",
      reason: "non_utf8_content",
      canDownload: true,
    });

    const pdfRes = await instance.insertMemoWithResource({
      kind: "attachment",
      mimeType: "application/pdf",
      filename: "corrupt.pdf",
      bytes: Buffer.from("%PDF-1.7\nbody"),
    });
    const pdfResult = await instance.callTool("read_resource", { resourceId: pdfRes.resourceId });
    expect(pdfResult.structuredContent).toMatchObject({
      available: false,
      mode: "unavailable",
      reason: "invalid_document",
      canDownload: true,
    });

    const mp4Res = await instance.insertMemoWithResource({
      kind: "attachment",
      mimeType: "video/mp4",
      filename: "demo.mp4",
      bytes: Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
    });
    const mp4Result = await instance.callTool("read_resource", { resourceId: mp4Res.resourceId });
    expect(mp4Result.structuredContent).toMatchObject({
      available: false,
      mode: "unavailable",
      reason: "unsupported_media_type",
      canDownload: true,
    });

    const audioBytes = Buffer.from("ID3audio-bytes");
    const audioRes = await instance.insertMemoWithResource({
      kind: "attachment",
      mimeType: "audio/mpeg",
      filename: "meeting.mp3",
      bytes: audioBytes,
    });
    const audioResult = await instance.callTool("read_resource", { resourceId: audioRes.resourceId });
    expect(audioResult.isError).toBe(false);
    expect(audioResult.structuredContent).toMatchObject({
      available: true,
      mode: "audio",
      resource: { id: audioRes.resourceId, filename: "meeting.mp3", mimeType: "audio/mpeg" },
    });
    expect(audioResult.structuredContent.audio).toBeUndefined();
    expect(audioResult.content).toHaveLength(2);
    expect(audioResult.content[0].text).not.toContain(audioBytes.toString("base64"));
    expect(audioResult.content[1]).toEqual({
      type: "audio",
      data: audioBytes.toString("base64"),
      mimeType: "audio/mpeg",
    });

    const hugeAudioRes = await instance.insertMemoWithResource({
      kind: "attachment",
      mimeType: "audio/wav",
      filename: "huge.wav",
      bytes: audioBytes,
      declaredByteSize: MAX_INLINE_IMAGE_BYTES + 1,
    });
    const hugeAudioResult = await instance.callTool("read_resource", { resourceId: hugeAudioRes.resourceId });
    expect(hugeAudioResult.structuredContent).toMatchObject({
      available: false,
      mode: "unavailable",
      reason: "audio_too_large",
      canDownload: true,
      maxBytes: MAX_INLINE_IMAGE_BYTES,
    });
  });

  test("extracts DOCX, PPTX, XLSX, and text-layer PDF resources as paginated UTF-8 Markdown with Workers AI and pure-JS fallback", async () => {
    const aiCalls = [];
    const instance = await createInstance({
      AI: {
        toMarkdown: async (files) => {
          aiCalls.push(files.map(f => f.name));
          if (files[0]?.name === "fallback.pdf") {
            throw new Error("Simulated Workers AI outage");
          }
          return [{ name: files[0]?.name ?? "doc.pdf", mimeType: "application/pdf", format: "markdown", tokens: 12, data: "# Workers AI Extracted\n\n專案進度 100%" }];
        },
      },
    });

    // 1. Real DOCX fixture
    const docxBytes = await readFile(new URL("../../../tests/fixtures/note-import/docx/温室记录.docx", import.meta.url));
    const docxRes = await instance.insertMemoWithResource({
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      filename: "温室记录.docx",
      bytes: docxBytes,
    });
    const docxOut = await instance.callTool("read_resource", { resourceId: docxRes.resourceId });
    expect(docxOut.isError).toBe(false);
    expect(docxOut.structuredContent).toMatchObject({
      available: true,
      mode: "text",
      mimeType: "text/markdown",
    });
    expect(docxOut.structuredContent.text).toContain("每日上午复核温度和湿度。");
    expect(aiCalls).toHaveLength(0);

    // 2. Synthetic PPTX
    const pptxWriter = new ZipWriter(new Uint8ArrayWriter());
    const enc = new TextEncoder();
    for (const [k, v] of Object.entries({
      "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`,
      "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
      "ppt/presentation.xml": `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
      "ppt/slides/slide1.xml": `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>週會簡報</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="B"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:pPr><a:buChar char="•"/></a:pPr><a:r><a:t>完成 MarkItDown 整合</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    })) {
      await pptxWriter.add(k, new Uint8ArrayReader(enc.encode(v)));
    }
    const pptxRes = await instance.insertMemoWithResource({
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      filename: "deck.pptx",
      bytes: Buffer.from(await pptxWriter.close()),
    });
    const pptxOut = await instance.callTool("read_resource", { resourceId: pptxRes.resourceId });
    expect(pptxOut.structuredContent).toMatchObject({ available: true, mode: "text", mimeType: "text/markdown" });
    expect(pptxOut.structuredContent.text).toContain("## 週會簡報");
    expect(pptxOut.structuredContent.text).toContain("- 完成 MarkItDown 整合");

    // 3. Synthetic XLSX
    const xlsxWriter = new ZipWriter(new Uint8ArrayWriter());
    for (const [k, v] of Object.entries({
      "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`,
      "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      "xl/workbook.xml": `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="排程" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>項目</t></is></c><c r="B1" t="inlineStr"><is><t>狀態</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>驗收</t></is></c><c r="B2" t="inlineStr"><is><t>通過</t></is></c></row></sheetData></worksheet>`,
    })) {
      await xlsxWriter.add(k, new Uint8ArrayReader(enc.encode(v)));
    }
    const xlsxRes = await instance.insertMemoWithResource({
      mimeType: "application/octet-stream",
      filename: "schedule.xlsx",
      bytes: Buffer.from(await xlsxWriter.close()),
    });
    const xlsxOut = await instance.callTool("read_resource", { resourceId: xlsxRes.resourceId });
    expect(xlsxOut.structuredContent.text).toContain("## 排程");
    expect(xlsxOut.structuredContent.text).toContain("| 驗收 | 通過 |");

    // 4. PDF via Cloudflare Workers AI binding + UTF-8 pagination
    const minimalPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n5 0 obj\n<< /Length 36 >>\nstream\nBT /F1 12 Tf 72 720 Td (Fallback) Tj ET\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
      "latin1",
    );
    const aiPdfRes = await instance.insertMemoWithResource({
      mimeType: "application/pdf",
      filename: "ai-bound.pdf",
      bytes: minimalPdf,
    });
    const page1 = await instance.callTool("read_resource", { resourceId: aiPdfRes.resourceId, offset: 0, maxBytes: 12 });
    expect(page1.structuredContent.available).toBe(true);
    expect(page1.structuredContent.hasMore).toBe(true);
    const page2 = await instance.callTool("read_resource", { resourceId: aiPdfRes.resourceId, offset: page1.structuredContent.nextOffset });
    expect(page1.structuredContent.text + page2.structuredContent.text).toBe("# Workers AI Extracted\n\n專案進度 100%");
    expect(aiCalls).toEqual([["ai-bound.pdf"], ["ai-bound.pdf"]]);

    // 5. PDF falls back to pure-JS extraction when Workers AI throws or is unbound
    const fallbackPdfRes = await instance.insertMemoWithResource({
      mimeType: "application/pdf",
      filename: "fallback.pdf",
      bytes: minimalPdf,
    });
    const fallbackOut = await instance.callTool("read_resource", { resourceId: fallbackPdfRes.resourceId });
    expect(fallbackOut.structuredContent).toMatchObject({ available: true, mode: "text", mimeType: "text/markdown", text: "Fallback" });

    // 6. Scanned PDF with no text layer returns no_text_layer without paid vision guessing
    const scannedInstance = await createInstance();
    const scannedPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n4 0 obj\n<< /Length 18 >>\nstream\nq 100 0 0 100 0 0 cm Q\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
      "latin1",
    );
    const scannedRes = await scannedInstance.insertMemoWithResource({
      mimeType: "application/pdf",
      filename: "scan.pdf",
      bytes: scannedPdf,
    });
    expect((await scannedInstance.callTool("read_resource", { resourceId: scannedRes.resourceId })).structuredContent).toMatchObject({
      available: false,
      mode: "unavailable",
      reason: "no_text_layer",
      canDownload: true,
    });

    // 7. Oversized >16 MiB document rejected before buffering
    const hugeDocRes = await scannedInstance.insertMemoWithResource({
      mimeType: "application/pdf",
      filename: "huge.pdf",
      bytes: minimalPdf,
      declaredByteSize: MAX_DOCUMENT_EXTRACT_BYTES + 1,
    });
    expect((await scannedInstance.callTool("read_resource", { resourceId: hugeDocRes.resourceId })).structuredContent).toMatchObject({
      available: false,
      mode: "unavailable",
      reason: "document_too_large",
      maxBytes: MAX_DOCUMENT_EXTRACT_BYTES,
      canDownload: true,
    });
  });

  test("enforces read:resources scope, workspace isolation, deleted state, and notebook whitelist", async () => {
    const instance = await createInstance();
    const allowed = await instance.insertMemoWithResource({ notebookId: "nb_allowed", bytes: Buffer.from("allowed") });
    const hidden = await instance.insertMemoWithResource({ notebookId: "nb_private", bytes: Buffer.from("secret") });
    const otherWs = await instance.insertMemoWithResource({ workspaceId: "ws_other", notebookId: "nb_other", bytes: Buffer.from("other") });
    const deleted = await instance.insertMemoWithResource({ notebookId: "nb_allowed", bytes: Buffer.from("gone"), isDeleted: 1 });

    // Missing read:resources scope
    expect((await instance.callTool("read_resource", { resourceId: allowed.resourceId }, NO_RESOURCE_SCOPE_TOKEN)).isError).toBe(true);
    expect((await instance.callTool("create_resource_download_url", { resourceId: allowed.resourceId }, NO_RESOURCE_SCOPE_TOKEN)).isError).toBe(true);

    // Notebook whitelist: allowed passes, private fails
    expect((await instance.callTool("read_resource", { resourceId: allowed.resourceId }, RESTRICTED_TOKEN)).structuredContent.text).toBe("allowed");
    const deniedRead = await instance.callTool("read_resource", { resourceId: hidden.resourceId }, RESTRICTED_TOKEN);
    expect(deniedRead.isError).toBe(true);
    expect(deniedRead.structuredContent.error.code).toBe("notebook_access_denied");

    const deniedDownload = await instance.callTool("create_resource_download_url", { resourceId: hidden.resourceId }, RESTRICTED_TOKEN);
    expect(deniedDownload.isError).toBe(true);
    expect(deniedDownload.structuredContent.error.code).toBe("notebook_access_denied");

    // Cross-workspace and deleted resources return not_found
    expect((await instance.callTool("read_resource", { resourceId: otherWs.resourceId })).structuredContent.error.code).toBe("not_found");
    expect((await instance.callTool("read_resource", { resourceId: deleted.resourceId })).structuredContent.error.code).toBe("not_found");
    expect((await instance.callTool("create_resource_download_url", { resourceId: otherWs.resourceId })).structuredContent.error.code).toBe("not_found");
    expect((await instance.callTool("create_resource_download_url", { resourceId: deleted.resourceId })).structuredContent.error.code).toBe("not_found");
  });

  test("issues short-lived download URLs supporting Range, live revocation, scope loss, and notebook narrowing", async () => {
    const instance = await createInstance();
    const payload = Buffer.from("%PDF-1.7\n0123456789abcdef");
    const { memoId, resourceId } = await instance.insertMemoWithResource({
      notebookId: "nb_allowed",
      mimeType: "application/pdf",
      filename: "report.pdf",
      bytes: payload,
    });

    // Works with read-only restricted token and keeps the MCP token out of curl/URL.
    const issued = await instance.callTool("create_resource_download_url", { resourceId }, RESTRICTED_TOKEN);
    expect(issued.isError).toBe(false);
    const ticket = issued.structuredContent;
    const downloadToken = ticket.headers.Authorization.slice("Bearer ".length);
    expect(ticket.downloadUrl).toBe(`${ORIGIN}/api/public/resource-downloads`);
    expect(ticket.downloadUrl).not.toContain(downloadToken);
    expect(ticket.curl).toContain("-o <path-to-file>");
    expect(ticket.curl).not.toContain(RESTRICTED_TOKEN);
    expect(ticket.resource.id).toBe(resourceId);

    // Missing or invalid auth fails with 401 + WWW-Authenticate
    const unauth = await instance.fetchApp(ticket.downloadUrl);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("WWW-Authenticate")).toContain("invalid_token");

    // Full download returns exact bytes and no-store cache headers
    const fullRes = await instance.fetchApp(ticket.downloadUrl, { headers: ticket.headers });
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("Cache-Control")).toBe("no-store");
    expect(fullRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(Buffer.from(await fullRes.arrayBuffer()).equals(payload)).toBe(true);

    // Reusable within TTL and supports HTTP Range requests
    const rangeRes = await instance.fetchApp(ticket.downloadUrl, {
      headers: { ...ticket.headers, Range: "bytes=0-7" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("Content-Range")).toBe(`bytes 0-7/${payload.byteLength}`);
    expect(await rangeRes.text()).toBe("%PDF-1.7");

    // Moving the memo out of the whitelisted notebook immediately blocks downloads
    instance.sqlite.query("UPDATE memos SET notebook_id = 'nb_private' WHERE id = ?").run(memoId);
    const narrowedRes = await instance.fetchApp(ticket.downloadUrl, { headers: ticket.headers });
    expect(narrowedRes.status).toBe(403);
    instance.sqlite.query("UPDATE memos SET notebook_id = 'nb_allowed' WHERE id = ?").run(memoId);
    expect((await instance.fetchApp(ticket.downloadUrl, { headers: ticket.headers })).status).toBe(200);

    // Removing read:resources scope immediately invalidates the download URL
    instance.sqlite.query("UPDATE api_tokens SET scopes_json = ? WHERE id = 'tok_restricted'").run(JSON.stringify(["read:memos"]));
    expect((await instance.fetchApp(ticket.downloadUrl, { headers: ticket.headers })).status).toBe(401);
    instance.sqlite.query("UPDATE api_tokens SET scopes_json = ? WHERE id = 'tok_restricted'").run(JSON.stringify(["read:memos", "read:resources"]));

    // Revoking the creating token immediately invalidates the download URL
    instance.sqlite.query("UPDATE api_tokens SET is_revoked = 1 WHERE id = 'tok_restricted'").run();
    expect((await instance.fetchApp(ticket.downloadUrl, { headers: ticket.headers })).status).toBe(401);
    instance.sqlite.query("UPDATE api_tokens SET is_revoked = 0 WHERE id = 'tok_restricted'").run();

    // Soft-deleting the resource returns 404
    instance.sqlite.query("UPDATE resources SET is_deleted = 1 WHERE id = ?").run(resourceId);
    expect((await instance.fetchApp(ticket.downloadUrl, { headers: ticket.headers })).status).toBe(404);
    instance.sqlite.query("UPDATE resources SET is_deleted = 0 WHERE id = ?").run(resourceId);

    // Expiring the token returns 410
    instance.sqlite.query("UPDATE resource_download_tokens SET expires_at = '2000-01-01T00:00:00.000Z'").run();
    const expiredRes = await instance.fetchApp(ticket.downloadUrl, { headers: ticket.headers });
    expect(expiredRes.status).toBe(410);
  });

  test("enforces workspace open download URL cap, cleans up expired rows via index, and excludes download URL tool from Companion", async () => {
    const instance = await createInstance();
    const { resourceId } = await instance.insertMemoWithResource({ bytes: Buffer.from("data") });

    for (let index = 0; index < RESOURCE_DOWNLOAD_OPEN_LIMIT; index += 1) {
      const issued = await instance.callTool("create_resource_download_url", { resourceId });
      expect(issued.isError).toBe(false);
    }

    const capped = await instance.callTool("create_resource_download_url", { resourceId });
    expect(capped.isError).toBe(true);
    expect(capped.structuredContent.error.code).toBe("resource_download_limit");

    // Expiring existing rows allows issuing a new URL and prunes expired rows via index.
    instance.sqlite.query("UPDATE resource_download_tokens SET expires_at = '2000-01-01T00:00:00.000Z'").run();
    const afterExpiry = await instance.callTool("create_resource_download_url", { resourceId });
    expect(afterExpiry.isError).toBe(false);

    const plan = JSON.stringify(
      instance.sqlite.query(
        "EXPLAIN QUERY PLAN SELECT id FROM resource_download_tokens WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT 25",
      ).all("2026-06-01T00:00:00.000Z"),
    );
    expect(plan).toContain("idx_resource_download_tokens_expires_at");

    expect(COMPANION_MCP_TOOLS.some((tool) => tool.name === "read_resource")).toBe(true);
    expect(COMPANION_MCP_TOOLS.some((tool) => tool.name === "create_resource_download_url")).toBe(false);
  });

  test("upgrades http origin to https when behind an HTTPS reverse proxy without trusting forwarded hosts", async () => {
    const instance = await createInstance();
    const { resourceId } = await instance.insertMemoWithResource({
      mimeType: "audio/webm",
      filename: "meeting.webm",
      bytes: Buffer.from("webm-bytes"),
    });

    const callAt = async (url, extraHeaders = {}) => {
      const response = await instance.fetchApp(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${READ_TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...extraHeaders,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: "create_resource_download_url", arguments: { resourceId } },
        }),
      });
      expect(response.status).toBe(200);
      return (await response.json()).result.structuredContent;
    };

    const viaXfp = await callAt("http://notes.example.com/mcp", { "X-Forwarded-Proto": "https, http" });
    expect(viaXfp.downloadUrl).toBe("https://notes.example.com/api/public/resource-downloads");
    expect(viaXfp.curl).toContain("'https://notes.example.com/api/public/resource-downloads'");

    const viaForwarded = await callAt("http://notes.example.com/mcp", {
      Forwarded: 'for=203.0.113.1;proto="https";host="evil.example.com"',
    });
    expect(viaForwarded.downloadUrl).toBe("https://notes.example.com/api/public/resource-downloads");

    const plainHttp = await callAt("http://notes.example.com/mcp");
    expect(plainHttp.downloadUrl).toBe("http://notes.example.com/api/public/resource-downloads");

    const neverDowngrade = await callAt("https://notes.example.com/mcp", { "X-Forwarded-Proto": "http" });
    expect(neverDowngrade.downloadUrl).toBe("https://notes.example.com/api/public/resource-downloads");
  });
});
