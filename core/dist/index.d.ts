import { NeopxlArgs, NeopxlOutput } from "./types";

export declare const neopxl: ({ cleanup, concurrency, filePath, llmParams, maintainFormat, model, outputDir, pagesToConvertAsImages, tempDir, }: NeopxlArgs) => Promise<NeopxlOutput>;
