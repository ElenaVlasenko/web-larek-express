require('ts-node/register');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { uploadImage } = require('../src/use-cases/upload');
const { tempDirectoryAccess } = require('../src/adapters/files');
const tokenAdapter = require('../src/adapters/tokens').default;
const access = require('../src/middlewares/auth').default;
const uploadRoutes = require('../src/routes/upload').default;
const controller = require('../src/controllers/upload').default;
const errorHandler = require('../src/middlewares/error-handler').default;
const NotFound = require('../src/errors/not-found').default;

(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'a06-'));
  const prior = process.cwd();
  process.chdir(root);
  const { requestLogger, errorLogger } = require('../src/middlewares/logger');
  let server;
  try {
    const fakeCalls = [];
    const fake = async (bytes, ext) => { fakeCalls.push([bytes, ext]); return `generated${ext}`; };
    assert.deepEqual(await uploadImage({ bytes: Buffer.from('abc'), originalName: 'x', mimeType: 'image/png' }, fake, 'images'),
      { ok: true, fileName: '/images/generated.png', originalName: 'x' });
    assert.deepEqual(await uploadImage({ bytes: Buffer.alloc(0), originalName: 'x', mimeType: 'text/plain' }, fake, 'images'), { ok: false });
    assert.equal(fakeCalls.length, 1);
    const secret = crypto.randomBytes(32).toString('hex');
    const token = tokenAdapter('access', secret, 60).sign('123456789012345678901234');
    const expired = tokenAdapter('access', secret, -1).sign('123456789012345678901234');
    const refresh = tokenAdapter('refresh', secret, 60).sign('123456789012345678901234');
    const directory = path.join(root, 'temp');
    const storeAccess = await tempDirectoryAccess(directory, []);
    const failureDirectory = path.join(root, 'block', 'temp');
    const failureAccess = await tempDirectoryAccess(failureDirectory, []);
    const app = express();
    app.use(requestLogger);
    app.use(express.static(path.join(__dirname, '../src/public')));
    app.use('/upload', uploadRoutes(access(tokenAdapter('access', secret, 60).verify), controller(storeAccess.store, 8, 'images'), 8));
    app.use('/failure', uploadRoutes(access(tokenAdapter('access', secret, 60).verify), controller(failureAccess.store, 8, 'images'), 8));
    app.use((_req, _res, next) => next(new NotFound()));
    let capturedError;
    app.use((error, _req, _res, next) => { capturedError = error; next(error); });
    app.use(errorLogger); app.use(errorHandler);
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const send = async (options = {}) => {
      const form = new FormData();
      if (!options.missing) form.append(options.field || 'file', new Blob([options.bytes || '12345678'], { type: options.type || 'image/png' }), 'same.png');
      if (options.extra) form.append('file', new Blob(['x'], { type: 'image/png' }), 'extra.png');
      const headers = {};
      if (options.token !== null) headers.Authorization = `Bearer ${options.token === undefined ? token : options.token}`;
      if (options.cookie) headers.Cookie = `refreshToken=${refresh}`;
      const response = await fetch(`${base}${options.url || '/upload'}`, { method: 'POST', headers, body: form });
      return { status: response.status, body: await response.json() };
    };
    for (const bad of [null, 'invalid', expired, `${token}x`]) assert.equal((await send({ token: bad })).status, 401);
    assert.equal((await send({ token: null, cookie: true })).status, 401);
    await fs.access(directory);
    await fs.rmdir(failureDirectory);
    const names = new Set();
    for (const type of ['image/png', 'image/jpg', 'image/jpeg', 'image/gif', 'image/svg+xml', 'image/png']) {
      const result = await send({ type });
      assert.equal(result.status, 201); assert.deepEqual(Object.keys(result.body).sort(), ['fileName', 'originalName']);
      assert.equal(result.body.originalName, 'same.png'); assert.match(result.body.fileName, /^\/images\/[0-9a-f-]+\.(png|jpg|jpeg|gif|svg)$/);
      names.add(result.body.fileName); assert.equal(await fs.readFile(path.join(directory, path.basename(result.body.fileName)), 'utf8'), '12345678');
      assert.equal((await fetch(base + result.body.fileName)).status, 404);
      assert.equal((await fetch(base + '/temp/' + path.basename(result.body.fileName))).status, 404);
    }
    assert.equal(names.size, 6);
    for (const options of [{ bytes: '123456789' }, { type: 'text/plain' }, { missing: true }, { field: 'wrong' }, { extra: true }]) {
      const result = await send(options); assert.equal(result.status, 400); assert.deepEqual(Object.keys(result.body), ['message']);
      assert.equal((await fs.readdir(directory)).length, 6);
    }
    const malformed = await fetch(`${base}/upload`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'multipart/form-data' }, body: 'invalid',
    });
    assert.equal(malformed.status, 400); assert.deepEqual(Object.keys(await malformed.json()), ['message']);
    assert.equal(capturedError.cause.message, 'Multipart: Boundary not found');
    assert.equal((await fs.readdir(directory)).length, 6);
    const failed = await send({ url: '/failure' }); assert.equal(failed.status, 500); assert.deepEqual(Object.keys(failed.body), ['message']);
    assert.equal((await send()).status, 201);
    assert.equal((await fetch(base + '/images/Shell.png')).status, 200);
    await new Promise(resolve => setTimeout(resolve, 200));
    for (const name of ['request.log', 'error.log']) {
      const content = await fs.readFile(path.join(root, name), 'utf8');
      assert(!content.includes(secret)); assert(!content.includes(token)); assert(!content.includes(refresh));
      const rows = content.trim().split('\n').map(JSON.parse); assert(rows.length > 0);
      if (name === 'request.log') assert(rows.some(row => row.meta?.res?.statusCode === 500));
    }
    console.log('upload use-case and HTTP checks passed');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    process.chdir(prior); await fs.rm(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
