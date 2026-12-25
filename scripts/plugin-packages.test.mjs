import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function projects(t) {
  const base = mkdtempSync(join(tmpdir(), 'plugin-packages-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const peer = join(base, 'peer')
  const dest = join(base, 'desktop/plugins')
  const script = join(base, 'scripts/plugin-packages.mjs')
  mkdirSync(join(base, 'scripts'))
  copyFileSync(new URL('./plugin-packages.mjs', import.meta.url), script)
  const source = join(peer, 'plugins')
  function write(dir, id, key) {
    mkdirSync(join(dir, id, 'scripts'), { recursive: true })
    mkdirSync(join(dir, '_shared'), { recursive: true })
    writeFileSync(
      join(dir, id, 'manifest.json'),
      JSON.stringify({
        schema_version: 1,
        version: '1.0.0',
        platform_id: id,
        package_id: key,
        capabilities: {
          actions: ['http.request'],
          network_hosts: ['example.com'],
          context_fields: ['request'],
        },
        flows: {
          generate_text: {
            steps: [{ action: 'plugin.run_js', script_files: ['@shared/util.js', 'run.js'] }],
          },
        },
      })
    )
    writeFileSync(join(dir, id, 'scripts/run.js'), 'function main(){return value}')
    writeFileSync(join(dir, '_shared/util.js'), 'const value = 1')
  }
  write(dest, 'local', 'shared')
  write(source, 'remote', 'shared')
  write(source, 'standalone', 'standalone')
  writeFileSync(join(dest, 'plugins.index.json'), JSON.stringify({ plugins: ['local'] }))
  writeFileSync(
    join(source, 'plugins.index.json'),
    JSON.stringify({ plugins: ['remote', 'standalone'] })
  )
  return {
    dest,
    source,
    run: (cmd, ...args) =>
      spawnSync(process.execPath, [script, cmd, peer, ...args], { encoding: 'utf8' }),
  }
}

test('同步共用插件时保留本地平台标识，能够发现差异和重新核对结果', (t) => {
  const { dest, source, run } = projects(t)
  assert.equal(run('check').status, 0)
  writeFileSync(join(source, 'remote/scripts/run.js'), 'function main(){return value + 1}')
  assert.equal(run('check').status, 1)
  assert.equal(run('sync', 'shared').status, 0)
  assert.equal(run('check').status, 0)
  assert.equal(JSON.parse(readFileSync(join(dest, 'local/manifest.json'))).platform_id, 'local')
})
test('独有包仅复制声明过的文件，不自动启用，不覆盖本地共享依赖', (t) => {
  const { dest, source, run } = projects(t)
  writeFileSync(join(source, 'standalone/auth.json'), '{}')
  assert.equal(run('sync', 'standalone').status, 0)
  assert.ok(existsSync(join(dest, 'standalone/scripts/run.js')))
  assert.ok(!existsSync(join(dest, 'standalone/auth.json')))
  assert.deepEqual(JSON.parse(readFileSync(join(dest, 'plugins.index.json'))).plugins, ['local'])
  writeFileSync(join(source, '_shared/util.js'), 'const value = 2')
  assert.equal(run('sync', 'shared').status, 1)
  assert.equal(readFileSync(join(dest, '_shared/util.js'), 'utf8'), 'const value = 1')
})
test('同步前拒绝越界脚本引用和未声明的原子操作', (t) => {
  const { source, run } = projects(t)
  writeFileSync(
    join(source, 'remote/scripts/run.js'),
    "function main(){host.call('file.read_json',{})}"
  )
  assert.match(run('sync', 'shared').stderr, /未声明原子能力/)
  const manifest = join(source, 'remote/manifest.json')
  const data = JSON.parse(readFileSync(manifest, 'utf8'))
  data.flows.generate_text.steps[0].script_files = ['../run.js']
  writeFileSync(manifest, JSON.stringify(data))
  assert.match(run('check').stderr, /脚本引用无效/)
})
