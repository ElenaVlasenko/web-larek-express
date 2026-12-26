const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { createProduct, updateProduct } = require('../dist/use-cases/products');
const Product = require('../dist/models/product').default;
const { update } = require('../dist/adapters/products');
const { tempDirectoryAccess } = require('../dist/adapters/files');

const image = { fileName: '/images/test.png', originalName: 'a.png' };
const input = { title: 'AB', category: 'test', image };

test('move precedes the write, compensate only failed writes', async () => {
  const events = [];
  const move = async name => {
    assert.equal(name, image.fileName);
    events.push('move');
    return { publish: () => events.push('publish'), rollback: async () => { events.push('undo'); } };
  };
  const save = async body => { events.push('save'); return body; };
  assert.deepEqual(await createProduct(save, move, input), { status: 'saved', product: input });
  assert.deepEqual(events.splice(0), ['move', 'save', 'publish']);
  const fail = new Error('test');
  await assert.rejects(createProduct(async () => { events.push('save'); throw fail; }, move, input), fail);
  assert.deepEqual(events.splice(0), ['move', 'save', 'undo']);
  assert.equal((await updateProduct(async () => null, move, 'id', { image })).status, 'missing');
  assert.deepEqual(events.splice(0), ['move', 'undo']);
  await updateProduct(async (id, patch) => {
    assert.equal(id, 'id');
    assert.deepEqual(patch, { price: 0 });
    return input;
  }, move, 'id', { price: 0 });
  assert.equal((await createProduct(save, async () => null, input)).status, 'invalidImage');
  await assert.rejects(createProduct(save, async () => { throw fail; }, input), fail);
  assert.deepEqual(events, []);
});

test('schema and update options independently enforce product constraints', async t => {
  for (const patch of [{ title: 'A' }, { title: 'x'.repeat(31) }, { title: 22 },
    { price: -1 }, { price: '2' }, { category: undefined }, { image: { fileName: 'x' } },
    { description: 1 }]) {
    await assert.rejects(new Product({ ...input, ...patch }).validate());
  }
  for (const price of [0, null, 2]) await new Product({ ...input, price }).validate();
  t.mock.method(Product, 'findByIdAndUpdate', (id, change, options) => {
    assert.equal(id, 'id');
    assert.deepEqual(change, { $set: { price: null } });
    assert.deepEqual(options, { runValidators: true, new: true });
    return null;
  });
  assert.equal(await update('id', { price: null }), null);
});

test('moving an upload rejects active writes, links and occupied names', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'product-'));
  const cwd = process.cwd();
  process.chdir(root);
  const temp = await tempDirectoryAccess('temp', ['public']);
  const images = await temp.images('nested/images');
  try {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const original = fs.open;
    let active;
    const started = new Promise(resolve => { active = resolve; });
    const mocked = t.mock.method(fs, 'open', async (...args) => {
      const file = await original(...args);
      if (args[1] === 'wx') {
        active(path.basename(args[0]));
        await pending;
      }
      return file;
    });
    const writing = temp.store(Buffer.from('data'), '.png');
    const url = '/nested/images/' + await started;
    try {
      assert.equal(await images.move(url), null);
    } finally {
      release();
      mocked.mock.restore();
    }
    const name = await writing;
    const target = path.join('public/nested/images', name);
    await fs.writeFile(target, 'existing');
    assert.equal(await images.move(url), null);
    assert.equal(await fs.readFile(target, 'utf8'), 'existing');
    await fs.unlink(target);
    await fs.symlink(path.resolve('temp', name), target);
    assert.equal(await images.move(url), null);
    assert.equal(await images.read(url), null);
    await fs.unlink(target);
    const link = randomUUID() + '.png';
    await fs.symlink(path.resolve('temp', name), path.join('temp', link));
    assert.equal(await images.move('/nested/images/' + link), null);
    const results = await Promise.all([images.move(url), images.move(url)]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(await images.read(url), null);
    await fs.rename(target, target + '.moved');
    await fs.writeFile(target, 'replacement');
    await assert.rejects(results.find(Boolean).rollback());
    assert.equal(await fs.readFile(target, 'utf8'), 'replacement');
    await fs.symlink(root, 'public/redirect');
    await assert.rejects(temp.images('redirect/images'));
  } finally {
    await images.close();
    await temp.close();
    process.chdir(cwd);
    await fs.rm(root, { recursive: true, force: true });
  }
});

const withUpload = async action => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'product-transfer-'));
  const cwd = process.cwd();
  process.chdir(root);
  const temp = await tempDirectoryAccess('temp', ['public']);
  const images = await temp.images('images');
  try {
    const name = await temp.store(Buffer.from('abc'), '.png');
    const fileName = '/images/' + name;
    const body = { ...input, image: { ...image, fileName } };
    await action({ images, name, fileName, body, source: 'temp/' + name, target: 'public' + fileName });
  } finally {
    await images.close();
    await temp.close();
    process.chdir(cwd);
    await fs.rm(root, { recursive: true, force: true });
  }
};

test('a failed stat leaves no copy and the same upload can be retried', t => withUpload(async ({
  images, fileName, body, source,
}) => {
  const open = fs.open;
  let injected = false;
  const fault = t.mock.method(fs, 'open', async (...args) => {
    const file = await open(...args);
    if (args[1] === 'wx' && !injected) {
      file.stat = async () => {
        injected = true;
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      };
    }
    return file;
  });
  await assert.rejects(createProduct(assert.fail, images.move, body), { code: 'EIO' });
  fault.mock.restore();
  assert(injected);
  assert.equal(await fs.readFile(source, 'utf8'), 'abc');
  assert.deepEqual(await fs.readdir('public/images'), []);
  assert.equal(await images.read(fileName), null);
  const result = await createProduct(async () => {
    assert.equal(await images.read(fileName), null);
    return body;
  }, images.move, body);
  assert.equal(result.status, 'saved');
  assert.equal(String(await images.read(fileName)), 'abc');
}));

for (const side of ['source', 'target']) {
  test('replacement at atomic removal survives on ' + side, t => withUpload(async ({
    images, name, body, source, target,
  }) => {
    const victim = side === 'source' ? source : target;
    const rename = fs.rename;
    let injected = false;
    const intercept = () => {
      t.mock.method(fs, 'rename', async (from, to) => {
        if (!injected && path.basename(from) === name) {
          injected = true;
          await rename(victim, victim + '.old');
          await fs.writeFile(victim, 'replacement');
        }
        return rename(from, to);
      });
    };
    if (side === 'source') intercept();
    let saved = false;
    await assert.rejects(createProduct(async () => {
      saved = true;
      intercept();
      throw new Error('rejected');
    }, images.move, body));
    assert(injected);
    assert.equal(saved, side === 'target');
    assert.equal(await fs.readFile(victim, 'utf8'), 'replacement');
    assert.equal(await fs.readFile(victim + '.old', 'utf8'), 'abc');
    if (side === 'source') assert.deepEqual(await fs.readdir('public/images'), []);
  }));
}

test('rejected repeat PATCH keeps the published bytes readable', () => withUpload(async ({
  images, fileName, body, source,
}) => {
  const id = 'a'.repeat(24);
  const created = await createProduct(async () => ({ ...body, _id: id }), images.move, body);
  assert.equal(created.status, 'saved');
  const bytes = Buffer.from('abc');
  assert.deepEqual(await images.read(fileName), bytes);

  const repeat = async () => {
    const [patch, during] = await Promise.all([
      updateProduct(assert.fail, images.move, id, { image: body.image }),
      images.read(fileName),
    ]);
    assert.equal(patch.status, 'invalidImage');
    assert.deepEqual(during, bytes);
    assert.deepEqual(await images.read(fileName), bytes);
  };
  await repeat();
  // Even a new temporary file with the same name must not hide the occupied URL.
  await fs.writeFile(source, 'other');
  await repeat();
  assert.equal(await fs.readFile(source, 'utf8'), 'other');
}));
