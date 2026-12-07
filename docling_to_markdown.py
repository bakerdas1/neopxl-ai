#!/usr/bin/env python3
"""
Parse a PDF to markdown using Docling (granite-docling-258M) and emit the same
JSON shape the server expects from the other parsers:
{pages: [...], usable: bool, scannedShare: number}.

Docling preserves complex multi-level table structure (via its DocTags/OTSL
output), which OCRia-nano flattens into merged HTML cells.

The Docling venv path can be overridden with DOCLING_BIN.
"""
import sys
import json
import os
import re
import shutil
import subprocess
import tempfile

DOCLING = os.environ.get("DOCLING_BIN", "/tmp/opencode/dpenv/bin/docling")


def _via_cli(path):
    outdir = tempfile.mkdtemp(prefix="docling-md-")
    try:
        proc = subprocess.run(
            [DOCLING, "--to", "md", "--pipeline", "vlm", "--vlm-model", "granite_docling", "--output", outdir, path],
            capture_output=True,
            text=True,
            timeout=900,
        )
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or "docling failed").strip().splitlines()[-1])
        mds = [f for f in os.listdir(outdir) if f.lower().endswith(".md")]
        if not mds:
            raise RuntimeError("docling produced no markdown")
        with open(os.path.join(outdir, sorted(mds)[0]), "r", encoding="utf-8") as f:
            return f.read()
    finally:
        shutil.rmtree(outdir, ignore_errors=True)


def parse_pdf(path):
    markdown = _via_cli(path)
    if not markdown.strip():
        raise RuntimeError("docling produced empty markdown")
    # Drop image references (dangling file links the extraction model can't use).
    markdown = "\n".join(
        line for line in markdown.splitlines() if not line.strip().startswith("![")
    )
    return markdown


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "missing file path"}), file=sys.stderr)
        sys.exit(2)
    try:
        md = parse_pdf(sys.argv[1])
        print(json.dumps({"pages": [md], "usable": True, "scannedShare": 0}))
    except Exception as e:
        print(json.dumps({"error": str(e)}), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
