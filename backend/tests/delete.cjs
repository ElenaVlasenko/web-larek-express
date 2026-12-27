const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn, execFileSync } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { deleteProduct, discardProductImage } = require('../dist/use-cases/products');
const { tempDirectoryAccess } = require('../dist/adapters/files');
const ProductModel = require('../dist/models/product').default;
const { bindImageCleanup } = require('../dist/models/product');

const backend = path.resolve(__dirname, '..');
const appPath = path.join(backend, 'dist/app.js');
const report = 'Не удалось удалить изображение удалённого товара';
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer(); server.on('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
const waitExit = (child) => new Promise((resolve) => child.once('exit', resolve));
const digest = async (directory) => Object.fromEntries(await Promise.all(
  (await fs.readdir(directory)).sort().map(async (entry) => [entry, createHash('sha256')
    .update(await fs.readFile(path.join(directory, entry))).digest('hex')])));
const exists = (file) => fs.lstat(file).then(() => true, () => false);
// Removes only the container of this run with its anonymous volumes, then proves that both are gone.
const removeDatabase = (container) => {
  const mounts = JSON.parse(execFileSync('docker', ['inspect', '--format', '{{json .Mounts}}', container], { encoding: 'utf8' }));
  const volumes = mounts.filter((mount) => mount.Type === 'volume' && /^[0-9a-f]{64}$/.test(mount.Name)).map((mount) => mount.Name);
  execFileSync('docker', ['rm', '-f', '-v', container], { stdio: 'ignore' });
  const left = execFileSync('docker', ['volume', 'ls', '-q'], { encoding: 'utf8' }).split('\n').filter((name) => volumes.includes(name));
  assert.deepEqual(left, [], 'anonymous volumes of the test database are removed with it');
};

test('delegation spares shared images and surfaces lookup and removal failures', async () => {
  const image = { fileName: '/images/upload.png', originalName: 'a.png' };
  const calls = [];
  const isShared = async (name) => { calls.push(['shared', name]); return false; };
  const remove = async (name) => { calls.push(['remove', name]); };
  await discardProductImage(isShared, remove, image);
  assert.deepEqual(calls, [['shared', image.fileName], ['remove', image.fileName]]);

  calls.length = 0;
  await discardProductImage(async (name) => { calls.push(['shared', name]); return true; }, remove, image);
  assert.deepEqual(calls, [['shared', image.fileName]]);

  const failure = new Error('injected lookup');
  const unused = async () => assert.fail('a shared image or a failed lookup must not be removed');
  await assert.rejects(discardProductImage(async () => { throw failure; }, unused, image), failure);
  await assert.rejects(discardProductImage(isShared, async () => { throw failure; }, image), failure);

  const product = { _id: 'a'.repeat(24), title: 'AB', category: 'test', image, price: null };
  const deleted = deleteProduct(async (id) => { assert.equal(id, product._id); return product; }, product._id);
  assert.equal(await deleted, product);
  assert.equal(await deleteProduct(async () => null, product._id), null);
});

test('image removal is confined to uploaded files inside the pinned catalog', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'a09-images-'));
  const cwd = process.cwd();
  process.chdir(root);
  const temp = await tempDirectoryAccess('temp', ['public']);
  const images = await temp.images('images');
  const real = Object.fromEntries(
    ['lstat', 'rename', 'unlink', 'link', 'mkdir', 'mkdtemp', 'open', 'rmdir'].map((method) => [method, fs[method]]),
  );
  const published = (name) => path.join('public/images', name);
  const urlOf = (name) => `/images/${name}`;
  const missing = (name) => assert.rejects(fs.lstat(published(name)), { code: 'ENOENT' });
  // Stands in for one fs function while the returned mock is active. The hook
  // receives the real function and decides which calls go through.
  const intercept = (method, hook) => t.mock.method(fs, method, (...args) => hook(real[method], ...args));
  try {
    const upload = `${randomUUID()}.png`;
    const kept = { 'Shell.png': 'original', [upload.replace('.png', '.txt')]: 'text', [upload.toUpperCase()]: 'upper' };
    for (const [name, text] of Object.entries(kept)) await fs.writeFile(published(name), text);

    // Names that are not server-generated uploads never reach the filesystem.
    const touched = [];
    for (const method of Object.keys(real)) {
      intercept(method, (call, ...args) => { touched.push(method); return call(...args); });
    }
    for (const url of [...Object.keys(kept), `/${upload}`, '../other/x.png'].map(urlOf)
      .concat(['/other/' + upload, '/images/', '', '/assets/' + upload, '/images/../other/' + upload,
        'images/' + upload, '//images/' + upload])) {
      await images.remove(url);
    }
    assert.deepEqual(touched, []);
    for (const [name, text] of Object.entries(kept)) {
      assert.equal(await fs.readFile(published(name), 'utf8'), text);
    }

    const own = `${randomUUID()}.png`;
    await fs.writeFile(published(own), 'upload');
    assert.equal(String(await images.read(urlOf(own))), 'upload');
    await images.remove(urlOf(own));
    await missing(own);
    assert.equal(await images.read(urlOf(own)), null);
    await images.remove(urlOf(own));
    assert.deepEqual((await fs.readdir('public/images')).sort(), Object.keys(kept).sort());

    // Links and directories under an upload name are not files of ours.
    await fs.writeFile('outside.png', 'outside');
    const link = `${randomUUID()}.png`;
    const folder = `${randomUUID()}.png`;
    await fs.symlink(path.resolve('outside.png'), published(link));
    await fs.mkdir(published(folder));
    await images.remove(urlOf(link));
    await images.remove(urlOf(folder));
    assert.equal((await fs.lstat(published(link))).isSymbolicLink(), true);
    assert.equal((await fs.lstat(published(folder))).isDirectory(), true);
    assert.equal(await fs.readFile('outside.png', 'utf8'), 'outside');
    await fs.unlink(published(link));
    await fs.rmdir(published(folder));

    // Another name for the same inode keeps its bytes.
    const linked = `${randomUUID()}.png`;
    await fs.writeFile(published(linked), 'linked');
    await fs.link(published(linked), 'outside-hard.png');
    await images.remove(urlOf(linked));
    await missing(linked);
    assert.equal(await fs.readFile('outside-hard.png', 'utf8'), 'linked');

    const held = `${randomUUID()}.png`;
    await fs.writeFile(published(held), 'held');
    const blocked = intercept('rename', (call, from, to) => {
      if (path.basename(String(from)) === held) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return call(from, to);
    });
    await assert.rejects(images.remove(urlOf(held)), { code: 'EIO' });
    blocked.mock.restore();
    assert.equal(await fs.readFile(published(held), 'utf8'), 'held');
    assert.equal(String(await images.read(urlOf(held))), 'held');

    // A failure after the claim leaves nothing under the public name. The claimed
    // entry is addressed as a bare identifier inside its private directory.
    const claimed = `${randomUUID()}.png`;
    await fs.writeFile(published(claimed), 'claimed');
    const retained = intercept('unlink', (call, target) => {
      if (/\/[0-9a-f-]{36}$/.test(String(target))) {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      return call(target);
    });
    await assert.rejects(images.remove(urlOf(claimed)), { code: 'EIO' });
    retained.mock.restore();
    await missing(claimed);
    assert.equal(await images.read(urlOf(claimed)), null);

    // Whatever arrives under the name before the claim is put back untouched:
    // a regular file, or a link that must be restored as a link.
    for (const [landed, place] of [
      ['replacement', (name) => fs.writeFile(published(name), 'replacement')],
      ['linked', (name) => fs.symlink(path.resolve('outside.png'), published(name))],
    ]) {
      const swapped = `${randomUUID()}.png`;
      await fs.writeFile(published(swapped), 'original');
      let swappedAlready = false;
      const swap = intercept('rename', async (call, from, to) => {
        if (swappedAlready || path.basename(String(from)) !== swapped) return call(from, to);
        swappedAlready = true;
        await real.rename(published(swapped), `${published(swapped)}.aside`);
        await place(swapped);
        return call(from, to);
      });
      await assert.rejects(images.remove(urlOf(swapped)), /заменён/);
      swap.mock.restore();
      assert(swappedAlready);
      if (landed === 'replacement') assert.equal(await fs.readFile(published(swapped), 'utf8'), 'replacement');
      else {
        assert.equal((await fs.lstat(published(swapped))).isSymbolicLink(), true);
        assert.equal(await fs.readFile('outside.png', 'utf8'), 'outside');
      }
      assert.equal(await fs.readFile(`${published(swapped)}.aside`, 'utf8'), 'original');
      await fs.unlink(published(swapped));
    }

    // A file that disappears on its way already meets the goal.
    const vanished = `${randomUUID()}.png`;
    await fs.writeFile(published(vanished), 'gone');
    let vanishedAlready = false;
    const vanish = intercept('lstat', async (call, target, ...rest) => {
      const stats = await call(target, ...rest);
      if (!vanishedAlready && path.basename(String(target)) === vanished) {
        vanishedAlready = true;
        await fs.unlink(published(vanished));
      }
      return stats;
    });
    await images.remove(urlOf(vanished));
    vanish.mock.restore();
    assert(vanishedAlready);
    await missing(vanished);

    // The configured path may change: removal follows the pinned directory only.
    const pinned = `${randomUUID()}.png`;
    await fs.writeFile(published(pinned), 'pinned');
    await fs.rename('public/images', 'public/moved');
    await fs.mkdir('public/images');
    await fs.writeFile(published(pinned), 'foreign');
    await images.remove(urlOf(pinned));
    assert.equal(await fs.readFile(published(pinned), 'utf8'), 'foreign');
    await assert.rejects(fs.lstat(path.join('public/moved', pinned)), { code: 'ENOENT' });
    // Only the failed final unlink above leaves a private slot behind.
    assert.equal((await fs.readdir('public/moved')).filter((name) => name.startsWith('.transfer-')).length, 1);
  } finally {
    await images.close();
    await temp.close();
    process.chdir(cwd);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('the product hook and DELETE route release images with isolated MongoDB', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'a09-app-'));
  const container = `a09-${randomBytes(8).toString('hex')}`;
  let started = false;
  let app;
  let db;
  try {
    // The fail point lets MongoDB itself refuse chosen commands for this database.
    execFileSync('docker', ['run', '-d', '--rm', '--pull=never', '--name', container,
      '-p', '127.0.0.1::27017', 'mongo:7', 'mongod', '--setParameter', 'enableTestCommands=1'], { stdio: 'ignore' });
    started = true;
    const mongoPort = execFileSync('docker', ['port', container, '27017/tcp'], { encoding: 'utf8' })
      .trim().split(':').pop();

    // The hook serves the deletion method in use and reports instead of rejecting.
    await mongoose.connect(`mongodb://127.0.0.1:${mongoPort}/a09_model_${randomBytes(6).toString('hex')}`);
    const reported = t.mock.method(console, 'error', () => {});
    const input = { title: 'AB', category: 'test', image: { fileName: '/images/upload.png', originalName: 'a.png' } };
    await ProductModel.init();
    const unbound = await ProductModel.create(input);
    assert.equal(String((await ProductModel.findByIdAndDelete(unbound._id))._id), String(unbound._id));
    const released = [];
    bindImageCleanup(async (image) => { released.push(image.fileName); });
    const bound = await ProductModel.create(input);
    assert.equal(String((await ProductModel.findByIdAndDelete(bound._id))._id), String(bound._id));
    assert.equal(await ProductModel.findByIdAndDelete(bound._id), null);
    assert.deepEqual(released, [input.image.fileName]);
    bindImageCleanup(async () => { throw new Error('injected-cleanup'); });
    const broken = await ProductModel.create(input);
    assert.equal(String((await ProductModel.findByIdAndDelete(broken._id))._id), String(broken._id));
    assert.equal(await ProductModel.countDocuments(), 0);
    assert.deepEqual(reported.mock.calls.map((call) => call.arguments[0]), [report, report]);
    reported.mock.restore();
    await mongoose.disconnect();

    const port = await freePort();
    const secret = randomBytes(32).toString('hex');
    const refreshSecret = randomBytes(32).toString('hex');
    const database = `a09_app_${randomBytes(6).toString('hex')}`;
    const address = `mongodb://127.0.0.1:${mongoPort}/${database}`;
    // Uploads, the public catalog and the cron target all live in this run's directory.
    const env = {
      ...process.env, PORT: String(port), DB_ADDRESS: address,
      JWT_ACCESS_SECRET: secret, JWT_REFRESH_SECRET: refreshSecret, UPLOAD_PATH: 'assets',
      UPLOAD_PATH_TEMP: path.join(root, 'files'), UPLOAD_SIZE_LIMIT: '8B',
    };
    // Breaks real filesystem calls of the compiled adapters in this child only.
    const fault = path.join(root, 'fault.cjs');
    await fs.writeFile(fault, [
      "const fs = require('node:fs/promises');",
      "const exists = require('node:fs').existsSync;",
      'const unlink = fs.unlink;',
      'fs.unlink = async (target) => {',
      "  if (exists('fail-unlink') && /\\/[0-9a-f-]{36}$/.test(String(target))) {",
      "    throw Object.assign(new Error('injected-unlink'), { code: 'EIO' });",
      '  }',
      '  return unlink(target);',
      '};',
      'const rename = fs.rename;',
      'fs.rename = async (from, to) => {',
      "  if (exists('fail-rename') && /\\/[0-9a-f-]{36}\\.png$/.test(from)) {",
      "    throw Object.assign(new Error('injected-rename'), { code: 'EIO' });",
      '  }',
      '  return rename(from, to);',
      '};',
    ].join('\n'));
    app = spawn(process.execPath, ['--require', fault, appPath], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    app.stdout.on('data', () => {});
    app.stderr.on('data', (chunk) => { stderr += chunk; });
    const base = `http://127.0.0.1:${port}`;
    const send = (url, options) => fetch(base + url, options);
    // Every answer must be exactly one JSON document.
    const answer = async (url, options) => {
      const response = await send(url, options);
      const text = await response.text();
      let body;
      const method = options?.method ?? 'GET';
      assert.doesNotThrow(() => { body = JSON.parse(text); }, `${method} ${url} is not one JSON document`);
      assert.equal(typeof body, 'object');
      return { status: response.status, body, cookie: response.headers.get('set-cookie') };
    };
    let failures = 0;
    const expectFailure = ({ status, body }, code, message) => {
      failures += 1;
      assert.equal(status, code);
      assert.deepEqual(Object.keys(body), ['message']);
      assert.equal(typeof body.message, 'string');
      if (message) assert.equal(body.message, message);
      assert(!/injected|failCommand|Mongo|Error|stack|cause|proc|EIO|ENOENT|assets|images/.test(body.message));
    };
    let ready = false;
    for (let i = 0; i < 150; i += 1) {
      if (await send('/product').then((res) => res.status === 200).catch(() => false)) { ready = true; break; }
      if (app.exitCode !== null) break;
      await delay(100);
    }
    assert(ready, 'compiled app failed to start');
    // From here on the process may only ever report a failed image cleanup.
    const startupOutput = stderr;

    const json = (method, body, headers = {}) => ({
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    const password = randomBytes(16).toString('hex');
    const registration = await answer('/auth/register', json('POST', {
      email: `${randomBytes(8).toString('hex')}@example.com`, password,
    }));
    assert.equal(registration.status, 201);
    const accessToken = registration.body.accessToken;
    const refreshToken = /refreshToken=([^;]+)/.exec(registration.cookie)[1];
    let deletes = 0;
    // null sends no Authorization header at all, an empty string sends an empty one.
    const remove = async (id, authorization = `Bearer ${accessToken}`) => {
      deletes += 1;
      return answer(`/product/${id}`, { method: 'DELETE', headers: authorization === null ? {} : { Authorization: authorization } });
    };
    // An image that is no longer served is also answered by the error pipeline.
    const gone = async (url) => {
      failures += 1;
      assert.equal((await send(url)).status, 404);
    };
    const publicFile = (image) => path.join(root, 'public', image.fileName);
    const content = new Map();
    const upload = async () => {
      const bytes = randomBytes(4).toString('hex');
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: 'image/png' }), 'same.png');
      const result = await answer('/upload', { method: 'POST', headers: { Authorization: `Bearer ${accessToken}` }, body: form });
      assert.equal(result.status, 201);
      assert.match(result.body.fileName, /^\/assets\/[0-9a-f-]{36}\.png$/);
      content.set(result.body.fileName, bytes);
      return result.body;
    };
    const create = async (extra = {}) => {
      const image = await upload();
      const body = { title: `Товар ${randomBytes(4).toString('hex')}`, category: 'софт-скил', price: 42, ...extra, image };
      const result = await answer('/product', json('POST', body, { Authorization: `Bearer ${accessToken}` }));
      assert.equal(result.status, 201);
      return result.body;
    };
    const catalog = async () => (await answer('/product')).body;
    const listed = async (id) => (await catalog()).items.find((item) => item._id === id);
    const checkBytes = async (url, bytes) => {
      const response = await send(url);
      assert.equal(response.status, 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(bytes));
    };
    const originals = path.join(backend, 'dist/public/images');
    const originalsBefore = await digest(originals);
    const shell = await fs.readFile(path.join(originals, 'Shell.png'));

    // Upload, create, catalog and CDN come before the deletion.
    const first = await create({ description: 'Описание', price: 0 });
    const second = await create();
    assert.equal((await catalog()).total, 2);
    assert.equal((await listed(first._id))._id, first._id);
    await checkBytes(first.image.fileName, content.get(first.image.fileName));
    await checkBytes('/images/Shell.png', shell);
    const secondBefore = await listed(second._id);

    const deleted = await remove(first._id);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, first);
    assert.deepEqual(Object.keys(deleted.body).sort(), ['_id', 'category', 'description', 'image', 'price', 'title']);
    assert.equal(await listed(first._id), undefined);
    assert.equal((await catalog()).total, 1);
    await gone(first.image.fileName);
    assert(!await exists(publicFile(first.image)));
    // Other products, their images and the temporary uploads are untouched.
    assert.deepEqual(await listed(second._id), secondBefore);
    await checkBytes(second.image.fileName, content.get(second.image.fileName));
    assert.deepEqual(await fs.readdir(env.UPLOAD_PATH_TEMP), []);

    // A repeated deletion finds nothing.
    expectFailure(await remove(first._id), 404, 'Товар не найден');
    await gone(first.image.fileName);

    // Access comes before the identifier check and leaves everything as it was.
    const mint = (payload, key, audience, expiresIn = 60) => jwt.sign(payload, key, {
      algorithm: 'HS256', audience, expiresIn,
    });
    const tampered = `${accessToken.slice(0, -2)}${accessToken.endsWith('aa') ? 'bb' : 'aa'}`;
    // A well-formed identifier keeps each later token wrong for exactly one reason.
    const account = 'a'.repeat(24);
    for (const authorization of [null, '', accessToken, `Basic ${accessToken}`, 'Bearer not-a-token',
      `Bearer ${tampered}`, `Bearer ${refreshToken}`, `Bearer ${mint({ _id: account }, refreshSecret, 'access')}`,
      `Bearer ${mint({ _id: account }, secret, 'access', -1)}`, `Bearer ${mint({ _id: account }, secret, 'refresh')}`,
      `Bearer ${mint({ _id: 'not-an-identifier' }, secret, 'access')}`]) {
      expectFailure(await remove(second._id, authorization), 401, 'Необходима авторизация');
      expectFailure(await remove('not-an-id', authorization), 401, 'Необходима авторизация');
    }
    assert.deepEqual(await listed(second._id), secondBefore);
    await checkBytes(second.image.fileName, content.get(second.image.fileName));
    assert.deepEqual(await fs.readdir(env.UPLOAD_PATH_TEMP), []);

    // A known caller gets the identifier checked by Joi before any lookup.
    for (const id of ['not-an-id', 'a'.repeat(23), 'a'.repeat(25), 'g'.repeat(24), `${'a'.repeat(12)} ${'a'.repeat(12)}`]) {
      expectFailure(await remove(id), 400, 'Некорректный запрос');
    }
    expectFailure(await remove('%FF'), 400, 'Некорректный путь');
    for (const id of ['f'.repeat(24), 'A'.repeat(24)]) expectFailure(await remove(id), 404, 'Товар не найден');
    assert.deepEqual(await listed(second._id), secondBefore);

    // The file may already be gone.
    const absent = await create();
    await fs.unlink(publicFile(absent.image));
    let reportedSoFar = stderr.length;
    const kept = await remove(absent._id);
    assert.equal(kept.status, 200);
    assert.deepEqual(kept.body, absent);
    assert.equal(await listed(absent._id), undefined);
    assert.equal(stderr.length, reportedSoFar, 'a missing file is not a failure');

    // Documents that reference the same file keep it until the last one is gone.
    db = await mongoose.createConnection(address).asPromise();
    const insert = async (fileName) => {
      const { insertedId } = await db.collection('products').insertOne({
        title: `Запись ${randomBytes(5).toString('hex')}`, category: 'другое', description: 'Из каталога', price: 1000,
        image: { fileName, originalName: path.posix.basename(fileName) },
      });
      return insertedId.toString();
    };
    const shared = await create();
    const twin = await insert(shared.image.fileName);
    const firstOwner = await remove(shared._id);
    assert.equal(firstOwner.status, 200);
    assert.equal((await send(shared.image.fileName)).status, 200);
    assert.equal((await listed(twin)).image.fileName, shared.image.fileName);
    const lastOwner = await remove(twin);
    assert.equal(lastOwner.status, 200);
    await gone(shared.image.fileName);
    assert(!await exists(publicFile(shared.image)));

    // Two owners deleted at once release the file once, without a failed attempt.
    const race = await create();
    const other = await insert(race.image.fileName);
    const racers = await Promise.all([remove(race._id), remove(other)]);
    assert.deepEqual(racers.map((result) => result.status), [200, 200]);
    assert.equal(await listed(race._id), undefined);
    assert.equal(await listed(other), undefined);
    await gone(race.image.fileName);
    assert(!await exists(publicFile(race.image)));
    assert.equal(stderr.length, reportedSoFar, 'a concurrent release is not a failure');

    // Original catalog images and files outside the configured catalog are kept.
    await fs.writeFile(path.join(root, 'public/assets/Shell.png'), 'not an upload');
    await fs.mkdir(path.join(root, 'public/images'));
    const elsewhere = path.join(root, 'public/images', `${randomUUID()}.png`);
    await fs.writeFile(elsewhere, 'other directory');
    for (const fileName of ['/images/Shell.png', '/assets/Shell.png', '/images/../assets/../images/Shell.png',
      `/images/${path.basename(elsewhere)}`, `/assets/../images/${path.basename(elsewhere)}`,
      `/assets/nested/${randomUUID()}.png`, `assets/${randomUUID()}.png`, `/ASSETS/${randomUUID()}.png`]) {
      const id = await insert(fileName);
      const result = await remove(id);
      assert.equal(result.status, 200);
      assert.equal(result.body.image.fileName, fileName);
      assert.equal(await listed(id), undefined);
    }
    assert.equal(await fs.readFile(path.join(root, 'public/assets/Shell.png'), 'utf8'), 'not an upload');
    assert.equal(await fs.readFile(elsewhere, 'utf8'), 'other directory');
    await checkBytes('/images/Shell.png', shell);
    assert.equal(stderr.length, reportedSoFar, 'kept images are not failures');

    // MongoDB refuses the deletion itself: nothing is deleted at all.
    // Without errorCode MongoDB 7 accepts the fail point but never fails a command.
    const failpoint = (mode, failCommands) => db.db.admin().command({
      configureFailPoint: 'failCommand', mode,
      data: {
        failCommands, closeConnection: false, errorCode: 121, namespace: `${database}.products`,
      },
    });
    const refused = await create();
    const refusedBefore = await listed(refused._id);
    await failpoint('alwaysOn', ['findAndModify']);
    const refusal = await remove(refused._id);
    await failpoint('off', ['findAndModify']);
    expectFailure(refusal, 500, 'Внутренняя ошибка сервера');
    assert.deepEqual(await listed(refused._id), refusedBefore);
    await checkBytes(refused.image.fileName, content.get(refused.image.fileName));
    assert(await exists(publicFile(refused.image)));
    const retried = await remove(refused._id);
    assert.equal(retried.status, 200);
    assert.deepEqual(retried.body, refused);
    assert(!await exists(publicFile(refused.image)));

    // Once the document is gone, a failing lookup or file operation changes
    // neither the answer nor the health of the server.
    reportedSoFar = stderr.length;
    const unknown = await create();
    await failpoint('alwaysOn', ['find']);
    const afterLookup = await remove(unknown._id);
    await failpoint('off', ['find']);
    assert.equal(afterLookup.status, 200);
    assert.deepEqual(afterLookup.body, unknown);
    assert.equal(await listed(unknown._id), undefined);
    assert(await exists(publicFile(unknown.image)), 'an image of unknown sharing is kept');
    await checkBytes(unknown.image.fileName, content.get(unknown.image.fileName));

    const held = await create();
    await fs.writeFile(path.join(root, 'fail-rename'), '');
    const afterRename = await remove(held._id);
    await fs.unlink(path.join(root, 'fail-rename'));
    assert.equal(afterRename.status, 200);
    assert.deepEqual(afterRename.body, held);
    assert.equal(await listed(held._id), undefined);
    await checkBytes(held.image.fileName, content.get(held.image.fileName));

    const claimed = await create();
    await fs.writeFile(path.join(root, 'fail-unlink'), '');
    const afterUnlink = await remove(claimed._id);
    await fs.unlink(path.join(root, 'fail-unlink'));
    assert.equal(afterUnlink.status, 200);
    assert.deepEqual(afterUnlink.body, claimed);
    assert.equal(await listed(claimed._id), undefined);
    await gone(claimed.image.fileName);
    assert(!await exists(publicFile(claimed.image)));
    assert.equal(stderr.slice(reportedSoFar).split(report).length - 1, 3);
    assert.equal(stderr.split(report).length - 1, 3);

    // The server keeps serving after every failure.
    const healthy = await create();
    const last = await remove(healthy._id);
    assert.equal(last.status, 200);
    assert(!await exists(publicFile(healthy.image)));
    assert.equal((await catalog()).total, 1);
    assert.deepEqual(await listed(second._id), secondBefore);
    assert.deepEqual(await digest(originals), originalsBefore);
    await delay(400);
    app.kill();
    await waitExit(app);
    app = null;

    // dotenv reports "injected env" on startup, so the faults are searched by their full names.
    const secrets = [password, secret, refreshSecret, accessToken, refreshToken, 'injected-unlink',
      'injected-rename', 'failCommand', address, '/proc/', ...content.values()];
    assert(stderr.startsWith(startupOutput));
    assert.deepEqual(
      [...new Set(stderr.slice(startupOutput.length).split('\n').filter((line) => line && line !== report))],
      [],
      'nothing but the cleanup report is printed after startup',
    );
    for (const value of secrets) assert(!stderr.includes(value));
    const requests = (await fs.readFile(path.join(root, 'request.log'), 'utf8')).trim().split('\n').map(JSON.parse);
    const errors = (await fs.readFile(path.join(root, 'error.log'), 'utf8')).trim().split('\n').map(JSON.parse);
    const statusOf = (row) => row.meta.res?.statusCode ?? row.meta.status;
    const deletionRows = requests.filter((row) => row.meta.req.method === 'DELETE');
    assert.equal(deletionRows.length, deletes, 'every request is answered once');
    assert.equal(errors.length, failures, 'every failure is handled once');
    assert(deletionRows.every((row) => row.meta.req.url.startsWith('/product/')));
    for (const status of [200, 400, 401, 404, 500]) assert(deletionRows.some((row) => statusOf(row) === status));
    assert(requests.some((row) => row.meta.req.method === 'POST' && statusOf(row) === 201));
    assert(errors.every((row) => statusOf(row) >= 400));
    for (const status of [400, 401, 404, 500]) assert(errors.some((row) => statusOf(row) === status));
    for (const row of [...requests, ...errors]) {
      assert.deepEqual(Object.keys(row.meta.req).sort(), ['httpVersion', 'method', 'originalUrl', 'url']);
    }
    const recorded = JSON.stringify([...requests, ...errors]);
    for (const value of secrets) assert(!recorded.includes(value));
    console.log('delete use-case, image adapter, product hook and DELETE route checks passed');
  } finally {
    if (app && app.exitCode === null) { app.kill(); await waitExit(app); }
    await mongoose.disconnect().catch(() => {});
    if (db) await db.close().catch(() => {});
    if (started) removeDatabase(container);
    await fs.rm(root, { recursive: true, force: true });
  }
});
