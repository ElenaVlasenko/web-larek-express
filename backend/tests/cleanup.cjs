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
const { tempDirectoryAccess } = require('../src/adapters/files');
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
// Removes only the container of this run with its anonymous volumes, then proves that both are gone.
const removeDatabase = (container) => {
  const mounts = JSON.parse(execFileSync('docker', ['inspect', '--format', '{{json .Mounts}}', container], { encoding: 'utf8' }));
  const volumes = mounts.filter(mount => mount.Type === 'volume' && /^[0-9a-f]{64}$/.test(mount.Name)).map(mount => mount.Name);
  execFileSync('docker', ['rm', '-f', '-v', container], { stdio: 'ignore' });
  const left = execFileSync('docker', ['volume', 'ls', '-q'], { encoding: 'utf8' }).split('\n').filter(name => volumes.includes(name));
  assert.deepEqual(left, [], 'anonymous volumes of the test database are removed with it');
};
const future = () => Date.now() + 25 * 60 * 60 * 1000;
const exists = file => fs.lstat(file).then(() => true, () => false);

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

  const agingPublic = path.join(root, 'aging-public');
  const aging = path.join(root, 'aging');
  await fs.mkdir(aging);
  await fs.writeFile(path.join(aging, 'old.txt'), 'old');
  await fs.writeFile(path.join(aging, 'new.txt'), 'new');
  await fs.utimes(path.join(aging, 'new.txt'), new Date(1000), new Date(1000));
  await fs.symlink(path.join(root, 'outside.txt'), path.join(aging, 'link.txt'));
  await fs.mkdir(path.join(aging, 'nested'));
  await fs.writeFile(path.join(aging, 'nested', 'inner.txt'), 'inner');
  const agingAccess = await tempDirectoryAccess(aging, [agingPublic]);
  const listed = await agingAccess.list();
  assert.deepEqual(listed.map(file => file.name).sort(), ['new.txt', 'old.txt']);
  const changed = new Map(listed.map(file => [file.name, file.changedAt]));
  assert(Math.abs(changed.get('old.txt') - Date.now()) < 500);
  assert(changed.get('new.txt') > Date.now() - 500, 'birthtime must outweigh a reset mtime');
  assert.deepEqual(await staleUploadNames(agingAccess.list, Date.now(), 1), []);
  const touched = await fs.open(path.join(aging, 'new.txt'), 'a');
  const touching = setInterval(() => { touched.writeFile('x').catch(() => {}); }, 200);
  await touched.writeFile('x');
  await delay(1100);
  clearInterval(touching);
  await touched.close();
  assert.deepEqual(await staleUploadNames(agingAccess.list, Date.now(), 1), ['old.txt']);
  const horizon = future();
  assert.deepEqual((await staleUploadNames(agingAccess.list, horizon, 3600)).sort(), ['new.txt', 'old.txt']);
  await agingAccess.close();

  for (const phase of ['before-list', 'after-list', 'at-unlink']) {
    for (const publicTarget of [true, false]) {
      const caseRoot = path.join(root, `swap-${phase}-${publicTarget ? 'public' : 'outside'}`);
      const publicDir = path.join(caseRoot, 'public');
      const temp = path.join(caseRoot, 'temp');
      const target = publicTarget ? publicDir : path.join(caseRoot, 'outside');
      for (const directory of new Set([publicDir, temp, target])) await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(temp, 'a.png'), 'TEMP');
      await fs.writeFile(path.join(target, 'a.png'), 'KEEP');
      const access = await tempDirectoryAccess(temp, [publicDir]);
      const swap = async () => {
        await fs.rename(temp, `${temp}-saved`);
        await fs.symlink(target, temp);
      };
      const realUnlink = fs.unlink;
      try {
        try {
          if (phase === 'before-list') await swap();
          if (phase === 'at-unlink') {
            fs.unlink = async (...args) => { await swap(); return realUnlink(...args); };
          }
          const result = await removeStaleUploads({
            list: access.list,
            remove: async (name) => {
              if (phase === 'after-list') await swap();
              return access.remove(name);
            },
          }, horizon, 1);
          assert.deepEqual(result.failed, [], `${phase} against ${target} reported failures`);
          assert.deepEqual(result.removed, ['a.png'], `${phase} against ${target} lost the authorized deletion`);
        } finally {
          fs.unlink = realUnlink;
        }
      } finally {
        await access.close().catch(() => {});
      }
      assert.equal(await fs.readFile(path.join(target, 'a.png'), 'utf8'), 'KEEP', `${phase} against ${target} removed a foreign file`);
      assert(!await exists(path.join(`${temp}-saved`, 'a.png')), `${phase} against ${target} lost the pinned cleanup`);
      await fs.rm(caseRoot, { recursive: true, force: true });
    }
  }

  for (const swapKind of ['temp', 'parent']) {
    for (const publicTarget of [true, false]) {
      const caseRoot = path.join(root, `open-swap-${swapKind}-${publicTarget ? 'public' : 'outside'}`);
      const parent = path.join(caseRoot, 'parent');
      const temp = path.join(parent, 'temp');
      const publicDir = path.join(caseRoot, 'public');
      const target = publicTarget ? publicDir : path.join(caseRoot, 'outside');
      await fs.mkdir(temp, { recursive: true });
      await fs.mkdir(path.join(target, 'temp'), { recursive: true });
      await fs.writeFile(path.join(temp, 'a.png'), 'TEMP');
      await fs.writeFile(path.join(target, 'temp', 'a.png'), 'KEEP');
      const swap = async () => {
        if (swapKind === 'temp') {
          await fs.rename(temp, `${temp}-saved`);
          await fs.symlink(path.join(target, 'temp'), temp);
        } else {
          await fs.rename(parent, `${parent}-saved`);
          await fs.symlink(target, parent);
        }
      };
      const realOpen = fs.open;
      let swapped = false;
      fs.open = async (...args) => {
        if (!swapped) {
          swapped = true;
          await swap();
        }
        return realOpen(...args);
      };
      try {
        await assert.rejects(
          tempDirectoryAccess(temp, [publicDir]),
          /не совпадает с разрешённым/,
          `${swapKind} swap to ${target} must refuse the opened identity`,
        );
      } finally {
        fs.open = realOpen;
      }
      assert.equal(await fs.readFile(path.join(target, 'temp', 'a.png'), 'utf8'), 'KEEP', `${swapKind} swap to ${target} removed a foreign file`);
      await fs.rm(caseRoot, { recursive: true, force: true });
    }
  }

  const refusalDir = path.join(root, 'refusal');
  const fsSync = require('node:fs');
  const missingError = Object.assign(new Error('EACCES sentinel'), { code: 'EACCES' });
  const realStatSync = fsSync.statSync;
  fsSync.statSync = (...args) => {
    if (String(args[0]).startsWith('/proc/self/fd/')) throw missingError;
    return realStatSync(...args);
  };
  let causePreserved = false;
  const beforeFds = new Set(await fs.readdir('/proc/self/fd'));
  try {
    await assert.rejects(tempDirectoryAccess(refusalDir, [path.join(root, 'refusal-public')]), (error) => {
      causePreserved = error.cause === missingError;
      return /proc\/self\/fd/.test(error.message);
    });
  } finally {
    fsSync.statSync = realStatSync;
  }
  assert(causePreserved, 'original caught error must be preserved as cause');
  const afterFds = new Set(await fs.readdir('/proc/self/fd'));
  for (const fd of afterFds) assert(beforeFds.has(fd), 'refused access must close its directory handle');

  const mismatchDir = path.join(root, 'mismatch');
  fsSync.statSync = (...args) => {
    const stats = realStatSync(...args);
    if (String(args[0]).startsWith('/proc/self/fd/')) {
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { ino: stats.ino + 1 });
    }
    return stats;
  };
  try {
    await assert.rejects(tempDirectoryAccess(mismatchDir, [path.join(root, 'mismatch-public')]), /не совпадает с разрешённым/);
  } finally {
    fsSync.statSync = realStatSync;
  }

  const storeDir = path.join(root, 'store');
  await fs.mkdir(storeDir);
  const storeRoots = [path.join(root, 'store-public')];
  await fs.mkdir(storeRoots[0]);
  const storeAccess = await tempDirectoryAccess(storeDir, storeRoots);
  const realOpen = fs.open;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  fs.open = async (...args) => {
    const handle = await realOpen(...args);
    if (args[1] === 'wx' && String(args[0]).includes('/proc/self/fd/')) {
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
    const pending = storeAccess.store(Buffer.from('ABCD'), '.png');
    await delay(300);
    assert.deepEqual(await storeAccess.list(), [], 'unfinished store write must be invisible to cleanup');
    const survived = await removeStaleUploads(storeAccess, horizon, 3600);
    assert.deepEqual(survived.removed, []);
    release();
    const stored = await pending;
    assert.equal(await fs.readFile(path.join(storeDir, stored), 'utf8'), 'ABCD');
    const reclaimed = await removeStaleUploads(storeAccess, horizon, 3600);
    assert.deepEqual(reclaimed.removed, [stored]);
  } finally {
    fs.open = realOpen;
    release();
    await storeAccess.close().catch(() => {});
  }

  const bindingDir = path.join(root, 'binding');
  const bindingAccess = await tempDirectoryAccess(bindingDir, []);
  const roundTrip = await bindingAccess.store(Buffer.from('RT'), '.png');
  assert.equal(await fs.readFile(path.join(bindingDir, roundTrip), 'utf8'), 'RT');
  assert.deepEqual((await bindingAccess.list()).map(file => file.name), [roundTrip]);
  await bindingAccess.remove(roundTrip);
  await fs.rmdir(bindingDir);
  await assert.rejects(bindingAccess.store(Buffer.from('AB'), '.png'), { code: 'ENOENT' }, 'store must fail safely when the binding is lost');
  assert.deepEqual(await bindingAccess.list(), [], 'lost binding must not expose foreign files');
  assert(!await exists(bindingDir), 'lost binding must not recreate the directory');
  await bindingAccess.close();

  const moving = path.join(root, 'moving');
  await fs.mkdir(moving);
  await fs.writeFile(path.join(moving, 'a'), 'A');
  await fs.writeFile(path.join(moving, 'b'), 'B');
  const movingAccess = await tempDirectoryAccess(moving, []);
  const moved = await removeStaleUploads({
    list: movingAccess.list,
    remove: async (name) => {
      if (name === 'a') await fs.rename(path.join(moving, 'a'), path.join(moving, 'a-moved'));
      return movingAccess.remove(name);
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

  await movingAccess.remove('a-moved');
  await movingAccess.remove('a-moved');
  assert.deepEqual(await fs.readdir(moving), []);
  await movingAccess.close();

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
  const clockAccess = await tempDirectoryAccess(clockDir, [clockPublic]);
  const base = Math.floor(Date.now() / 2000) * 2000 + 1200;
  await delay(Math.max(base - Date.now(), 0) + 10);
  await fs.writeFile(path.join(clockDir, 'target.png'), 'CLOCK');
  const clockStart = base - 1200;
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
      await removeStaleUploads(clockAccess, Date.now(), 3);
    });
    mock.timers.tick(1999); await settle();
    mock.timers.tick(1); await settle();
    assert.equal(runs, 1, 'cron must fire at the mocked 2s boundary');
    assert(await exists(path.join(clockDir, 'target.png')), 'clocked run removed a file younger than the age');
    mock.timers.tick(1999); await settle();
    mock.timers.tick(1); await settle();
    assert.equal(runs, 2, 'cron must fire at the mocked 4s boundary');
    assert(await exists(path.join(clockDir, 'target.png')), 'clocked run removed a file younger than the age at 4s');
    mock.timers.tick(2000); await settle();
    assert.equal(runs, 3, 'cron must fire at the mocked 6s boundary');
    assert(!await exists(path.join(clockDir, 'target.png')), 'clocked run kept a file older than the age');
    mock.timers.tick(2000); await settle();
    assert.equal(runs, 4, 'cron must keep firing at the mocked boundaries');
    assert.deepEqual(capturedErrors, [], 'repeat runs over a cleaned directory must not fail');
    clocked.stop();
  } finally {
    console.error = originalError;
    mock.timers.reset();
    await clockAccess.close().catch(() => {});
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
  const swapTargets = [];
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
    await fs.mkdir(path.join(failRoot, 'files'));
    await fs.writeFile(path.join(failRoot, 'files', 'pending.png'), 'PENDING');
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
    assert(failStderr.includes('Failed to initialize MongoDB'), 'app must report the initialization failure');
    assert.equal(await fs.readFile(path.join(failRoot, 'files', 'pending.png'), 'utf8'), 'PENDING');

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
    assert.equal(registration.status, 201);
    const { accessToken } = await registration.json();
    const upload = async () => {
      const form = new FormData();
      form.append('file', new Blob([Buffer.alloc(8, 65)], { type: 'image/png' }), 'same.png');
      return get('/upload', { method: 'POST', headers: { Authorization: `Bearer ${accessToken}` }, body: form });
    };
    const first = await upload();
    assert.equal(first.status, 201);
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
    assert.equal(kept.status, 201);
    const keptImage = await kept.json();
    const keptPath = path.join(temporary, path.basename(keptImage.fileName));
    writing = await fs.open(path.join(temporary, 'in-progress.png'), 'wx');
    writer = setInterval(() => { writing.writeFile('x').catch(() => {}); }, 200);
    await writing.writeFile('x');
    await fs.utimes(path.join(temporary, 'in-progress.png'), new Date(1000), new Date(1000));

    assert(await exists(keptPath), 'fresh upload removed within its age window');
    assert(await exists(path.join(temporary, 'in-progress.png')), 'in-progress file lost');
    assert(await exists(path.join(temporary, 'link.png')), 'symlink inside temp must survive');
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
    assert(await exists(path.join(temporary, 'in-progress.png')), 'actively written file must not be removed');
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
    const publicSwap = path.join(backend, 'dist/public', `a07-swap-${crypto.randomBytes(4).toString('hex')}`);
    swapTargets.push(publicSwap);
    await fs.mkdir(publicSwap);
    await fs.writeFile(path.join(publicSwap, 'swap-stale.png'), 'PUBLIC-SIDE');
    await fs.rename(temporary, path.join(root, 'files-moved'));
    await fs.symlink(publicSwap, temporary);
    await delay(5000);
    assert.equal(await fs.readFile(path.join(publicSwap, 'swap-stale.png'), 'utf8'), 'PUBLIC-SIDE', 'cleanup followed the redirect into public');
    assert(!await exists(path.join(root, 'files-moved', 'swap-stale.png')), 'cleanup stopped removing from the authorized directory');

    await fs.unlink(temporary);
    const outsideSwap = path.join(root, 'non-public-target');
    await fs.mkdir(outsideSwap);
    await fs.writeFile(path.join(outsideSwap, 'outside-stale.png'), 'KEEP-OUTSIDE');
    await fs.writeFile(path.join(root, 'files-moved', 'outside-stale.png'), 'ORIGINAL-SIDE');
    await fs.symlink(outsideSwap, temporary);
    await delay(5000);
    assert.equal(await fs.readFile(path.join(outsideSwap, 'outside-stale.png'), 'utf8'), 'KEEP-OUTSIDE', 'cleanup followed the non-public redirect');
    assert(!await exists(path.join(root, 'files-moved', 'outside-stale.png')), 'pinned cleanup lost the renamed original');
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
      "  if (args[1] === 'wx' && String(args[0]).startsWith('/proc/self/fd/')) {",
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
    assert.equal(slowRegistration.status, 201);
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
    assert(await exists(slowPath), 'unfinished upload was removed mid-write');
    const slowResponse = await slowUpload;
    assert.equal(slowResponse.status, 201);
    const slowImage = await slowResponse.json();
    assert.match(slowImage.fileName, /^\/assets\/[0-9a-f-]+\.png$/);
    assert.deepEqual(await fs.readFile(slowPath), Buffer.alloc(8, 65), 'completed upload lost its content');
    assert.equal(path.join(slowTemp, path.basename(slowImage.fileName)), slowPath, 'returned name does not match the stored file');
    let slowReclaimed = false;
    for (let i = 0; i < 60; i += 1) {
      if (!await exists(slowPath)) { slowReclaimed = true; break; }
      await delay(200);
    }
    assert(slowReclaimed, 'completed upload was not removed after aging');

    console.log('cleanup unit, cron scheduling and compiled app checks passed');
  } finally {
    if (writer) clearInterval(writer);
    if (writing) await writing.close().catch(() => {});
    for (const child of children) if (child.exitCode === null) { child.kill(); await waitExit(child); }
    if (started) removeDatabase(container);
    for (const directory of swapTargets) await fs.rm(directory, { recursive: true, force: true });
    for (const directory of scratch) await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(root, { recursive: true, force: true });
  }
});

(async () => {
  await unitChecks();
  await appChecks();
})().catch(error => { console.error(error); process.exitCode = 1; });
