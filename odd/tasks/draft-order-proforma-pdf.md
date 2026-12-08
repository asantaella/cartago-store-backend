Objective: let admins download a proforma PDF ("Factura proforma") for an open draft order.
Branches: cartago-store-backend `feat/draft-order-proforma-pdf` (backend); cartago-ecommerce `feat/draft-order-proforma-widget` (admin widget). Delivery: two PRs, ask-on-risk.
Test runner: jest (`pnpm test` / `npx jest <path>`) in cartago-store-backend; admin-frontend checked manually.

## Specs

- S1. Request (L1): "Permitir descarga del invoice en pdf de un draft Order".
- S2. Document is a proforma: title "Factura proforma", labelled "Proforma nº D-{display_id}", no fiscal invoice number, invoice counter untouched.
- S3. Endpoint `GET /admin/cartago/draft-orders/:id/invoice`, admin only, returns `application/pdf` like `admin/orders/[id]/invoice`.
- S4. Data: draft cart loaded with `cartService.retrieveWithTotals`, adapted to the shape `OrderInvoice` expects; PDF renderer shared with orders (no duplicated generator).
- S5. Completed draft (has order) -> 409 pointing to `/admin/orders/:order_id/invoice`.
- S6. File name `Cartago4x4_proforma_D-{display_id}.pdf`, sent in `Content-Disposition`; also fix `admin/orders/[id]/invoice` to send the generated file name instead of `filename="Cartago4x4"`.
- S7. Date: `billing_address.metadata.invoice_date` when present, otherwise generation date.
- S8. Totals from the draft cart, honoring billing metadata overrides `order_taxes_total` / `order_total` with the same validation as orders.
- S9. 422 when the draft has no items; billing address falls back to shipping address; 422 when both are missing. 404 when the draft does not exist.
- S10. Footer legend "Documento sin validez fiscal"; no payment/tracking blocks (current layout has none besides invoice date/number).
- S11. Admin widget `DraftOrderActionsWidget` in zone `draft_order.details.before` in `cartago-ecommerce/apps/admin-frontend`, hidden when draft status is `completed`; file name built client-side; `invoice-downloader.ts` generalized to `downloadPdf(url, fileName)` shared by orders and drafts. Do not touch `cartago-ecommerce/apps/store-backend` (outdated copy).
- S12. Tests: backend specs for the route (200/404/409/422) and the adapter (totals, metadata override, address fallback, date); widget verified manually.

## Tasks

- T1 [S1-S10, S12] backend proforma generation + route + orders filename fix — route: inline — commit 00ec406 — status: done (RED: 8 generator + 7 route specs failing first; GREEN: full jest 388/388)
- T2 [S11] admin-frontend widget + downloader refactor — route: inline — status: done in code; manual panel check pending (cartago-ecommerce commit on feat/draft-order-proforma-widget)

## Log

- L1 (2026-12-07) User request: "Permitir descarga del invoice en pdf de un draft Order". Design settled via /grill-me rounds Q1-Q16 (all recommendations accepted; Q10 answer: "Crear branch en workspace /workspaces/cartago-ecommerce yañadir el widget" -> repo at /home/parker/workspace/cartago-ecommerce).
- L2 Routing: both units ~100-250 lines and dependent through the endpoint contract -> inline, no writer trigger.
- L3 T1 done. Verification: jest 388/388, tsc clean on touched files. Note: current PDF layout had no payment/tracking blocks, so S10 only adds the legend and proforma fields.
- L4 T2 implemented: widget + downloadPdf refactor. Checks: tsc on widget/downloader clean; `medusa-admin build` OK and bundle contains the widget. Pending: manual verification in the admin panel (S12).
