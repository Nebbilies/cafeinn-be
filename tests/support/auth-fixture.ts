import type { Transaction } from "../../src/database/transaction.ts";

export function staff(permissions: string[]) {
  return {
    id: 7,
    fullName: "Floor Staff",
    status: "ACTIVE",
    deletedAt: null,
    employeeRoles: [
      {
        role: {
          name: "STAFF",
          rolePermissions: permissions.map((code) => ({ permission: { code } })),
        },
      },
    ],
  };
}

/** Minimal session transaction for authorization unit checks without a database. */
export function fakeAuthTx(
  employee: ReturnType<typeof staff> | null,
  overrides: { updatedAt?: Date; expiresAt?: Date } = {},
) {
  const session = employee && {
    employeeId: employee.id,
    updatedAt: overrides.updatedAt ?? new Date(),
    expiresAt: overrides.expiresAt ?? new Date(Date.now() + 3_600_000),
    employee,
  };
  const refreshes: Date[] = [];
  const tx = {
    $queryRaw: () => Promise.resolve(employee ? [{ id: employee.id }] : []),
    authSession: {
      findUnique: () => Promise.resolve(session),
      update: ({ data }: { data: { updatedAt: Date } }) => {
        refreshes.push(data.updatedAt);
        return Promise.resolve({});
      },
    },
  } as unknown as Transaction;
  return { tx, refreshes };
}
