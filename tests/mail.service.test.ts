import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import test, { type TestContext } from 'node:test';
import { readEnvironment } from '../src/config/env.ts';
import { sendMail } from '../src/modules/notifications/mail.service.ts';

const SMTP_ENV_KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_FROM', 'SMTP_USER', 'SMTP_PASS'] as const;

function withSmtpEnv(overrides: Partial<Record<(typeof SMTP_ENV_KEYS)[number], string>>, context: TestContext) {
  const previous = new Map<(typeof SMTP_ENV_KEYS)[number], string | undefined>();
  for (const key of SMTP_ENV_KEYS) {
    previous.set(key, process.env[key]);
    const nextValue = overrides[key];
    if (nextValue === undefined) delete process.env[key];
    else process.env[key] = nextValue;
  }
  context.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function handleSmtpLine(
  line: string,
  state: { receivingData: boolean },
  commands: string[],
  socket: Socket,
) {
  if (state.receivingData) {
    if (line === '.') {
      state.receivingData = false;
      socket.write('250 Queued\r\n');
    }
    return;
  }
  commands.push(line);
  const upper = line.toUpperCase();
  if (upper.startsWith('EHLO')) {
    socket.write('250-smtp.local\r\n250 AUTH PLAIN\r\n');
  } else if (upper.startsWith('AUTH')) {
    socket.write('235 Authentication successful\r\n');
  } else if (upper === 'DATA') {
    state.receivingData = true;
    socket.write('354 End with a dot\r\n');
  } else if (upper === 'QUIT') {
    socket.write('221 Bye\r\n');
  } else {
    socket.write('250 OK\r\n');
  }
}

async function startMockSmtpServer(context: TestContext) {
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write('220 smtp.local ESMTP\r\n');
    let buffer = '';
    const state = { receivingData: false };
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newlineIndex = buffer.indexOf('\r\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 2);
        handleSmtpLine(line, state, commands, socket);
        newlineIndex = buffer.indexOf('\r\n');
      }
    });
  }).listen(0, '127.0.0.1');
  context.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  await once(server, 'listening');
  return { port: (server.address() as AddressInfo).port, commands };
}

test('readEnvironment validates optional SMTP authentication pairs', () => {
  const unauthenticated = readEnvironment({});
  assert.equal(unauthenticated.SMTP_USER, undefined);
  assert.equal(unauthenticated.SMTP_PASS, undefined);

  const authenticated = readEnvironment({ SMTP_USER: '  relay-user  ', SMTP_PASS: ' secret-pass ' });
  assert.equal(authenticated.SMTP_USER, 'relay-user');
  assert.equal(authenticated.SMTP_PASS, ' secret-pass ');

  assert.throws(() => readEnvironment({ SMTP_USER: 'relay-user' }), /SMTP_USER, SMTP_PASS/);
  assert.throws(() => readEnvironment({ SMTP_PASS: 'secret-pass' }), /SMTP_USER, SMTP_PASS/);
  assert.throws(() => readEnvironment({ SMTP_USER: '   ', SMTP_PASS: 'secret-pass' }), /SMTP_USER/);
  assert.throws(() => readEnvironment({ SMTP_USER: '', SMTP_PASS: 'secret-pass' }), /SMTP_USER/);
  assert.throws(() => readEnvironment({ SMTP_USER: 'relay-user', SMTP_PASS: '' }), /SMTP_PASS/);
});

test('sendMail sends AUTH PLAIN when SMTP_USER and SMTP_PASS are configured', async (context) => {
  const server = await startMockSmtpServer(context);
  withSmtpEnv(
    {
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(server.port),
      SMTP_FROM: 'cafeinn@example.com',
      SMTP_USER: 'relay-user@example.com',
      SMTP_PASS: 'relay-secret',
    },
    context,
  );
  await sendMail({ to: 'guest@example.com', subject: 'Hello', text: 'Authenticated message' });
  const expectedToken = Buffer.from('\0relay-user@example.com\0relay-secret', 'utf8').toString('base64');
  assert.ok(server.commands.includes(`AUTH PLAIN ${expectedToken}`));
});

test('sendMail omits AUTH when SMTP_USER and SMTP_PASS are unset', async (context) => {
  const server = await startMockSmtpServer(context);
  withSmtpEnv(
    {
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(server.port),
      SMTP_FROM: 'cafeinn@example.com',
    },
    context,
  );
  await sendMail({ to: 'guest@example.com', subject: 'Hello', text: 'Local Mailpit message' });
  assert.equal(server.commands.some((command) => command.toUpperCase().startsWith('AUTH')), false);
});
