import type { DemoData } from "./data-types.ts";
import type { DemoCalendar } from "./demo-calendar.ts";
import { staffGrants } from "../../src/modules/auth/auth-permissions.ts";

export function addDemoStaff(data: DemoData, { at, meta }: DemoCalendar) {
  const names = [
    "Nguyen Minh Anh",
    "Tran Bao Ngoc",
    "Le Quoc Huy",
    "Pham Thao Linh",
    "Hoang Gia Bao",
    "Vo Thanh Ha",
    "Dang Duc Minh",
    "Bui Mai Chi",
    "Do Khanh Vy",
    "Phan Tuan Kiet",
  ];
  const users = [
    "admin",
    "event01",
    "event02",
    "sales01",
    "sales02",
    "sales03",
    "sales04",
    "sales05",
    "event.sales",
    "admin.sales",
  ];
  users.forEach((username, i) => {
    data.employee.push({
      id: i + 1,
      username,
      fullName: names[i],
      email: `${username}@example.com`,
      phone: `09000000${String(i).padStart(2, "0")}`,
      failedLogins: 0,
      lockedUntil: null,
      passwordHash: "DRY_RUN_NOT_A_PASSWORD_HASH",
      status: i === 6 ? "INACTIVE" : "ACTIVE",
      deletedAt: i === 7 ? at(-2) : null,
      ...meta(),
    });
  });
  (["ADMIN", "EVENT_STAFF", "SALES_STAFF"] as const).forEach((name, i) =>
    data.role.push({ id: i + 1, name, ...meta() }),
  );
  const memberships = [[1], [2], [2], [3], [3], [3], [3], [3], [2, 3], [1, 3]];
  memberships.forEach((roles, i) =>
    roles.forEach((roleId) =>
      data.employeeRole.push({ employeeId: i + 1, roleId, createdAt: at(-30) }),
    ),
  );
  for (const role of data.role) {
    for (const code of staffGrants[role.name]) {
      const id = data.permission.length + 1;
      data.permission.push({ id, code, description: code, ...meta() });
      data.rolePermission.push({
        roleId: role.id,
        permissionId: id,
        createdAt: at(-30),
      });
    }
  }
}

export function addDemoMenu(data: DemoData, { at, meta }: DemoCalendar) {
  const menus = [
    [
      "Coffee",
      "Espresso",
      "Americano",
      "Latte",
      "Cappuccino",
      "Vietnamese iced coffee",
    ],
    [
      "Tea",
      "Peach tea",
      "Lychee tea",
      "Jasmine tea",
      "Matcha latte",
      "Oolong tea",
    ],
    [
      "Juice",
      "Orange juice",
      "Watermelon juice",
      "Apple juice",
      "Pineapple juice",
      "Lemonade",
    ],
    [
      "Bakery",
      "Croissant",
      "Cheesecake",
      "Brownie",
      "Tiramisu",
      "Banana bread",
    ],
    [
      "Food",
      "Chicken sandwich",
      "Beef sandwich",
      "Pasta",
      "Salad",
      "French fries",
    ],
    [
      "Other",
      "Mineral water",
      "Soda",
      "Hot chocolate",
      "Yogurt",
      "Seasonal smoothie",
    ],
  ];
  menus.forEach(([name, ...items], category) => {
    data.menuCategory.push({
      id: category + 1,
      name,
      description: null,
      deletedAt: null,
      ...meta(),
    });
    items.forEach((name, index) => {
      const id = category * 5 + index + 1;
      const menuStatus = id === 30 ? "DISCONTINUED" : "AVAILABLE";
      data.menuItem.push({
        id,
        categoryId: category + 1,
        name,
        description: null,
        unitPrice: 25000 + (id % 8) * 5000,
        status: id === 29 ? "OUT_OF_STOCK" : menuStatus,
        imageId: null,
        deletedAt: id === 30 ? at(-1) : null,
        ...meta(),
      });
    });
  });
}

export function addDemoVenues(data: DemoData, calendar: DemoCalendar) {
  const { meta } = calendar;
  ["Main hall", "Acoustic stage", "Garden"].forEach((name, i) =>
    data.serviceArea.push({
      id: i + 1,
      name,
      kind: i === 1 ? "ACOUSTIC" : "REGULAR",
      status: "ACTIVE",
      deletedAt: null,
      ...meta(),
    }),
  );
  addDiningTables(data, calendar);
  addStudyRooms(data, calendar);
}

function addDiningTables(data: DemoData, { at, meta }: DemoCalendar) {
  for (let id = 1; id <= 24; id++)
    data.diningTable.push({
      id,
      areaId: Math.floor((id - 1) / 8) + 1,
      code: `T${String(id).padStart(2, "0")}`,
      seats: id % 3 === 0 ? 6 : 4,
      status: id === 24 ? "INACTIVE" : "ACTIVE",
      occupancy: id <= 10 ? "OCCUPIED" : "VACANT",
      deletedAt: id === 24 ? at(-1) : null,
      ...meta(),
    });
}

function addStudyRooms(data: DemoData, { meta }: DemoCalendar) {
  for (let id = 1; id <= 6; id++)
    data.studyRoom.push({
      id,
      code: `R0${id}`,
      name: `Study room ${id}`,
      capacity: id < 4 ? 4 : 8,
      hourlyRate: 60000 + id * 10000,
      minimumDurationMinutes: 60,
      amenities: null,
      status: id === 6 ? "MAINTENANCE" : "ACTIVE",
      deletedAt: null,
      ...meta(),
    });
}
