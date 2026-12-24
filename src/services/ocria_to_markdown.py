#!/usr/bin/env python3
"""
Parse a PDF to markdown using OCRia-nano-1 (via LiteParse) and emit the same
JSON shape the server expects from pymupdf: {pages: [...], usable: bool,
scannedShare: number}.

LiteParse emits tables as raw HTML (<table><tr><td>…), which we keep as-is:
the <th colspan=N> attributes preserve merged header cells (e.g. "Landing"
spanning its value + label columns), which the extraction model reads more
reliably than a flattened pipe table. A previous version rewrote these into
compact markdown pipe tables to save tokens, but expanding colspan into empty
cells (| Landing |  | Parking | …) misaligned columns and made the model grab
the wrong charge amounts (e.g. the invoice total instead of the landing fee).
So tables stay in their original HTML form.

The LiteParse `lit` binary path can be overridden with LITEPARSE_BIN.
"""
import sys
import json
import os
import shutil
import subprocess

# Resolve the LiteParse `lit` binary: the LITEPARSE_BIN env var wins, then a
# `lit` on PATH, then the documented persistent install location. (No more
# hardcoded /tmp/opencode dev path — that broke prod.)
LIT = os.environ.get("LITEPARSE_BIN") or shutil.which("lit") or "/var/oled/liteparse/bin/lit"


def parse_pdf(path):
    if not os.path.exists(LIT):
        raise RuntimeError(
            f"OCRia-nano is not installed: LiteParse binary not found at '{LIT}'. "
            "Install it (pip install liteparse) and either put 'lit' on PATH or set LITEPARSE_BIN."
        )
    proc = subprocess.run(
        # --keep-headers-footers: OCRia strips page-band header/footer text by
        # default, but invoice numbers are commonly placed in that top band
        # (e.g. "Factuur: F100026068003"), so dropping it loses the one field
        # that matters most. Keep the band and let the extraction model ignore
        # the small amount of logo/page-number noise that comes with it.
        [LIT, "parse", path, "--format", "markdown", "--keep-headers-footers"],
        capture_output=True,
        text=True,
        timeout=300,
    )
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or "lit parse failed").strip().splitlines()[-1])
    markdown = proc.stdout.strip()
    if not markdown:
        raise RuntimeError("OCRia produced no output")
    # Drop image references (dangling file links the extraction model can't use).
    markdown = "\n".join(
        line for line in markdown.splitlines() if not line.strip().startswith("![")
    )
    # Tables stay in the HTML form LiteParse emitted (see module docstring).
    return markdown


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "missing file path"}), file=sys.stderr)
        sys.exit(2)
    path = sys.argv[1]
    try:
        md = parse_pdf(path)
        print(json.dumps({"pages": [md], "usable": True, "scannedShare": 0}))
    except Exception as e:
        print(json.dumps({"error": str(e)}), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
