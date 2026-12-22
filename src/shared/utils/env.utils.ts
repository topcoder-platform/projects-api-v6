/**
 * Reads a non-negative integer from an environment variable.
 *
 * @param name environment variable name
 * @returns parsed (floored) integer, or `undefined` when unset or invalid
 */
export function readOptionalNonNegativeIntEnv(
  name: string,
): number | undefined {
  const rawValue = process.env[name]?.trim();
  if (!rawValue) {
    return undefined;
  }

  const parsed = Number(rawValue);
  return Number.isFinite(parsed) && parsed >= 0
    ? Math.floor(parsed)
    : undefined;
}

/**
 * Reads a non-negative integer from an environment variable.
 *
 * Invalid, negative or missing values fall back to `defaultValue`, so the
 * variable never has to be configured.
 *
 * @param name environment variable name
 * @param defaultValue fallback value
 * @returns parsed integer or the default
 */
export function readNonNegativeIntEnv(
  name: string,
  defaultValue: number,
): number {
  return readOptionalNonNegativeIntEnv(name) ?? defaultValue;
}
