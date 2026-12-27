/**
 * 办公文档读写（工作代理专用）。
 *
 * 目标：不新增 npm 依赖的前提下支持
 * - 读：docx / xlsx / pptx / pdf / 文本类（md、txt、csv、json、代码等）
 * - 写：docx / xlsx（用已有 jszip 直接生成 OOXML）与文本类（md、txt、csv、html、json）
 *
 * 可选依赖（mammoth / xlsx / pdfjs-dist）存在时优先使用；缺失时 docx/xlsx/pptx 走
 * 内置的 ZIP+XML 兜底解析，不抛异常，保证 2G 小机器也能跑。
 */

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const OFFICE_READ_MAX_BYTES = 10 * 1024 * 1024
export const OFFICE_READ_MAX_CHARS = 30000
const ZIP_MAGIC = Buffer.from([0x50, 0x4b])

function escapeXml (value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function decodeXml (value) {
  return String(value ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
    .replace(/&amp;/g, '&')
}

function stripXmlTags (xml) {
  return decodeXml(String(xml ?? '').replace(/<[^>]+>/g, ''))
}

function truncateText (text, maxChars = 8000) {
  const limit = Math.min(OFFICE_READ_MAX_CHARS, Math.max(200, Number(maxChars) || 8000))
  const str = String(text ?? '')
  if (str.length <= limit) return { text: str, truncated: false }
  return { text: `${str.slice(0, limit)}\n…[内容超过 ${limit} 字符，已截断；原文 ${str.length} 字符]`, truncated: true }
}

function isZipBuffer (buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf.subarray(0, 2).equals(ZIP_MAGIC)
}

async function loadZip (buf) {
  const mod = await import('jszip')
  const JSZip = mod.default || mod
  return JSZip.loadAsync(buf)
}

async function readDocxFallback (buf) {
  if (!isZipBuffer(buf)) return ''
  const zip = await loadZip(buf)
  const file = zip.file('word/document.xml')
  if (!file) return ''
  const xml = await file.async('string')
  return decodeXml(
    xml
      .replace(/<w:tab\/>/g, '\t')
      .replace(/<w:br\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<[^>]+>/g, '')
  ).replace(/\n{3,}/g, '\n\n').trim()
}

async function readPptxFallback (buf) {
  if (!isZipBuffer(buf)) return ''
  const zip = await loadZip(buf)
  const slides = Object.keys(zip.files)
    .map(name => ({ name, match: /^ppt\/slides\/slide(\d+)\.xml$/.exec(name) }))
    .filter(item => item.match)
    .sort((a, b) => Number(a.match[1]) - Number(b.match[1]))
  const parts = []
  for (const { name, match } of slides.slice(0, 60)) {
    const xml = await zip.file(name).async('string')
    const texts = []
    const re = /<a:t[^>]*>([\s\S]*?)<\/a:t>/g
    let m
    while ((m = re.exec(xml))) texts.push(decodeXml(m[1]))
    if (texts.length) parts.push(`--- 幻灯片 ${match[1]} ---\n${texts.join('\n')}`)
  }
  return parts.join('\n\n')
}

function columnName (index) {
  let n = index + 1
  let name = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    name = String.fromCharCode(65 + rem) + name
    n = Math.floor((n - 1) / 26)
  }
  return name
}

async function readXlsxFallback (buf) {
  if (!isZipBuffer(buf)) return ''
  const zip = await loadZip(buf)
  let shared = []
  const sharedFile = zip.file('xl/sharedStrings.xml')
  if (sharedFile) {
    const xml = await sharedFile.async('string')
    const items = xml.match(/<si>[\s\S]*?<\/si>/g) || []
    shared = items.map(item => decodeXml((item.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || [])
      .map(t => stripXmlTags(t)).join('')))
  }
  const sheets = Object.keys(zip.files)
    .map(name => ({ name, match: /^xl\/worksheets\/sheet(\d+)\.xml$/.exec(name) }))
    .filter(item => item.match)
    .sort((a, b) => Number(a.match[1]) - Number(b.match[1]))
  const out = []
  for (const { name } of sheets.slice(0, 5)) {
    const xml = await zip.file(name).async('string')
    const rows = xml.match(/<row[^>]*>[\s\S]*?<\/row>/g) || []
    const lines = []
    for (const row of rows.slice(0, 500)) {
      const cells = []
      const cellRe = /<c([^>]*)>([\s\S]*?)<\/c>/g
      let m
      while ((m = cellRe.exec(row))) {
        const attrs = m[1]
        const body = m[2]
        const type = /t="([^"]+)"/.exec(attrs)?.[1] || ''
        if (type === 'inlineStr') {
          cells.push(decodeXml((body.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1] || ''))
        } else if (type === 's') {
          const idx = Number(/<v>(\d+)<\/v>/.exec(body)?.[1])
          cells.push(Number.isInteger(idx) ? (shared[idx] ?? '') : '')
        } else if (type === 'b') {
          cells.push(/<v>1<\/v>/.test(body) ? 'TRUE' : 'FALSE')
        } else {
          cells.push(decodeXml(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] || ''))
        }
      }
      if (cells.some(cell => cell !== '')) lines.push(cells.join('\t'))
    }
    if (lines.length) out.push(lines.join('\n'))
  }
  return out.join('\n\n')
}

async function readPdf (buf) {
  let pdfjs
  try {
    pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  } catch {
    try {
      pdfjs = await import('pdfjs-dist')
    } catch {
      throw new Error('未安装可选依赖 pdfjs-dist，无法读取 PDF（可在插件目录执行 pnpm install --include=optional）')
    }
  }
  const lib = pdfjs.default || pdfjs
  const task = lib.getDocument({ data: new Uint8Array(buf), useSystemFonts: true, isEvalSupported: false })
  const doc = await task.promise
  const pages = Math.min(doc.numPages || 0, 60)
  const chunks = []
  for (let i = 1; i <= pages; i++) {
    const page = await doc.getPage(i)
    const content = await page.getTextContent()
    chunks.push((content.items || []).map(item => item.str || '').join(' '))
  }
  try { await doc.destroy() } catch {}
  return chunks.join('\n\n')
}

/**
 * 读取文档并提取纯文本。
 * @param {string} filePath 绝对/相对路径（调用方已按工作目录解析）
 * @param {{ maxChars?: number }} options
 * @returns {Promise<{ok: boolean, path?: string, format?: string, content?: string, truncated?: boolean, error?: string}>}
 */
export async function readDocument (filePath, { maxChars = 8000 } = {}) {
  const target = path.resolve(String(filePath || ''))
  if (!target) return { ok: false, error: '缺少文件路径' }
  let info
  try {
    info = await stat(target)
  } catch (err) {
    return { ok: false, error: `文件不存在或无法访问：${err?.code || err?.message || err}` }
  }
  if (!info.isFile()) return { ok: false, error: '目标不是普通文件' }
  if (info.size > OFFICE_READ_MAX_BYTES) return { ok: false, error: `文件过大（${info.size} 字节，上限 ${OFFICE_READ_MAX_BYTES}）` }
  const ext = path.extname(target).toLowerCase()
  let text
  try {
    if (ext === '.docx') {
      let done = false
      try {
        const mammoth = (await import('mammoth')).default || await import('mammoth')
        const result = await mammoth.extractRawText({ path: target })
        if (typeof result?.value === 'string') { text = result.value; done = true }
      } catch {}
      if (!done) text = await readDocxFallback(await readFile(target))
    } else if (ext === '.xlsx' || ext === '.xlsm') {
      let done = false
      try {
        const XLSX = (await import('xlsx')).default || await import('xlsx')
        const wb = XLSX.readFile(target)
        const parts = wb.SheetNames.slice(0, 5).map(name => {
          const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1 })
          return `--- ${name} ---\n${rows.slice(0, 500).map(row => row.join('\t')).join('\n')}`
        })
        text = parts.join('\n\n')
        done = true
      } catch {}
      if (!done) text = await readXlsxFallback(await readFile(target))
    } else if (ext === '.pptx') {
      text = await readPptxFallback(await readFile(target))
    } else if (ext === '.pdf') {
      text = await readPdf(await readFile(target))
    } else if (['.doc', '.ppt', '.xls', '.epub'].includes(ext)) {
      return { ok: false, error: `暂不支持旧版/该格式：${ext}，请先转换为 docx/xlsx/pptx/pdf` }
    } else {
      const buf = await readFile(target)
      if (buf.includes(0)) return { ok: false, error: '看起来是二进制文件，无法按文本读取' }
      text = buf.toString('utf8')
    }
  } catch (err) {
    return { ok: false, error: `读取失败：${err?.message || err}` }
  }
  const out = truncateText(text, maxChars)
  return { ok: true, path: target, format: ext.replace('.', '') || 'text', content: out.text, truncated: out.truncated }
}

/* ===================== 文档生成 ===================== */

const DOCX_CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`

const DOCX_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`

function docxParagraph (text, { heading = 0, bullet = false } = {}) {
  const content = escapeXml(`${bullet ? '• ' : ''}${text}`)
  if (heading > 0) {
    const size = heading === 1 ? 32 : heading === 2 ? 28 : 24
    return `<w:p><w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr><w:t xml:space="preserve">${content}</w:t></w:r></w:p>`
  }
  return `<w:p><w:r><w:t xml:space="preserve">${content}</w:t></w:r></w:p>`
}

function buildDocxDocumentXml (content) {
  const lines = String(content ?? '').replace(/\r\n/g, '\n').split('\n')
  const paragraphs = lines.slice(0, 4000).map(line => {
    const h3 = /^###\s+(.*)$/.exec(line)
    if (h3) return docxParagraph(h3[1], { heading: 3 })
    const h2 = /^##\s+(.*)$/.exec(line)
    if (h2) return docxParagraph(h2[1], { heading: 2 })
    const h1 = /^#\s+(.*)$/.exec(line)
    if (h1) return docxParagraph(h1[1], { heading: 1 })
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line)
    if (bullet) return docxParagraph(bullet[1], { bullet: true })
    return docxParagraph(line)
  }).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`
}

async function createDocx (content) {
  const JSZip = (await import('jszip')).default || await import('jszip')
  const zip = new JSZip()
  zip.file('[Content_Types].xml', DOCX_CONTENT_TYPES)
  zip.file('_rels/.rels', DOCX_RELS)
  zip.file('word/document.xml', buildDocxDocumentXml(content))
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

const XLSX_CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`

const XLSX_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`

const XLSX_WORKBOOK_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`

function parseDelimited (text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n')
  const delimiter = raw.includes('\t') && !raw.split('\n')[0].includes(',') ? '\t' : ','
  const rows = []
  let row = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quoted) {
      if (ch === '"' && raw[i + 1] === '"') { cell += '"'; i++ } else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"' && cell === '') quoted = true
    else if (ch === delimiter) { row.push(cell); cell = '' }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = '' }
    else cell += ch
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row) }
  return rows
}

function normalizeSheetRows (content) {
  if (Array.isArray(content)) {
    return content.slice(0, 2000).map(row => (Array.isArray(row) ? row : [row]))
  }
  return parseDelimited(content).slice(0, 2000)
}

function buildSheetXml (rows) {
  const rowXml = rows.map((row, r) => {
    const cells = (Array.isArray(row) ? row : [row]).slice(0, 100).map((value, c) => {
      const ref = `${columnName(c)}${r + 1}`
      if (typeof value === 'number' && Number.isFinite(value)) return `<c r="${ref}"><v>${value}</v></c>`
      if (typeof value === 'boolean') return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value ?? '')}</t></is></c>`
    }).join('')
    return `<row r="${r + 1}">${cells}</row>`
  }).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`
}

async function createXlsx (content) {
  const JSZip = (await import('jszip')).default || await import('jszip')
  const zip = new JSZip()
  const rows = normalizeSheetRows(content)
  zip.file('[Content_Types].xml', XLSX_CONTENT_TYPES)
  zip.file('_rels/.rels', XLSX_RELS)
  zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', XLSX_WORKBOOK_RELS)
  zip.file('xl/worksheets/sheet1.xml', buildSheetXml(rows))
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

const TEXT_EXTS = new Set(['.md', '.txt', '.csv', '.tsv', '.html', '.htm', '.json', '.xml', '.yaml', '.yml', '.log', '.js', '.ts', '.py', '.sh', '.sql'])

/**
 * 生成办公文档或文本文件。
 * @param {{ path: string, content: string|Array, format?: string }} input 目标路径 + 内容（docx 为 markdown 风格文本；xlsx 为 CSV/TSV 文本或二维数组）
 * @returns {Promise<{ok: boolean, path?: string, format?: string, bytes?: number, error?: string}>}
 */
export async function createDocument ({ path: filePath, content = '', format } = {}) {
  const target = path.resolve(String(filePath || ''))
  if (!target) return { ok: false, error: '缺少目标路径' }
  const ext = `.${String(format || path.extname(target).replace(/^\./, '') || 'txt').replace(/^\./, '').toLowerCase()}`
  const finalPath = target.toLowerCase().endsWith(ext) ? target : `${target}${ext}`
  try {
    await mkdir(path.dirname(finalPath), { recursive: true })
  } catch (err) {
    return { ok: false, error: `创建目录失败：${err?.message || err}` }
  }
  try {
    if (ext === '.docx') {
      const buf = await createDocx(content)
      await writeFile(finalPath, buf)
      return { ok: true, path: finalPath, format: 'docx', bytes: buf.length }
    }
    if (ext === '.xlsx') {
      const buf = await createXlsx(content)
      await writeFile(finalPath, buf)
      return { ok: true, path: finalPath, format: 'xlsx', bytes: buf.length }
    }
    if (ext === '.pptx') {
      return { ok: false, error: '当前环境未启用 pptx 生成（可先用 docx/xlsx 或 shell 脚本生成）' }
    }
    if (ext === '.pdf') {
      return { ok: false, error: '当前环境未启用 pdf 生成（可先用 docx/xlsx/html 或 shell 脚本生成）' }
    }
    if (!TEXT_EXTS.has(ext)) {
      return { ok: false, error: `不支持的文档格式：${ext}` }
    }
    const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2)
    await writeFile(finalPath, text, 'utf8')
    return { ok: true, path: finalPath, format: ext.slice(1), bytes: Buffer.byteLength(text, 'utf8') }
  } catch (err) {
    return { ok: false, error: `写入失败：${err?.message || err}` }
  }
}
