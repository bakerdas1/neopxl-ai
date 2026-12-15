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

# Resolve the Docling binary: DOCLING_BIN env var wins, then a `docling` on
# PATH, then the documented persistent install location.
DOCLING = os.environ.get("DOCLING_BIN") or shutil.which("docling") or "/var/oled/docling/bin/docling"


def _via_cli(path):
    if not os.path.exists(DOCLING):
        raise RuntimeError(
            f"Docling is not installed: binary not found at '{DOCLING}'. "
            "Install it (pip install docling) and either put 'docling' on PATH or set DOCLING_BIN."
        )
    fd, outfile = tempfile.mkstemp(prefix="docling-", suffix=".md")
    os.close(fd)
    try:
        proc = subprocess.run(
            [DOCLING, "convert", "--to", "md", "--pipeline", "vlm", "--vlm-model", "granite_docling", "--vlm-max-new-tokens", "2048", "--output-file", outfile, path],
            capture_output=True,
            text=True,
            timeout=900,
        )
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or "docling failed").strip().splitlines()[-1])
        if not os.path.exists(outfile) or os.path.getsize(outfile) == 0:
            raise RuntimeError("docling produced no markdown")
        with open(outfile, "r", encoding="utf-8") as f:
            return f.read()
    finally:
        if os.path.exists(outfile):
            os.remove(outfile)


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
