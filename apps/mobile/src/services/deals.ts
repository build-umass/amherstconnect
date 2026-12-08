// Where the Deals tab reads deals.

import { getSupabase } from './supabase';
import { createSupabaseDealRepository, type DealRepository } from './supabaseDealRepository';

let repository: DealRepository | null = null;

const rpc = (fn: string, args: Record<string, unknown>) => getSupabase().rpc(fn, args);

/** The students' deal reads (deal_feed, deal_details). */
export function getDealRepository(): DealRepository {
  repository ??= createSupabaseDealRepository(rpc);
  return repository;
}
