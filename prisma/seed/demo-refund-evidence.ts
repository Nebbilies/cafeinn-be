export function demoRefundImpact(refundId: number) {
  return { kind: "DEDUCTION", key: `demo-refund-${refundId}` } as const;
}
