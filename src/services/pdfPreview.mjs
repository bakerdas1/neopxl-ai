import { convert } from 'libreoffice-convert';
import { promisify } from 'util';
import { readFile, writeFile } from 'fs/promises';
import { dirname, basename, extname, join } from 'path';

const convertAsync = promisify(convert);

// Stored file types with no native browser preview that LibreOffice can turn
// into a PDF (used by the viewer's &format=pdf).
export const PDF_PREVIEW_EXT = new Set(['xlsx', 'xls', 'docx', 'csv']);

// Uploaded non-PDF types converted to PDF before parsing so the same local
// parser (OCRia / Docling / PyMuPDF) handles every file, not only PDFs.
export const CONVERT_TO_PDF_EXT = new Set(['xlsx', 'xls', 'docx', 'csv', 'html', 'txt']);

const cache = new Map();
const MAX_CACHE = 24;

export async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** Convert an office file buffer to PDF, cached per job file. */
export async function fileToPreviewPdf(cacheKey, buffer) {
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  const pdf = await convertAsync(buffer, '.pdf', undefined);
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(cacheKey, pdf);
  return pdf;
}

/**
 * Convert a local office/text file to PDF next to the source file and return
 * the converted path. The file keeps the job's temp dir so it is cleaned up
 * with the rest of the job's temp files.
 */
export async function convertFileToPdfPath(filePath) {
  const ext = extname(filePath);
  const input = await readFile(filePath);
  const pdf = await convertAsync(input, '.pdf', undefined);
  const outPath = join(dirname(filePath), basename(filePath, ext) + '.converted.pdf');
  await writeFile(outPath, pdf);
  return outPath;
}
