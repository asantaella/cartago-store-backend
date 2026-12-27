# Amazon FBM phase 2 — read-only integration
Branch t3/amazon-fbm-medusa-plugin; baseline 92b7729; ask-on-risk ~2200 lines. Node test, isolated PostgreSQL, local mock.
## Specs
S1 “Mock server independiente con Docker Compose.” “Cliente Amazon SP-API.” Persistent synthetic controls, authentication, pagination and bounded retry.
S2 “Consulta de pedidos y ofertas.” “Validación de SKU.” “Informes de simulación dry-run.” Scoped durable nonpersonal projections, matching and incidents. Never mutate inventory or create native orders.
S3 “Consulta protegida de datos personales.” “API administrativa” OpenAPI reads, grants, audit, noncached customer detail. No UI, activation or write integration.
All: docs/amazon-fbm-spec.md step 2 and plugins/medusa-plugin-amazon-fbm/contract/openapi.json. No live operations. Approved test seams: mock HTTP, client, orders, SKU, privacy, simulation, Admin contract.
## Tasks
T1 S1 delegated parallel independent transport and mock; done 2edfa51. Risk 2,5.
T2 S2 delegated parallel projection and dry-run module; done 617ed73. Risk 1,4.
T3 S3 delegated parallel Admin routes and read jobs; done 948e1e2. Risk 2,4.
T4 S1-S3 inline shared configuration, docs and end-to-end checks; done (closing commit).
## Log
L1 sí
L2 sí
L3 Authorized phase two and test interfaces after phase one. No real credentials or remote execution.
L4 RED/GREEN transport 11, projection 7, admin 7, integration incl Medusa scheduler and missing monetary totals. Package 46/46, Compose config valid; node:22-alpine unavailable locally, no pull. Waiting for independent verification.
L5 Independent verifier (sonnet): S1 PARTIAL (Compose not run, image absent), S2 PARTIAL, S3 FAIL. Blockers: (1) mixed-case /orders/:id/Customer bypassed PII audit; (2) no admin_cors on plugin router, preflight failed; (3) SKU missing in Medusa raised `mapping` instead of integrity incident (spec Inventory rules).
L6 Fixed inline with RED->GREEN: case-insensitive audit match, cors(admin_cors) before auth (factory reads project medusa-config), all sku_* incidents typed `integrity`. Package 48/48; verifier probe rerun: audit rows 1/1, incident type integrity, preflight 204.
L7 Open advisories (not blocking, next phase): read leases never renewed (>300 s reads loop at attempts=3); one malformed order fails the whole marketplace batch; concurrent offer jobs may commit an older observation last; unauthenticated PII attempts write unbounded null-actor audit rows; non-numeric AMAZON_FBM_DEFAULT_BUFFER becomes NaN; real SP-API field shapes unverified offline; `docker compose up` unverified (node:22-alpine not pulled).
L8 Native review (lineage review-9c6d36849f85ab14, range 92b7729..ed613ff, high via item 2) granted; risk, resilience and readability captured; reliability refused twice by gentle-ai 5.4.0 admission (contradictory schema: unknown field "evidence" vs evidence arrays required). User chose "Continuar sin reportar": candidate declined, no receipt; delivery unmanaged under ordinary policy.
