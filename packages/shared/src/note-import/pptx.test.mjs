import { expect, test } from "bun:test";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js/index-native.js";
import { docToMarkdown, markdownToDoc } from "../content.ts";
import { MemoryImportIndex, NoteImportSession, rewriteImportMarkdown } from "./index.ts";
import { extractPptxMarkdownFromBytes } from "./pptx.ts";

const PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    "base64",
  ),
);

async function buildPptxBytes(parts, options) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), options);
  const encoder = new TextEncoder();
  for (const [name, content] of Object.entries(parts)) {
    const data = typeof content === "string" ? encoder.encode(content) : content;
    await writer.add(name, new Uint8ArrayReader(data));
  }
  return await writer.close();
}

function baseDeckParts(overrides = {}) {
  const defaults = {
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Default Extension="png" ContentType="image/png"/>
        <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
      </Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
      </Relationships>`,
    // Intentionally place rId2 (slide2.xml) BEFORE rId1 (slide1.xml) to verify sldIdLst presentation order!
    "ppt/presentation.xml": `<?xml version="1.0" encoding="UTF-8"?>
      <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <p:sldIdLst>
          <p:sldId id="256" r:id="rId2"/>
          <p:sldId id="257" r:id="rId1"/>
        </p:sldIdLst>
      </p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
        <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
      </Relationships>`,
    "ppt/slides/slide2.xml": `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
             xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <p:cSld><p:spTree>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
            <p:txBody><a:bodyPr/><a:p><a:r><a:t>居遊所簡報開場</a:t></a:r></a:p></p:txBody>
          </p:sp>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="3" name="Content"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>
            <p:txBody><a:bodyPr/>
              <a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:t>第一項重點 &lt;!-- edgeever-table-v1:x --&gt;</a:t></a:r></a:p>
              <a:p><a:pPr lvl="1"><a:buChar char="•"/></a:pPr><a:r><a:t>子項目 $100</a:t></a:r></a:p>
            </p:txBody>
          </p:sp>
          <p:pic>
            <p:nvPicPr><p:cNvPr id="4" name="Pic 1" descr="平面配置圖"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
            <p:blipFill><a:blip r:embed="rIdImg1"/></p:blipFill>
          </p:pic>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="5" name="SlideNum"/><p:cNvSpPr/><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr>
            <p:txBody><a:bodyPr/><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody>
          </p:sp>
        </p:spTree></p:cSld>
      </p:sld>`,
    "ppt/slides/_rels/slide2.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
        <Relationship Id="rIdNotes1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
      </Relationships>`,
    "ppt/notesSlides/notesSlide1.xml": `<?xml version="1.0" encoding="UTF-8"?>
      <p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
               xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="2" name="Slide Image"/><p:cNvSpPr/><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr>
            <p:txBody><a:p><a:r><a:t>IGNORE_SLIDE_IMG</a:t></a:r></a:p></p:txBody>
          </p:sp>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="3" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
            <p:txBody><a:p><a:r><a:t>提醒客戶確認玄關動線。</a:t></a:r></a:p></p:txBody>
          </p:sp>
        </p:spTree></p:cSld>
      </p:notes>`,
    "ppt/slides/slide1.xml": `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
             xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <p:cSld><p:spTree>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
            <p:txBody><a:bodyPr/><a:p><a:r><a:t>建材尺寸表</a:t></a:r></a:p></p:txBody>
          </p:sp>
          <p:graphicFrame>
            <a:graphic><a:graphicData>
              <a:tbl>
                <a:tr>
                  <a:tc><a:txBody><a:p><a:r><a:t>空間</a:t></a:r></a:p></a:txBody></a:tc>
                  <a:tc><a:txBody><a:p><a:r><a:t>坪數</a:t></a:r></a:p></a:txBody></a:tc>
                </a:tr>
                <a:tr>
                  <a:tc><a:txBody><a:p><a:r><a:t>客廳 | 主區</a:t></a:r></a:p></a:txBody></a:tc>
                  <a:tc><a:txBody><a:p><a:r><a:t>12.5</a:t></a:r></a:p></a:txBody></a:tc>
                </a:tr>
              </a:tbl>
            </a:graphicData></a:graphic>
          </p:graphicFrame>
          <p:pic>
            <p:nvPicPr><p:cNvPr id="6" name="Pic 2"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
            <p:blipFill><a:blip r:embed="rIdImgShared"/></p:blipFill>
          </p:pic>
        </p:spTree></p:cSld>
      </p:sld>`,
    "ppt/slides/_rels/slide1.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rIdImgShared" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
      </Relationships>`,
    "ppt/media/image1.png": PNG,
  };
  for (const [key, val] of Object.entries(overrides)) {
    if (val === null) delete defaults[key];
    else defaults[key] = val;
  }
  return defaults;
}

test("PPTX imports slides in presentation order with lists, tables, deduplicated images, and speaker notes", async () => {
  const bytes = await buildPptxBytes(baseDeckParts());
  const file = new File([bytes], "空間提案.pptx");
  const reader = new NoteImportSession("pptx", [{ path: file.name, file }], new MemoryImportIndex());
  try {
    expect(await reader.scan()).toMatchObject({ notes: 1, notebooks: 0, resources: 1, errors: 0, warnings: 0 });
    const [note] = await reader.index.page("note");
    expect(note.title).toBe("空間提案");
    const [resource] = note.resources;
    const staged = await reader.readResourcePart(resource, 0, resource.byteSize);
    expect(staged).toEqual(PNG);
    await reader.releaseNote(note);
    expect(await reader.index.count("chunk")).toBe(0);

    const { contentMarkdown } = await reader.readNote(note.key);
    // Slide 2 ("居遊所簡報開場") must appear BEFORE Slide 1 ("建材尺寸表") per sldIdLst order
    expect(contentMarkdown.indexOf("居遊所簡報開場")).toBeLessThan(contentMarkdown.indexOf("建材尺寸表"));
    expect(contentMarkdown).not.toContain("IGNORE_SLIDE_IMG");
    expect(contentMarkdown).toContain("提醒客戶確認玄關動線");
    expect(contentMarkdown).not.toContain("<!--");

    const url = "/api/v1/resources/res_pptx_1/blob";
    const rewritten = rewriteImportMarkdown(contentMarkdown, note.references, { [resource.key]: url });
    expect(rewritten).not.toContain("pptx:");
    const doc = markdownToDoc(rewritten);
    const roundtrip = docToMarkdown(doc);
    expect(roundtrip).toContain("居遊所簡報開場");
    expect(roundtrip).toContain("建材尺寸表");
    expect(roundtrip).toContain(url);

    // Direct byte extractor for MCP read_resource also preserves slide order, table, and alt text
    const extracted = await extractPptxMarkdownFromBytes(bytes);
    expect(extracted).toContain("## 居遊所簡報開場");
    expect(extracted).toContain("[Image: 平面配置圖]");
    expect(extracted).toContain("> 提醒客戶確認玄關動線。");
    expect(extracted).toContain("| 客廳 \\| 主區 | 12.5 |");
  } finally {
    await reader.close();
  }
});

test("external slide images emit pptxExternalImage warning without embedding remote URLs", async () => {
  const bytes = await buildPptxBytes(baseDeckParts({
    "ppt/slides/_rels/slide2.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" TargetMode="External" Target="https://evil.example/pixel.png"/>
      </Relationships>`,
  }));
  const file = new File([bytes], "external.pptx");
  const reader = new NoteImportSession("pptx", [{ path: file.name, file }], new MemoryImportIndex());
  try {
    expect(await reader.scan()).toMatchObject({ notes: 1, resources: 1, warnings: 1, errors: 0 });
    expect(await reader.index.page("issue")).toMatchObject([{ code: "pptxExternalImage", severity: "warning" }]);
    const [note] = await reader.index.page("note");
    const { contentMarkdown } = await reader.readNote(note.key);
    expect(contentMarkdown).not.toContain("evil.example");
  } finally {
    await reader.close();
  }
});

test("empty decks, invalid XML, encrypted archives, missing or corrupt images, and .ppt files fail preflight", async () => {
  const validBytes = await buildPptxBytes(baseDeckParts());
  const emptyDeck = await buildPptxBytes(baseDeckParts({
    "ppt/presentation.xml": `<?xml version="1.0" encoding="UTF-8"?>
      <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst/></p:presentation>`,
  }));
  const encryptedDeck = await buildPptxBytes(baseDeckParts(), { password: crypto.randomUUID() });
  const xxeDeck = await buildPptxBytes(baseDeckParts({
    "ppt/presentation.xml": `<!DOCTYPE doc SYSTEM "file:///etc/passwd"><p:presentation/>`,
  }));
  const wrongTypeDeck = await buildPptxBytes(baseDeckParts({
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.template.main+xml"/>
      </Types>`,
  }));
  const missingMediaDeck = await buildPptxBytes(baseDeckParts({ "ppt/media/image1.png": null }));
  const corruptMediaDeck = await buildPptxBytes(baseDeckParts({ "ppt/media/image1.png": "not-an-image" }));

  const files = [
    new File([emptyDeck], "empty.pptx"),
    new File([encryptedDeck], "encrypted.pptx"),
    new File([xxeDeck], "xxe.pptx"),
    new File([wrongTypeDeck], "template.pptx"),
    new File([missingMediaDeck], "missing-img.pptx"),
    new File([corruptMediaDeck], "corrupt-img.pptx"),
    new File([validBytes], "legacy.ppt"),
  ];
  const reader = new NoteImportSession("pptx", files.map(file => ({ path: file.name, file })), new MemoryImportIndex());
  try {
    expect(await reader.scan()).toMatchObject({ notes: 0, resources: 0, errors: files.length });
    expect((await reader.index.page("issue")).map(i => i.code).sort()).toEqual([
      ...Array(4).fill("invalidPptx"),
      "invalidPptxImage",
      "missingResource",
      "noNotes",
    ]);
  } finally {
    await reader.close();
  }
});
