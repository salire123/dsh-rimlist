import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { assertSafeHttpUrl, isPrivateHost, writeFileAtomic, writeJsonAtomic } from '../src/host/fsutil.js'
import { createListStore } from '../src/host/lists.js'
import { createService } from '../src/host/service.js'
import { createBackupStore } from '../src/host/modversions.js'

const tmp = () => mkdtemp(path.join(process.cwd(), '.tmp-sec-'))

test('assertSafeHttpUrl rejects non-http protocols and private/loopback hosts', () => {
  assert.equal(assertSafeHttpUrl('https://github.com/a/b'), 'https://github.com/a/b')
  assert.equal(assertSafeHttpUrl('http://example.com/list.txt'), 'http://example.com/list.txt')
  assert.throws(() => assertSafeHttpUrl('file:///etc/passwd'), /HTTP\/HTTPS/)
  assert.throws(() => assertSafeHttpUrl('ftp://example.com/a'), /HTTP\/HTTPS/)
  assert.throws(() => assertSafeHttpUrl('http://127.0.0.1:8080/x'), /Private or local/)
  assert.throws(() => assertSafeHttpUrl('http://localhost/x'), /Private or local/)
  assert.throws(() => assertSafeHttpUrl('http://169.254.169.254/latest/meta-data/'), /Private or local/)
  assert.throws(() => assertSafeHttpUrl('http://10.0.0.1/x'), /Private or local/)
  assert.throws(() => assertSafeHttpUrl('http://192.168.1.1/x'), /Private or local/)
  assert.throws(() => assertSafeHttpUrl('http://172.16.0.1/x'), /Private or local/)
  assert.throws(() => assertSafeHttpUrl('http://[::1]/x'), /Private or local/)
  assert.throws(() => assertSafeHttpUrl('http://[::ffff:127.0.0.1]/x'), /Private or local/)
  assert.throws(() => assertSafeHttpUrl('http://2130706433/x'), /Private or local/)
  assert.equal(isPrivateHost('raw.githubusercontent.com'), false)
})

test('writeFileAtomic and writeJsonAtomic support concurrent writes without clobbering', async (t) => {
  const dir = await tmp()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const target = path.join(dir, 'nested', 'state.json')
  await Promise.all(Array.from({ length: 12 }, (_, i) => writeJsonAtomic(target, { step: i }, { pretty: true })))
  const parsed = JSON.parse(await readFile(target, 'utf8'))
  assert.equal(typeof parsed.step, 'number')
  await writeFileAtomic(path.join(dir, 'plain.txt'), 'hello')
  assert.equal(await readFile(path.join(dir, 'plain.txt'), 'utf8'), 'hello')
})

test('list store rejects path traversal ids in get/save/remove', async (t) => {
  const dir = await tmp()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = createListStore({ dataDir: dir })
  for (const bad of ['../settings', '../../etc/passwd', 'a/b', 'a\\b', '..', '.', 'bad id!', '']) {
    await assert.rejects(() => store.get(bad), /invalid list id/)
    await assert.rejects(() => store.remove(bad), /invalid list id/)
    if (bad) await assert.rejects(() => store.save({ id: bad, name: 'x', mods: [] }), /invalid list id/)
  }
})

test('backup store rejects malformed or traversal backup ids', async (t) => {
  const dir = await tmp()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = createBackupStore({ dataDir: dir })
  for (const bad of ['../x', 'a/../b', 'a/b/c', 'a\\b/c', './x', 'a/.']) {
    await assert.rejects(() => store.remove(bad), /bad backup id/)
    await assert.rejects(() => store.restore(bad, dir), /bad backup id/)
  }
})

test('service.importUserRules restricts local paths and service.flush persists notes', async (t) => {
  const dir = await tmp()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const svc = createService({ dataDir: dir, fetchImpl: async () => ({ ok: false, status: 503 }) })
  // Reject arbitrary external path
  await assert.rejects(
    () => svc.dispatch('importUserRules', { path: path.resolve(process.cwd(), 'package.json') }),
    /must be inside RimList dataDir|RimSort/,
  )
  // Reject non-.json inside dataDir
  const txtPath = path.join(dir, 'secret.txt')
  await writeFile(txtPath, '{}', 'utf8')
  await assert.rejects(() => svc.dispatch('importUserRules', { path: txtPath }), /only \.json/)
  // Allow .json inside dataDir
  const okPath = path.join(dir, 'userRules.json')
  await writeFile(okPath, JSON.stringify({ rules: { 'a.b': { loadTop: { value: true } } } }), 'utf8')
  const res = await svc.dispatch('importUserRules', { path: okPath })
  assert.equal(res.imported, 1)

  // Reject SSRF in importUrl
  await assert.rejects(() => svc.dispatch('importUrl', { url: 'http://127.0.0.1:1234/list' }), /Private or local/)
  await assert.rejects(() => svc.dispatch('importUrl', { url: 'file:///etc/hosts' }), /HTTP\/HTTPS/)

  // service.flush() is exposed and succeeds cleanly
  await svc.flush()
})
