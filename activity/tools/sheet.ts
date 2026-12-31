/**
 * Reading a tab of the club's puzzle archive spreadsheet.
 *
 * One implementation, because there were two and they drifted: the sync grew a
 * guard against the sheet answering with a sign-in page, the audit was written
 * later by copying the function without it, and the audit is the tool whose
 * whole job is to notice when something is wrong. A checker that reports
 * everything fine because it read nothing is worse than no checker.
 *
 * The document is world-readable, so `gviz` exports a tab as CSV with no
 * credentials and nothing to configure.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CODES_SHEET, META_SHEET } from "./decode-archive";

/** The published sheet. Its id is not a secret; the document is world-readable. */
export const SHEET_ID = "1OUA3w3Q1OAajaNLlp74CwrZhnBKRbkeo4hYux_v94QM";

/**
 * A sheet that would do damage if it were synced, said for whoever edits it.
 *
 * Its own class so the sync can print the sentence alone, with no stack, and
 * exit with a code of its own: the person reading it is in Discord, and what
 * has to change is the spreadsheet.
 */
export class SheetProblem extends Error {
  override readonly name = "SheetProblem";
}

/** The tab name behind each of the build script's two filenames. */
export const TAB_OF: Readonly<Record<string, string>> = {
  [CODES_SHEET]: "blueprint urls",
  [META_SHEET]: "Puzzles",
};

function tabUrl(tab: string): string {
  return (
    `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq` +
    `?tqx=out:csv&sheet=${encodeURIComponent(tab)}`
  );
}

/**
 * One tab, as CSV text. From `from` when given, otherwise from the sheet.
 *
 * Three things can go wrong and only one of them is an HTTP error.
 *
 * A sheet that stops being publicly readable answers **200 with a sign-in
 * page**, so the status alone is not enough — hence the HTML check.
 *
 * A tab that has been renamed is worse: `gviz` answers 200 with **the first
 * tab's CSV**, which is well-formed CSV of entirely the wrong data. Nothing
 * here can tell that apart from the real thing, which is why both callers have
 * to treat "I parsed zero puzzles" as a failure rather than as an empty
 * archive, and why the sync, which writes what it read, also holds each tab to
 * {@link requireColumns}. This function cannot do it for them.
 */
export async function readSheetTab(from: string | null, sheet: string): Promise<string> {
  if (from) return readFileSync(join(from, sheet), "utf8");

  const tab = TAB_OF[sheet];
  if (!tab) throw new Error(`No tab known for ${sheet}`);
  const response = await fetch(tabUrl(tab));
  if (!response.ok) throw new Error(`Sheet tab "${tab}" answered ${response.status}`);

  const body = await response.text();
  if (body.trimStart().startsWith("<")) {
    throw new Error(
      `Sheet tab "${tab}" returned HTML, not CSV — the document is probably no ` +
        "longer shared with anyone who has the link.",
    );
  }
  return body;
}

/**
 * How the heading of each column that is read begins, by position. The columns
 * between them are not read, so what they are called does not matter.
 */
const HEADINGS: Readonly<Record<string, Readonly<Record<number, string>>>> = {
  [CODES_SHEET]: { 0: "id", 1: "puzzle", 2: "answer", 4: "title" },
  [META_SHEET]: { 0: "id", 1: "title", 2: "difficulty", 3: "creator", 4: "creation", 7: "set", 8: "solve" },
};

/**
 * Throws unless a tab's first row has the headings the columns are read by.
 *
 * `decode-archive.ts` reads columns by position, so a tab that was renamed
 * (another tab's CSV, see {@link readSheetTab}) or had a column inserted still
 * parses, and every puzzle on it comes out unrated with the wrong author. The
 * headings are the only thing in the sheet that says which column is which.
 *
 * Only how a heading begins, whatever its case: "creator " and "solve count?"
 * are what the sheet says today, and tidying either is not a fault.
 */
export function requireColumns(rows: readonly string[][], sheet: string): void {
  const header = rows[0] ?? [];
  for (const [index, heading] of Object.entries(HEADINGS[sheet] ?? {})) {
    const found = header[Number(index)]?.trim() ?? "";
    if (found.toLowerCase().startsWith(heading)) continue;
    const letter = String.fromCharCode("A".charCodeAt(0) + Number(index));
    throw new SheetProblem(
      `The sheet's "${TAB_OF[sheet]}" tab does not look right, so nothing was synced: ` +
        `column ${letter}'s heading should start with "${heading}", and ` +
        `${found ? `it says "${found.slice(0, 40)}"` : "it is empty"}. ` +
        `Check that the tab is still named "${TAB_OF[sheet]}" and that no column was ` +
        "added, removed or moved, then sync again.",
    );
  }
}
