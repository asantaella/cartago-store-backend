# Amazon FBM Admin contract

[`openapi.json`](openapi.json) is the local OpenAPI **3.0.3 design contract** for the separate dashboard. Phase 1 publishes the interface; it does not install these HTTP routes, fetch Amazon data or enable live writes. JSON keeps parsing and checks dependency-free and is accepted by OpenAPI tooling.

## Check the contract

From the repository root:

```sh
node --test plugins/medusa-plugin-amazon-fbm/contract/*.test.js
```

The checks cover the 17 specified operations, local references, required grants, authentication, statuses, examples, pagination, stable sorting, idempotency, privacy and versioned activation. Every published example is checked against its schema. Negative cases exercise forbidden live-mode settings, credentials, missing versions, unsafe units, unbounded pagination and inferred billing addresses. The small test validator covers only the schema keywords used here; it is not a general-purpose OpenAPI validator or proof that runtime handlers enforce the contract.

## Consumption rules

| Boundary | Contract |
| --- | --- |
| Authentication | Medusa Admin session cookie or bearer token, **plus all** `x-required-grants`; deny by default. `manage` never implies `pii` or `read`. |
| Lists | `items`, `count`, `limit`, `offset`; limits 1–100; allowlisted `sort` values, always followed by local ID ascending. |
| Buffer edits | Product reads include the shared variant `buffer_version` for `expected_version`; unmatched offers return null and cannot be edited. |
| Pending lines | Unknown SKU or ordered quantity is null, not fabricated; flag review without inventing inventory effects. |
| Commands | Asynchronous commands require `Idempotency-Key` and return 202. Same key and payload return the same job; conflicting payload returns 409. |
| Settings | Versioned operational patches only. Credentials and destinations remain backend-only; `mode: live` requires activation preview and confirmation. |
| Personal detail | Only `/orders/{id}/customer`; authorize before fetching, `Cache-Control: no-store` on all statuses, audit only actor/time/order/outcome. Billing is always null; display “No disponible”. |
| Activation | Preview jobs expose a versioned snapshot and outstanding review lines. Confirmation requires explicit decisions; runtime must reject stale or incomplete reviews. |
| Errors | Sanitized `code`, `message`, `request_id`; never include provider payloads. |

`x-*` entries encode application requirements that OpenAPI cannot enforce itself: grants, forbidden request bodies, auditing and idempotency behavior. Runtime route and worker tests must prove these in later phases. All names, addresses and IDs in examples are synthetic.

Source of truth: [`docs/amazon-fbm-spec.md`](../../../docs/amazon-fbm-spec.md), Admin contract and delivery sequence step 1. This contract does not authorize deployment, remote credentials or live activation.
