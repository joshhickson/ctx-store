// The door on Supabase Edge Functions (plan B 1.5). Deploy with verify_jwt = false (config.toml): the door
// checks each agent's bearer key itself. SUPABASE_DB_URL is the database's main user, which switches to the
// key's lane role for every call. The keys' hashes are in keys.ts.
import postgres from 'npm:postgres@3.4.5';
import { makeHandler, type Db } from './door.ts';
import { KEYS } from './keys.ts';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 3 });

const db: Db = {
  transaction: (fn) =>
    sql.begin((t) => fn({ query: async (text, params = []) => ({ rows: await t.unsafe(text, params as never[]) }) })) as never,
};

Deno.serve(makeHandler(db, KEYS));
