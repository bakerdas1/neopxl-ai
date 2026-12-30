import { convert } from 'libreoffice-convert';
import { promisify } from 'util';

const convertAsync = promisify(convert);

// Stored file types with no native browser preview that LibreOffice can turn
// into a PDF (same conversion the extraction pipeline runs for these files).
export const PDF_PREVIEW_EXT = new Set(['xlsx', 'xls', 'docx', 'csv']);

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
