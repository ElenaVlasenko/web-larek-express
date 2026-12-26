const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

require('ts-node/register');
const { staleUploadNames, removeStaleUploads } = require('../src/use-cases/cleanup');
const { listTempFiles, removeTempFile } = require('../src/adapters/files');
const cronScheduler = require('../src/adapters/scheduler').default;

const backend = path.resolve(__dirname, '..');
const appPath = path.join(backend, 'dist/app.js');
const waitExit = child => new Promise(resolve => child.once('exit', resolve));
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer(); server.on('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
const future = () => Date.now() + 25 * 60 * 60 * 1000;

const withDirectory = async (prefix, scenario) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await scenario(directory);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
};

const unitChecks = () => withDirectory('a07-unit-', async (root) => {
  const selection = [
    { name: 'exact', changedAt: 1_999_000 },
    { name: 'fresh', changedAt: 1_999_001 },
  ];
  const list = () => Promise.resolve(selection);
  assert.deepEqual(await staleUploadNames(list, 2_000_000, 1), ['exact']);
  assert.deepEqual(await staleUploadNames(list, 2_001_000, 1), ['exact', 'fresh']);
  assert.deepEqual(await staleUploadNames(list, 1_999_000, 1), []);

  const aging = path.join(root, 'aging');
  await fs.mkdir(aging);
  await fs.writeFile(path.join(aging, 'old.txt'), 'old');
  await fs.writeFile(path.join(aging, 'new.txt'), 'new');
  await fs.utimes(path.join(aging, 'new.txt'), new Date(1000), new Date(1000));
  await fs.symlink(path.join(root, 'outside.txt'), path.join(aging, 'link.txt'));
  await fs.mkdir(path.join(aging, 'nested'));
  await fs.writeFile(path.join(aging, 'nested', 'inner.txt'), 'inner');
  const listed = await listTempFiles(aging);
  assert.deepEqual(listed.map(file => file.name).sort(), ['new.txt', 'old.txt']);
  const changed = new Map(listed.map(file => [file.name, file.changedAt]));
  assert(Math.abs(changed.get('old.txt') - Date.now()) < 500);
  assert(changed.get('new.txt') > Date.now() - 500, 'birthtime must outweigh a reset mtime');
  assert.deepEqual(await staleUploadNames(() => listTempFiles(aging), Date.now(), 1), []);
  const touched = await fs.open(path.join(aging, 'new.txt'), 'a');
  const touching = setInterval(() => { touched.writeFile('x').catch(() => {}); }, 200);
  await touched.writeFile('x');
  await delay(1100);
  clearInterval(touching);
  await touched.close();
  assert.deepEqual(await staleUploadNames(() => listTempFiles(aging), Date.now(), 1), ['old.txt']);
  const horizon = future();
  assert.deepEqual((await staleUploadNames(() => listTempFiles(aging), horizon, 3600)).sort(), ['new.txt', 'old.txt']);

  const moving = path.join(root, 'moving');
  await fs.mkdir(moving);
  await fs.writeFile(path.join(moving, 'a'), 'A');
  await fs.writeFile(path.join(moving, 'b'), 'B');
  const moved = await removeStaleUploads({
    list: () => listTempFiles(moving),
    remove: async (name) => {
      if (name === 'a') await fs.rename(path.join(moving, 'a'), path.join(moving, 'a-moved'));
      return removeTempFile(moving, name);
    },
  }, horizon, 3600);
  assert.deepEqual(moved.failed, []);
  assert.deepEqual(moved.removed.sort(), ['a', 'b']);
  assert.deepEqual(await fs.readdir(moving), ['a-moved']);

  const tolerant = await removeStaleUploads({
    list: async () => [
      { name: 'bad', changedAt: 0 },
      { name: 'good', changedAt: 0 },
      { name: 'keep', changedAt: Date.now() },
    ],
    remove: async (name) => { if (name === 'bad') throw new Error('EACCES-like failure'); },
  }, 1_000_000, 1);
  assert.deepEqual(tolerant.failed, ['bad']);
  assert.deepEqual(tolerant.removed, ['good']);

  await assert.rejects(
    removeStaleUploads({ list: async () => { throw new Error('list-boom'); }, remove: async () => {} }, 1_000_000, 1),
    /list-boom/,
  );

  await removeTempFile(moving, 'a-moved');
  await removeTempFile(moving, 'a-moved');
  assert.deepEqual(await fs.readdir(moving), []);

  let ticks = 0;
  const healthy = cronScheduler('* * * * * *', async () => { ticks += 1; });
  const failing = cronScheduler('* * * * * *', async () => { throw new Error('task-boom'); });
  await delay(2500);
  assert(ticks >= 2, 'scheduled task must keep running despite a failing sibling');
  healthy.stop();
  failing.stop();
});

const appChecks = () => withDirectory('a07-app-', async (root) => {
  execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'ignore' });
  const container = `a07-${crypto.randomBytes(8).toString('hex')}`;
  let started = false;
  let app;
  let writer = null;
  let writing = null;
  const children = [];
  try {
    const temporary = path.join(root, 'files');
    const outside = path.join(root, 'outside');
    await fs.mkdir(temporary);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'outside.txt'), 'outside');
    await fs.writeFile(path.join(temporary, 'stale-a.png'), 'stale-a');
    await fs.writeFile(path.join(temporary, 'stale-b.png'), 'stale-b');
    await fs.symlink(path.join(outside, 'outside.txt'), path.join(temporary, 'link.png'));
    await fs.mkdir(path.join(temporary, 'nested'));
    await fs.writeFile(path.join(temporary, 'nested', 'inner.txt'), 'inner');
    const publicImage = path.join(backend, 'dist/public/images/Shell.png');
    const imageBefore = await fs.readFile(publicImage);

    const secret = crypto.randomBytes(32).toString('hex');
    const refreshSecret = crypto.randomBytes(32).toString('hex');
    const password = crypto.randomBytes(16).toString('hex');
    const sharedEnv = {
      ...process.env,
      DB_ADDRESS: 'mongodb://127.0.0.1:27019/a07_bad',
      JWT_ACCESS_SECRET: secret,
      JWT_REFRESH_SECRET: refreshSecret,
      UPLOAD_CLEANUP_SCHEDULE: '*/2 * * * * *',
      UPLOAD_CLEANUP_MAX_AGE: '1s',
    };
    const badStartups = [
      { UPLOAD_CLEANUP_SCHEDULE: 'every minute' },
      { UPLOAD_CLEANUP_MAX_AGE: '10x' },
      { UPLOAD_CLEANUP_SCHEDULE: '61 * * * * *' },
    ];
    for (const override of badStartups) {
      const child = spawn(process.execPath, [appPath], { cwd: root, env: { ...sharedEnv, ...override }, stdio: 'ignore' });
      children.push(child);
      assert.notEqual(await waitExit(child), 0, `invalid settings ${JSON.stringify(override)} must stop startup`);
    }

    execFileSync('docker', ['run', '-d', '--rm', '--pull=never', '--name', container, '-p', '127.0.0.1::27017', 'mongo:7']);
    started = true;
    const mongoPort = execFileSync('docker', ['port', container, '27017/tcp'], { encoding: 'utf8' }).trim().split(':').pop();
    const port = await freePort();
    app = spawn(process.execPath, [appPath], {
      cwd: root,
      env: { ...sharedEnv, PORT: String(port), DB_ADDRESS: `mongodb://127.0.0.1:${mongoPort}/a07_${crypto.randomBytes(8).toString('hex')}`, UPLOAD_PATH: 'assets', UPLOAD_PATH_TEMP: temporary, UPLOAD_SIZE_LIMIT: '8B' },
      stdio: 'ignore',
    });
    children.push(app);
    const url = `http://127.0.0.1:${port}`;
    const get = (resource, options) => fetch(url + resource, options);
    let ready = false;
    for (let i = 0; i < 200; i += 1) {
      if (await get('/product').then(res => res.status === 200).catch(() => false)) { ready = true; break; }
      if (app.exitCode !== null) break;
      await delay(100);
    }
    assert(ready, 'compiled app failed to start');

    const registration = await get('/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `${crypto.randomBytes(8).toString('hex')}@example.com`, password }),
    });
    assert.equal(registration.status, 200);
    const { accessToken } = await registration.json();
    const upload = async () => {
      const form = new FormData();
      form.append('file', new Blob([Buffer.alloc(8, 65)], { type: 'image/png' }), 'same.png');
      return get('/upload', { method: 'POST', headers: { Authorization: `Bearer ${accessToken}` }, body: form });
    };
    const first = await upload();
    assert.equal(first.status, 200);
    const firstImage = await first.json();

    await delay(2600);
    const gone = async name => fs.lstat(path.join(temporary, name)).then(() => false, error => error.code === 'ENOENT');
    let removed = false;
    for (let i = 0; i < 60; i += 1) {
      if (await gone('stale-a.png') && await gone('stale-b.png') && await gone(path.basename(firstImage.fileName))) { removed = true; break; }
      await delay(200);
    }
    assert(removed, 'scheduled run did not remove stale files including the real upload');

    const kept = await upload();
    assert.equal(kept.status, 200);
    const keptImage = await kept.json();
    const keptPath = path.join(temporary, path.basename(keptImage.fileName));
    writing = await fs.open(path.join(temporary, 'in-progress.png'), 'wx');
    writer = setInterval(() => { writing.writeFile('x').catch(() => {}); }, 200);
    await writing.writeFile('x');
    await fs.utimes(path.join(temporary, 'in-progress.png'), new Date(1000), new Date(1000));

    assert(await fs.lstat(keptPath).then(() => true, () => false), 'fresh upload removed within its age window');
    assert(await fs.lstat(path.join(temporary, 'in-progress.png')).then(() => true, () => false), 'in-progress file lost');
    assert(await fs.lstat(path.join(temporary, 'link.png')).then(() => true, () => false), 'symlink inside temp must survive');
    assert.equal(await fs.readFile(path.join(outside, 'outside.txt'), 'utf8'), 'outside');
    assert.equal(await fs.readFile(path.join(temporary, 'nested', 'inner.txt'), 'utf8'), 'inner');
    assert.equal((await get('/images/Shell.png')).status, 200);
    assert.deepEqual(await fs.readFile(publicImage), imageBefore);
    assert.equal((await get(path.join('/assets', path.basename(firstImage.fileName)))).status, 404);
    assert.equal((await get(`/files/${path.basename(firstImage.fileName)}`)).status, 404);

    await delay(2600);
    let repeated = false;
    for (let i = 0; i < 60; i += 1) {
      if (await gone(path.basename(keptImage.fileName))) { repeated = true; break; }
      await delay(200);
    }
    assert(repeated, 'run after cleanup did not remove the next stale upload');
    assert(await fs.lstat(path.join(temporary, 'in-progress.png')).then(() => true, () => false), 'actively written file must not be removed');
    clearInterval(writer);
    writer = null;
    await writing.close();
    let reclaimed = false;
    for (let i = 0; i < 60; i += 1) {
      if (await gone('in-progress.png')) { reclaimed = true; break; }
      await delay(200);
    }
    assert(reclaimed, 'abandoned file was not removed by a later run');

    await delay(300);
    for (const name of ['request.log', 'error.log']) {
      const raw = await fs.readFile(path.join(root, name), 'utf8');
      for (const sensitive of [password, secret, refreshSecret, accessToken]) assert(!raw.includes(sensitive));
      const rows = raw.trim().split('\n').map(JSON.parse);
      const statuses = rows.map(row => row.meta?.res?.statusCode ?? row.meta?.status);
      if (name === 'request.log') {
        assert(statuses.includes(200));
        assert(statuses.includes(404));
      }
    }
    console.log('cleanup unit, cron scheduling and compiled app checks passed');
  } finally {
    if (writer) clearInterval(writer);
    if (writing) await writing.close().catch(() => {});
    for (const child of children) if (child.exitCode === null) { child.kill(); await waitExit(child); }
    if (started) execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
    await fs.rm(root, { recursive: true, force: true });
  }
});

(async () => {
  await unitChecks();
  await appChecks();
})().catch(error => { console.error(error); process.exitCode = 1; });
