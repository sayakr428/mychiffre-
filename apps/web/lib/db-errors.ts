const MIGRATION = "supabase/migrations/20261008120000_workspace_profile_projects_inventory.sql";

// PostgREST can't find a table/function/column (schema cache), or Postgres itself can't.
const MISSING_SCHEMA_CODES = new Set(["PGRST202", "PGRST204", "PGRST205", "42P01", "42703", "42883"]);

/** True when a query failed only because the latest migration isn't applied yet. */
export function isMissingSchema(error: { code?: string } | null | undefined): boolean {
  return !!error?.code && MISSING_SCHEMA_CODES.has(error.code);
}

export const LATEST_MIGRATION = MIGRATION;

/**
 * Turns a Supabase/Postgres error into a sentence for the form. The posting
 * functions already raise readable messages ("the due date can't be before the
 * issue date"); this capitalizes them and explains the one setup error people hit
 * when the latest migration hasn't been applied yet.
 */
export function friendlyDbError(error: { code?: string; message: string }): string {
  if (error.code && MISSING_SCHEMA_CODES.has(error.code)) {
    return `The database is missing the latest update (${MIGRATION}). Apply that migration in Supabase, then try again.`;
  }
  const message = error.message.replace(/^ERROR:\s*/i, "").trim();

  // Posting controls (20261216120000_remediation_posting_controls.sql) — their messages are already
  // written for people; drop the machine-readable prefix.
  const control = message.match(/^(PERIOD_CLOSED|POSTED_IMMUTABLE):\s*([\s\S]*)$/);
  if (control) {
    const text = control[2].charAt(0).toUpperCase() + control[2].slice(1);
    return control[1] === "PERIOD_CLOSED" ? `${text} Ask an owner or admin to reopen the period in Settings if this is intentional.` : text;
  }
  // Constraint names and entry ids are driver details, not something to show a user (D-15).
  if (/journal_entry_lines_nonzero/.test(message)) return "Every journal line needs an amount — remove the empty line.";
  if (/journal_entry_lines_check/.test(message)) return "Each journal line needs either a debit or a credit, not both, and no negative amounts.";
  const unbalanced = message.match(/is unbalanced(?: after a line was deleted)?: debit ([\d.]+) != credit ([\d.]+)/);
  if (unbalanced) {
    const diff = Math.abs(Number(unbalanced[1]) - Number(unbalanced[2])).toFixed(2);
    return `This entry is out of balance by $${diff} — total debits must equal total credits.`;
  }

  return message.charAt(0).toUpperCase() + message.slice(1);
}
