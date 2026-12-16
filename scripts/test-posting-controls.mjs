// Accounting-control tests for supabase/migrations/20261216120000_remediation_posting_controls.sql.
// Runs the real financial-core schema + the new migration in PGlite (in-process Postgres, no Docker),
// with minimal stand-ins for Supabase's auth schema, tenants and memberships.
//
//   node scripts/test-posting-controls.mjs        (exit code 1 on any failure — suitable for CI)
//
// Covers remediation assertions A1 (ledger foots), A5 (closed periods stay closed), A6 (every mutation
// audited) and the Work Item 1–2 acceptance tests that live in the database layer.

import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migration = (name) => readFileSync(path.join(root, "supabase", "migrations", name), "utf8");

const TENANT = "11111111-1111-1111-1111-111111111111";
const OWNER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const VIEWER = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

const db = new PGlite();
let failures = 0;
const results = [];

function check(name, ok, detail = "") {
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  if (!ok) failures++;
}

/** Runs statements in one transaction (so deferred triggers fire at COMMIT); returns the error message or null. */
async function tx(sql, uid = OWNER) {
  try {
    await db.exec(`begin; select set_config('test.uid', '${uid ?? ""}', true); ${sql}; commit;`);
    return null;
  } catch (err) {
    await db.exec("rollback").catch(() => {});
    return err.message;
  }
}
const one = async (sql) => (await db.query(sql)).rows[0];

// ------------------------------------------------------------ Supabase stand-ins
await db.exec(`
  create schema auth;
  create table auth.users (id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
  create function auth.role() returns text language sql stable as $$ select coalesce(nullif(current_setting('test.role', true), ''), 'authenticated') $$;
  create role anon; create role authenticated; create role service_role;
  create table tenants (id uuid primary key, name text, settings jsonb default '{}');
  create table memberships (tenant_id uuid, user_id uuid, role text, status text default 'active');
  create function current_tenant_ids() returns setof uuid language sql stable as $$ select tenant_id from memberships where user_id = auth.uid() $$;
  create function current_admin_tenant_ids() returns setof uuid language sql stable as $$ select tenant_id from memberships where user_id = auth.uid() and role in ('owner','admin') $$;
  insert into auth.users values ('${OWNER}'), ('${VIEWER}');
  insert into tenants (id, name) values ('${TENANT}', 'Test Co');
  insert into memberships values ('${TENANT}', '${OWNER}', 'owner', 'active'), ('${TENANT}', '${VIEWER}', 'viewer', 'active');
`);

await db.exec(migration("20260827194928_financial_core.sql"));
await db.exec(`
  insert into accounts (tenant_id, code, name, type) values
    ('${TENANT}', '1000', 'Cash', 'asset'), ('${TENANT}', '3000', 'Owner Equity', 'equity'),
    ('${TENANT}', '4000', 'Sales', 'revenue'), ('${TENANT}', '6000', 'Expenses', 'expense');
`);
const acct = async (code) => (await one(`select id from accounts where code = '${code}'`)).id;
const CASH = await acct("1000"), EQUITY = await acct("3000"), SALES = await acct("4000"), EXPENSE = await acct("6000");

/** SQL that posts one entry the way the posting functions do: header first, then lines. */
const post = (date, lines, status = "posted", memo = "test") => `
  with e as (insert into journal_entries (tenant_id, entry_date, memo, source_type, status)
             values ('${TENANT}', '${date}', '${memo}', 'manual', '${status}') returning id)
  insert into journal_entry_lines (journal_entry_id, account_id, debit, credit)
  select e.id, l.account_id, l.debit, l.credit from e,
    (values ${lines.map(([a, d, c], i) => `(${i}, '${a}'::uuid, ${d}::numeric, ${c}::numeric)`).join(", ")}) as l(ord, account_id, debit, credit)
  order by l.ord`;

// Legacy rows that exist before the migration, to prove the backfill.
await db.exec(`begin; ${post("2026-01-05", [[CASH, 786, 0], [EQUITY, 0, 786]], "posted", "legacy-1")}; commit;`);
await db.exec(`begin; ${post("2026-01-04", [[EXPENSE, 50, 0], [CASH, 0, 50]], "posted", "legacy-2")}; commit;`);

// ------------------------------------------------------------- apply migration
const migrationError = await db.exec(migration("20261216120000_remediation_posting_controls.sql")).then(() => null, (e) => e.message);
check("migration applies on a database with existing entries", migrationError === null, migrationError ?? "");

const legacy = (await db.query(`select memo, entry_no, posted_at is not null as has_posted_at from journal_entries order by entry_no`)).rows;
check("backfill numbers legacy entries in creation order", legacy.map((r) => `${r.memo}#${r.entry_no}`).join(",") === "legacy-1#1,legacy-2#2", JSON.stringify(legacy));
check("backfill fills posted_at", legacy.every((r) => r.has_posted_at));
const legacyLines = await one(`select count(*)::int as n, count(distinct (journal_entry_id, line_no))::int as distinct_n from journal_entry_lines`);
check("backfill gives every legacy line a unique line_no", legacyLines.n === legacyLines.distinct_n && legacyLines.n === 4);

// ----------------------------------------------------------------- numbering
let err = await tx(post("2026-09-10", [[CASH, 500, 0], [SALES, 0, 500]]));
check("balanced entry posts", err === null, err ?? "");
const e3 = await one(`select id, entry_no, created_by, posted_at from journal_entries where entry_date = '2026-09-10'`);
check("new entry gets the next entry number (#3)", Number(e3.entry_no) === 3, `got ${e3.entry_no}`);
check("created_by defaults to the signed-in user", e3.created_by === OWNER);
const lineNos = (await db.query(`select line_no, debit from journal_entry_lines where journal_entry_id = '${e3.id}' order by line_no`)).rows;
check("lines keep their entry order (line_no 1, 2)", lineNos.map((l) => `${l.line_no}:${Number(l.debit)}`).join(",") === "1:500,2:0", JSON.stringify(lineNos));

// ------------------------------------------------------------ A1 / D-16 balance
err = await tx(post("2026-09-11", [[CASH, 100, 0], [SALES, 0, 90]]));
check("A1: unbalanced entry is rejected", err !== null && /unbalanced/.test(err), err ?? "accepted");
err = await tx(post("2026-09-11", [[CASH, -100, 0], [SALES, 0, -100]]));
check("D-16: negative amounts are rejected", err !== null, err ?? "accepted");
err = await tx(post("2026-09-11", [[CASH, 100, 0], [SALES, 0, 100], [EXPENSE, 0, 0]]));
check("D-16: an all-zero line is rejected", err !== null && /nonzero/.test(err), err ?? "accepted");
err = await tx(post("2026-09-11", [[CASH, 100, 100], [SALES, 0, 0]]));
check("D-16: a two-sided line is rejected", err !== null, err ?? "accepted");

// A draft entry is editable, but deleting a line must not leave it unbalanced.
await tx(post("2026-09-12", [[CASH, 40, 0], [SALES, 0, 40]], "draft", "draft-1"));
const draftId = (await one(`select id from journal_entries where memo = 'draft-1'`)).id;
err = await tx(`delete from journal_entry_lines where journal_entry_id = '${draftId}' and line_no = 2`);
check("A1: deleting a line that unbalances an entry is rejected", err !== null && /unbalanced/.test(err), err ?? "accepted");

// --------------------------------------------------------------- immutability
err = await tx(`delete from journal_entry_lines where journal_entry_id = '${e3.id}'`);
check("posted entry's lines can't be deleted", err !== null && /POSTED_IMMUTABLE/.test(err), err ?? "accepted");
err = await tx(`update journal_entries set entry_date = '2026-09-01' where id = '${e3.id}'`);
check("posted entry can't be re-dated", err !== null && /POSTED_IMMUTABLE/.test(err), err ?? "accepted");
err = await tx(`delete from journal_entries where id = '${e3.id}'`);
check("posted entry can't be deleted", err !== null && /POSTED_IMMUTABLE/.test(err), err ?? "accepted");
err = await tx(`update journal_entries set status = 'void' where id = '${e3.id}'`);
check("posted entry can be voided", err === null, err ?? "");

// ------------------------------------------------------- A5 closed periods
err = await tx(`select set_closing_date('${TENANT}', '2025-12-31')`, VIEWER);
check("A5: a viewer can't close the books", err !== null && /owner or admin/.test(err), err ?? "accepted");
err = await tx(`select set_closing_date('${TENANT}', '2025-12-31')`);
check("A5: an owner can close the books through 2025-12-31", err === null, err ?? "");
err = await tx(post("2019-03-15", [[EXPENSE, 75, 0], [CASH, 0, 75]]));
check("A5: a 2019-03-15 posting is refused after closing through 2025-12-31", err !== null && /PERIOD_CLOSED/.test(err), err ?? "accepted");
err = await tx(post("2026-02-01", [[EXPENSE, 75, 0], [CASH, 0, 75]]));
check("A5: a posting after the closing date still works", err === null, err ?? "");

await tx(`select set_closing_date('${TENANT}', '2026-01-04')`);
const legacy2 = (await one(`select id from journal_entries where memo = 'legacy-2'`)).id;
err = await tx(`update journal_entries set status = 'void' where id = '${legacy2}'`);
check("A5: an entry in a closed period can't be voided", err !== null && /PERIOD_CLOSED/.test(err), err ?? "accepted");
err = await tx(`select set_closing_date('${TENANT}', null)`);
check("A5: reopening the books is allowed for an owner", err === null, err ?? "");

// ------------------------------------------------------------- A6 auditing
const entries = Number((await one(`select count(*) as n from journal_entries where memo not like 'legacy-%'`)).n);
const posted = Number((await one(`select count(*) as n from audit_log where action = 'journal_entry.posted'`)).n);
check("A6: exactly one 'posted' audit row per new entry", posted === entries, `${posted} audit rows for ${entries} entries`);
const postedRow = await one(`select actor_type, actor_id, jsonb_array_length(after->'lines') as lines from audit_log
                             where action = 'journal_entry.posted' and entity_id = '${e3.id}'`);
check("A6: the audit row names the user and includes the lines", postedRow?.actor_type === "user" && postedRow?.actor_id === OWNER && postedRow?.lines === 2, JSON.stringify(postedRow));
check("A6: the void is audited", Number((await one(`select count(*) as n from audit_log where action = 'journal_entry.voided' and entity_id = '${e3.id}'`)).n) === 1);
const bookActions = (await db.query(`select action from audit_log where entity_type = 'tenant' order by created_at, action`)).rows.map((r) => r.action);
check("A6: closing and reopening the books are audited", bookActions.includes("books.closed") && bookActions.includes("books.reopened"), bookActions.join(","));
const rejectedAudits = Number((await one(`select count(*) as n from audit_log a where not exists (select 1 from journal_entries e where e.id = a.entity_id) and a.entity_type = 'journal_entry'`)).n);
check("A6: rejected postings leave no audit rows", rejectedAudits === 0, `${rejectedAudits} orphan rows`);

// --------------------------------------------------------------- A1 ledger
const ledger = await one(`select sum(debit) as d, sum(credit) as c from journal_entry_lines`);
check("A1: whole ledger foots (total debits = total credits)", Number(ledger.d) === Number(ledger.c), `${ledger.d} vs ${ledger.c}`);

console.log(results.join("\n"));
console.log(`\n${results.length - failures}/${results.length} passed`);
await db.close();
process.exit(failures ? 1 : 0);
