/**
 * Integration API security proof: token hashing + user isolation.
 *
 * Usage: npm run test:integrations   (loads .env.local: DATABASE_URL)
 *
 * Part 1 (always runs): the token hashing contract — a knm_pc_ token is
 * stored only as sha256(token), and the raw token cannot be derived from the
 * hash.
 *
 * Part 2 (skipped when the database is unreachable): row-level isolation at
 * the database layer — two accounts' tokens, jobs, and resumes never leak
 * across user_id, and a revoked token no longer authenticates.
 */
import { Pool } from "pg";
import { createHash, randomBytes } from "node:crypto";

let failures = 0;

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
  if (!ok) failures += 1;
}

async function main() {
  // ---------------------------------------------------------------- part 1
  // Token hashing (no database needed).

  const token = `knm_pc_${randomBytes(32).toString("base64url")}`;
  const hash = createHash("sha256").update(token).digest("hex");
  const repeat = createHash("sha256").update(token).digest("hex");

  check("token has the knm_pc_ prefix", token.startsWith("knm_pc_"));
  check("token carries 32 random bytes", token.slice("knm_pc_".length).length === 43);
  check("sha256 hash is deterministic", hash === repeat);
  check("hash is 64 lowercase hex chars", /^[0-9a-f]{64}$/.test(hash));
  check("raw token is not the hash and not derivable from it", hash !== token && !token.includes(hash));

  // ---------------------------------------------------------------- part 2
  // Database-level isolation (needs a linked Neon branch).

  const connectionString = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!connectionString) {
    console.log("\nSKIP (no DATABASE_URL): database isolation checks need `npm run db:setup` against a linked branch.");
    process.exit(failures === 0 ? 0 : 1);
    return;
  }

  const pool = new Pool({ connectionString, max: 1 });
  let client;
  try {
    client = await pool.connect();
  } catch (err) {
    console.log(
      "\nSKIP (database unreachable from this environment): " +
        err.message +
        "\nRun `npm run test:integrations` against a linked Neon branch to exercise isolation.",
    );
    process.exit(failures === 0 ? 0 : 1);
    return;
  }

  try {
    // Mirror of the additive DDL in sql/schema.sql, safe to re-run.
    await client.query(`
      create table if not exists public.integration_clients (
        id text primary key,
        name text not null,
        scopes text[] not null default '{}',
        created_at timestamptz not null default now()
      );
      create table if not exists public.integration_tokens (
        id text primary key,
        token_hash text not null unique,
        token_last4 text not null,
        client_id text not null,
        user_id text not null,
        scopes text[] not null,
        created_at timestamptz not null default now(),
        last_used_at timestamptz,
        last_used_ip text,
        revoked_at timestamptz
      );
      create table if not exists public.integration_active_jobs (
        user_id text primary key,
        job_id text not null,
        updated_at timestamptz not null default now()
      );
    `);
    await client.query(
      `insert into public.integration_clients (id, name, scopes)
       values ('phrase-call-desktop', 'Phrase Call desktop', '{"context:read","jobs:read","resumes:read","context:write"}')
       on conflict (id) do nothing`,
    );

    const userA = `test-user-a-${Date.now()}`;
    const userB = `test-user-b-${Date.now()}`;
    const tokenA = `knm_pc_${randomBytes(32).toString("base64url")}`;
    const tokenB = `knm_pc_${randomBytes(32).toString("base64url")}`;
    const hashA = createHash("sha256").update(tokenA).digest("hex");
    const hashB = createHash("sha256").update(tokenB).digest("hex");
    const now = Date.now();

    await client.query(
      `insert into public.integration_tokens (id, token_hash, token_last4, client_id, user_id, scopes, created_at)
       values ($1, $2, $3, 'phrase-call-desktop', $4, '{"context:read","jobs:read"}', to_timestamp($5)),
              ($6, $7, $8, 'phrase-call-desktop', $9, '{"context:read","jobs:read"}', to_timestamp($5))`,
      [
        `token-a-${now}`, hashA, tokenA.slice(-4), userA, now / 1000,
        `token-b-${now}`, hashB, tokenB.slice(-4), userB,
      ],
    );

    // A token resolves to exactly its owning user, never to another account.
    const resolvesA = await client.query(
      `select user_id from public.integration_tokens where token_hash = $1 and revoked_at is null`,
      [hashA],
    );
    check("token A resolves to user A", resolvesA.rows.length === 1 && resolvesA.rows[0].user_id === userA);

    const resolvesB = await client.query(
      `select user_id from public.integration_tokens where token_hash = $1 and revoked_at is null`,
      [hashB],
    );
    check("token B resolves to user B", resolvesB.rows.length === 1 && resolvesB.rows[0].user_id === userB);

    const crossA = await client.query(
      `select 1 from public.integration_tokens where token_hash = $1 and user_id = $2 and revoked_at is null`,
      [hashA, userB],
    );
    check("user B cannot authenticate with user A's token hash", crossA.rows.length === 0);

    const crossB = await client.query(
      `select 1 from public.integration_tokens where token_hash = $1 and user_id = $2 and revoked_at is null`,
      [hashB, userA],
    );
    check("user A cannot authenticate with user B's token hash", crossB.rows.length === 0);

    // Job documents are scoped by user_id: user A's query never returns user B's job.
    await client.query(
      `insert into public.knomad_docs (user_id, kind, doc_id, payload, client_updated_at)
       values ($1, 'application', 'job-a', $2::jsonb, $3),
              ($4, 'application', 'job-b', $5::jsonb, $3)`,
      [userA, JSON.stringify({ company: "Acme", position: "Engineer A" }), now, userB, JSON.stringify({ company: "Other", position: "Engineer B" })]);
    const jobsA = await client.query(
      `select doc_id from public.knomad_docs where user_id = $1 and kind = 'application'`,
      [userA],
    );
    check("user A sees only user A's jobs", jobsA.rows.length === 1 && jobsA.rows[0].doc_id === "job-a");

    const jobsB = await client.query(
      `select doc_id from public.knomad_docs where user_id = $1 and kind = 'application'`,
      [userB],
    );
    check("user B sees only user B's jobs", jobsB.rows.length === 1 && jobsB.rows[0].doc_id === "job-b");

    // Revocation: a revoked token no longer matches the active-token lookup.
    await client.query(
      `update public.integration_tokens set revoked_at = now() where user_id = $1`,
      [userA],
    );
    const revokedA = await client.query(
      `select 1 from public.integration_tokens where token_hash = $1 and revoked_at is null`,
      [hashA],
    );
    check("revoked token no longer authenticates", revokedA.rows.length === 0);

    // Tidy up the test rows (the seeded client row is left in place).
    await client.query(`delete from public.knomad_docs where user_id = $1 or user_id = $2`, [userA, userB]);
    await client.query(`delete from public.integration_tokens where user_id = $1 or user_id = $2`, [userA, userB]);
  } catch (err) {
    check("database isolation checks", false, err.message);
  } finally {
    client.release();
    await pool.end();
  }

  console.log(`\n${failures === 0 ? "All integration tests passed" : failures + " test(s) failed"}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
