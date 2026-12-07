import type { TransactionKind } from '../../../generated/prisma/enums.ts';

export function movementAmounts(kind: TransactionKind, amount: string) {
  const value = BigInt(amount);
  if (kind === 'COLLECTION') return { collected: value, refunded: 0n, net: value };
  return { collected: 0n, refunded: value, net: -value };
}

export function vndTotals(collected: bigint, refunded: bigint) {
  return { collected: String(collected), refunded: String(refunded), net: String(collected - refunded) };
}

export function averageVnd(total: bigint, count: number) {
  if (count === 0) return '0.00';
  const divisor = BigInt(count);
  const hundredths = (total * 100n + divisor / 2n) / divisor;
  return `${hundredths / 100n}.${String(hundredths % 100n).padStart(2, '0')}`;
}

export function itemSalesValue(quantity: number, unitPrice: number) {
  return BigInt(quantity) * BigInt(unitPrice);
}
