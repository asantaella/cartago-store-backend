Amazon FBM phase 5 (local part): operational handoff runbook and an explicit, seller-bound live write gate, verified only against the mock/injected client.
Branch t3/amazon-fbm-medusa-plugin; baseline bf6d2e9; ask-on-risk, forecast ~300 authored lines. Runner: node --test (isolated PostgreSQL). No real credentials, no network, no deployment.

## Specs
S1 Live gate: "hacer que el bloqueo de `live` se pueda levantar con una configuración explícita, probándolo solo contra el mock". Assumption: the explicit configuration is `live_writes_authorized_for` (env `AMAZON_FBM_LIVE_WRITES_AUTHORIZED_FOR`) and opens activation and writes in `live` only when it equals the configured `seller_id` exactly; anything else keeps the current refusal (`live_activation_not_authorized`, `writesActive()` false, even with a tampered settings row). `mock` behavior is unchanged.
S2 Runbook: "el runbook de activación y vuelta atrás, la checklist de permisos y la retención" — covering phase 5 of docs/amazon-fbm-spec.md: "confirm seller permissions, marketplace stock sharing, baseline and audit retention … Roll back by disabling writes, draining outstanding requests and reconciling; never erase the movement ledger or replay simulations."

## Tasks
- [ ] T1 S1 inline — live write gate, tests, README/ADMIN/host config. Risk: item 2 (write guard).
- [ ] T2 S2 inline — RUNBOOK.md (passive docs).

## Log
L1 2026-12-26 user: "sí, prepara la parte local" — accepting: "Sin credenciales puedo preparar en local el runbook de activación y vuelta atrás, la checklist de permisos y la retención. También puedo hacer que el bloqueo de `live` se pueda levantar con una configuración explícita, probándolo solo contra el mock."
L2 Evidence: the gate lives in src/amazon-fbm.js writesActive() (mock only) and src/activation.js enqueue/confirm (409 in live). Tests replace service.fbmOptions, so the authorization is held outside fbmOptions. No retention or purge code exists today; the Orders 2026-01-01 detail read requests BUYER,RECIPIENT without a Restricted Data Token.
L3 T1 RED: "live activation opens only with an authorization naming the configured seller" failed on base (409 instead of 202; relabeling a live instance as mock enabled writes). GREEN after the seller-bound gate (src/amazon-fbm.js writesPermitted, src/activation.js); activation.test.js 18/18; host config test passes. Admin 409 bodies always carry the generic `conflict` code, so the test asserts status only.
L4 T2 RUNBOOK.md written. Gaps recorded there rather than fixed (no scope change): no purge or retention job; no RDT for the PII detail read; rollback cannot zero Amazon listings; orders closed during a dry-run gap are never debited at re-activation.
