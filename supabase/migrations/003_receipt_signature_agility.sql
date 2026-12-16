-- 003: relay receipts may carry crypto-agile party signatures (bloom-sig agility, version 1).
--
-- Until now each party's entry in receipts.signatures was a bare Ed25519 signature (a JSON string), and 001's
-- column check required exactly that. A party may now sign with an object instead:
--   { "signature": <Ed25519 over BLOOM-RELAY-RECEIPT-v2, the hash and the algorithm list>, "algs": [...],
--     "cosigner_keys": [...], "cosignatures": [...] }
-- (see packages/sdk/src/relay-protocol.ts). The relay verifies every entry before it stores it; this check only
-- keeps the stored shape honest: each entry is a string, or an object whose "signature" is a string and whose
-- "algs" is an array. Rows already stored are strings, so they pass unchanged; 001 itself is not edited.
--
-- Idempotent, one transaction, safe to re-run: it drops whichever check on receipts.signatures exists (001's
-- unnamed one, or this file's own) and adds this file's named check.

begin;

do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.receipts'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%signatures%'
  loop
    execute format('alter table public.receipts drop constraint %I', c.conname);
  end loop;
end $$;

-- coalesce(…, false): a missing key makes jsonb_typeof null, and a null check would pass.
alter table public.receipts add constraint receipts_signatures_shape check (coalesce(
  (jsonb_typeof(signatures -> 'buyer') = 'string'
    or (jsonb_typeof(signatures -> 'buyer') = 'object'
        and jsonb_typeof(signatures -> 'buyer' -> 'signature') = 'string'
        and jsonb_typeof(signatures -> 'buyer' -> 'algs') = 'array'))
  and
  (jsonb_typeof(signatures -> 'seller') = 'string'
    or (jsonb_typeof(signatures -> 'seller') = 'object'
        and jsonb_typeof(signatures -> 'seller' -> 'signature') = 'string'
        and jsonb_typeof(signatures -> 'seller' -> 'algs') = 'array'))
, false));

commit;
