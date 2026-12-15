// Application configuration: env vars, constants, and limits.

export const PORT = Number(process.env.PORT) || 3022;

export const ALLOWED = ['pdf', 'png', 'jpg', 'jpeg', 'txt', 'docx', 'html', 'xlsx', 'xls', 'csv'];

export const SCHEMA_ALLOWED = ['pdf', 'docx', 'png', 'jpg', 'jpeg', 'xlsx', 'xls', 'csv'];

export const MAX_SCHEMA_FILES = 10;

export const MAX_BODY_SIZE = 50 * 1024 * 1024; // 50MB limit
