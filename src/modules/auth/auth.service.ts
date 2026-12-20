import { audit } from "../../common/audit/audit.ts";
import {
  lockEmployee,
  transaction,
  type Transaction,
} from "../../database/transaction.ts";
import { createHash, randomBytes } from "node:crypto";
import { ApiError } from "../../common/api-error.ts";
import {
  eligible,
  identity,
  lockedEmployee,
  lockSessionEmployee,
  memberships,
} from "./auth.repository.ts";
import { hashPassword, verifyPassword } from "./auth-password.ts";

export const absoluteMs = 12 * 3600000;
export const idleMs = 30 * 60000;
const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export async function login(identifier: string, password: string) {
  const result = await transaction(async (tx) => {
    const employee = await lockedEmployee(tx, identifier);
    const now = Date.now();
    const locked =
      employee?.lockedUntil && employee.lockedUntil.getTime() > now;
    if (
      !eligible(employee) ||
      locked ||
      !(await verifyPassword(password, employee.passwordHash))
    ) {
      if (eligible(employee) && !locked) {
        const failures = (employee.lockedUntil ? 0 : employee.failedLogins) + 1;
        await tx.employee.update({
          where: { id: employee.id },
          data: {
            failedLogins: failures,
            lockedUntil: failures >= 5 ? new Date(now + 15 * 60000) : null,
          },
        });
      }
      await audit(tx, { action: "LOGIN_FAILED", employeeId: employee?.id });
      return null;
    }
    const token = randomBytes(32).toString("hex");
    await tx.employee.update({
      where: { id: employee.id },
      data: {
        failedLogins: 0,
        lockedUntil: null,
        passwordHash: employee.passwordHash.startsWith("v1$")
          ? undefined
          : await hashPassword(password),
      },
    });
    const session = await tx.authSession.create({
      data: {
        employeeId: employee.id,
        tokenDigest: digest(token),
        expiresAt: new Date(now + absoluteMs),
      },
      select: { id: true },
    });
    await audit(tx, { action: "LOGIN_SUCCESS", employeeId: employee.id });
    return { token, staff: { ...identity(employee), sessionId: session.id } };
  });
  if (!result) throw new ApiError(401, "INVALID_CREDENTIALS");
  return result;
}
async function authorizeSession(
  tx: Transaction,
  token: string | undefined,
  permission?: string | readonly string[],
  expectedSessionId?: string,
) {
  if (!token) throw new ApiError(401, "SESSION_REQUIRED");
  const where = { tokenDigest: digest(token) };
  if (!(await lockSessionEmployee(tx, where.tokenDigest)))
    throw new ApiError(401, "SESSION_REQUIRED");
  const session = await tx.authSession.findUnique({
    where,
    include: { employee: { include: memberships } },
  });
  const now = Date.now();
  if (
    !session ||
    !eligible(session.employee) ||
    session.expiresAt.getTime() <= now ||
    session.updatedAt.getTime() + idleMs <= now
  )
    throw new ApiError(401, "SESSION_REQUIRED");
  const staff = identity(session.employee);
  if (permission) {
    const allowed =
      typeof permission === "string"
        ? staff.permissions.includes(permission)
        : permission.some((grant) => staff.permissions.includes(grant));
    if (!allowed) throw new ApiError(403, "FORBIDDEN");
  }
  if (expectedSessionId !== undefined && session.id !== expectedSessionId)
    throw new ApiError(409, "STAFF_SESSION_CHANGED");
  if (permission) await tx.authSession.update({ where, data: { updatedAt: new Date(now) } });
  return { staff, sessionId: session.id };
}

export async function authorize(
  tx: Transaction,
  token: string | undefined,
  permission?: string | readonly string[],
  expectedSessionId?: string,
) {
  const { staff } = await authorizeSession(tx, token, permission, expectedSessionId);
  return staff;
}

export async function getStaffSession(tx: Transaction, token: string) {
  const { staff, sessionId } = await authorizeSession(tx, token);
  return { ...staff, sessionId };
}
/**
 * Any-of permission check: succeeds when the caller holds at least one listed grant.
 * Session, employee eligibility, absolute expiry, and idle expiry are validated exactly as
 * in `authorize`, and idle activity is refreshed only after successful authorization.
 * An empty list authorizes nobody.
 */
export function authorizeAnyOf(
  tx: Transaction,
  token: string | undefined,
  permissions: readonly string[],
) {
  return authorize(tx, token, permissions);
}
export async function logout(token?: string) {
  if (!token) return;
  await transaction(async (tx) => {
    const where = { tokenDigest: digest(token) };
    const row = await tx.authSession.findUnique({ where });
    if (row) {
      await lockEmployee(tx, row.employeeId);
      const deleted = await tx.authSession.deleteMany({ where });
      if (deleted.count)
        await audit(tx, { action: "LOGOUT", employeeId: row.employeeId });
    }
  });
}
