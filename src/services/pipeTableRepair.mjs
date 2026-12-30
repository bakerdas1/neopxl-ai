/**
 * Repair mis-aligned markdown pipe tables produced by PDF→markdown parsers.
 *
 * Problem: a two-row header (colspan-expanded) becomes
 *   | Landing |  | Parking |  | PLB | ... |
 *   |   | value | ... |
 * i.e. each charge label sits in one column and its VALUE column has an EMPTY
 * header cell (the [th colspan=2] expansion by the parser). The extraction
 * model then cannot tell which column belongs to "Landing", and grabs the
 * nearest amount it sees (commonly the last "Total" column) — wrong amounts.
 *
 * Fix: for each markdown pipe table whose header row has empty header cells
 * that have a value below them, fill the empty header cell with the label from
 * the previous column (the label the colspan covered). That restores
 *   | Landing | Landing | Parking | Parking | ...
 * so every value column carries its own header name.
 *
 * Generic: touches any pipe table, in any document/parser output. Tables
 * without empty header cells are left byte-identical.
 */

const SEP_RE = /^\s*\|(?:[\s:|-]+\|)+\s*$/;

function splitRow(line) {
  // "| a | b |" -> ["a","b"] ; keep escaped pipes "\|" intact
  const cells = [];
  let cur = "";
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === "\\") { cur += ch; esc = true; continue; }
    if (ch === "|") { cells.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim() !== "") cells.push(cur.trim());
  // leading "|" yields an empty first cell — drop it
  if (cells.length && cells[0] === "") cells.shift();
  return cells;
}

function isTableLine(line) {
  return line && line.trim().startsWith("|") && line.includes("|");
}

/**
 * Repair one contiguous table block (array of lines).
 * Returns new lines (or the same array unchanged when nothing to do).
 */
function repairBlock(lines) {
  if (lines.length < 3) return lines;
  // find the separator row (---). Header is above it (1 row, sometimes 2).
  const sepIdx = lines.findIndex(l => SEP_RE.test(l));
  if (sepIdx < 1) return lines;

  const headerLineIdx = sepIdx - 1;
  const header = splitRow(lines[headerLineIdx]);
  const sep = splitRow(lines[sepIdx]);
  const ncols = Math.max(header.length, sep.length);
  // Pad header to ncols
  while (header.length < ncols) header.push("");

  // rows after sep
  const bodyRows = lines.slice(sepIdx + 1);
  if (!bodyRows.length) return lines;

  // Which columns have an EMPTY header but a non-empty value in any body row?
  const repaired = [...header];
  let changed = false;
  for (let c = 0; c < ncols; c++) {
    if (repaired[c] !== "") continue;
    const hasValue = bodyRows.some(r => {
      const cells = splitRow(r);
      return cells[c] !== undefined && cells[c] !== "";
    });
    if (!hasValue) continue;
    // find nearest non-empty header to the LEFT to use as the label
    let label = "";
    for (let l = c - 1; l >= 0; l--) { if (repaired[l] !== "") { label = repaired[l]; break; } }
    if (!label) continue;
    repaired[c] = label;
    changed = true;
  }
  if (!changed) return lines;

  const out = [...lines];
  out[headerLineIdx] = "| " + repaired.join(" | ") + " |";
  return out;
}

export function repairPipeTables(markdown) {
  if (typeof markdown !== "string" || !markdown.includes("|")) return markdown;
  const lines = markdown.split("\n");
  const out = [];
  let block = [];
  const flush = () => {
    if (!block.length) return;
    if (block.length >= 3 && block.some(l => SEP_RE.test(l))) {
      out.push(...repairBlock(block));
    } else {
      out.push(...block);
    }
    block = [];
  };
  for (const line of lines) {
    if (isTableLine(line)) block.push(line);
    else { flush(); out.push(line); }
  }
  flush();
  return out.join("\n");
}

/** Repair an array of per-page markdown strings. */
export function repairPipeTablesPages(pages) {
  if (!Array.isArray(pages)) return pages;
  return pages.map(p => repairPipeTables(p));
}
