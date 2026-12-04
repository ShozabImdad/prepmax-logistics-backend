// Domestic-order rules, applied on the server so the API stays correct no
// matter which client calls it:
//   - country is always Pakistan (sender, receiver, origin, destination)
//   - no company / email / NTN, no duties
//   - price = (base + packing + insurance) * (1 - discount% / 100)
//   - insurance amount only counts when the parcel is insured

export const PAKISTAN = "Pakistan";

export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export function computeDomesticTotal(p: {
  base: number; packing: number; insurance: number; discountPercent: number;
}): number {
  const gross = p.base + p.packing + p.insurance;
  return round2(gross * (1 - p.discountPercent / 100));
}

type ContactLike = Record<string, unknown> | undefined;

/** Strip company/email/NTN and force country = Pakistan on a domestic contact. */
export function domesticContact<T extends ContactLike>(c: T, clear = false): T {
  if (!c) return c;
  // clear = true wipes stored values (order switched from international).
  const blank = clear ? "" : undefined;
  return { ...c, company: blank, email: blank, ntn: blank, country: PAKISTAN } as T;
}
