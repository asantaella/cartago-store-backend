export type NifCifLabel = "NIF/CIF" | "Identificación fiscal";

/**
 * Label of the fiscal ID field, after the billing country.
 * The data itself always lives in `metadata.nif_cif`.
 */
export function getNifCifLabel(countryCode?: string | null): NifCifLabel {
  return !countryCode || countryCode.toLowerCase() === "es"
    ? "NIF/CIF"
    : "Identificación fiscal";
}
