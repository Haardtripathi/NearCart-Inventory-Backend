// Same rules as NearCart/backend/src/utils/phone.ts: Indian mobiles, written any usual way.
export const INDIAN_MOBILE_MESSAGE = "Enter a valid 10-digit mobile number";

function mobileDigits(value: string): string | null {
  const digits = value
    .replace(/[\s\-().]/g, "")
    .replace(/^\+?91(?=\d{10}$)/, "")
    .replace(/^0(?=\d{10}$)/, "");
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

/** How an account's phone is saved, so one number typed two ways is still one number. */
export function toAccountPhone(value: string): string | null {
  const digits = mobileDigits(value);
  return digits ? `+91${digits}` : null;
}

/** Every way an older row may hold this number, for login and "already taken" lookups. */
export function accountPhoneVariants(value: string): string[] {
  const digits = mobileDigits(value);
  return digits ? [`+91${digits}`, digits, `91${digits}`, `0${digits}`] : [value.trim()];
}
