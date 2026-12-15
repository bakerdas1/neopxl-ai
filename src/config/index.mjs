// Application configuration: env vars, constants, and limits.

export const PORT = Number(process.env.PORT) || 3022;

// Python interpreter for the PDF-to-markdown helpers. Prod uses python3.11
// (pymupdf/pymupdf4llm are installed there); override via the PYTHON env var.
export const PYTHON = process.env.PYTHON || 'python3';

export const ALLOWED = ['pdf', 'png', 'jpg', 'jpeg', 'txt', 'docx', 'html', 'xlsx', 'xls', 'csv'];

export const SCHEMA_ALLOWED = ['pdf', 'docx', 'png', 'jpg', 'jpeg', 'xlsx', 'xls', 'csv'];

export const MAX_SCHEMA_FILES = 10;

export const MAX_BODY_SIZE = 50 * 1024 * 1024; // 50MB limit
