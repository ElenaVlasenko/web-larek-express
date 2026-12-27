const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const backend = path.resolve(__dirname, '..');
const appPath = path.join(backend, 'dist/app.js');
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
// Removes only the container of this run with its anonymous volumes, then proves that both are gone.
const removeDatabase = (container) => {
  const mounts = JSON.parse(docker('inspect', '--format', '{{json .Mounts}}', container));
  const volumes = mounts.filter(mount => mount.Type === 'volume' && /^[0-9a-f]{64}$/.test(mount.Name)).map(mount => mount.Name);
  docker('rm', '-f', '-v', container);
  const left = docker('volume', 'ls', '-q').split('\n').filter(name => volumes.includes(name));
  assert.deepEqual(left, [], 'anonymous volumes of the test database are removed with it');
};
const waitExit = child => new Promise(resolve => child.once('exit', resolve));
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer(); server.on('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'a06-app-'));
  const container = `a06-${crypto.randomBytes(8).toString('hex')}`;
  let started = false; let app;
  try {
    docker('run', '-d', '--rm', '--pull=never', '--name', container, '-p', '127.0.0.1::27017', 'mongo:7'); started = true;
    const mongoPort = docker('port', container, '27017/tcp').split(':').pop();
    const port = await freePort(); const secret = crypto.randomBytes(32).toString('hex');
    const refreshSecret = crypto.randomBytes(32).toString('hex');
    const env = { ...process.env, PORT: String(port), DB_ADDRESS: `mongodb://127.0.0.1:${mongoPort}/a06_${crypto.randomBytes(8).toString('hex')}`,
      JWT_ACCESS_SECRET: secret, JWT_REFRESH_SECRET: refreshSecret, UPLOAD_PATH: 'assets',
      UPLOAD_PATH_TEMP: path.join(root, 'files'), UPLOAD_SIZE_LIMIT: '8B' };
    for (const [index, publicRoot] of ['src/public', 'dist/public'].map(p => path.join(backend, p)).entries()) {
      const alias = path.join(root, `alias${index}`); await fs.symlink(publicRoot, alias);
      for (const bad of [publicRoot, path.join(publicRoot, 'missing/nested'), path.join(alias, 'nested')]) {
        const child = spawn(process.execPath, [appPath], { cwd: root, env: { ...env, UPLOAD_PATH_TEMP: bad }, stdio: 'ignore' });
        assert.notEqual(await waitExit(child), 0);
      }
    }
    for (const bad of ['../assets', '/assets', 'assets/../images', 'assets?query']) {
      const child = spawn(process.execPath, [appPath], { cwd: root, env: { ...env, UPLOAD_PATH: bad }, stdio: 'ignore' });
      assert.notEqual(await waitExit(child), 0);
    }
    // Pause real writes at the adapter boundary or inject a partial file write in this child only.
    const fault = path.join(root, 'fault.cjs');
    await fs.writeFile(fault, `
      const fs = require('fs/promises');
      const products = require('node:module').createRequire(process.argv[1])('./adapters/products');
      for (const method of ['create', 'update']) {
        const save = products[method];
        products[method] = async (...args) => {
          if (require('fs').existsSync('pause')) {
            await fs.writeFile('pending', method);
            for (let i = 0; i < 500 && require('fs').existsSync('pause'); i += 1) {
              await require('node:timers/promises').setTimeout(10);
            }
          }
          return save(...args);
        };
      }
      const open = fs.open;
      fs.open = async (...args) => {
        const handle = await open(...args);
        if (args[1] === 'wx' && require('fs').existsSync('fail-write')) {
          handle.writeFile = async () => {
            await handle.write('partial');
            throw new Error('injected-public-write');
          };
        }
        return handle;
      };
    `);
    app = spawn(process.execPath, ['--require', fault, appPath], { cwd: root, env, stdio: 'ignore' });
    const base = `http://127.0.0.1:${port}`; const get = (url, opts) => fetch(base + url, opts);
    let ready = false;
    for (let i = 0; i < 150; i += 1) {
      if (await get('/product').then(res => res.status === 200).catch(() => false)) { ready = true; break; }
      if (app.exitCode !== null) break; await delay(100);
    }
    assert(ready, 'compiled app failed to start');
    const json = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const password = crypto.randomBytes(16).toString('hex');
    const registration = await get('/auth/register', json({ email: `${crypto.randomBytes(8).toString('hex')}@example.com`, password }));
    assert.equal(registration.status, 201); const { accessToken } = await registration.json(); assert(accessToken);
    const upload = async (size, authenticated) => {
      const form = new FormData(); form.append('file', new Blob([Buffer.alloc(size, 65)], { type: 'image/png' }), 'same.png');
      return get('/upload', { method: 'POST', headers: authenticated ? { Authorization: `Bearer ${accessToken}` } : {}, body: form });
    };
    assert.equal((await upload(8, false)).status, 401); assert.equal((await upload(9, true)).status, 400);
    const response = await upload(8, true); assert.equal(response.status, 201);
    const image = await response.json(); assert.match(image.fileName, /^\/assets\/[0-9a-f-]+\.png$/);
    assert.deepEqual(Object.keys(image).sort(), ['fileName', 'originalName']); assert.equal(image.originalName, 'same.png');
    assert.deepEqual(await fs.readFile(path.join(root, 'files', path.basename(image.fileName))), Buffer.alloc(8, 65));
    assert.equal((await get(image.fileName)).status, 404); assert.equal((await get(`/temp/${path.basename(image.fileName)}`)).status, 404);
    const form = new FormData();
    form.append('file', new Blob(['abc'], { type: 'image/png' }), 'ёлка.png');
    const authHeader = { Authorization: `Bearer ${accessToken}` };
    const post = (body, headers) => get('/upload', { method: 'POST', body, headers });
    const unicode = await post(form, authHeader); assert.equal(unicode.status, 201);
    const unicodeImage = await unicode.json(); assert.equal(unicodeImage.originalName, 'ёлка.png');
    assert.match(unicodeImage.fileName, /^\/assets\/[0-9a-f-]+\.png$/);
    const productResponse = await get('/product', { ...json({ title: 'Test product', category: 'test', price: 42, image }), headers: { ...authHeader, 'Content-Type': 'application/json' } });
    assert.equal(productResponse.status, 201); const product = await productResponse.json();
    const catalog = await (await get('/product')).json(); assert.equal(catalog.total, 1); assert.equal(catalog.items[0]._id, product._id);
    const order = await get('/order', json({ payment: 'card', email: 'test@example.com', phone: '1', address: 'test', total: 42, items: [product._id] }));
    assert.equal(order.status, 200); assert.equal((await order.json()).total, 42);
    assert.equal((await get('/images/Shell.png')).status, 200);
    const productPath = '/product/' + product._id;
    const write = async (url, body, status) => {
      const result = await get(url, { ...json(body), method: url === '/product' ? 'POST' : 'PATCH',
        headers: { ...authHeader, 'Content-Type': 'application/json' } });
      assert.equal(result.status, status);
      const data = await result.json();
      if (status >= 400) {
        assert.deepEqual(Object.keys(data), ['message']);
        assert.equal(typeof data.message, 'string');
        assert(!/injected-public-write|E11000|Mongo|Error|stack|cause|proc|ENOENT|validator/.test(data.message));
      }
      return data;
    };
    const checkBytes = async (url, bytes) => {
      const result = await get(url);
      assert.equal(result.status, 200);
      assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
    };
    const publicFile = item => path.join(root, 'public', item.fileName);
    const tempFile = item => path.join(root, 'files', path.basename(item.fileName));
    const uploaded = async () => {
      const result = await upload(5, true);
      assert.equal(result.status, 201);
      return result.json();
    };
    const delayedWrite = async (url, body, status) => {
      const pause = path.join(root, 'pause');
      const pending = path.join(root, 'pending');
      await fs.writeFile(pause, '');
      const request = write(url, body, status);
      try {
        for (let i = 0; i < 200 && !require('fs').existsSync(pending); i += 1) await delay(10);
        assert.equal(await fs.readFile(pending, 'utf8'), url === '/product' ? 'create' : 'update');
        await fs.unlink(pending);
        await fs.stat(publicFile(body.image));
        await assert.rejects(fs.stat(tempFile(body.image)), { code: 'ENOENT' });
        assert.equal((await get(body.image.fileName)).status, 404);
      } finally {
        await fs.unlink(pause);
        await request;
      }
      if (status >= 400) assert.equal((await get(body.image.fileName)).status, 404);
      return request;
    };
    const current = async () => (await (await get('/product')).json()).items.find(p => p._id === product._id);
    assert.deepEqual(product.image, image);
    await assert.rejects(fs.stat(tempFile(image)), { code: 'ENOENT' });
    await checkBytes(image.fileName, Buffer.alloc(8, 65));
    const patch = { price: 0, description: 'description' };
    assert.deepEqual(await write(productPath, patch, 200), { ...product, ...patch });
    const updated = { ...product, ...patch, price: null, image: unicodeImage };
    assert.deepEqual(await delayedWrite(productPath, { price: null, image: unicodeImage }, 200), updated);
    assert.deepEqual(await current(), updated);
    await checkBytes(unicodeImage.fileName, Buffer.from('abc'));
    const second = { title: 'AB', category: 'test', image: await uploaded() };
    for (const changes of [{ title: 'a' }, { title: 'a'.repeat(31) }, { title: 22 },
      { category: undefined }, { image: undefined }, { image: { fileName: image.fileName } },
      { price: -1 }, { price: '1' }]) await write('/product', { ...second, ...changes }, 400);
    const created = await delayedWrite('/product', second, 201);
    await checkBytes(second.image.fileName, Buffer.alloc(5, 65));
    assert.equal(created.price, null);
    assert.equal((await write('/product/' + created._id, { title: 'x'.repeat(30) }, 200)).title.length, 30);
    await write('/product/invalid', patch, 400);
    await write('/product/%FF', patch, 400);
    for (const body of [{ price: -1 }, { price: '0' }, { title: 'x' }, { description: null },
      { category: 1 }, { image }, { image: {} }, { _id: product._id }]) await write(productPath, body, 400);
    for (const name of ['/assets/../files/test.png', '/images/Shell.png', '/assets/' + crypto.randomUUID() + '.png']) {
      await write(productPath, { image: { ...image, fileName: name } }, 400);
    }
    const rejected = async (url, body, status) => {
      const candidate = await uploaded();
      await delayedWrite(url, { ...body, image: candidate }, status);
      await assert.rejects(fs.stat(publicFile(candidate)), { code: 'ENOENT' });
      assert.deepEqual(await current(), updated);
      await checkBytes(unicodeImage.fileName, Buffer.from('abc'));
    };
    await rejected('/product/' + crypto.randomBytes(12).toString('hex'), {}, 404);
    await rejected('/product', { title: product.title, category: 'test' }, 409);
    await rejected(productPath, { title: 'x'.repeat(30) }, 409);
    const db = await require('mongoose').createConnection(env.DB_ADDRESS).asPromise();
    try {
      await db.db.command({ collMod: 'products', validator: { title: { $ne: 'reject' } } });
      await rejected(productPath, { title: 'reject' }, 500);
      await rejected('/product', { title: 'reject', category: 'test' }, 500);
    } finally {
      await db.close();
    }
    const failed = await uploaded();
    const marker = path.join(root, 'fail-write');
    await fs.writeFile(marker, '');
    await write(productPath, { image: failed }, 500);
    await fs.unlink(marker);
    await assert.rejects(fs.stat(publicFile(failed)), { code: 'ENOENT' });
    assert.deepEqual(await fs.readFile(tempFile(failed)), Buffer.alloc(5, 65));
    assert.deepEqual(await current(), updated);
    await checkBytes(unicodeImage.fileName, Buffer.from('abc'));
    const occupied = await uploaded();
    await fs.writeFile(publicFile(occupied), 'preserve');
    await write(productPath, { image: occupied }, 400);
    assert.equal(await fs.readFile(publicFile(occupied), 'utf8'), 'preserve');
    assert.deepEqual(await current(), updated);
    app.kill();
    await waitExit(app);
    execFileSync('npm', ['run', 'build'], { cwd: backend, stdio: 'pipe' });
    app = spawn(process.execPath, [appPath], { cwd: root, env, stdio: 'ignore' });
    for (let i = 0; i < 150; i += 1) {
      if (await get('/product').then(res => res.ok).catch(() => false)) break;
      await delay(100);
    }
    assert.deepEqual(await current(), updated);
    await checkBytes(unicodeImage.fileName, Buffer.from('abc'));
    await checkBytes(second.image.fileName, Buffer.alloc(5, 65));
    await checkBytes('/images/Shell.png', await fs.readFile(path.join(backend, 'src/public/images/Shell.png')));
    console.log('product create, partial updates, CDN, rollback, rebuild and restart passed');
    const before = await fs.readdir(env.UPLOAD_PATH_TEMP);
    for (const [body, headers, expected] of [
      [form, { ...authHeader, 'Content-Type': 'multipart/form-data' }, 400],
      ['--boundary\r\n', { ...authHeader, 'Content-Type': 'multipart/form-data; boundary=boundary' }, 400],
      ['{', { 'Content-Type': 'application/json' }, 401],
    ]) {
      const result = await post(body, headers); assert.equal(result.status, expected);
      assert.deepEqual(Object.keys(await result.json()), ['message']);
    }
    assert.deepEqual(await fs.readdir(env.UPLOAD_PATH_TEMP), before);
    const mixedBody = '--abc\r\nContent-Type: image/png\r\n\r\n123\r\n--abc--\r\n';
    const mixedHeaders = { ...authHeader, 'Content-Type': 'multipart/mixed; boundary=abc' };
    const mixed = await post(mixedBody, mixedHeaders); assert.equal(mixed.status, 400);
    assert.deepEqual(Object.keys(await mixed.json()), ['message']);
    assert.deepEqual(await fs.readdir(env.UPLOAD_PATH_TEMP), before);
    const noAccess = await post(mixedBody, { 'Content-Type': 'multipart/mixed; boundary=abc' });
    assert.equal(noAccess.status, 401); assert.deepEqual(await fs.readdir(env.UPLOAD_PATH_TEMP), before);
    const malformedPublic = await get('/order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
    assert.equal(malformedPublic.status, 400);
    const preflight = await get('/upload', { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(preflight.status, 204); assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.equal((await get('/product')).status, 200);
    await delay(300);
    for (const name of ['request.log', 'error.log']) {
      const raw = await fs.readFile(path.join(root, name), 'utf8');
      for (const sensitive of [password, secret, refreshSecret, accessToken, 'injected-public-write', 'E11000', env.DB_ADDRESS]) assert(!raw.includes(sensitive));
      const statuses = raw.trim().split('\n').map(JSON.parse).map(row => row.meta.res?.statusCode ?? row.meta.status);
      for (const status of [400, 401, 404, 409, 500]) assert(statuses.includes(status));
      if (name === 'error.log') assert(statuses.every(status => status >= 400));
      if (name === 'request.log') for (const status of [200, 201]) assert(statuses.includes(status));
    }
    console.log('compiled app, isolated MongoDB, paths, public routes and logs passed');
  } finally {
    if (app && app.exitCode === null) { app.kill(); await waitExit(app); }
    if (started) removeDatabase(container); await fs.rm(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
