// The console side: embeds the shim, binds each port to the revision, answers from an in-memory manifest; --web runs web's port server.
const enc = (s) => new TextEncoder().encode(s)

function wav(seconds) {
  const rate = 8000
  const n = rate * seconds
  const buf = new ArrayBuffer(44 + n * 2)
  const v = new DataView(buf)
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)))
  str(0, 'RIFF')
  v.setUint32(4, 36 + n * 2, true)
  str(8, 'WAVE')
  str(12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, rate, true)
  v.setUint32(28, rate * 2, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  str(36, 'data')
  v.setUint32(40, n * 2, true)
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.sin(i / 10) * 8000, true)
  return new Uint8Array(buf)
}

// A small PDF with one line of Helvetica per page; the font is not embedded, so the viewer must fetch its standard fonts.
function pdf(texts) {
  const body = ['<< /Type /Catalog /Pages 2 0 R >>', null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  const kids = []
  for (const text of texts) {
    const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`
    body.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
    body.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${body.length} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`
    )
    kids.push(`${body.length} 0 R`)
  }
  body[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`
  let out = '%PDF-1.4\n'
  const offsets = []
  body.forEach((object, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${object}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${body.length + 1}\n0000000000 65535 f \n`
  out += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  out += `trailer\n<< /Size ${body.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return enc(out)
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (bytes) => {
  let c = 0xffffffff
  for (const b of bytes) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

// A ZIP of stored entries; one given as { deflated, size } is written as deflate, with the size it claims.
function zip(entries) {
  const parts = []
  const directory = []
  let offset = 0
  for (const [name, content] of Object.entries(entries)) {
    const packed = content.deflated ? content : null
    const data = packed ? packed.deflated : typeof content === 'string' ? enc(content) : content
    const head = (signature, extra) => {
      const v = new DataView(new ArrayBuffer(extra))
      v.setUint32(0, signature, true)
      return v
    }
    const fields = (v, at) => {
      v.setUint16(at, 20, true)
      v.setUint16(at + 4, packed ? 8 : 0, true)
      v.setUint32(at + 10, packed ? 0 : crc32(data), true)
      v.setUint32(at + 14, data.length, true)
      v.setUint32(at + 18, packed ? packed.size : data.length, true)
      v.setUint16(at + 22, enc(name).length, true)
    }
    const local = head(0x04034b50, 30)
    fields(local, 4)
    const central = head(0x02014b50, 46)
    central.setUint16(4, 20, true)
    fields(central, 6)
    central.setUint32(42, offset, true)
    parts.push(new Uint8Array(local.buffer), enc(name), data)
    directory.push(new Uint8Array(central.buffer), enc(name))
    offset += 30 + enc(name).length + data.length
  }
  const size = directory.reduce((sum, part) => sum + part.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, directory.length / 2, true)
  end.setUint16(10, directory.length / 2, true)
  end.setUint32(12, size, true)
  end.setUint32(16, offset, true)
  return concat([...parts, ...directory, new Uint8Array(end.buffer)])
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const text = (value) => `<w:p><w:r><w:t>${value}</w:t></w:r></w:p>`

// A Word document of `body` paragraphs on Letter pages, with the relationships its body names.
function docx(body, rels = '', extra = {}) {
  return zip({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/><Default Extension="html" ContentType="text/html"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
    'word/document.xml':
      `<?xml version="1.0" encoding="UTF-8"?><w:document ${W} ${R}><w:body>${body}` +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>',
    ...extra
  })
}

// Everything a document could use to run a script, load from elsewhere or send the reader away.
function hostileDocx(evil) {
  const picture =
    '<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="952500" cy="952500"/>' +
    '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
    '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="rId5" r:link="rId5"/></pic:blipFill>' +
    '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/></a:xfrm></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
  const body =
    text('Hostile docx') +
    '<w:p><w:hyperlink r:id="rId2"><w:r><w:t>script link</w:t></w:r></w:hyperlink></w:p>' +
    '<w:p><w:hyperlink r:id="rId3"><w:r><w:t>web link</w:t></w:r></w:hyperlink></w:p>' +
    '<w:altChunk r:id="rId4"/>' +
    picture +
    text('&lt;img src=x onerror="window.__docxRan=2"&gt;') +
    `<w:p><w:r><w:pict><v:rect xmlns:v="urn:schemas-microsoft-com:vml" style="width:10pt;height:10pt;background-image:url(${evil}/vml.png)"/></w:pict></w:r></w:p>`
  const rels =
    `<Relationship Id="rId2" Type="${REL}/hyperlink" Target="javascript:window.__docxRan=1" TargetMode="External"/>` +
    `<Relationship Id="rId3" Type="${REL}/hyperlink" Target="${evil}/escaped" TargetMode="External"/>` +
    `<Relationship Id="rId4" Type="${REL}/aFChunk" Target="chunk.html"/>` +
    `<Relationship Id="rId5" Type="${REL}/image" Target="${evil}/pixel.png" TargetMode="External"/>`
  return docx(body, rels, {
    'word/chunk.html': `<script>parent.__docxRan = 3</script><img src="${evil}/chunk.png">`
  })
}

const DML = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
const PML = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'

// A text box of one run on a slide; `run` and `name` go in as given, so a hostile deck can put markup in either.
const textBox = (id, y, value, { name = `Text ${id}`, run = '' } = {}) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
  `<p:spPr><a:xfrm><a:off x="914400" y="${y}"/><a:ext cx="7315200" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
  `<p:txBody><a:bodyPr/><a:p><a:r><a:rPr lang="en-US" sz="2400">${run}</a:rPr><a:t>${value}</a:t></a:r></a:p></p:txBody></p:sp>`

// A 16:9 deck with one slide for each entry of `slides`, a slide being the shapes of its tree.
function pptx(slides, extra = {}) {
  const parts = {
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>',
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
    'ppt/presentation.xml': `<?xml version="1.0" encoding="UTF-8"?><p:presentation ${DML} ${PML} ${R}><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`
  }
  slides.forEach((shapes, index) => {
    parts[`ppt/slides/slide${index + 1}.xml`] =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${DML} ${PML} ${R}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
      `${shapes}</p:spTree></p:cSld></p:sld>`
  })
  return zip({ ...parts, ...extra })
}

// A deck whose text, shape name, font, link and picture each try to run a script or reach another host.
function hostilePptx(evil) {
  const markup = '&lt;img src=x onerror="window.__pptxRan=1"&gt;&lt;script&gt;window.__pptxRan=2&lt;/script&gt;'
  const breakout = `&quot;&gt;&lt;img src=${evil}/name.png onerror=window.__pptxRan=3&gt;`
  const font = `<a:latin typeface="x&quot; onmouseover=&quot;window.__pptxRan=4&quot; style=&quot;background:url(${evil}/font.png)"/>`
  const link = '<a:hlinkClick r:id="rId2"/>'
  const picture =
    '<p:pic><p:nvPicPr><p:cNvPr id="9" name="Picture"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId3" r:link="rId3"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
    '<p:spPr><a:xfrm><a:off x="914400" y="4572000"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'
  const shapes =
    textBox(2, 457200, 'Hostile deck') +
    textBox(3, 1371600, markup) +
    textBox(4, 2286000, 'named shape', { name: breakout }) +
    textBox(5, 3200400, 'styled run', { run: font + link }) +
    picture
  return pptx([shapes], {
    'ppt/slides/_rels/slide1.xml.rels':
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      `<Relationship Id="rId2" Type="${REL}/hyperlink" Target="javascript:window.__pptxRan=5" TargetMode="External"/>` +
      `<Relationship Id="rId3" Type="${REL}/image" Target="${evil}/pixel.png" TargetMode="External"/></Relationships>`
  })
}

const SML = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
const cellRef = (row, col) => `${String.fromCharCode(65 + col)}${row + 1}`
// One row of a sheet: a number stays a number, anything else is an inline string, written as given.
const sheetRow = (row, values) =>
  `<row r="${row + 1}">${values
    .map((value, col) =>
      typeof value === 'number'
        ? `<c r="${cellRef(row, col)}"><v>${value}</v></c>`
        : `<c r="${cellRef(row, col)}" t="inlineStr"><is><t>${value}</t></is></c>`
    )
    .join('')}</row>`

// A workbook of `sheets`, each a name with the XML of its sheet part.
function xlsx(sheets, extra = {}) {
  const names = Object.keys(sheets)
  const parts = {
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      names
        .map(
          (_, index) =>
            `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
        )
        .join('') +
      '</Types>',
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?><workbook ${SML} ${R}><sheets>${names
      .map((name, index) => `<sheet name="${name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
      .join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names
      .map(
        (_, index) =>
          `<Relationship Id="rId${index + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`
      )
      .join('')}</Relationships>`
  }
  names.forEach((name, index) => {
    parts[`xl/worksheets/sheet${index + 1}.xml`] = sheets[name]
  })
  return zip({ ...parts, ...extra })
}

const sheetXml = (rows, { dimension = '', after = '' } = {}) =>
  `<?xml version="1.0" encoding="UTF-8"?><worksheet ${SML} ${R}>${dimension}<sheetData>${rows.join('')}</sheetData>${after}</worksheet>`

// A summary sheet with a merged title, and a sheet longer than the viewer shows.
const reportXlsx = () =>
  xlsx({
    Summary: sheetXml(
      [sheetRow(0, ['Table check']), sheetRow(1, ['Segment', 'Revenue']), sheetRow(2, ['Enterprise', 4200])],
      {
        after: '<mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells>'
      }
    ),
    Big: sheetXml(
      Array.from({ length: 6000 }, (_, row) => sheetRow(row, [row + 1, `row ${row + 1}`])),
      {
        dimension: '<dimension ref="A1:B6000"/>'
      }
    )
  })

const MARKUP = '&lt;img src=x onerror="window.__sheetRan=1"&gt;&lt;script&gt;window.__sheetRan=2&lt;/script&gt;'

// Markup in cells and in a sheet's name, a link that would run a script, and a range that claims every cell there is.
const hostileXlsx = (evil) =>
  xlsx(
    {
      '&lt;b onclick=&quot;window.__sheetRan=3&quot;&gt;tab&lt;/b&gt;': sheetXml(
        [sheetRow(0, ['Hostile sheet', MARKUP]), sheetRow(1, [`=HYPERLINK(&quot;${evil}/formula&quot;)`, 7])],
        {
          dimension: '<dimension ref="A1:XFD1048576"/>',
          after: '<hyperlinks><hyperlink ref="A1" r:id="rId1"/></hyperlinks>'
        }
      ),
      Second: sheetXml([sheetRow(0, ['second'])])
    },
    {
      'xl/worksheets/_rels/sheet1.xml.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/hyperlink" Target="javascript:window.__sheetRan=4" TargetMode="External"/></Relationships>`
    }
  )

const hostileCsv = (evil) =>
  [
    'name,value',
    `"=HYPERLINK(""${evil}/csv"",""click"")",=1+1`,
    '@SUM(1+1),+cmd|calc',
    '"<img src=x onerror=""window.__sheetRan=5"">",<script>window.__sheetRan=6</script>'
  ].join('\n')

// The same container with its directory changed to call the first entry stored, where its local header says deflate.
function mismatched(container) {
  const out = container.slice()
  const view = new DataView(out.buffer)
  let end = out.length - 22
  while (view.getUint32(end, true) !== 0x06054b50) end -= 1
  view.setUint16(view.getUint32(end + 16, true) + 10, 0, true)
  return out
}

// `real` with `hidden` put in front of it and, as its archive comment, an end record that names the hidden directory:
// a parser that looks for the end record from the last byte back reads the hidden container, which the guard never measured.
function withHiddenDirectory(real, hidden) {
  const endOf = (bytes) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let end = bytes.length - 22
    while (view.getUint32(end, true) !== 0x06054b50) end -= 1
    return end
  }
  const shift = hidden.length
  const out = new Uint8Array(shift + real.length + 20)
  out.set(hidden, 0)
  out.set(real, shift)
  const view = new DataView(out.buffer)
  const end = shift + endOf(real)
  const directory = view.getUint32(end + 16, true) + shift
  view.setUint32(end + 16, directory, true)
  for (let at = directory; at < end;) {
    view.setUint32(at + 42, view.getUint32(at + 42, true) + shift, true)
    at += 46 + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
  }
  view.setUint16(end + 20, 20, true)
  out.set(hidden.subarray(endOf(hidden), endOf(hidden) + 20), end + 22)
  return out
}

const page = (title, body) => enc(`<!doctype html><meta charset="utf-8"><title>${title}</title><body>${body}</body>`)

const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const PPTX_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

const MAIN = {
  entry: '/index.html',
  files: {
    '/index.html': {
      type: 'text/html',
      body: page(
        'index',
        `
      <h1 id="h">index</h1>
      <a id="about" href="about.html">about</a>
      <a id="route" href="/app/settings">route</a>
      <a id="frames" href="frame-console.html">frames</a>
      <audio id="media" src="/media/tone.wav" preload="metadata"></audio>
      <script src="/assets/app.js"></script>
      <script type="module" src="./mod/main.js"></script>`
      )
    },
    '/about.html': {
      type: 'text/html',
      body: page('about', `<h1 id="h">about</h1><a id="home" href="/index.html">home</a>`)
    },
    '/frame-console.html': {
      type: 'text/html',
      body: page(
        'frames',
        `
      <iframe id="console" src="${location.origin}/"></iframe>
      <iframe id="control" src="${location.origin}/frameable"></iframe>`
      )
    },
    '/assets/app.js': {
      type: 'text/javascript',
      body: enc(`window.__classic = 'ok';
      fetch('./data.json').then(r => r.json()).then(d => { window.__data = d.value; });
      fetch('/missing.json').then(r => { window.__missing = r.status; });`)
    },
    '/mod/main.js': { type: 'text/javascript', body: enc(`import { v } from './util.js'; window.__module = v;`) },
    '/mod/util.js': { type: 'text/javascript', body: enc(`export const v = 'ok';`) },
    '/data.json': { type: 'application/json', body: enc(JSON.stringify({ value: 'ok' })) },
    '/media/tone.wav': { type: 'audio/wav', body: wav(90) },
    '/report.pdf': { type: 'application/pdf', body: pdf(['Page one', 'Page two', 'Page three']) },
    '/broken.pdf': { type: 'application/pdf', body: enc('not a pdf') },
    '/report.docx': {
      type: DOCX_TYPE,
      body: docx(text('Docx page one') + '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' + text('Docx page two'))
    },
    '/hostile.docx': { type: DOCX_TYPE, body: hostileDocx(`http://evil.localhost:${location.port}`) },
    '/deck.pptx': {
      type: PPTX_TYPE,
      body: pptx(Array.from({ length: 12 }, (_, index) => textBox(2, 914400, `Deck slide ${index + 1}`)))
    },
    '/hostile.pptx': { type: PPTX_TYPE, body: hostilePptx(`http://evil.localhost:${location.port}`) },
    '/empty.pptx': { type: PPTX_TYPE, body: pptx([]) },
    '/book.xlsx': { type: XLSX_TYPE, body: reportXlsx() },
    '/hostile.xlsx': { type: XLSX_TYPE, body: hostileXlsx(`http://evil.localhost:${location.port}`) },
    '/hostile.csv': { type: 'text/csv', body: enc(hostileCsv(`http://evil.localhost:${location.port}`)) },
    '/data.tsv': { type: 'text/tab-separated-values', body: enc('name\tnote\nalpha\tone, two\n') },
    // A CSV whose first field would make a format-guessing parser read it as an HTML table, and its second row as SYLK.
    '/sniff.csv': { type: 'text/csv', body: enc('<table><tr><td>hello</td></tr></table>,literal\nID,second\n') },
    // A manifest path the Control Plane would refuse: it must not stand in for a viewer file.
    '/__ac/viewer/shadow.html': { type: 'text/html', body: page('shadow', '<h1 id="h">shadow</h1>') }
  }
}

// Revision 2: what the hostile site in revision 1 tries to reach, by origin and over its own port.
const OTHER = {
  entry: '/index.html',
  files: {
    '/index.html': {
      type: 'text/html',
      body: page('b', `<h1 id="h">b-secret</h1><script>localStorage.setItem('b-secret', 'b-secret-value')</script>`)
    },
    '/b-secret.html': { type: 'text/html', body: page('b-secret', '<h1 id="h">b-secret</h1>') }
  }
}

// Web's port-server.ts and viewer-path.ts, bundled by server.mjs in --web mode; absent in prototype mode.
const product = window.AcProduct
const params = new URLSearchParams(location.search)
const P = product ? product.VIEWER_PATH_PARAM : 'p'
const label = params.get('a') || 'a0123456789abcdef0123456789abcdefr1'
const contentOrigin = `http://${label}.localhost:${location.port}`
const MANIFEST = label.endsWith('r2') ? OTHER : MAIN
// `?view=<file>` opens that manifest file in the console's viewer for its type instead of the site.
const VIEW = params.get('view')
const VIEW_KINDS = {
  docx: 'docx',
  pptx: 'pptx',
  xlsx: 'workbook',
  xls: 'workbook',
  ods: 'workbook',
  csv: 'csv',
  tsv: 'tsv'
}
const VIEW_KIND = VIEW_KINDS[VIEW?.split('.').pop()] ?? 'pdf'
let viewerEntry = null
// Every console tab answers viewer files, since the worker asks whichever tab's port it holds.
let viewerFiles = null
const viewerTable = () =>
  (viewerFiles ??= fetch('/artifact-viewer/manifest.json')
    .then((r) => r.json())
    .then((m) => ({
      build: m.build,
      files: new Map(Object.entries(m.files).map(([path, type]) => [`${m.build}/${path}`, type]))
    })))
const log = (window.__acLog = [])
window.__acPorts = 0
window.__acOpenPorts = 0
window.__acPathMsgs = 0
window.__acPathWrites = 0
// The signed-in console's bearer token, which no artifact may read.
localStorage.setItem('ac-token', '__TOKEN__')

const frame = document.createElement('iframe')
frame.setAttribute('sandbox', 'allow-scripts allow-same-origin')

// The hostile site joins revision 1 before the frame loads; its config names the origins it attacks.
async function start() {
  if (MANIFEST === MAIN) {
    for (const name of ['index.html', 'hostile.js', 'evil-sw.js']) {
      const type = name.endsWith('.html') ? 'text/html' : 'text/javascript'
      MAIN.files[`/hostile/${name}`] = { type, body: enc(await (await fetch(`/hostile/${name}`)).text()) }
    }
    const config = {
      console: location.origin,
      cp: '__CP_ORIGIN__',
      web: '__WEB_ORIGIN__' || null,
      evil: `http://evil.localhost:${location.port}`,
      other: contentOrigin.replace(/r1\./, 'r2.')
    }
    MAIN.files['/hostile/config.json'] = { type: 'application/json', body: enc(JSON.stringify(config)) }
  }
  // The size bomb joins every tab's manifest, since the worker asks whichever tab's port it holds: a few hundred kilobytes that inflate to 256 MB.
  if (MANIFEST === MAIN) {
    const deflated = new Uint8Array(await (await fetch('/fixtures/zeros.deflate')).arrayBuffer())
    MAIN.files['/bomb.docx'] = { type: DOCX_TYPE, body: zip({ 'word/document.xml': { deflated, size: 1024 } }) }
    const bomb = xlsx({ Sheet1: { deflated, size: 1024 } })
    MAIN.files['/bomb.xlsx'] = { type: XLSX_TYPE, body: bomb }
    // The bomb again, with the entry order turned so the sheet comes first and the directory calls it stored.
    MAIN.files['/mismatch.xlsx'] = {
      type: XLSX_TYPE,
      body: mismatched(zip({ 'xl/worksheets/sheet1.xml': { deflated, size: 1024 }, 'xl/workbook.xml': 'x' }))
    }
    // A small workbook the guard measures, with the bomb as a second container only a looser parser would find.
    MAIN.files['/hidden.xlsx'] = {
      type: XLSX_TYPE,
      body: withHiddenDirectory(xlsx({ Measured: sheetXml([sheetRow(0, ['Measured sheet'])]) }), bomb)
    }
  }
  if (VIEW) {
    const build = product ? await product.loadViewerBuild() : (await viewerTable()).build
    viewerEntry = product
      ? product.viewerEntryPath(build, VIEW_KIND, VIEW)
      : `/__ac/viewer/${build}/index.html?kind=${VIEW_KIND}&file=${encodeURIComponent('/' + VIEW)}`
    window.__acViewerBuild = build
  }
  if (product) productConsole()
  frame.src = `${contentOrigin}/__ac/shim`
  document.body.append(frame)
}
void start()

function writePath(path) {
  window.__acPathWrites++
  if (path === null) params.delete(P)
  else params.set(P, path)
  history.replaceState(null, '', `?${params}`)
}

const live = []
// Simulates a console that lost its ports without the shim noticing: the worker must time out and ask again.
if (!product) window.__acDropPorts = () => live.splice(0).forEach((p) => p.close())

function newPort() {
  const ch = new MessageChannel()
  live.push(ch.port1)
  window.__acPorts++
  // Bound to this revision: only its manifest is answered, whatever arrives.
  ch.port1.onmessage = async (e) => {
    const { id, path, navigate, range } = e.data || {}
    log.push({ path, navigate, range })
    // A viewer path is answered from the viewer build alone, never from the manifest or the entry.
    if (typeof path === 'string' && path.startsWith('/__ac/viewer/')) {
      const rel = path.slice('/__ac/viewer/'.length)
      const type = (await viewerTable()).files.get(rel)
      if (type === undefined) return ch.port1.postMessage({ id, status: 404, type: 'text/plain', body: null })
      const body = await (await fetch(`/artifact-viewer/${rel}`)).arrayBuffer()
      return ch.port1.postMessage({ id, status: 200, type, body }, [body])
    }
    let f = MANIFEST.files[path]
    if (!f && navigate) f = MANIFEST.files[MANIFEST.entry]
    if (!f) return ch.port1.postMessage({ id, status: 404, type: 'text/plain', body: null })
    const m = range && /^bytes=(\d*)-(\d*)$/.exec(range)
    if (m) {
      const size = f.body.length
      const start = m[1] ? Number(m[1]) : size - Number(m[2])
      // Open-ended ranges get at most 256 KiB, so large media streams in pieces.
      const last = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
      const end = Math.min(last, start + 256 * 1024 - 1)
      const body = f.body.slice(start, end + 1).buffer
      return ch.port1.postMessage({ id, status: 206, type: f.type, body, start, end, size }, [body])
    }
    const body = f.body.slice().buffer
    ch.port1.postMessage({ id, status: 200, type: f.type, body }, [body])
  }
  return ch.port2
}

// The prototype console's own message handling; --web uses productConsole's.
window.addEventListener('message', (e) => {
  if (product || e.source !== frame.contentWindow || e.origin !== contentOrigin) return
  const d = e.data || {}
  if (d.t === 'ready')
    frame.contentWindow.postMessage(
      { t: 'port', entry: viewerEntry || params.get(P) || MANIFEST.entry },
      contentOrigin,
      [newPort()]
    )
  if (d.t === 'viewer' && (d.state === 'ready' || d.state === 'failed')) window.__acViewer = d.state
  if (d.t === 'need-port') frame.contentWindow.postMessage({ t: 'port' }, contentOrigin, [newPort()])
  if (d.t === 'path' && typeof d.path === 'string' && d.path.startsWith('/') && !d.path.startsWith('/__ac/')) {
    window.__acPathMsgs++
    writePath(d.path)
  }
  if (d.t === 'error') log.push({ error: d.message })
  if (d.t === 'unsupported') log.push({ unsupported: d.reason })
})

// --web: web's port server and path logic, wired as ArtifactSite.tsx wires them; channels are counted and logged, not changed.
function productConsole() {
  const { createPortServer, servedPath, readShimMessage, readViewerPath, createPathSync, MAX_OPEN_PORTS } = product
  window.__acMaxPorts = MAX_OPEN_PORTS
  const Native = window.MessageChannel
  window.MessageChannel = class extends Native {
    constructor() {
      super()
      window.__acPorts++
      window.__acOpenPorts++
      const own = this.port1
      const close = own.close.bind(own)
      let open = true
      own.close = () => {
        if (open) window.__acOpenPorts--
        open = false
        close()
      }
      own.addEventListener('message', (e) => {
        const { path, navigate, range } = e.data || {}
        log.push({ path, navigate, range })
      })
    }
  }
  const files = Object.entries(MANIFEST.files).map(([path, f]) => ({
    path: path.slice(1),
    mediaType: f.type,
    bytes: f.body.length
  }))
  const entry = MANIFEST.entry.slice(1)
  const server = createPortServer({
    files,
    entry,
    viewer: product.consoleViewer(),
    load: async (f) => MANIFEST.files[`/${f.path}`].body.slice().buffer
  })
  // Simulates a console that lost its ports without the shim noticing: the worker must time out and ask again.
  window.__acDropPorts = () => server.close()

  const entryPath = servedPath(entry)
  const opened = readViewerPath(params.get(P)) ?? entryPath
  let current = viewerEntry ?? opened
  const sync = createPathSync(writePath, opened === entryPath ? null : opened)
  const send = (message) => frame.contentWindow?.postMessage(message, contentOrigin, [server.port()])
  window.addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow || event.origin !== contentOrigin) return
    const message = readShimMessage(event.data)
    if (!message) return
    if (message.t === 'ready') send({ t: 'port', entry: current })
    else if (message.t === 'need-port') send({ t: 'port' })
    else if (message.t === 'unsupported') log.push({ unsupported: message.reason })
    else if (message.t === 'viewer') window.__acViewer = message.state
    else {
      window.__acPathMsgs++
      const next = readViewerPath(message.path)
      if (next === null) return
      current = next
      sync.push(next === entryPath ? null : next)
    }
  })
}
