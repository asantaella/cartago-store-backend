import { MedusaResponse } from "@medusajs/medusa";
import { MedusaError } from "@medusajs/utils";

const STATUS_BY_ERROR_TYPE: Record<string, number> = {
  [MedusaError.Types.NOT_FOUND]: 404,
  [MedusaError.Types.NOT_ALLOWED]: 400,
};

/**
 * Maps a product alert service error to an HTTP response. Known domain errors
 * keep their message. Any error type without a mapping is logged and answered
 * with a generic 500, so internal failures never reach the admin client.
 */
export const respondWithServiceError = (
  res: MedusaResponse,
  error: any,
  action: string,
): void => {
  const mappedStatus = STATUS_BY_ERROR_TYPE[error?.type];

  if (mappedStatus === undefined) {
    console.error(`[ProductAlerts Admin] ${action} error:`, error);
    res.status(500).json({
      type: "unknown_error",
      message: "Internal server error",
    });
    return;
  }

  res.status(mappedStatus).json({
    type: error.type,
    message: error.message,
  });
};
