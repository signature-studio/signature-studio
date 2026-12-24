export function assertVitalRoundTrip(
  saved: Buffer,
  resaved: Buffer,
  expected: { preset: string; parameters: Record<string, number> },
): void;
