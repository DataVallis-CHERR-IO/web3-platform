import { sql } from "drizzle-orm";
import type { Database } from "@cherrio/db";
import { isMissingRelation } from "./publish";

// Product Spec §2.1: an organisation has at most MAX_ACTIVE_CAMPAIGNS_PER_ORG
// campaigns in review, approved or published at the same time. A published
// campaign that has ended on chain — FAILED (below 10 % at the deadline),
// COMPLETED (all money paid out) or REJECTED (donors voted a tranche down) —
// is no longer running, so it does not take a slot (David, 2026-12-19: the
// testnet fundraisers were stuck for days behind five failed campaigns).
// SUCCEEDED, PAYING, VOTING, NEEDS_REVIEW and FROZEN still count: money is
// still moving or waiting for a decision.

export const ENDED_CHAIN_STATES = ["FAILED", "COMPLETED", "REJECTED"] as const;

type Executor = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * How many of the organisation's DEPLOYED campaigns have ended on chain.
 * Read from the indexer's `chain.campaign` view inside a savepoint; without
 * the view (indexer not deployed, local DB) nothing is freed — the limit
 * stays as strict as before, never looser.
 */
export async function endedOnChain(tx: Executor, orgId: string): Promise<number> {
  try {
    return await tx.transaction(async (sp) => {
      const rows = (await sp.execute(sql`
        select count(*)::int as n
        from app.campaigns k
        join chain.campaign c on c.address = lower(k.onchain_address)
        where k.org_id = ${orgId} and k.status = 'DEPLOYED'
          and c.state::text in (${sql.join(ENDED_CHAIN_STATES.map((s) => sql`${s}`), sql`, `)})
      `)) as unknown as { n: number }[];
      return Number(rows[0]?.n ?? 0);
    });
  } catch (e) {
    if (isMissingRelation(e)) return 0;
    throw e;
  }
}
