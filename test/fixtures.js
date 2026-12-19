// Builds small office/PDF fixtures in memory so no binary files live in git.
import { zipSync, strToU8 } from 'fflate'

const zip = files => Buffer.from(zipSync(Object.fromEntries(
  Object.entries(files).map(([name, text]) => [name, strToU8(text)]),
)))

export function makeDocx() {
  return zip({
    'word/document.xml': `<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly Report</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">Revenue grew in the </w:t></w:r><w:r><w:t>northern region &amp; beyond.</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Risks</w:t></w:r></w:p>
<w:p><w:r><w:t>Supplier delays</w:t><w:tab/><w:t>remain likely.</w:t></w:r></w:p>
</w:body></w:document>`,
  })
}

export function makeXlsx() {
  return zip({
    'xl/workbook.xml': `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>
<sheet name="Budget 2026" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships>
<Relationship Id="rId1" Type="x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/sharedStrings.xml': `<sst><si><t>Item</t></si><si><t>Cost</t></si><si><r><t>Travel </t></r><r><t>expenses</t></r></si></sst>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1250.5</v></c><c r="C2" t="inlineStr"><is><t>approved</t></is></c></row>
</sheetData></worksheet>`,
  })
}

export function makePptx() {
  return zip({
    'ppt/slides/slide1.xml': `<p:sld><p:txBody><a:p><a:r><a:t>Roadmap overview</a:t></a:r></a:p></p:txBody></p:sld>`,
    'ppt/slides/slide2.xml': `<p:sld><p:txBody><a:p><a:r><a:t>Launch in </a:t></a:r><a:r><a:t>October</a:t></a:r></a:p></p:txBody></p:sld>`,
    'ppt/slides/_rels/slide2.xml.rels': `<Relationships><Relationship Id="rId2" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
    'ppt/notesSlides/notesSlide1.xml': `<p:notes><a:p><a:r><a:t>Mention the beta testers</a:t></a:r></a:p><a:p><a:r><a:t>2</a:t></a:r></a:p></p:notes>`,
  })
}

export function makeOdt() {
  return zip({
    'content.xml': `<office:document-content><office:body><office:text>
<text:h text:outline-level="1">Meeting minutes</text:h>
<text:p>The committee approved<text:s/>the proposal.</text:p>
</office:text></office:body></office:document-content>`,
  })
}

export function makeEpub() {
  return zip({
    'OEBPS/content.opf': `<package><manifest>
<item id="c2" href="two.xhtml"/><item id="c1" href="one.xhtml"/></manifest>
<spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`,
    'OEBPS/one.xhtml': `<html><body><h1>Chapter One</h1><p>It began at dawn.</p></body></html>`,
    'OEBPS/two.xhtml': `<html><body><h1>Chapter Two</h1><p>It ended at dusk.</p></body></html>`,
  })
}

/** A one-page PDF with the given line of text. */
export function makePdf(text = 'Hello from a PDF fixture') {
  const stream = `BT /F1 18 Tf 72 720 Td (${text.replace(/[()\\]/g, '\\$&')}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = []
  objects.forEach((body, i) => {
    offsets.push(pdf.length)
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}
