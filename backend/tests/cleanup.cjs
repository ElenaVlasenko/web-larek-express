const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { mock } = require('node:test');

require('ts-node/register');
const { staleUploadNames, removeStaleUploads } = require('../src/use-cases/cleanup');
const {
  default: fileStore, listTempFiles, removeTempFile, assertPrivateDirectory,
} = require('../src/adapters/files');
const cronScheduler = require('../src/adapters/scheduler').default;

const backend = path.resolve(__dirname, '..');
const appPath = path.join(backend, 'dist/app.js');
const waitExit = child => new Promise(resolve => child.once('exit', resolve));
const waitExitBounded = (child, limit = 15000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { child.kill(); reject(new Error('process did not exit in time')); }, limit);
  child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
});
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
  const listed = await listTempFiles(aging, [path.join(root, 'aging-public')]);
  assert.deepEqual(listed.map(file => file.name).sort(), ['new.txt', 'old.txt']);
  const changed = new Map(listed.map(file => [file.name, file.changedAt]));
  assert(Math.abs(changed.get('old.txt') - Date.now()) < 500);
  assert(changed.get('new.txt') > Date.now() - 500, 'birthtime must outweigh a reset mtime');
  assert.deepEqual(await staleUploadNames(() => listTempFiles(aging, [path.join(root, 'aging-public')]), Date.now(), 1), []);
  const touched = await fs.open(path.join(aging, 'new.txt'), 'a');
  const touching = setInterval(() => { touched.writeFile('x').catch(() => {}); }, 200);
  await touched.writeFile('x');
  await delay(1100);
  clearInterval(touching);
  await touched.close();
  assert.deepEqual(await staleUploadNames(() => listTempFiles(aging, [path.join(root, 'aging-public')]), Date.now(), 1), ['old.txt']);
  const horizon = future();
  assert.deepEqual((await staleUploadNames(() => listTempFiles(aging, [path.join(root, 'aging-public')]), horizon, 3600)).sort(), ['new.txt', 'old.txt']);

  const publicMock = path.join(root, 'public-mock');
  await fs.mkdir(publicMock);
  const redirect = path.join(root, 'redirect');
  await fs.mkdir(redirect);
  await fs.writeFile(path.join(redirect, 'stale.png'), 'PRIVATE');
  await fs.writeFile(path.join(publicMock, 'stale.png'), 'PUBLIC');
  const swapped = await removeStaleUploads({
    list: () => listTempFiles(redirect, [publicMock]),
    remove: async (name) => {
      await fs.rename(redirect, path.join(root, 'redirect-moved'));
      await fs.symlink(publicMock, redirect);
      return removeTempFile(redirect, name, [publicMock]);
    },
  }, horizon, 3600);
  assert.deepEqual(swapped.failed, ['stale.png']);
  assert.deepEqual(swapped.removed, []);
  assert.equal(await fs.readFile(path.join(publicMock, 'stale.png'), 'utf8'), 'PUBLIC');
  assert.equal(await fs.readFile(path.join(root, 'redirect-moved', 'stale.png'), 'utf8'), 'PRIVATE');
  assert.throws(() => assertPrivateDirectory(redirect, [publicMock]), /публичн/);

  const alias = path.join(publicMock, 'alias');
  await fs.mkdir(path.join(alias, 'temp'), { recursive: true });
  await fs.writeFile(path.join(alias, 'temp', 'f.txt'), 'PUBLIC');
  const parent = path.join(root, 'parent');
  await fs.mkdir(path.join(parent, 'temp'), { recursive: true });
  await fs.writeFile(path.join(parent, 'temp', 'f.txt'), 'PRIVATE');
  await fs.rename(parent, path.join(root, 'parent-moved'));
  await fs.symlink(alias, parent);
  await assert.rejects(
    removeStaleUploads({
      list: () => listTempFiles(path.join(parent, 'temp'), [publicMock]),
      remove: (name) => removeTempFile(path.join(parent, 'temp'), name, [publicMock]),
    }, horizon, 3600),
    /публичн/,
  );
  assert.equal(await fs.readFile(path.join(alias, 'temp', 'f.txt'), 'utf8'), 'PUBLIC');

  const storeDir = path.join(root, 'store');
  await fs.mkdir(storeDir);
  const storeRoots = [path.join(root, 'store-public')];
  await fs.mkdir(storeRoots[0]);
  const fsPromises = require('node:fs/promises');
  const realOpen = fsPromises.open;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  fsPromises.open = async (...args) => {
    const handle = await realOpen(...args);
    if (args[1] === 'wx' && String(args[0]).startsWith(storeDir)) {
      const realWrite = handle.writeFile.bind(handle);
      handle.writeFile = async (bytes) => {
        await realWrite(bytes.subarray(0, 1));
        await handle.utimes(1000, 1000);
        await gate;
        await realWrite(bytes.subarray(1));
      };
    }
    return handle;
  };
  try {
    const store = fileStore(storeDir, storeRoots);
    const pending = store(Buffer.from('ABCD'), '.png');
    await delay(300);
    assert.deepEqual(await listTempFiles(storeDir, storeRoots), [], 'unfinished store write must be invisible to cleanup');
    const survived = await removeStaleUploads({
      list: () => listTempFiles(storeDir, storeRoots),
      remove: (name) => removeTempFile(storeDir, name, storeRoots),
    }, horizon, 3600);
    assert.deepEqual(survived.removed, []);
    release();
    const stored = await pending;
    assert.equal(await fs.readFile(path.join(storeDir, stored), 'utf8'), 'ABCD');
    const reclaimed = await removeStaleUploads({
      list: () => listTempFiles(storeDir, storeRoots),
      remove: (name) => removeTempFile(storeDir, name, storeRoots),
    }, horizon, 3600);
    assert.deepEqual(reclaimed.removed, [stored]);
  } finally {
    fsPromises.open = realOpen;
    release();
  }

  const moving = path.join(root, 'moving');
  await fs.mkdir(moving);
  await fs.writeFile(path.join(moving, 'a'), 'A');
  await fs.writeFile(path.join(moving, 'b'), 'B');
  const moved = await removeStaleUploads({
    list: () => listTempFiles(moving, []),
    remove: async (name) => {
      if (name === 'a') await fs.rename(path.join(moving, 'a'), path.join(moving, 'a-moved'));
      return removeTempFile(moving, name, []);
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

  await removeTempFile(moving, 'a-moved', []);
  await removeTempFile(moving, 'a-moved', []);
  assert.deepEqual(await fs.readdir(moving), []);

  let ticks = 0;
  const healthy = cronScheduler('* * * * * *', async () => { ticks += 1; });
  const failing = cronScheduler('* * * * * *', async () => { throw new Error('task-boom'); });
  await delay(2500);
  assert(ticks >= 2, 'scheduled task must keep running despite a failing sibling');
  healthy.stop();
  failing.stop();

  const clockDir = path.join(root, 'clock');
  const clockPublic = path.join(root, 'clock-public');
  await fs.mkdir(clockDir);
  await fs.mkdir(clockPublic);
  const base = Math.floor(Date.now() / 2000) * 2000 + 1200;
  await delay(Math.max(base - Date.now(), 0) + 10);
  await fs.writeFile(path.join(clockDir, 'target.png'), 'CLOCK');
  const clockStart = base - 1200;
  const exists = name => fs.lstat(path.join(clockDir, name)).then(() => true, () => false);
  const settle = async (iterations = 200) => {
    for (let i = 0; i < iterations; i += 1) await new Promise(setImmediate);
  };
  mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const capturedErrors = [];
  const originalError = console.error;
  try {
    mock.timers.setTime(clockStart);
    console.error = (...args) => { capturedErrors.push(args.join(' ')); };
    let runs = 0;
    const clocked = cronScheduler('*/2 * * * * *', async () => {
      runs += 1;
      await removeStaleUploads({
        list: () => listTempFiles(clockDir, [clockPublic]),
        remove: (name) => removeTempFile(clockDir, name, [clockPublic]),
      }, Date.now(), 3);
    });
    mock.timers.tick(1999); await settle();
    mock.timers.tick(1); await settle();
    assert.equal(runs, 1, 'cron must fire at the mocked 2s boundary');
    assert(await exists('target.png'), 'clocked run removed a file younger than the age');
    mock.timers.tick(1999); await settle();
    mock.timers.tick(1); await settle();
    assert.equal(runs, 2, 'cron must fire at the mocked 4s boundary');
    assert(await exists('target.png'), 'clocked run removed a file younger than the age at 4s');
    mock.timers.tick(2000); await settle();
    assert.equal(runs, 3, 'cron must fire at the mocked 6s boundary');
    assert(!await exists('target.png'), 'clocked run kept a file older than the age');
    mock.timers.tick(2000); await settle();
    assert.equal(runs, 4, 'cron must keep firing at the mocked boundaries');
    assert.deepEqual(capturedErrors, [], 'repeat runs over a cleaned directory must not fail');
    clocked.stop();
  } finally {
    console.error = originalError;
    mock.timers.reset();
  }
});

const appChecks = () => withDirectory('a07-app-', async (root) => {
  execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'ignore' });
  const container = `a07-${crypto.randomBytes(8).toString('hex')}`;
  let started = false;
  let writer = null;
  let writing = null;
  const children = [];
  const scratch = [];
  let swapTarget = null;
  try {
    execFileSync('docker', ['run', '-d', '--rm', '--pull=never', '--name', container, '-p', '127.0.0.1::27017', 'mongo:7']);
    started = true;
    const mongoPort = execFileSync('docker', ['port', container, '27017/tcp'], { encoding: 'utf8' }).trim().split(':').pop();
    const secret = crypto.randomBytes(32).toString('hex');
    const refreshSecret = crypto.randomBytes(32).toString('hex');
    const password = crypto.randomBytes(16).toString('hex');
    const sharedEnv = {
      ...process.env,
      JWT_ACCESS_SECRET: secret,
      JWT_REFRESH_SECRET: refreshSecret,
      UPLOAD_PATH: 'assets',
      UPLOAD_SIZE_LIMIT: '8B',
      UPLOAD_CLEANUP_SCHEDULE: '*/2 * * * * *',
      UPLOAD_CLEANUP_MAX_AGE: '1s',
    };

    const negative = async (override, messagePart) => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'a07-neg-'));
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'a07-negtemp-'));
      scratch.push(cwd, tempDir);
      await fs.writeFile(path.join(cwd, 'package.json'), '{"negative":true}');
      const child = spawn(process.execPath, [appPath], {
        cwd,
        env: {
          ...sharedEnv,
          PORT: String(await freePort()),
          DB_ADDRESS: `mongodb://127.0.0.1:${mongoPort}/a07_bad_${crypto.randomBytes(6).toString('hex')}`,
          UPLOAD_PATH_TEMP: tempDir,
          ...override,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const code = await waitExitBounded(child);
      assert.notEqual(code, 0, `invalid settings ${JSON.stringify(override)} must stop startup`);
      assert(stderr.includes(messagePart), `startup must report ${messagePart}`);
      assert.equal(await fs.readFile(path.join(cwd, 'package.json'), 'utf8'), '{"negative":true}');
      assert.deepEqual(await fs.readdir(tempDir), [], 'rejected startup must not touch the explicit temp path');
    };
    await negative({ UPLOAD_CLEANUP_SCHEDULE: 'every minute' }, 'UPLOAD_CLEANUP_SCHEDULE');
    await negative({ UPLOAD_CLEANUP_SCHEDULE: '61 * * * * *' }, 'UPLOAD_CLEANUP_SCHEDULE');
    await negative({ UPLOAD_CLEANUP_MAX_AGE: '10x' }, 'UPLOAD_CLEANUP_MAX_AGE');
    await negative({ UPLOAD_PATH_TEMP: '' }, 'UPLOAD_PATH_TEMP');
    await negative({ UPLOAD_PATH_TEMP: '.' }, 'UPLOAD_PATH_TEMP');

    const failRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'a07-dbfail-'));
    scratch.push(failRoot);
    await fs.writeFile(path.join(failRoot, 'pending.png'), 'PENDING');
    const failChild = spawn(process.execPath, [appPath], {
      cwd: failRoot,
      env: {
        ...sharedEnv,
        PORT: String(await freePort()),
        UPLOAD_PATH_TEMP: path.join(failRoot, 'files'),
        DB_ADDRESS: `mongodb://127.0.0.1:${await freePort()}/a07_fail_${crypto.randomBytes(6).toString('hex')}?serverSelectionTimeoutMS=1000`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(failChild);
    let failStderr = '';
    failChild.stderr.on('data', (chunk) => { failStderr += chunk; });
    assert.equal(await waitExitBounded(failChild, 30000), 1, 'app must exit with code 1 without MongoDB');
    assert(failStderr.includes('Failed to initialize MongoDB'), 'app must report the MongoDB failure');
    assert.equal(await fs.readFile(path.join(failRoot, 'pending.png'), 'utf8'), 'PENDING');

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

    const port = await freePort();
    const app = spawn(process.execPath, [appPath], {
      cwd: root,
      env: { ...sharedEnv, PORT: String(port), DB_ADDRESS: `mongodb://127.0.0.1:${mongoPort}/a07_${crypto.randomBytes(8).toString('hex')}`, UPLOAD_PATH_TEMP: temporary },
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

    await fs.writeFile(path.join(temporary, 'swap-stale.png'), 'TEMP-SIDE');
    swapTarget = path.join(backend, 'dist/public', `a07-swap-${crypto.randomBytes(4).toString('hex')}`);
    await fs.mkdir(swapTarget);
    await fs.writeFile(path.join(swapTarget, 'swap-stale.png'), 'PUBLIC-SIDE');
    await fs.rename(temporary, path.join(root, 'files-moved'));
    await fs.symlink(swapTarget, temporary);
    await delay(5000);
    assert.equal(await fs.readFile(path.join(swapTarget, 'swap-stale.png'), 'utf8'), 'PUBLIC-SIDE', 'cleanup followed a directory redirect into public');
    assert.equal(await fs.readFile(path.join(root, 'files-moved', 'swap-stale.png'), 'utf8'), 'TEMP-SIDE');
    assert.equal((await get('/images/Shell.png')).status, 200);
    assert.equal((await get('/product')).status, 200);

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

    const slowRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'a07-slow-'));
    scratch.push(slowRoot);
    const slowTemp = path.join(slowRoot, 'files');
    await fs.mkdir(slowTemp);
    const slowPreload = path.join(slowRoot, 'slow.cjs');
    await fs.writeFile(slowPreload, [
      "const fs = require('fs/promises'); const open = fs.open;",
      'fs.open = async (...args) => {',
      '  const h = await open(...args);',
      "  if (args[1] === 'wx' && String(args[0]).startsWith(process.env.UPLOAD_PATH_TEMP + '/')) {",
      '    h.writeFile = async (bytes) => {',
      '      await h.write(bytes.subarray(0, 1));',
      '      await h.utimes(1, 1);',
      "      await require('timers/promises').setTimeout(2600);",
      '      await h.write(bytes.subarray(1));',
      '    };',
      '  }',
      '  return h;',
      '};',
    ].join('\n'));
    const slowPort = await freePort();
    const slowApp = spawn(process.execPath, [appPath], {
      cwd: slowRoot,
      env: {
        ...sharedEnv,
        PORT: String(slowPort),
        DB_ADDRESS: `mongodb://127.0.0.1:${mongoPort}/a07_slow_${crypto.randomBytes(8).toString('hex')}`,
        UPLOAD_PATH_TEMP: slowTemp,
        NODE_OPTIONS: `--require ${slowPreload}`,
      },
      stdio: 'ignore',
    });
    children.push(slowApp);
    const slowUrl = `http://127.0.0.1:${slowPort}`;
    const slowGet = (resource, options) => fetch(slowUrl + resource, options);
    let slowReady = false;
    for (let i = 0; i < 200; i += 1) {
      if (await slowGet('/product').then(res => res.status === 200).catch(() => false)) { slowReady = true; break; }
      if (slowApp.exitCode !== null) break;
      await delay(100);
    }
    assert(slowReady, 'slow-write app failed to start');
    const slowRegistration = await slowGet('/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `${crypto.randomBytes(8).toString('hex')}@example.com`, password: crypto.randomBytes(16).toString('hex') }),
    });
    assert.equal(slowRegistration.status, 200);
    const { accessToken: slowToken } = await slowRegistration.json();
    const slowForm = () => {
      const form = new FormData();
      form.append('file', new Blob([Buffer.alloc(8, 65)], { type: 'image/png' }), 'same.png');
      return slowGet('/upload', { method: 'POST', headers: { Authorization: `Bearer ${slowToken}` }, body: form });
    };
    const slowUpload = slowForm();
    await delay(2200);
    const slowEntries = await fs.readdir(slowTemp);
    assert.equal(slowEntries.length, 1, 'slow upload must have created exactly one file');
    const slowPath = path.join(slowTemp, slowEntries[0]);
    assert(await fs.lstat(slowPath).then(() => true, () => false), 'unfinished upload was removed mid-write');
    const slowResponse = await slowUpload;
    assert.equal(slowResponse.status, 200);
    const slowImage = await slowResponse.json();
    assert.match(slowImage.fileName, /^\/assets\/[0-9a-f-]+\.png$/);
    assert.deepEqual(await fs.readFile(slowPath), Buffer.alloc(8, 65), 'completed upload lost its content');
    assert.equal(path.join(slowTemp, path.basename(slowImage.fileName)), slowPath, 'returned name does not match the stored file');
    let slowReclaimed = false;
    for (let i = 0; i < 60; i += 1) {
      if (await fs.lstat(slowPath).then(() => false, error => error.code === 'ENOENT')) { slowReclaimed = true; break; }
      await delay(200);
    }
    assert(slowReclaimed, 'completed upload was not removed after aging');

    console.log('cleanup unit, cron scheduling and compiled app checks passed');
  } finally {
    if (writer) clearInterval(writer);
    if (writing) await writing.close().catch(() => {});
    for (const child of children) if (child.exitCode === null) { child.kill(); await waitExit(child); }
    if (started) execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
    if (swapTarget) await fs.rm(swapTarget, { recursive: true, force: true });
    for (const directory of scratch) await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(root, { recursive: true, force: true });
  }
});

(async () => {
  await unitChecks();
  await appChecks();
})().catch(error => { console.error(error); process.exitCode = 1; });
