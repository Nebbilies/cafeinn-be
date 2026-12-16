import type { Transaction } from "../../database/transaction.ts";

export async function lockLatestChallenge(tx: Transaction, email: string) {
  const [row] = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM verification_codes
    WHERE recipient_email = ${email} AND purpose = 'EMAIL_VERIFICATION'
    ORDER BY id DESC LIMIT 1 FOR UPDATE
  `;
  return row ? tx.verificationCode.findUnique({ where: { id: row.id } }) : null;
}

export function createChallenge(tx: Transaction, email: string, hash: string, now: Date, expiresAt: Date) {
  return tx.verificationCode.create({
    data: { recipientEmail: email, purpose: "EMAIL_VERIFICATION", codeHash: hash, createdAt: now, expiresAt },
    select: { id: true },
  });
}

export async function lockChallenge(tx: Transaction, id: number) {
  const [row] = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM verification_codes WHERE id = ${id} AND purpose = 'EMAIL_VERIFICATION' FOR UPDATE
  `;
  return row ? tx.verificationCode.findUnique({ where: { id: row.id } }) : null;
}

export function failChallenge(tx: Transaction, id: number) {
  return tx.verificationCode.update({ where: { id }, data: { failedAttempts: { increment: 1 } } });
}

export function expireChallenge(tx: Transaction, id: number, now: Date) {
  return tx.verificationCode.update({ where: { id }, data: { expiresAt: now } });
}
