#!/usr/bin/env node
import { pickupParitySql } from '../lib/king-pickup-parity.mjs';

// Use the report itself with synthetic input relations. This remains one SELECT with no access to King rows.
const query = pickupParitySql('PEWORK-3')
  .replaceAll('public.work_items', 'fixture_cards')
  .replaceAll('public.messages', 'fixture_messages')
  .replace(
    "md5(pg_get_functiondef(to_regprocedure('public.pickup(text,text,interval)')))",
    "'19caa875364d2e51d9144948047b1bbc'"
  )
  .trimEnd()
  .replace(/;$/, '');

process.stdout.write(`with fixture_cards as (
  select code, state, attempt, title, lane, body, evidence, dependencies,
         null::uuid as owner_agent_id, 'native'::text as source
  from (values
    ('PEWORK-1', 'Review', 1, 'Dependency in review', null, 'Review prerequisite', '', array[]::text[]),
    ('PEWORK-2', 'Done', 1, 'Completed dependency', null, 'Done prerequisite', '', array[]::text[]),
    ('PEWORK-3', 'Proposed', 0, 'Review edge', null, 'P0 bounded fixture work', '', array['PEWORK-1']),
    ('PEWORK-4', 'Proposed', 0, 'Done edge', null, 'P0 bounded fixture work', '', array['PEWORK-2']),
    ('PEWORK-5', 'Proposed', 0, 'Missing edge', null, 'P0 bounded fixture work', '', array['PEWORK-99']),
    ('PEWORK-6', 'Proposed', 1, 'Prior attempt', null, 'P0 bounded fixture work', '', array[]::text[]),
    ('PEWORK-7', 'Proposed', 0, 'Oversized', null, repeat('x', 6001), '', array[]::text[]),
    ('PEWORK-8', 'Proposed', 0, 'Ordinary update', null, 'P0 bounded fixture work', '', array[]::text[]),
    ('PEWORK-9', 'Proposed', 0, 'Explicit hold', null, 'HOLD: pending decision', '', array[]::text[]),
    ('PEWORK-10', 'Proposed', 0, 'Prose', null, 'P0 Verify reserved bytes hold through settlement', '', array[]::text[]),
    ('PEWORK-11', 'Proposed', 0, 'Delivery', null, 'P0 bounded fixture work', 'already delivered at ef1023456', array[]::text[]),
    ('PEWORK-12', 'Proposed', 0, 'Prescreen', 'Kilo prescreen examples', 'P0 bounded fixture', '', array[]::text[]),
    ('PEWORK-13', 'Proposed', 0, 'Fresh', null, 'P0 bounded fixture work', '', array[]::text[])
  ) as v(code, state, attempt, title, lane, body, evidence, dependencies)
), fixture_messages as (
  select 'PEMSG-1' as code, 'PEWORK-8' as work_item_code, 'UPDATE' as kind, 'Status: unclaimed' as subject
), result as (
${query}
)
select (
  catalog_match
  and rpc_candidates = 5 and historical_docs_candidates = 7 and overlap_count = 2
  and rpc_only = 3 and historical_docs_only = 5
  and named_card @> '{"rpc_match":true,"historical_docs_match":false,"review_dependencies":["PEWORK-1"]}'::jsonb
  and mismatch_samples @> '[
    {"side":"rpc_only","code":"PEWORK-10"},
    {"side":"rpc_only","code":"PEWORK-12"},
    {"side":"historical_docs_only","code":"PEWORK-5","rpc_reason":"screened-out"},
    {"side":"historical_docs_only","code":"PEWORK-6","rpc_reason":"prior-attempt"},
    {"side":"historical_docs_only","code":"PEWORK-7","rpc_reason":"screened-out"},
    {"side":"historical_docs_only","code":"PEWORK-8","rpc_reason":"message-exclusion"},
    {"side":"historical_docs_only","code":"PEWORK-11","rpc_reason":"screened-out"}
  ]'::jsonb
) is true as matches_expected
from result;
`);
