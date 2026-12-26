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
    return async () => { events.push('undo'); };
  };
  const save = async body => { events.push('save'); return body; };
  assert.deepEqual(await createProduct(save, move, input), { status: 'saved', product: input });
  assert.deepEqual(events.splice(0), ['move', 'save']);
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
    assert.equal(String(await images.read(url)), 'data');
    await fs.rename(target, target + '.moved');
    await fs.writeFile(target, 'replacement');
    await assert.rejects(results.find(Boolean)());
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
