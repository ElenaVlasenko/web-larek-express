const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn, execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const express = require('express');
const { celebrate, Joi, Segments } = require('celebrate');
const authenticateAccess = require('../dist/middlewares/auth').default;
const { requireAccess } = require('../dist/middlewares/auth');
const errorHandler = require('../dist/middlewares/error-handler').default;
const NotFoundError = require('../dist/errors/not-found').default;
const UnauthorizedError = require('../dist/errors/unauthorized').default;
const accessGate = require('../dist/routes/access').default;
const authRoutes = require('../dist/routes/auth').default;
const productRoutes = require('../dist/routes/products').default;
const uploadRoutes = require('../dist/routes/upload').default;

const backend = path.resolve(__dirname, '..');
const appPath = path.join(backend, 'dist/app.js');
const CRLF = '\r\n';
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer(); server.on('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
const waitExit = (child) => new Promise((resolve) => child.once('exit', resolve));
const listen = (app) => new Promise((resolve) => {
  const server = app.listen(0, '127.0.0.1', () => resolve(server));
});
const close = (server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
// Removes only the container of this run with its anonymous volumes, then proves that both are gone.
const removeDatabase = (container) => {
  const mounts = JSON.parse(execFileSync('docker', ['inspect', '--format', '{{json .Mounts}}', container], { encoding: 'utf8' }));
  const volumes = mounts.filter((mount) => mount.Type === 'volume' && /^[0-9a-f]{64}$/.test(mount.Name)).map((mount) => mount.Name);
  execFileSync('docker', ['rm', '-f', '-v', container], { stdio: 'ignore' });
  const left = execFileSync('docker', ['volume', 'ls', '-q'], { encoding: 'utf8' }).split('\n').filter((name) => volumes.includes(name));
  assert.deepEqual(left, [], 'anonymous volumes of the test database are removed with it');
};
// Sends the target as given, so Express sees the path a raw client would send.
const sender = (port) => (method, target, headers = {}, body = '') => new Promise((resolve, reject) => {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const req = http.request({ host: '127.0.0.1', port, method, path: target,
    headers: { 'Content-Length': data.length, ...headers } }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => {
      const buffer = Buffer.concat(chunks);
      resolve({ status: res.statusCode, headers: res.headers, buffer, text: buffer.toString('utf8') });
    });
  });
  req.on('error', reject);
  req.end(data);
});
const tree = async (directory, relative = '') => {
  const entries = [];
  for (const name of (await fs.readdir(path.join(directory, relative))).sort()) {
    const full = path.join(directory, relative, name);
    if ((await fs.lstat(full)).isDirectory()) entries.push(...await tree(directory, path.join(relative, name)));
    else entries.push([path.join(relative, name), createHash('sha256').update(await fs.readFile(full)).digest('hex')].join(':'));
  }
  return entries;
};
const words = (alphabet, minLength, maxLength) => {
  const result = [];
  const build = (prefix, length) => {
    if (length >= minLength) result.push(prefix);
    if (length === maxLength) return;
    for (const character of alphabet) build(prefix + character, length + 1);
  };
  build('', 0);
  return result;
};

test('the access middleware verifies the token once, attaches the payload and fails closed', async () => {
  const verified = [];
  const id = 'a'.repeat(24);
  let failure = null;
  const verify = (token) => {
    verified.push(token);
    if (failure) throw failure;
    return token === 'good-token' ? { id } : null;
  };
  const access = authenticateAccess(verify);
  const profile = (req, res) => res.json({ auth: req.auth });
  const needs = (name) => celebrate({ [Segments.HEADERS]: Joi.object({ [name]: Joi.string().required() }).unknown() }, { convert: false });
  const app = express();
  app.get('/profile', access, profile);
  app.get('/headers', access, needs('content-type'), profile);
  app.get('/twice', access, access, needs('x-test'), profile);
  app.get('/alone', requireAccess, profile);
  app.use((_req, _res, next) => next(new NotFoundError()));
  app.use(errorHandler);
  const server = await listen(app);
  try {
    const send = sender(server.address().port);
    const denied = [undefined, '', 'Bearer', 'Bearer ', 'good-token', 'Basic good-token', 'Bearer good-token other',
      'Bearer  good-token', 'Bearer unknown', 'bearer'];
    for (const value of denied) {
      const response = await send('GET', '/profile', value === undefined ? {} : { Authorization: value });
      assert.equal(response.status, 401, String(value));
      assert.deepEqual(JSON.parse(response.text), { message: 'Необходима авторизация' });
    }
    // Only a well-formed header reaches the verifier, with the token alone.
    assert.deepEqual(verified.splice(0), ['unknown']);
    const accepted = await send('GET', '/profile', { Authorization: 'Bearer good-token' });
    assert.equal(accepted.status, 200);
    assert.deepEqual(JSON.parse(accepted.text), { auth: { _id: id } });
    for (const scheme of ['bearer', 'BEARER']) {
      assert.equal((await send('GET', '/profile', { Authorization: `${scheme} good-token` })).status, 200);
    }
    assert.deepEqual(verified.splice(0), ['good-token', 'good-token', 'good-token']);
    // A failing verifier is a server failure, not missing access.
    failure = new Error('injected verifier failure');
    const broken = await send('GET', '/profile', { Authorization: 'Bearer good-token' });
    assert.equal(broken.status, 500);
    assert.deepEqual(JSON.parse(broken.text), { message: 'Внутренняя ошибка сервера' });
    failure = null;
    assert.equal((await send('GET', '/profile', { Authorization: 'Bearer good-token' })).status, 200);
    // Without an earlier admission the route stays closed.
    for (let i = 0; i < 2; i += 1) {
      const closed = await send('GET', '/alone');
      assert.equal(closed.status, 401);
      assert.deepEqual(JSON.parse(closed.text), { message: 'Необходима авторизация' });
    }
    // The request headers stay available to later celebrate checks and to a repeated check.
    const bearer = { Authorization: 'Bearer good-token' };
    const checked = await send('GET', '/headers', { ...bearer, 'Content-Type': 'application/json' });
    assert.equal(checked.status, 200);
    assert.deepEqual(JSON.parse(checked.text), { auth: { _id: id } });
    const unchecked = await send('GET', '/headers', bearer);
    assert.equal(unchecked.status, 400);
    assert.deepEqual(JSON.parse(unchecked.text), { message: 'Некорректный запрос' });
    const repeated = await send('GET', '/twice', { ...bearer, 'X-Test': '1' });
    assert.equal(repeated.status, 200);
    assert.deepEqual(JSON.parse(repeated.text), { auth: { _id: id } });
    assert.deepEqual(verified.splice(0), new Array(6).fill('good-token'));
    console.log('access middleware with a fake verifier passed');
  } finally {
    await close(server);
  }
});

test('the gate answers exactly what the protected routes serve, and routes stay closed without it', async () => {
  const reached = [];
  const admit = (name) => (_req, _res, next) => { reached.push(name); next(); };
  const reply = (name) => (req, res) => { reached.push(name); res.json({ reached: name }); };
  const controllers = Object.fromEntries(['upload', 'getCurrentUser', 'refreshAccessToken', 'logout', 'register', 'login',
    'list', 'create', 'update', 'remove'].map((name) => [name, reply(name)]));
  // The mounts and their order follow app.ts.
  const compose = (gate, guards) => {
    const app = express();
    if (gate) app.use(gate);
    app.use('/upload', uploadRoutes(guards.upload, controllers.upload, 8));
    app.use(express.json());
    app.use(cookieParser());
    app.use('/auth', authRoutes(controllers, { access: guards.user, refresh: guards.token, logout: guards.logout }));
    app.use('/product', productRoutes(controllers, guards.product));
    app.use((_req, _res, next) => next(new NotFoundError()));
    app.use(errorHandler);
    return app;
  };
  const marking = { upload: admit('upload'), user: admit('user'), product: admit('product'), token: admit('token'), logout: admit('logout') };
  const strict = { upload: requireAccess, user: requireAccess, product: requireAccess, token: admit('token'), logout: admit('logout') };
  const closed = await listen(compose(accessGate((_req, _res, next) => {
    reached.push('gate');
    next(new UnauthorizedError('gate'));
  }), marking));
  const open = await listen(compose(accessGate((req, _res, next) => {
    req.auth = { _id: 'a'.repeat(24) };
    next();
  }), marking));
  const bare = await listen(compose(null, strict));
  try {
    const gates = sender(closed.address().port);
    const serves = sender(open.address().port);
    const unguarded = sender(bare.address().port);
    const GATED = '{"message":"gate"}';
    const UNDECODABLE = '{"message":"Некорректный путь"}';
    const DENIED = '{"message":"Необходима авторизация"}';
    let gatedCount = 0;
    let compared = 0;
    const compare = async (method, target, headers = {}, body = '') => {
      reached.length = 0;
      const rejected = await gates(method, target, headers, body);
      // HEAD answers carry no body; the gate is the only source of 401 here.
      const gated = rejected.status === 401 && (method === 'HEAD' || rejected.text === GATED);
      reached.length = 0;
      const served = await serves(method, target, headers, body);
      const protectedRoute = reached.filter((name) => ['upload', 'user', 'product'].includes(name));
      // Express answers for the routes that declare the parameter when it cannot be decoded.
      const undecodable = target.startsWith('/product/') && ['PATCH', 'DELETE'].includes(method)
        && served.status === 400 && served.text === UNDECODABLE;
      assert.equal(gated, protectedRoute.length > 0 || undecodable, `${method} ${target}: gate ${gated}, route ${reached}, ${served.status} ${served.text}`);
      assert(protectedRoute.length <= 1, `${method} ${target}: ${reached}`);
      if (protectedRoute.length > 0) {
        reached.length = 0;
        // A token that nobody verified is no admission.
        const lonely = await unguarded(method, target, { ...headers, Authorization: 'Bearer unverified' }, body);
        assert.equal(lonely.status, 401, `${method} ${target} without the gate`);
        if (method !== 'HEAD') assert.equal(lonely.text, DENIED);
        assert.deepEqual(reached, [], `${method} ${target}: handler ran without access`);
      }
      if (gated) gatedCount += 1;
      compared += 1;
    };
    // Every path of up to six characters over separators and valid and invalid escapes.
    const escapes = ['a', '/', '%', 'F'];
    for (const suffix of [...words(escapes, 1, 4), ...words(['a', '/'], 5, 6)]) {
      for (const method of ['PATCH', 'DELETE', 'POST', 'GET', 'PUT']) await compare(method, `/product${suffix}`);
    }
    for (const suffix of words(escapes, 0, 4)) {
      for (const method of ['GET', 'HEAD', 'POST', 'PATCH']) await compare(method, `/auth${suffix}`);
      for (const method of ['POST', 'GET', 'DELETE']) await compare(method, `/upload${suffix}`);
    }
    // Case, trailing slash and a repeated separator match the same routes on both sides.
    for (const [method, target] of [['PATCH', '/Product/a'], ['DELETE', '/PRODUCT/a/'], ['POST', '/Product/'],
      ['GET', '/AUTH/USER/'], ['HEAD', '/auth/USER'], ['POST', '/UPLOAD/'], ['PATCH', '/product//a'], ['DELETE', '/product//a/']]) {
      await compare(method, target);
    }
    assert(gatedCount > 100, `only ${gatedCount} requests were answered by the gate`);
    // The gate answers before the body is parsed and before a path parameter is decoded.
    const [headers, body] = [{ 'Content-Type': 'multipart/form-data; boundary=a10' }, `--a10${CRLF}`];
    for (const [method, target, sent, payload] of [
      ['POST', '/upload', headers, body],
      ['GET', '/auth/user', { 'Content-Type': 'application/json' }, '{'],
      ['POST', '/PRODUCT/', { 'Content-Type': 'application/json' }, '{'],
      ['PATCH', '/product/%FF', { 'Content-Type': 'application/json' }, '{"price":7}'],
      ['PATCH', '/product//x', { 'Content-Type': 'application/json' }, '{'],
      ['DELETE', '/product/%FF', {}, ''],
    ]) {
      const response = await gates(method, target, sent, payload);
      assert.equal(response.status, 401, `${method} ${target}`);
      assert.equal(response.text, GATED);
    }
    console.log(`gate and route patterns agree on ${gatedCount} protected and ${compared - gatedCount} other requests`);
  } finally {
    await close(closed);
    await close(open);
    await close(bare);
  }
});

test('the compiled app admits five routes by access before data and files, with isolated MongoDB', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'a10-app-'));
  const container = `a10-${randomBytes(8).toString('hex')}`;
  let started = false;
  let app;
  let db;
  try {
    execFileSync('docker', ['run', '-d', '--rm', '--pull=never', '--name', container,
      '-p', '127.0.0.1::27017', 'mongo:7'], { stdio: 'ignore' });
    started = true;
    const mongoPort = execFileSync('docker', ['port', container, '27017/tcp'], { encoding: 'utf8' })
      .trim().split(':').pop();
    const port = await freePort();
    const secret = randomBytes(32).toString('hex');
    const refreshSecret = randomBytes(32).toString('hex');
    const address = `mongodb://127.0.0.1:${mongoPort}/a10_app_${randomBytes(6).toString('hex')}`;
    // Uploads, the public catalog and the cron target all live in this run's directory.
    // Token lifetimes come from here too, so the cookie checks do not depend on the environment.
    const env = {
      ...process.env, PORT: String(port), DB_ADDRESS: address,
      JWT_ACCESS_SECRET: secret, JWT_REFRESH_SECRET: refreshSecret, UPLOAD_PATH: 'assets',
      UPLOAD_PATH_TEMP: path.join(root, 'files'), UPLOAD_SIZE_LIMIT: '8B',
      AUTH_ACCESS_TOKEN_EXPIRY: '10m', AUTH_REFRESH_TOKEN_EXPIRY: '7d',
    };
    app = spawn(process.execPath, [appPath], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    app.stdout.on('data', () => {});
    app.stderr.on('data', (chunk) => { stderr += chunk; });
    const probe = sender(port);
    let ready = false;
    for (let i = 0; i < 150; i += 1) {
      if (await probe('GET', '/product').then((res) => res.status === 200).catch(() => false)) { ready = true; break; }
      if (app.exitCode !== null) break;
      await delay(100);
    }
    assert(ready, 'compiled app failed to start');
    const startupOutput = stderr;
    let requests = 1;
    let failures = 0;
    const raw = (...args) => { requests += 1; return probe(...args); };
    // Every answer must be exactly one JSON document. A failed check names the
    // request only: an answer may carry tokens, and a parser error quotes its input.
    const answer = async (method, target, headers = {}, body = '') => {
      const response = await raw(method, target, headers, body);
      let parsed = null;
      try { parsed = JSON.parse(response.text); } catch { parsed = null; }
      assert.ok(parsed && typeof parsed === 'object', `${method} ${target} is not one JSON object`);
      return { status: response.status, body: parsed, headers: response.headers, cookie: response.headers['set-cookie'] };
    };
    // A failed check reports the names of the fields, never the answer itself.
    const expectFailure = (response, code, message) => {
      failures += 1;
      assert.equal(response.status, code, `answered fields: ${Object.keys(response.body).join(', ')}`);
      assert.deepEqual(Object.keys(response.body), ['message']);
      assert.equal(typeof response.body.message, 'string');
      if (message) assert.equal(response.body.message, message);
      assert(!/injected|Mongo|Error|stack|cause|proc|EIO|ENOENT|assets|images|Bearer/.test(response.body.message));
    };
    db = await mongoose.createConnection(address).asPromise();
    // A hash, because the dump holds password hashes and session tokens.
    const snapshot = async () => {
      const names = (await db.db.listCollections().toArray()).map((collection) => collection.name)
        .filter((name) => !name.startsWith('system.')).sort();
      const state = [];
      for (const name of names) state.push([name, await db.db.collection(name).find({}).sort({ _id: 1 }).toArray()]);
      state.push(await tree(env.UPLOAD_PATH_TEMP), await tree(path.join(root, 'public')));
      return createHash('sha256').update(JSON.stringify(state)).digest('hex');
    };
    // The comparison is reported as a fact: a hash is derived from a dump that
    // holds password hashes and session tokens, and it does not belong in a message.
    const unchanged = async (label, action) => {
      const before = await snapshot();
      await action();
      assert.ok(await snapshot() === before, `${label} changed the database or the files`);
    };

    const json = (body, headers = {}) => [{ ...headers, 'Content-Type': 'application/json' }, JSON.stringify(body)];
    const password = randomBytes(16).toString('hex');
    const email = `${randomBytes(8).toString('hex')}@example.com`;
    const registration = await answer('POST', '/auth/register', ...json({ email, password, name: 'Админ' }));
    assert.equal(registration.status, 201);
    const accessToken = registration.body.accessToken;
    const cookieOf = (response) => /refreshToken=([^;]+)/.exec(String(response.cookie ?? ''))?.[1];
    // A cookie for a message: its value is replaced, its name and attributes stay.
    const cookieWithoutValue = (response) => {
      const text = String(response.cookie?.[0] ?? '');
      const first = /^([^=;]+)=([^;]*)/.exec(text);
      if (!first) return '<no cookie>';
      return `${first[1]}=${first[2] ? '<token>' : ''}${text.slice(first[0].length)}`;
    };
    const refreshToken = cookieOf(registration);
    const bearer = { Authorization: `Bearer ${accessToken}` };
    const withToken = (value, headers = {}) => {
      if (value === null) return { ...headers, Cookie: `refreshToken=${refreshToken}` };
      return value === undefined ? headers : { ...headers, Authorization: value };
    };
    const mint = (payload, key, audience, expiresIn = 60) => jwt.sign(payload, key, {
      algorithm: 'HS256', audience, expiresIn,
    });
    // Every cause of rejection on its own; the signed ones carry a real identifier.
    const tokens = {
      absent: undefined, empty: '', schemeless: accessToken, basic: `Basic ${accessToken}`,
      garbage: 'Bearer not-a-token',
      tampered: `Bearer ${accessToken.slice(0, -4)}${accessToken.endsWith('aaaa') ? 'bbbb' : 'aaaa'}`,
      expired: `Bearer ${mint({ _id: jwt.decode(accessToken)._id }, secret, 'access', -1)}`,
      foreign: `Bearer ${mint({ _id: jwt.decode(accessToken)._id }, refreshSecret, 'access')}`,
      audience: `Bearer ${mint({ _id: jwt.decode(accessToken)._id }, secret, 'refresh')}`,
      payload: `Bearer ${mint({}, secret, 'access')}`,
      refresh: `Bearer ${refreshToken}`,
      cookie: null,
    };
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const part = (bytes, type = 'image/png') => Buffer.concat([
      Buffer.from(`--a10${CRLF}Content-Disposition: form-data; name="file"; filename="same.png"${CRLF}Content-Type: ${type}${CRLF}${CRLF}`),
      bytes, Buffer.from(`${CRLF}--a10--${CRLF}`),
    ]);
    const multipart = (bytes, type) => [{ 'Content-Type': 'multipart/form-data; boundary=a10' }, part(bytes, type)];
    const upload = async () => {
      const [headers, body] = multipart(png);
      const response = await answer('POST', '/upload', { ...headers, ...bearer }, body);
      assert.equal(response.status, 201);
      return response.body;
    };
    const fresh = () => `Товар ${randomBytes(4).toString('hex')}`;
    const create = async (extra = {}) => {
      const response = await answer('POST', '/product', ...json({ title: fresh(), category: 'софт-скил', price: 42, ...extra, image: await upload() }, bearer));
      assert.equal(response.status, 201);
      return response.body;
    };
    const kept = await create({ description: 'Описание' });
    const spare = await create();
    // Valid inputs: each would move a file, change or delete a product if it were accepted.
    const pending = await upload();
    const attempts = [
      ['profile', 'GET', ['/auth/user', {}, '']],
      ['profile with a malformed body', 'GET', ['/auth/user', { 'Content-Type': 'application/json' }, '{']],
      ['upload', 'POST', ['/upload', ...multipart(png)]],
      ['malformed upload', 'POST', ['/upload', { 'Content-Type': 'multipart/form-data; boundary=a10' }, `--a10${CRLF}`]],
      ['create', 'POST', ['/product', ...json({ title: fresh(), category: 'софт-скил', image: pending })]],
      ['create with malformed JSON', 'POST', ['/product', { 'Content-Type': 'application/json' }, '{']],
      ['create with invalid data', 'POST', ['/product', ...json({ title: 'x' })]],
      ['update', 'PATCH', [`/product/${kept._id}`, ...json({ price: 7 })]],
      ['update with an image', 'PATCH', [`/product/${kept._id}`, ...json({ image: pending })]],
      ['update with malformed JSON', 'PATCH', [`/product/${kept._id}`, { 'Content-Type': 'application/json' }, '{']],
      ['update with an invalid escape', 'PATCH', ['/product/%FF', ...json({ price: 7 })]],
      ['update with an invalid identifier', 'PATCH', ['/product/not-an-id', ...json({ price: 7 })]],
      ['delete', 'DELETE', [`/product/${spare._id}`, {}, '']],
      ['delete with an invalid escape', 'DELETE', ['/product/%FF', {}, '']],
      ['delete with an invalid identifier', 'DELETE', ['/product/not-an-id', {}, '']],
    ];
    for (const [kind, value] of Object.entries(tokens)) {
      for (const [label, method, [target, headers, body]] of attempts) {
        await unchanged(`${label} with ${kind}`, async () => {
          const response = await answer(method, target, withToken(value, headers), body);
          expectFailure(response, 401, 'Необходима авторизация');
        });
      }
      await unchanged(`HEAD profile with ${kind}`, async () => {
        failures += 1;
        const head = await raw('HEAD', '/auth/user', withToken(value));
        assert.equal(head.status, 401);
        assert.equal(head.text, '');
      });
    }

    const profile = { user: { email, name: 'Админ' }, success: true };
    assert.deepEqual((await answer('GET', '/auth/user', bearer)).body, profile);
    const id = kept._id;
    const bothWays = async (method, target, [headers, body], check) => {
      await unchanged(`${method} ${target} without access`, async () => {
        expectFailure(await answer(method, target, headers, body), 401, 'Необходима авторизация');
      });
      const response = await answer(method, target, { ...headers, ...bearer }, body);
      check(response);
      return response;
    };
    const ok = (code) => (response) => assert.equal(response.status, code);
    // Express matches these like the canonical paths, so access is required and enough for all.
    assert.deepEqual((await bothWays('GET', '/AUTH/USER/', [{}, ''], ok(200))).body, profile);
    assert.deepEqual((await bothWays('GET', '/auth/user?x=1', [{}, ''], ok(200))).body, profile);
    const head = await raw('HEAD', '/auth/user', bearer);
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
    const slashImage = await bothWays('POST', '/UPLOAD/', multipart(png), ok(201));
    assert.match(slashImage.body.fileName, /^\/assets\/[0-9a-f-]{36}\.png$/);
    const upper = (await bothWays('POST', '/PRODUCT', json({ title: fresh(), category: 'test', image: slashImage.body }), ok(201))).body;
    await bothWays('POST', '/product/', json({ title: fresh(), category: 'test', image: await upload() }), ok(201));
    // The identifier with its first character percent-encoded.
    const encoded = `%${upper._id.charCodeAt(0).toString(16)}${upper._id.slice(1)}`;
    for (const target of [`/Product/${upper._id}/`, `/product//${upper._id}`, `/product/${encoded}`, `/product/${upper._id.toUpperCase()}?x=1`]) {
      const response = await bothWays('PATCH', target, json({ price: 0 }), ok(200));
      assert.deepEqual(response.body, { ...upper, price: 0 });
    }
    for (const target of [(product) => `/product/${product._id}/`, (product) => `/PRODUCT/${product._id}`]) {
      const product = await create();
      const response = await bothWays('DELETE', target(product), [{}, ''], ok(200));
      assert.deepEqual(response.body, product);
    }
    // Malformed bodies and escapes on the same paths are answered by access first too.
    for (const [method, target] of [['POST', '/PRODUCT/'], ['PATCH', `/Product/${upper._id}/`], ['PATCH', '/product//x'],
      ['PATCH', '/product/%FF/'], ['PATCH', '/product/%'], ['DELETE', '/product/%FF/'], ['GET', '/AUTH/USER/'], ['POST', '/UPLOAD/']]) {
      await unchanged(`${method} ${target} with a malformed request`, async () => {
        expectFailure(await answer(method, target, { 'Content-Type': 'application/json' }, '{'), 401, 'Необходима авторизация');
      });
    }
    // Access is answered while the client is still sending the body.
    const unfinished = async (method, target, headers) => {
      await unchanged(`${method} ${target} with an unfinished body`, async () => {
        requests += 1;
        failures += 1;
        const status = await new Promise((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port, method, path: target,
            headers: { ...headers, 'Content-Length': '100000' } }, (res) => {
            res.resume();
            res.on('end', () => { clearTimeout(timer); req.destroy(); resolve(res.statusCode); });
          });
          const timer = setTimeout(() => { req.destroy(); reject(new Error(`${method} ${target} waited for the body`)); }, 5000);
          req.on('error', (error) => { clearTimeout(timer); reject(error); });
          req.write('{"title":"unfinished');
        });
        assert.equal(status, 401);
      });
    };
    await unfinished('POST', '/product', { 'Content-Type': 'application/json' });
    await unfinished('PATCH', `/product/${kept._id}`, { 'Content-Type': 'application/json' });
    await unfinished('POST', '/upload', { 'Content-Type': 'multipart/form-data; boundary=a10' });
    await unfinished('DELETE', '/product/%FF', {});
    // A caller with access gets the data, file and identifier checks.
    expectFailure(await answer('POST', '/product', ...json({ title: 'x' }, bearer)), 400, 'Некорректный запрос');
    expectFailure(await answer('POST', '/product', { ...bearer, 'Content-Type': 'application/json' }, '{'), 400, 'Некорректный JSON');
    expectFailure(await answer('POST', '/product', ...json({ title: kept.title, category: 'test', image: pending }, bearer)), 409, 'Товар с таким названием уже существует');
    const outside = { fileName: '/assets/../files/x.png', originalName: 'x.png' };
    expectFailure(await answer('POST', '/product', ...json({ title: fresh(), category: 'test', image: outside }, bearer)), 400, 'Некорректное изображение');
    expectFailure(await answer('PATCH', `/product/${'f'.repeat(24)}`, ...json({ price: 1 }, bearer)), 404, 'Товар не найден');
    for (const changes of [{ title: 'x' }, { price: -1 }, { price: '1' }, { _id: kept._id }]) {
      expectFailure(await answer('PATCH', `/product/${kept._id}`, ...json(changes, bearer)), 400, 'Некорректный запрос');
    }
    expectFailure(await answer('PATCH', '/product/not-an-id', ...json({ price: 1 }, bearer)), 400, 'Некорректный запрос');
    expectFailure(await answer('PATCH', '/product/%FF', ...json({ price: 1 }, bearer)), 400, 'Некорректный путь');
    expectFailure(await answer('PATCH', `/product/${kept._id}`, { ...bearer, 'Content-Type': 'application/json' }, '{'), 400, 'Некорректный JSON');
    expectFailure(await answer('DELETE', '/product/not-an-id', bearer), 400, 'Некорректный запрос');
    expectFailure(await answer('DELETE', '/product/%FF', bearer), 400, 'Некорректный путь');
    expectFailure(await answer('DELETE', `/product/${'f'.repeat(24)}`, bearer), 404, 'Товар не найден');
    expectFailure(await answer('GET', '/auth/user', { ...bearer, 'Content-Type': 'application/json' }, '{'), 400, 'Некорректный JSON');
    // A rejected upload of a known caller leaves no file behind.
    const leftover = await upload();
    for (const [label, headers, body] of [
      ['type', ...multipart(Buffer.from('text'), 'text/plain')],
      ['size', ...multipart(Buffer.concat([png, png]))],
      ['syntax', { 'Content-Type': 'multipart/form-data' }, 'invalid'],
      ['missing file', { 'Content-Type': 'multipart/form-data; boundary=a10' }, `--a10${CRLF}--a10--${CRLF}`],
      ['content type', { 'Content-Type': 'application/json' }, '{}'],
    ]) {
      await unchanged(`upload rejected by ${label}`, async () => {
        expectFailure(await answer('POST', '/upload', { ...bearer, ...headers }, body), 400,
          label === 'content type' ? 'Некорректный запрос' : 'Некорректный файл');
      });
    }
    assert.deepEqual(await fs.readdir(env.UPLOAD_PATH_TEMP), [path.basename(leftover.fileName)]);

    // Unknown routes stay unknown with and without access.
    for (const value of [undefined, accessToken]) {
      for (const [method, target] of [['GET', `/product/${id}`], ['PUT', `/product/${id}`], ['PATCH', '/product'], ['PATCH', '/product/'],
        ['DELETE', '/product'], ['POST', `/product/${id}`], ['PATCH', `/product/${id}/extra`], ['DELETE', '/product/a/b'],
        ['GET', '/upload'], ['DELETE', '/upload/'], ['POST', '/auth/user'], ['PATCH', '/auth/user'], ['PUT', '/UPLOAD'],
        ['POST', '/auth/logout'], ['PATCH', '/order'], ['GET', '/nope']]) {
        expectFailure(await answer(method, target, withToken(value)), 404, 'Маршрут не найден');
      }
    }

    // Without access: catalog, image, order, registration, login, refresh and logout.
    const catalog = await answer('GET', '/product');
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.total, catalog.body.items.length);
    assert.deepEqual(catalog.body.items.find((item) => item._id === id), kept);
    const shell = await fs.readFile(path.join(backend, 'dist/public/images/Shell.png'));
    const bytesOf = async (target, bytes) => {
      const response = await raw('GET', target);
      assert.equal(response.status, 200);
      assert.deepEqual(response.buffer, bytes);
    };
    await bytesOf('/images/Shell.png', shell);
    await bytesOf(kept.image.fileName, png);
    const order = await answer('POST', '/order', ...json({ payment: 'card', email: 'test@example.com', phone: '1', address: 'test', total: 42, items: [id] }));
    assert.equal(order.status, 200);
    assert.deepEqual(Object.keys(order.body).sort(), ['id', 'total']);
    assert.equal(order.body.total, 42);
    expectFailure(await answer('POST', '/order', ...json({ payment: 'card', email: 'test@example.com', phone: '1', address: 'test', total: 41, items: [id] })), 400, 'Неверная сумма заказа');
    const second = await answer('POST', '/auth/register', ...json({ email: `${randomBytes(8).toString('hex')}@example.com`, password }));
    assert.equal(second.status, 201);
    assert.deepEqual(second.body.user, { email: second.body.user.email, name: 'Ё-мое' });
    const login = await answer('POST', '/auth/login', ...json({ email, password }));
    assert.equal(login.status, 200);
    assert.deepEqual(login.body.user, profile.user);
    // Tokens and cookies are checked through facts and messages without values:
    // a failing run must not print them.
    assert.ok(/^refreshToken=<token>; Max-Age=604800; Path=\/; Expires=.+GMT; HttpOnly; SameSite=Lax$/.test(cookieWithoutValue(login)),
      `login cookie: ${cookieWithoutValue(login)}`);
    const rotate = await answer('GET', '/auth/token', { Cookie: `refreshToken=${cookieOf(login)}` });
    assert.equal(rotate.status, 200);
    assert.deepEqual(rotate.body.user, profile.user);
    assert.ok(typeof rotate.body.accessToken === 'string' && rotate.body.accessToken !== accessToken, 'rotation issues a new access token');
    assert.ok(typeof cookieOf(rotate) === 'string' && cookieOf(rotate) !== cookieOf(login), 'rotation issues a new refresh cookie');
    expectFailure(await answer('GET', '/auth/token', { Cookie: `refreshToken=${cookieOf(login)}` }), 401, 'Сессия завершена');
    // Rotating or ending one session leaves the others alone.
    const other = await answer('GET', '/auth/token', { Cookie: `refreshToken=${refreshToken}` });
    assert.equal(other.status, 200);
    const logout = await answer('GET', '/auth/logout', { Cookie: `refreshToken=${cookieOf(other)}` });
    assert.equal(logout.status, 200);
    assert.deepEqual(logout.body, { success: true });
    assert.ok(/refreshToken=;.*Expires=Thu, 01 Jan 1970 00:00:00 GMT/.test(cookieWithoutValue(logout)),
      `logout cookie: ${cookieWithoutValue(logout)}`);
    expectFailure(await answer('GET', '/auth/logout', { Cookie: `refreshToken=${cookieOf(other)}` }), 401, 'Сессия завершена');
    expectFailure(await answer('POST', '/auth/login', ...json({ email, password: `${password}x` })), 401, 'Неверная почта или пароль');

    // Preflights need no token; an allowed origin also sees the 401.
    const origin = 'http://localhost:5173';
    for (const [method, target] of [['POST', '/upload'], ['GET', '/auth/user'], ['POST', '/product'], ['PATCH', `/product/${id}`], ['DELETE', `/product/${id}`]]) {
      const preflight = await raw('OPTIONS', target, { Origin: origin, 'Access-Control-Request-Method': method,
        'Access-Control-Request-Headers': 'authorization, content-type' });
      assert.equal(preflight.status, 204, `${method} ${target}`);
      assert.equal(preflight.text, '');
      assert.equal(preflight.headers['access-control-allow-origin'], origin);
      assert.equal(preflight.headers['access-control-allow-credentials'], 'true');
      assert.match(preflight.headers['access-control-allow-headers'], /authorization/i);
    }
    const foreign = await raw('OPTIONS', '/product', { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' });
    assert.notEqual(foreign.headers['access-control-allow-origin'], 'http://evil.example');
    const [createHeaders, createBody] = json({ title: fresh(), category: 'test', image: leftover });
    await unchanged('refused create from an allowed origin', async () => {
      const response = await answer('POST', '/product', { ...createHeaders, Origin: origin }, createBody);
      expectFailure(response, 401, 'Необходима авторизация');
      assert.equal(response.headers['access-control-allow-origin'], origin);
      assert.equal(response.headers['access-control-allow-credentials'], 'true');
    });

    await delay(400);
    app.kill();
    await waitExit(app);
    app = null;
    const used = Object.values(tokens).filter((value) => typeof value === 'string' && value)
      .map((value) => value.replace(/^Bearer /, ''));
    // Stored password hashes and logins must not reach the logs either. Every
    // secret has a name, so a failed search names it instead of printing it.
    const accounts = await db.db.collection('users').find({}).project({ password: 1, email: 1 }).toArray();
    assert.equal(accounts.length, 2);
    assert(accounts.every((account) => typeof account.password === 'string' && account.password !== password));
    const secrets = {
      password, wrongPassword: `${password}x`, secret, refreshSecret, address, proc: '/proc/', accessToken,
      registrationCookie: refreshToken, secondCookie: cookieOf(second), loginCookie: cookieOf(login),
      rotatedCookie: cookieOf(rotate), otherCookie: cookieOf(other),
    };
    used.forEach((value, index) => { secrets[`token${index}`] = value; });
    accounts.forEach((account, index) => {
      secrets[`hash${index}`] = account.password;
      secrets[`login${index}`] = account.email;
    });
    assert(Object.values(secrets).every((value) => typeof value === 'string' && value.length > 0), 'every secret is a non-empty string');
    // Only the amount of later output is reported, not the output itself.
    assert(stderr.startsWith(startupOutput));
    assert.equal(stderr.length - startupOutput.length, 0, 'nothing is printed after startup');
    for (const [label, value] of Object.entries(secrets)) assert.ok(!stderr.includes(value), `stderr contains ${label}`);
    const requestsLog = (await fs.readFile(path.join(root, 'request.log'), 'utf8')).trim().split('\n').map(JSON.parse);
    const errors = (await fs.readFile(path.join(root, 'error.log'), 'utf8')).trim().split('\n').map(JSON.parse);
    const statusOf = (row) => row.meta.res?.statusCode ?? row.meta.status;
    assert.equal(requestsLog.length, requests, 'every request is answered once');
    assert.equal(errors.length, failures, 'every failure is handled once');
    for (const [method, prefix] of [['GET', '/auth/user'], ['POST', '/upload'], ['POST', '/product'], ['PATCH', '/product/'], ['DELETE', '/product/']]) {
      const rows = requestsLog.filter((row) => row.meta.req.method === method && row.meta.req.originalUrl.startsWith(prefix));
      assert(rows.some((row) => statusOf(row) === 401), `${method} ${prefix}`);
      assert(rows.some((row) => statusOf(row) < 300), `${method} ${prefix}`);
    }
    assert(requestsLog.some((row) => row.meta.req.method === 'OPTIONS' && statusOf(row) === 204));
    assert(errors.every((row) => statusOf(row) >= 400));
    for (const status of [400, 401, 404, 409]) assert(errors.some((row) => statusOf(row) === status));
    for (const row of [...requestsLog, ...errors]) {
      assert.deepEqual(Object.keys(row.meta.req).sort(), ['httpVersion', 'method', 'originalUrl', 'url']);
    }
    const recorded = JSON.stringify([...requestsLog, ...errors]);
    for (const [label, value] of Object.entries(secrets)) assert.ok(!recorded.includes(value), `the logs contain ${label}`);
    console.log('compiled app: five protected routes, public routes, CORS and logs passed');
  } finally {
    if (app && app.exitCode === null) { app.kill(); await waitExit(app); }
    await mongoose.disconnect().catch(() => {});
    if (db) await db.close().catch(() => {});
    if (started) removeDatabase(container);
    await fs.rm(root, { recursive: true, force: true });
  }
});
