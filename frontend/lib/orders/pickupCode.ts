/*
 * The pickup code of a takeaway order: what the customer shows at the counter
 * and what the track page looks the order up by. It is made on the server, so
 * a customer can neither choose a code that is already in use nor one that is
 * easy to guess.
 */

/** Nine digits, the first of them not a zero: the shape staff and the track page expect. */
export const PICKUP_CODE_PATTERN = /^TA-[1-9]\d{8}$/;

const PICKUP_CODE_DIGITS = 9;

function randomDigits(count: number): number[] {
  const values = new Uint32Array(count);
  crypto.getRandomValues(values);
  return Array.from(values, (value) => value % 10);
}

export function createPickupCode(digits: (count: number) => number[] = randomDigits): string {
  const [leading, ...rest] = digits(PICKUP_CODE_DIGITS).map((value) => Math.abs(Math.floor(value)) % 10);

  // A leading zero would disappear wherever the code is read as a number.
  return `TA-${leading === 0 ? 1 : leading}${rest.join("")}`;
}
