/**
 * Energy limit for a contract update: what a dry run used plus headroom, never above the old fixed cap.
 * The node only accepts a transaction whose full energy limit the sender can pay for, so a needlessly high limit
 * rejects a transaction ("not enough funds") from an account that could easily pay its real cost.
 * State can change between the dry run and inclusion, hence 50 % + 1 000 energy of headroom.
 */
export function energyLimit(used: bigint, cap: number): bigint {
  const want = (used * 3n) / 2n + 1_000n;
  const max = BigInt(cap);
  return want > max ? max : want;
}
