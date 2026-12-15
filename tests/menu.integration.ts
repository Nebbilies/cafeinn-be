import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { disconnectDatabase, getPrisma } from '../src/database/prisma.ts';
import { transaction } from '../src/database/transaction.ts';
import { hashPassword } from '../src/modules/auth/auth-password.ts';
import { resolveOrderMenuItems } from '../src/modules/menu/menu.public.ts';
import { cloudinaryStore } from '../src/modules/images/cloudinary-store.ts';
import { serve } from './support/http-fixture.ts';

function isolatedDatabaseUrl(value: string | undefined) {
  try {
    const url = new URL(value ?? '');
    if (url.protocol === 'mysql:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
        /^\/cafeinn_menu_test_[a-z0-9_]+$/.test(url.pathname) && !url.search && !url.hash) return url.href;
  } catch {
    // Parser errors may contain credentials. Report the accepted target shape below.
  }
  throw new Error('MENU_TEST_DATABASE_URL must select a fresh local cafeinn_menu_test_* database.');
}

process.env.DATABASE_URL = isolatedDatabaseUrl(process.env.MENU_TEST_DATABASE_URL);

test('menu workflow on isolated MySQL', async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);
  assert.equal(await db.employee.count(), 0, 'Use a freshly migrated, empty test database');
  assert.equal(await db.menuCategory.count(), 0);

  const password = 'Menu-test-044-A';
  const passwordHash = await hashPassword(password);
  const adminRole = await db.role.create({ data: { name: 'ADMIN', rolePermissions: {
    create: { permission: { create: { code: 'menu.manage' } } },
  } } });
  const salesRole = await db.role.create({ data: { name: 'SALES_STAFF', rolePermissions: {
    create: { permission: { create: { code: 'menu.status' } } },
  } } });
  const otherRole = await db.role.create({ data: { name: 'EVENT_STAFF' } });
  const staff = await Promise.all([['menu-admin', adminRole.id], ['menu-sales', salesRole.id], ['menu-other', otherRole.id], ['menu-admin2', adminRole.id]]
    .map(([username, roleId]) => db.employee.create({ data: {
      username: String(username), fullName: String(username), email: `${username}@example.test`, passwordHash, status: 'ACTIVE',
      employeeRoles: { create: { roleId: Number(roleId) } },
    } })));
  const base = `${await serve(createApp(), context)}/api/v1`;

  async function login(identifier: string) {
    const response = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier, password }) });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';')[0];
  }
  const [admin, sales, other, secondAdmin] = await Promise.all(staff.map((employee) => login(employee.username)));

  function request(path: string, method = 'GET', body?: unknown, cookie = admin) {
    return fetch(`${base}/menu${path}`, { method, headers: { cookie, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function json(response: Response, status: number) {
    if (response.status !== status) assert.fail(`Expected HTTP ${status}, received ${response.status}: ${await response.text()}`);
    return response.json();
  }
  const coffee = await json(await request('/categories', 'POST', { name: ' Coffee ', description: ' Beans ' }), 201);
  const tea = await json(await request('/categories', 'POST', { name: 'Tea' }), 201);

  await context.test('Admin manages categories, reserved names and count filters', async () => {
    assert.equal(coffee.name, 'Coffee');
    assert.equal(coffee.description, 'Beans');
    assert.equal(coffee.code, String(coffee.id).padStart(4, '0'));
    assert.equal((await json(await request('/categories', 'POST', { name: 'coffee' }), 409)).error.code, 'DUPLICATE_IDENTIFIER');
    assert.equal((await json(await request(`/categories/${tea.id}`, 'PATCH', { description: '  ' }), 200)).description, null);
    assert.equal((await json(await request(`/categories/${coffee.id}`), 200)).itemCount, 0);
    const page = await json(await request(`/categories?search=${coffee.code}&pageSize=1&hasItems=false`), 200);
    assert.deepEqual(page.items.map((item: { id: number }) => item.id), [coffee.id]);
    assert.equal(page.pagination.totalItems, 1);
    const beyond = await json(await request(`/categories?search=${coffee.code}&pageSize=1&page=2`), 200);
    assert.deepEqual(beyond.items, []);
    assert.equal(beyond.pagination.totalItems, 1);
    assert.equal((await request(`/categories/${tea.id}`, 'DELETE')).status, 204);
    assert.equal((await request('/categories', 'POST', { name: 'Tea' })).status, 409);
  });

  const espressoInput = { name: 'Espresso', categoryId: coffee.id, unitPrice: 0, description: 'Short' };
  const espresso = await json(await request('/items', 'POST', espressoInput), 201);

  await context.test('Sales can change stock within their grants and audit records real transitions once', async () => {
    assert.equal(espresso.unitPrice, 0);
    assert.equal(espresso.status, 'AVAILABLE');
    assert.equal((await request('/items', 'POST', { ...espressoInput, unitPrice: -1 })).status, 400);
    assert.equal((await request('/items', 'POST', { ...espressoInput, categoryId: tea.id })).status, 404);
    assert.equal((await request('/items', 'POST', { ...espressoInput, unitPrice: 4_294_967_295 })).status, 201);
    assert.equal((await request('/items', 'GET', undefined, other)).status, 403);
    assert.equal((await request('/categories', 'GET', undefined, sales)).status, 403);
    assert.equal((await request('/categories/options', 'GET', undefined, sales)).status, 200);
    assert.equal((await request(`/items/${espresso.id}`, 'PATCH', { unitPrice: 30000 }, sales)).status, 403);
    const statusPath = `/items/${espresso.id}/status`;
    assert.equal((await request(statusPath, 'PATCH', { status: 'DISCONTINUED' }, sales)).status, 403);
    assert.equal((await json(await request(statusPath, 'PATCH', { status: 'OUT_OF_STOCK' }, sales), 200)).status, 'OUT_OF_STOCK');
    assert.equal((await request(statusPath, 'PATCH', { status: 'OUT_OF_STOCK' }, sales)).status, 200);
    const list = await json(await request(`/items?categoryId=${coffee.id}&status=OUT_OF_STOCK`, 'GET', undefined, sales), 200);
    assert.deepEqual(list.items.map((item: { id: number }) => item.id), [espresso.id]);
    assert.equal((await request(statusPath, 'PATCH', { status: 'AVAILABLE' }, sales)).status, 200);
    assert.equal((await request(statusPath, 'PATCH', { status: 'DISCONTINUED' })).status, 200);
    assert.equal((await request(statusPath, 'PATCH', { status: 'AVAILABLE' }, sales)).status, 403);
    await assert.rejects(transaction((tx) => resolveOrderMenuItems(tx, [espresso.id])), { code: 'MENU_ITEM_UNAVAILABLE' });
    assert.equal((await request(statusPath, 'PATCH', { status: 'AVAILABLE' })).status, 200);
    const history = await json(await request(`/items/${espresso.id}/status-history`), 200);
    assert.equal(history.pagination.totalItems, 4);
    assert.deepEqual(history.items.map(({ before, after, employeeName }: { before: string; after: string; employeeName: string }) => [before, after, employeeName]), [
      ['DISCONTINUED', 'AVAILABLE', 'menu-admin'], ['AVAILABLE', 'DISCONTINUED', 'menu-admin'],
      ['OUT_OF_STOCK', 'AVAILABLE', 'menu-sales'], ['AVAILABLE', 'OUT_OF_STOCK', 'menu-sales'],
    ]);
    assert.equal((await json(await request(`/categories/${coffee.id}`), 200)).itemCount, 2);
    assert.equal((await json(await request(`/categories/${coffee.id}`, 'DELETE'), 409)).error.code, 'MENU_CATEGORY_IN_USE');
  });

  await context.test('the public menu reads current prices and photos and a losing upload leaves the winning image intact', async (imageTest) => {
    const dish = await json(await request('/items', 'POST', { name: 'Cacao BL050', categoryId: coffee.id, unitPrice: 45000 }), 201);
    const imagePath = `${base}/menu/items/${dish.id}/image`;
    const publicPath = `${base}/public/menu/items?search=Cacao&categoryId=${coffee.id}`;
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const removed: string[] = [];
    let notifySlow!: () => void;
    let releaseSlow!: () => void;
    const slowStarted = new Promise<void>((resolve) => { notifySlow = resolve; });
    const release = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let slowId: string | undefined;
    imageTest.mock.method(cloudinaryStore, 'upload', async (publicId: string) => {
      if (!slowId) {
        slowId = publicId;
        notifySlow();
        await release;
      }
      return `https://res.cloudinary.com/test/image/upload/v1/${publicId}.png`;
    });
    imageTest.mock.method(cloudinaryStore, 'remove', async (publicId: string) => { removed.push(publicId); });
    const upload = (cookie: string) => fetch(imagePath, { method: 'PUT', headers: { cookie, 'content-type': 'image/png' }, body: png });
    assert.equal((await upload(sales)).status, 403);
    const inFlight = upload(admin);
    try {
      await Promise.race([slowStarted, inFlight.then(() => assert.fail('Upload stopped before provider')),
        new Promise<never>((_resolve, reject) => AbortSignal.timeout(5000).addEventListener('abort', () => reject(new Error('Upload did not reach provider')), { once: true }))]);
      const winner = await json(await upload(secondAdmin), 200);
      const published = (await json(await fetch(publicPath), 200)).items;
      assert.deepEqual(published.map((item: { id: number }) => item.id), [dish.id]);
      assert.equal(published[0].unitPrice, 45000);
      assert.equal(published[0].imageUrl, winner.imageUrl);
      assert.ok(!('hasOrderHistory' in published[0]));
      releaseSlow();
      assert.equal((await json(await inFlight, 409)).error.code, 'IMAGE_CHANGED');
      assert.deepEqual(removed, [slowId]);
      assert.equal((await json(await fetch(publicPath), 200)).items[0].imageUrl, winner.imageUrl);
      assert.equal((await json(await request(`/items/${dish.id}/status`, 'PATCH', { status: 'OUT_OF_STOCK' }), 200)).status, 'OUT_OF_STOCK');
      assert.equal((await json(await fetch(publicPath), 200)).items[0].status, 'OUT_OF_STOCK');
      assert.equal((await json(await request(`/items/${dish.id}/status`, 'PATCH', { status: 'DISCONTINUED' }), 200)).status, 'DISCONTINUED');
      assert.deepEqual((await json(await fetch(publicPath), 200)).items, []);
    } finally {
      releaseSlow();
      await inFlight.catch(() => {});
    }
  });

  await context.test('price snapshots survive changes and unavailable items fail server-side', async () => {
    const shift = await db.cashierShift.create({ data: { employeeId: staff[1].id, openedAt: new Date() } });
    const order = await db.order.create({ data: { createdInShiftId: shift.id, serviceType: 'TAKEAWAY', status: 'OPEN', totalAmount: 0 } });
    async function addLine() {
      return transaction(async (tx) => {
        const [price] = await resolveOrderMenuItems(tx, [espresso.id, espresso.id]);
        return tx.orderItem.create({ data: { ...price, orderId: order.id, quantity: 1 } });
      });
    }
    const original = await addLine();
    assert.equal(original.unitPrice, 0);
    assert.equal((await request(`/items/${espresso.id}`, 'PATCH', { unitPrice: 38000 })).status, 200);
    assert.equal((await addLine()).unitPrice, 38000);
    assert.equal((await db.orderItem.findUniqueOrThrow({ where: { id: original.id } })).unitPrice, 0);
    assert.equal((await json(await request(`/items/${espresso.id}`, 'DELETE'), 409)).error.code, 'MENU_ITEM_IN_USE');
    assert.equal((await request(`/items/${espresso.id}/status`, 'PATCH', { status: 'OUT_OF_STOCK' }, sales)).status, 200);
    await assert.rejects(addLine(), { code: 'MENU_ITEM_UNAVAILABLE' });

    const temporary = await json(await request('/items', 'POST', { ...espressoInput, name: 'Temporary' }), 201);
    assert.equal((await request(`/items/${temporary.id}`, 'DELETE')).status, 204);
    await assert.rejects(transaction((tx) => resolveOrderMenuItems(tx, [temporary.id])), { code: 'MENU_ITEM_UNAVAILABLE' });
  });

  await context.test('creating a dish and deleting its category serialize', async () => {
    const category = await json(await request('/categories', 'POST', { name: 'Concurrent category' }), 201);
    const [created, deleted] = await Promise.all([
      request('/items', 'POST', { ...espressoInput, categoryId: category.id }, secondAdmin),
      request(`/categories/${category.id}`, 'DELETE'),
    ]);
    assert.ok((created.status === 201 && deleted.status === 409) || (created.status === 404 && deleted.status === 204),
      `Unexpected pair ${created.status}, ${deleted.status}`);
  });
});
