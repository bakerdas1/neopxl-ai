"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod;
    var result = {};
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k);
    __setModuleDefault(result, mod);
    return result;
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.convertKeysToSnakeCase = exports.convertFileToPdf = exports.convertPdfToImages = exports.getTextFromImage = exports.downloadFile = exports.isValidUrl = exports.isString = exports.isPrivateOrReservedHost = exports.formatMarkdown = exports.encodeImageToBase64 = exports.validateLLMParams = void 0;
const libreoffice_convert_1 = require("libreoffice-convert");
const child_process_1 = require("child_process");
const promises_1 = require("stream/promises");
const util_1 = require("util");
const Tesseract = __importStar(require("tesseract.js"));
const axios_1 = __importDefault(require("axios"));
const fs_extra_1 = __importDefault(require("fs-extra"));
const mime_types_1 = __importDefault(require("mime-types"));
const path_1 = __importDefault(require("path"));
const sharp_1 = __importDefault(require("sharp"));
const execAsync = (0, util_1.promisify)(child_process_1.exec);
const execFileAsync = (0, util_1.promisify)(child_process_1.execFile);
const convertAsync = (0, util_1.promisify)(libreoffice_convert_1.convert);
const defaultLLMParams = {
    frequencyPenalty: 0, // OpenAI defaults to 0
    maxTokens: 16384,
    presencePenalty: 0, // OpenAI defaults to 0
    temperature: 0,
    topP: 1, // OpenAI defaults to 1
};
const validateLLMParams = (params) => {
    const validKeys = Object.keys(defaultLLMParams);
    for (const [key, value] of Object.entries(params)) {
        if (!validKeys.includes(key)) {
            throw new Error(`Invalid LLM parameter: ${key}`);
        }
        if (typeof value !== "number") {
            throw new Error(`Value for '${key}' must be a number`);
        }
    }
    return { ...defaultLLMParams, ...params };
};
exports.validateLLMParams = validateLLMParams;
const encodeImageToBase64 = async (imagePath) => {
    const imageBuffer = await fs_extra_1.default.readFile(imagePath);
    return imageBuffer.toString("base64");
};
exports.encodeImageToBase64 = encodeImageToBase64;
// Strip out the ```markdown wrapper
const formatMarkdown = (text) => {
    if (!text)
        return '';
    let formattedMarkdown = text?.trim();
    let loopCount = 0;
    const maxLoops = 3;
    const startsWithMarkdown = formattedMarkdown.startsWith("```markdown");
    while (startsWithMarkdown && loopCount < maxLoops) {
        const endsWithClosing = formattedMarkdown.endsWith("```");
        if (startsWithMarkdown && endsWithClosing) {
            const outermostBlockRegex = /^```markdown\n([\s\S]*?)\n```$/;
            const match = outermostBlockRegex.exec(formattedMarkdown);
            if (match) {
                formattedMarkdown = match[1].trim();
                loopCount++;
            }
            else {
                break;
            }
        }
        else {
            break;
        }
    }
    // Strip hallucinated markdown image links (the vision model sometimes invents
    // external image URLs, e.g. a fake GitHub URL for a logo). Image references
    // are not needed for text extraction and only add noise.
    formattedMarkdown = formattedMarkdown.replace(/!\[[^\]]*\]\([^)]*\)\s*/g, "");
    // Collapse pathological runs of horizontal-rule / separator characters.
    // The vision model occasionally emits tens of thousands of underscores (or
    // hyphens/equals) for a signature or border line, which bloats the markdown
    // by tens of thousands of tokens and derails extraction of the content that
    // follows. Underscores are never table separators, so collapse them
    // aggressively; other separator chars are only collapsed well beyond any
    // legitimate markdown table separator width.
    formattedMarkdown = formattedMarkdown.replace(/_{10,}/g, "---");
    formattedMarkdown = formattedMarkdown.replace(/[-=~*.]{200,}/g, "---");
    return formattedMarkdown;
};
exports.formatMarkdown = formatMarkdown;
const isPrivateOrReservedHost = (hostname) => {
    const h = hostname.toLowerCase().trim();
    if (h === "localhost" ||
        h === "127.0.0.1" ||
        h === "::1" ||
        h === "0.0.0.0" ||
        h === "169.254.169.254" ||
        h.endsWith(".localhost") ||
        h.endsWith(".local") ||
        h.endsWith(".internal")) {
        return true;
    }
    const ipv4Match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4Match) {
        const a = Number(ipv4Match[1]);
        const b = Number(ipv4Match[2]);
        if (a === 10)
            return true;
        if (a === 127)
            return true;
        if (a === 0)
            return true;
        if (a === 169 && b === 254)
            return true;
        if (a === 172 && b >= 16 && b <= 31)
            return true;
        if (a === 192 && b === 168)
            return true;
    }
    return false;
};
exports.isPrivateOrReservedHost = isPrivateOrReservedHost;
const isString = (value) => {
    return value !== null;
};
exports.isString = isString;
const isValidUrl = (string) => {
    let url;
    try {
        url = new URL(string);
    }
    catch (_) {
        return false;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        return false;
    }
    if ((0, exports.isPrivateOrReservedHost)(url.hostname)) {
        return false;
    }
    return true;
};
exports.isValidUrl = isValidUrl;
// Save file to local tmp directory
const downloadFile = async ({ filePath, tempDir, }) => {
    const isUrl = (0, exports.isValidUrl)(filePath);
    let baseFileName = "";
    if (isUrl) {
        baseFileName = path_1.default.basename(filePath.split("?")[0]) || "downloaded_file";
    }
    else {
        baseFileName = path_1.default.basename(filePath) || "local_file";
    }
    baseFileName = baseFileName.replace(/[^\w.\- ]+/g, "_");
    const localPath = path_1.default.join(tempDir, baseFileName);
    let mimetype;
    // Check if filePath is a URL
    if (isUrl) {
        const writer = fs_extra_1.default.createWriteStream(localPath);
        const response = await (0, axios_1.default)({
            url: filePath,
            method: "GET",
            responseType: "stream",
            timeout: 30000,
            maxContentLength: 100 * 1024 * 1024,
        });
        if (response.status !== 200) {
            throw new Error(`HTTP error! Status: ${response.status}`);
        }
        mimetype = response.headers?.["content-type"];
        await (0, promises_1.pipeline)(response.data, writer);
    }
    else {
        const resolvedSource = path_1.default.resolve(filePath);
        const stat = await fs_extra_1.default.stat(resolvedSource);
        if (!stat.isFile()) {
            throw new Error("Invalid local file path: must be an existing file");
        }
        await fs_extra_1.default.copyFile(resolvedSource, localPath);
    }
    if (!mimetype) {
        mimetype = mime_types_1.default.lookup(localPath);
    }
    let extension = mime_types_1.default.extension(mimetype) || "";
    if (!extension) {
        if (mimetype === "binary/octet-stream") {
            extension = ".bin";
        }
        else {
            throw new Error("File extension missing");
        }
    }
    if (!extension.startsWith(".")) {
        extension = `.${extension}`;
    }
    return { extension, localPath };
};
exports.downloadFile = downloadFile;
// Extract text confidence from image buffer using Tesseract
const getTextFromImage = async (buffer) => {
    try {
        // Get image and metadata
        const image = (0, sharp_1.default)(buffer);
        const metadata = await image.metadata();
        // Crop to a 100px wide column in the center of the document for faster OCR.
        const cropWidth = 100;
        const cropHeight = metadata.height || 0;
        const left = Math.max(0, Math.floor((metadata.width - cropWidth) / 2));
        const top = 0;
        // Extract the cropped image
        const croppedBuffer = await image
            .extract({ left, top, width: cropWidth, height: cropHeight })
            .toBuffer();
        // Pass the croppedBuffer to Tesseract.recognize
        // @TODO: How can we generalize this to non eng languages?
        const { data: { confidence }, } = await Tesseract.recognize(croppedBuffer, "eng");
        return { confidence };
    }
    catch (error) {
        console.error("Error during OCR:", error);
        return { confidence: 0 };
    }
};
exports.getTextFromImage = getTextFromImage;
// Correct image orientation based on OCR confidence.
// Run Tesseract on all 4 orientations — PDFs only rotate in 90° increments.
// Only reorient when there is a clear winner with meaningful confidence,
// otherwise keep the original image (the vision model handles slight rotation).
const correctImageOrientation = async (buffer) => {
    const image = (0, sharp_1.default)(buffer);
    const rotations = [0, 90, 180, 270];
    const results = await Promise.all(rotations.map(async (rotation) => {
        const rotatedImageBuffer = await image
            .clone()
            .rotate(rotation)
            .toBuffer();
        const { confidence } = await (0, exports.getTextFromImage)(rotatedImageBuffer);
        return { rotation, confidence };
    }));
    const sorted = [...results].sort((a, b) => b.confidence - a.confidence);
    const best = sorted[0];
    const second = sorted[1];
    const MIN_CONFIDENCE = 60;
    const MIN_MARGIN = 10;
    const shouldRotate = best.rotation !== 0 &&
        best.confidence >= MIN_CONFIDENCE &&
        (!second || best.confidence - second.confidence >= MIN_MARGIN);
    if (shouldRotate) {
        console.log(`Reorienting image ${best.rotation} degrees (Confidence: ${best.confidence}%).`);
        return await image.rotate(best.rotation).toBuffer();
    }
    return buffer;
};
const getPdfPageCount = async (localPath) => {
    const psPath = localPath.replace(/\\/g, "/").replace(/[()\\]/g, "\\$&");
    const { stdout } = await execFileAsync("gs", [
        "-dNOPAUSE",
        "-dBATCH",
        "-q",
        "-dQUIET",
        "-dNODISPLAY",
        "-dSAFER",
        "-c",
        `(${psPath}) (r) file runpdfbegin pdfpagecount = quit`,
    ]);
    return parseInt(stdout.trim(), 10) || 0;
};
const gsConvertPage = async (localPath, page, outputPath, density) => {
    await execFileAsync("gs", [
        "-dNOPAUSE",
        "-dBATCH",
        "-dQUIET",
        "-dSAFER",
        "-dAutoRotatePages=/PageByPage",
        "-sDEVICE=png16m",
        `-r${density}`,
        "-dTextAlphaBits=4",
        "-dGraphicsAlphaBits=4",
        `-dFirstPage=${page}`,
        `-dLastPage=${page}`,
        `-sOutputFile=${outputPath}`,
        localPath,
    ]);
};
// Page tiling: dense tables (many rows and/or columns) are poorly read by
// vision models when rendered as a single image — the model truncates rows or
// loses columns. Render at full resolution and split oversized pages into a
// grid of overlapping tiles so each tile stays readable.
//   - tall pages (many rows)  -> split vertically
//   - wide/landscape pages    -> split horizontally
//   - very large pages        -> split both ways
// Tiles are written in row-major order as <base>_00.png, <base>_01.png, ...
const MAX_TILE_HEIGHT = 2400;
const MAX_TILE_WIDTH = 2400;
const TILE_OVERLAP = 0.04;
const MAX_TILES = 16;
const tilePage = async (basePath, imagePath) => {
    try {
        const meta = await (0, sharp_1.default)(imagePath).metadata();
        const width = meta.width || 0;
        const height = meta.height || 0;
        if (!width || !height)
            return 1;
        const nRows = height > MAX_TILE_HEIGHT ? Math.ceil(height / MAX_TILE_HEIGHT) : 1;
        const nCols = width > MAX_TILE_WIDTH && width > height
            ? Math.ceil(width / MAX_TILE_WIDTH)
            : 1;
        if (nRows === 1 && nCols === 1)
            return 1;
        if (nRows * nCols > MAX_TILES)
            return 1; // too large: leave single image
        const tileW = Math.ceil(width / nCols);
        const tileH = Math.ceil(height / nRows);
        const ovX = Math.floor(tileW * TILE_OVERLAP);
        const ovY = Math.floor(tileH * TILE_OVERLAP);
        let idx = 0;
        for (let r = 0; r < nRows; r++) {
            for (let c = 0; c < nCols; c++) {
                const left = Math.max(0, c * tileW - ovX);
                const top = Math.max(0, r * tileH - ovY);
                let w = tileW + (left === 0 ? ovX : ovX * 2);
                let h = tileH + (top === 0 ? ovY : ovY * 2);
                if (left + w > width)
                    w = width - left;
                if (top + h > height)
                    h = height - top;
                const tilePath = `${basePath}_${String(idx).padStart(2, "0")}.png`;
                await (0, sharp_1.default)(imagePath)
                    .extract({ left, top, width: w, height: h })
                    .toFile(tilePath);
                idx++;
            }
        }
        await fs_extra_1.default.remove(imagePath);
        return idx;
    }
    catch (e) {
        console.error("Page tiling failed:", e);
        return 1;
    }
};
// Convert each page to a png, correct orientation, and save that image to tmp
const convertPdfToImages = async ({ localPath, pagesToConvertAsImages, tempDir, }) => {
    const saveFilename = path_1.default.basename(localPath, path_1.default.extname(localPath));
    const density = 300;
    try {
        const totalPages = await getPdfPageCount(localPath);
        const pagesToProcess = pagesToConvertAsImages === -1
            ? Array.from({ length: totalPages }, (_, i) => i + 1)
            : Array.isArray(pagesToConvertAsImages)
                ? pagesToConvertAsImages
                : [pagesToConvertAsImages];
        const results = await Promise.all(pagesToProcess.map(async (page) => {
            const paddedPageNumber = page.toString().padStart(5, "0");
            const basePath = path_1.default.join(tempDir, `${saveFilename}_page_${paddedPageNumber}`);
            const imagePath = `${basePath}.png`;
            await gsConvertPage(localPath, page, imagePath, density);
            const buffer = await fs_extra_1.default.readFile(imagePath);
            let correctedBuffer = buffer;
            if (process.env.CORRECT_ORIENTATION !== '0') {
                correctedBuffer = await correctImageOrientation(buffer);
            }
            if (correctedBuffer !== buffer) {
                await fs_extra_1.default.writeFile(imagePath, correctedBuffer);
            }
            const tiles = await tilePage(basePath, imagePath);
            return { page, buffer: correctedBuffer, tiles };
        }));
        return results;
    }
    catch (err) {
        console.error("Error during PDF conversion:", err);
        throw err;
    }
};
exports.convertPdfToImages = convertPdfToImages;
// Convert each page (from other formats like docx) to a png and save that image to tmp
const convertFileToPdf = async ({ extension, localPath, tempDir, }) => {
    const inputBuffer = await fs_extra_1.default.readFile(localPath);
    const outputFilename = path_1.default.basename(localPath, extension) + ".pdf";
    const outputPath = path_1.default.join(tempDir, outputFilename);
    try {
        const pdfBuffer = await convertAsync(inputBuffer, ".pdf", undefined);
        await fs_extra_1.default.writeFile(outputPath, pdfBuffer);
        return outputPath;
    }
    catch (err) {
        console.error(`Error converting ${extension} to .pdf:`, err);
        throw err;
    }
};
exports.convertFileToPdf = convertFileToPdf;
const camelToSnakeCase = (str) => str.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
const convertKeysToSnakeCase = (obj) => {
    if (typeof obj !== "object" || obj === null) {
        return obj ?? {};
    }
    return Object.fromEntries(Object.entries(obj).map(([key, value]) => [camelToSnakeCase(key), value]));
};
exports.convertKeysToSnakeCase = convertKeysToSnakeCase;
