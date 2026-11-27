// Supabase Edge Function `flpc`: the hosted Florida P&C data API.
// All logic is in ../_shared/flpc/ (see server.ts for the routes).
//
// Deploy (from the repo root, once per code change; the GitHub workflow
// .github/workflows/supabase.yml does this on every push to main):
//   supabase functions deploy flpc --project-ref <ref> --no-verify-jwt
//
// Environment: SUPABASE_URL (provided by Supabase), and the secret FLPC_DB_URL:
// the connection of the function's own login, flpc_app, which owns nothing: it
// may read flpc's data and load through flpc.load_bundle, and has no rights anywhere else (supabase/flpc.sql; set by
// scripts/connect-supabase.ps1). Optional: FLPC_PUBLIC_URL (advertised base URL).
//
// SUPABASE_DB_URL, which Supabase gives every function, is the project's
// `postgres` login and can reach every schema in the project. This function
// never uses it: without FLPC_DB_URL it refuses to start.

import { connect, pgDb } from "../_shared/flpc/pg.ts";
import { appDbUrl, createHandler, readerFactory } from "../_shared/flpc/server.ts";

const dbUrl = appDbUrl(Deno.env.get("FLPC_DB_URL"));

const db = pgDb(connect(dbUrl));
const baseUrl = (Deno.env.get("FLPC_PUBLIC_URL") ||
  `${(Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "")}/functions/v1/flpc`).replace(/\/+$/, "");

Deno.serve(createHandler({
  db,
  reader: readerFactory(dbUrl, db, (url) => pgDb(connect(url, { max: 1 }))),
  baseUrl,
}));
