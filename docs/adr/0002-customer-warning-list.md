# Add a Customer warning list for competitor customers, mirroring the blacklist

**Status:** accepted

Customers store warning list status in a dedicated non-nullable `in_warning_list` boolean column with a default of `false`, mirroring the decision in [0001](0001-customer-blacklist-matching.md). The warning list flags competitor customers for informational purposes. Order matching reuses the same normalized OR matching as the blacklist (direct Customer association, or email, phone, and NIF/CIF identity data) through a shared `isOrderInCustomerList` helper parameterized by the list flag, so both lists cannot drift apart.

## Consequences

- Existing Customers are migrated with `in_warning_list = false`.
- The Orders API always exposes the live-computed `customer_in_warning_list` alongside `customer_in_black_list`.
- `/admin/customers` accepts an `in_warning_list` boolean filter and the standard update flow accepts the field, with the same validation as `in_black_list`.
- The two lists are independent: a Customer may be in neither, either, or both. Clients decide display precedence.
- Warning list status is informational and does not block checkout, Orders, payments, or fulfillment.
