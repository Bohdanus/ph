# King retrieval R1

PEWORK-228 adds fixed PostgreSQL query shapes, an injected read-only transport,
scoped pagination and an offline evaluation. Nothing enrolls a live reader or
changes King permissions, claims, acknowledgements or schema.

## Trusted boundary

The host supplies an authenticated runtime, a current policy-derived allowlist
of real source IDs with verified current/archive/unknown labels, and a session
verifier that revalidates the actor and policy binding in the database snapshot.
The host also supplies a private stable cursor key of at least 32 bytes. A UUID,
SQL audit label or caller-provided allowlist cannot authenticate a session.
The existing privileged SQL connector cannot supply this boundary. No live
actor-bound transport or policy enrollment has been established here.

Each fixed query binds its inputs. Source allowlists and message audience rules
apply before ranking, counting and projection. Exact IDs and codes precede
lexical hits, which use the indexed simple-language search vectors. Results
deduplicate by source and primary ID. The policy supplies archive status without
inferring it from a title. Task state and ownership are information only.
Unknown policy coverage or the 1,000-hit bound makes coverage incomplete.
The transport runs read-only repeatable-read transactions with a two-second
statement timeout. The verifier must reject changed authorization.

Search defaults to 10 rows and allows 20. Queries are limited to 256 UTF-8 bytes,
titles to 180 characters, excerpts to 512 UTF-8 bytes and the serialized header
to 8,192 bytes. Detail pages are limited to 12,288 serialized bytes and contain
all authoritative fields, including task scope, evidence and dependencies.
Reassemble in offset order and verify the SHA-256 digest of the UTF-8 JSON text
before acting. Every page rechecks scope and revision. Signed cursors bind the
actor, policy, query or record and snapshot. Restart on changes. Use
`readKingRetrieval` at the output boundary to return a bounded generic error.

Current limitations: the scope policy is refused when it lists more than 1,000
IDs in total across all sources. A live policy naming every `PEWORK` item would
therefore be rejected once there are more than 1,000, search totals cannot exceed
1,000, and the capped-result case is unreachable through a real query.
`client.search` and `client.detail` let database errors propagate unchanged; only
`readKingRetrieval` replaces them with the generic error, so a model-facing caller
must go through it.

## Evaluation and activation

The PostgreSQL fixture freezes twelve synthetic intents and compares compact
headers with complete records for the same returned IDs. It checks recall,
precision, critical omissions, excluded audiences, archive IDs, stale pages,
Unicode and serialized sizes. These fixture measurements do not establish live
retrieval quality, token savings, paid active minutes or operational latency.
Those measurements remain unknown. No model is called. R2 requires an explicit
coordinator decision based on measured ambiguity and authorized data routing.
Live activation requires an approved actor-bound runtime, verified policy,
independent review and the existing publication process.
