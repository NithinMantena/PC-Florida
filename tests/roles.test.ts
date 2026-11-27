// The function's own login, flpc_app, and the read-only login, flpc_reader:
// that they own nothing, that flpc_app can change only what it is meant to,
// and that neither can reach anything outside schema flpc.
// In a real project other apps' tables sit beside this one.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { connect, type Sql } from "../supabase/functions/_shared/flpc/pg.ts";
import { appDbUrl } from "../supabase/functions/_shared/flpc/server.ts";
import { bundleText, dropTestDatabase, REPO, testDatabase } from "./helpers.ts";

let sql: Sql;
let app: Sql;
let reader: Sql;
const as = (admin: string, user: string, password: string) => {
  const u = new URL(admin);
  u.username = user;
  u.password = password;
  return u.toString();
};

before(async () => {
  let url: string;
  ({ sql, url } = await testDatabase());
  // Another app's data in the same database, as in a shared project.
  await sql.unsafe(`
    create schema if not exists other_app;
    create table if not exists other_app.ledger (id int primary key, note text);
    insert into other_app.ledger values (1, 'not for flpc') on conflict do nothing;
    create table if not exists public.notes (id int primary key, note text);
    insert into public.notes values (1, 'not for flpc') on conflict do nothing;
    revoke all on public.notes from public;
  `);
  await sql.unsafe("alter role flpc_app login password 'flpc-test-only'");
  app = connect(as(url, "flpc_app", "flpc-test-only"), { max: 1 });
  const [{ value }] = await sql.unsafe("select value from flpc.secrets where key = 'reader_password'");
  reader = connect(as(url, "flpc_reader", value as string), { max: 1 });
});
after(async () => {
  await app.end();
  await reader.end();
  await sql.unsafe("drop schema if exists other_app cascade; drop table if exists public.notes");
  await dropTestDatabase(sql);
});

test("flpc_app owns nothing, and can change nothing but data it is meant to", async () => {
  const owned = await sql.unsafe(`
    select c.oid::regclass::text as name from pg_class c where c.relowner in ('flpc_app'::regrole, 'flpc_reader'::regrole) and c.relnamespace <> 'pg_toast'::regnamespace
    union all select p.oid::regprocedure::text from pg_proc p where p.proowner in ('flpc_app'::regrole, 'flpc_reader'::regrole)
    union all select n.nspname from pg_namespace n where n.nspowner in ('flpc_app'::regrole, 'flpc_reader'::regrole)`);
  assert.deepEqual([...owned], []);
  // It can do its work: read the data, time-stamp a token, read the run_sql login's password.
  assert.ok(Number((await app.unsafe("select count(*)::int as n from flpc.facts"))[0].n) > 0);
  await sql.unsafe("select flpc.revoke_token('roles-test')");
  const made = (await sql.unsafe("select token from flpc.create_token('roles-test', 1, '{read}')"))[0].token as string;
  assert.match(made, /^flpc_/);
  assert.equal((await app.unsafe("update flpc.api_tokens set last_used_at = now() where name = 'roles-test' returning 1")).length, 1);
  assert.equal((await app.unsafe("select 1 from flpc.secrets where key = 'reader_password'")).length, 1);
  // Nothing in flpc can be made, reshaped, emptied or given code by it. If it could, whoever
  // took it over could plant something that the project's own role runs at the next set-up.
  for (const statement of [
    "create table flpc.planted (id int)",
    "create function flpc.planted() returns int language sql as 'select 1'",
    "create or replace function flpc.create_token(p_name text, p_days int default 365, p_scopes text[] default '{read}') returns table (name text, token text, scopes text[], expires_at timestamptz) language sql as 'select null::text, null::text, null::text[], null::timestamptz'",
    "create or replace function flpc.load_bundle(p jsonb, p_token_name text default null) returns jsonb language sql as 'select null::jsonb'",
    "create trigger planted before insert on flpc.secrets for each row execute function pg_catalog.suppress_redundant_updates_trigger()",
    "create trigger planted before insert on flpc.facts for each row execute function pg_catalog.suppress_redundant_updates_trigger()",
    "alter table flpc.facts add column planted int",
    "alter table flpc.api_tokens disable row level security",
    "create policy planted on flpc.api_tokens for all to public using (true)",
    "drop function flpc.revoke_token(text)",
    "drop table flpc.loads",
    "truncate flpc.facts",
    "delete from flpc.facts",
    "insert into flpc.meta (key, value) values ('planted', 'x')",
    "insert into flpc.secrets (key, value) values ('planted', 'x')",
    "update flpc.secrets set value = 'x'",
    "update flpc.api_tokens set scopes = '{load}'",
    "update flpc.api_tokens set revoked_at = null",
    "insert into flpc.api_tokens (name, token_hash, scopes) values ('planted', 'x', '{load}')",
    "select token from flpc.create_token('by-app', 1, '{read}')",
    "select flpc.revoke_token('roles-test')",
  ]) {
    await assert.rejects(() => app.unsafe(statement), /permission denied|must be owner|must be able|not permitted|row-level security/i, statement);
  }
  // The one way it changes data: the loader function, whose code is fixed and not its own.
  const before = Number((await sql.unsafe("select count(*)::int as n from flpc.facts"))[0].n);
  const [{ r }] = await app.unsafe("select flpc.load_bundle($1::text::jsonb, 'roles-test') as r", [bundleText()]);
  assert.equal(Number((r as { rows: { facts: number } }).rows.facts), before);
  // That function can be made to touch nothing but flpc's own data tables.
  await assert.rejects(() => app.unsafe("select flpc.load_bundle('{\"format\": 1, \"tables\": {}}'::jsonb)"), /bundle is missing table/);
  await sql.unsafe("select flpc.revoke_token('roles-test')");
});

test("neither login can reach anything outside flpc", async () => {
  for (const [who, conn] of [["flpc_app", app], ["flpc_reader", reader]] as const) {
    for (const statement of [
      "select * from other_app.ledger",
      "select * from public.notes",
      "insert into public.notes values (2, 'x')",
      "create table public.made_by_flpc (id int)",
      "create schema made_by_flpc",
      "create role made_by_flpc",
      "set role postgres",
      "copy (select 1) to program 'echo'",
    ]) {
      await assert.rejects(() => conn.unsafe(statement), /permission denied|must be|not permitted|read-only|cannot execute/i, `${who}: ${statement}`);
    }
  }
  // The read-only login cannot write flpc either, nor read its tokens or secrets.
  for (const statement of ["delete from flpc.facts", "select * from flpc.api_tokens", "select * from flpc.secrets"]) {
    await assert.rejects(() => reader.unsafe(statement), /permission denied|read-only/i, statement);
  }
  // The check the set-up script runs agrees: nothing held outside flpc.
  const held = await sql.unsafe(readFileSync(`${REPO}supabase/verify-roles.sql`, "utf8"));
  assert.deepEqual([...held], []);
});

test("the check notices a right that should not be there", async () => {
  await sql.unsafe("grant select on other_app.ledger to flpc_reader; grant usage on schema other_app to flpc_reader");
  try {
    const held = [...(await sql.unsafe(readFileSync(`${REPO}supabase/verify-roles.sql`, "utf8")))].map((r) => `${r.role}: ${r.what} ${r.detail}`);
    assert.ok(held.some((h) => h.startsWith("flpc_reader: can SELECT table") && h.includes("other_app.ledger")), held.join(" | "));
    assert.ok(held.some((h) => h === "flpc_reader: can use schema other_app"), held.join(" | "));
  } finally {
    await sql.unsafe("revoke select on other_app.ledger from flpc_reader; revoke usage on schema other_app from flpc_reader");
  }
});

test("the check notices a function elsewhere that runs with its owner's rights and that anyone may call", async () => {
  // In a shared project another app may have such a function. To flpc_reader, which runs SQL
  // a chatbot wrote, it would be a way into that app's data.
  await sql.unsafe(`
    create function public.other_apps_door() returns setof other_app.ledger language sql security definer as 'select * from other_app.ledger';
    create function public.harmless() returns int language sql as 'select 1';`);
  try {
    const held = [...(await sql.unsafe(readFileSync(`${REPO}supabase/verify-roles.sql`, "utf8")))].map((r) => `${r.role}: ${r.what} ${r.detail}`);
    for (const who of ["flpc_app", "flpc_reader"]) assert.ok(held.includes(`${who}: can call a function that runs as its owner other_apps_door()`), held.join(" | "));
    assert.ok(!held.some((h) => h.includes("harmless")), held.join(" | "));
    // Closed to everyone but its own app, it is no longer listed.
    await sql.unsafe("revoke all on function public.other_apps_door() from public");
    assert.deepEqual([...(await sql.unsafe(readFileSync(`${REPO}supabase/verify-roles.sql`, "utf8")))], []);
  } finally {
    await sql.unsafe("drop function if exists public.other_apps_door(); drop function if exists public.harmless()");
  }
});

test("the function accepts only its own login's connection", () => {
  assert.equal(appDbUrl("postgresql://flpc_app:pw@db.example.supabase.co:5432/postgres"), "postgresql://flpc_app:pw@db.example.supabase.co:5432/postgres");
  assert.ok(appDbUrl("postgresql://flpc_app.abcdefgh:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres"));
  assert.throws(() => appDbUrl(undefined), /FLPC_DB_URL is not set/);
  assert.throws(() => appDbUrl(""), /FLPC_DB_URL is not set/);
  assert.throws(() => appDbUrl("not a url"), /not a connection address/);
  for (const user of ["postgres", "postgres.abcdefgh", "supabase_admin", "flpc_reader", "flpc_app2", ""]) {
    assert.throws(
      () => appDbUrl(`postgresql://${user}:SECRET-PASSWORD@db.example.supabase.co:5432/postgres`),
      (e: Error) => /must be the connection of the login flpc_app/.test(e.message) && !e.message.includes("SECRET-PASSWORD"),
      user,
    );
  }
});
