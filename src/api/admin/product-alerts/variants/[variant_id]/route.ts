import { MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import ProductAlertService from "../../../../../services/product-alert";
import { respondWithServiceError } from "../../respond-with-error";

// GET /admin/product-alerts/variants/:variant_id
// Lists the pending and notified subscribers of a variant.
export const GET = async (
  req: MedusaRequest,
  res: MedusaResponse,
): Promise<void> => {
  const productAlertService: ProductAlertService =
    req.scope.resolve("productAlertService");

  try {
    const subscribers = await productAlertService.listActiveSubscribers(
      req.params.variant_id as string,
    );

    res.status(200).json({ subscribers, count: subscribers.length });
  } catch (error: any) {
    respondWithServiceError(res, error, "list subscribers");
  }
};
