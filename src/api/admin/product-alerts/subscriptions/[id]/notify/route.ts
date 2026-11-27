import { MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import ProductAlertService from "../../../../../../services/product-alert";
import { respondWithServiceError } from "../../../respond-with-error";

// POST /admin/product-alerts/subscriptions/:id/notify
// Sends the back-in-stock email to one pending subscriber of an in-stock
// variant and marks the subscription as notified.
export const POST = async (
  req: MedusaRequest,
  res: MedusaResponse,
): Promise<void> => {
  const productAlertService: ProductAlertService =
    req.scope.resolve("productAlertService");

  try {
    const subscription = await productAlertService.notifySubscriber(
      req.params.id as string,
    );

    res.status(200).json({ subscription });
  } catch (error: any) {
    respondWithServiceError(res, error, "notify subscriber");
  }
};
