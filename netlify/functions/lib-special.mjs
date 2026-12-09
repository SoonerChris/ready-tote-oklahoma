// Limited-time special ("$10 off any package with code HOLIDAY10"). One
// copy, in packages.json under "special", read by the website popup, the
// server and the admin pages. It runs through the "ends" date (Oklahoma
// time) and then switches itself off; "starts" is optional. With a "code",
// only requests that enter it get the special; with no code, every request
// sent while it runs does.
import { SITE_URL } from "./lib-email.mjs";

export const okToday = (at = new Date()) => at.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
export const normCode = (c) => String(c || "").trim().toUpperCase();

// The special if it's running on that day, else null
export function activeSpecial(special, at = new Date()) {
  const amount = Number(special && special.amount);
  if (!special || !(amount > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(String(special.ends || ""))) return null;
  const today = okToday(at);
  if (special.starts && today < special.starts) return null;
  if (today > special.ends) return null;
  return { label: String(special.label || "Special").slice(0, 60), amount, ends: special.ends, code: normCode(special.code).slice(0, 40) };
}

// Does this request get the special? (the code it entered, if one is needed)
export function specialFor(special, promoCode) {
  if (!special) return null;
  if (special.code && normCode(promoCode) !== special.code) return null;
  return { label: special.label, amount: special.amount, ...(special.code ? { code: special.code } : {}) };
}

// Is the request's promo code just the special's code? (nothing else to check)
export const isSpecialCode = (req) => !!(req && req.special && req.special.code && normCode(req.promoCode) === req.special.code);

// "2027-01-15" -> "Jan 15"
export function endsText(ends) {
  const d = new Date(ends + "T12:00:00Z");
  return isNaN(d) ? ends : d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

// Reads packages.json; never throws (no special if the file can't be read)
export async function loadSpecial(at = new Date()) {
  try {
    const resp = await fetch(`${SITE_URL}/packages.json`, { headers: { "Cache-Control": "no-cache" } });
    if (!resp.ok) return null;
    return activeSpecial((await resp.json()).special, at);
  } catch { return null; }
}
