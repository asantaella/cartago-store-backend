import { isOrderInCustomerList } from "./customer-blacklist";
import type {
  CustomerBlacklistIdentity,
  OrderBlacklistIdentity,
} from "./customer-blacklist";

export const isOrderInCustomerWarningList = (
  order: OrderBlacklistIdentity,
  warningListedCustomers: CustomerBlacklistIdentity[],
): boolean =>
  isOrderInCustomerList(order, warningListedCustomers, "in_warning_list");
