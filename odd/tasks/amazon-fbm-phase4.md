# Amazon FBM phase 4 — publication and activation
Branch t3/amazon-fbm-medusa-plugin; baseline 987d026; ask-on-risk, forecast ~2500 authored lines. Runner: node --test (isolated PostgreSQL, local mock). Live activation stays blocked (phase 5 requires separate authorization).
## Specs
S1 Spec "Publication: add subscribers, polling, reconciliation, safe writes and activation. Exercise the acceptance table end to end against the mock." Rules: docs/amazon-fbm-spec.md "Publication and ordering", "Availability and oversales", "Jobs and activation".
S2 Publication: target = max(0, checkout-available − effective buffer) shared by all markets; zero while an oversale incident blocks the variant ("Publicar stock cero en todos los marketplaces vinculados"); reductions first; increases only after successful current intake, no blocking incident and a fresh remote read; compare against observed live availability; ACCEPTED is not completion — read back; on timeout read back before retrying; bounded backoff respecting 429; never import Seller Central quantities.
S3 Activation: "Al desactivar el dry-run debemos establecer un nuevo punto de partida sin ejecutar automáticamente las operaciones simuladas" — preview snapshot, explicit line decisions, stale snapshot rejected, simulations never replayed; dry-run accounted units from incident reviews are consumed at activation (no double deduction). Assumption: activation is refused in the `live` environment in this phase.
S4 Intake when active: order transitions go through the ledger inside the fenced capture; scheduled polling (orders every 5 min default, reconciliation every 30 min) only when automation is enabled; variant updates and committed ledger changes queue publication.
S5 Admin: GET/PATCH /settings (cannot enable writes directly), PATCH /variants/{id}/buffer, POST /connection/check, POST /activation/preview, POST /activation/confirm, POST /jobs/{id}/retry per contract. Phase 3 advisories: blocked offers target 0 (not null); polls with rejected orders are not "successful" for increase gating; workers recheck grants of the requesting admin.
## Tasks
T1 S2 delegated parallel (writer trigger a) client availability write + readback, mock write behaviors, outbox, publisher worker, buffer overrides route, variant subscriber. Risk 3,4,5. done 85ccfec
T2 S3-S5 delegated parallel (writer trigger a) settings, activation preview/confirm, active intake through ledger, scheduled enqueue, connection check, job retry, advisories. Risk 1,2,4. done 34b0aa5 (seam fixes inline: resolution worker re-authorizes and locks settings; scheduler test handler)
T3 S1 inline after T1+T2: wiring, end-to-end acceptance table against the mock, docs. done a340026, 96b14aa
T4 S1-S5 inline: independent verification, review, commits. in progress
## Log
L1 go
L2 Context: assistant proposed "phase 4 covers publishing stock to Amazon, scheduled polling and reconciliation, and controlled activation"; user replied "go" (2026-12-26).
L3 T1/T2 writers returned GREEN; seam fixes applied inline in 34b0aa5.
L4 T3 acceptance found defect A (order detail had empty movements; fixed in projections.order) and defect B (an unexplained Amazon drop allowed an increase before the sale was polled; fixed with per-offer observation baseline, drop_at and a publisher-queued intake). a340026.
L5 Full-suite flakiness: widened sp-api timeouts, bounded publisher retry loop, reconciliation now scheduled by elapsed interval instead of 30-minute buckets (product fix; buckets enqueued early). npm test 135/135 three consecutive runs. 96b14aa.
L6 Open points: resolving an oversale does not queue publication; publisher does not update offer sync_status/target; parked retry jobs show running; "current intake" is 15 min; active mode reported as `live`; warehouse defaults to `default`; a confirm with a ledger conflict fails as a whole; a failed publication intake is not requeued under the same key.
