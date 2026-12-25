import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { isDeepStrictEqual } from 'node:util'

// 只打包清单引用的脚本及声明的资源。插件索引、账号数据、运行目录始终由目标应用管理。
const root = fileURLToPath(new URL('../', import.meta.url))
const validId = (name) => typeof name === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(name)
const check = (ok, message) => {
  if (!ok) throw new Error(message)
}
function file(dir, relative) {
  let path = dir
  for (const part of relative.split('/')) {
    path = join(path, part)
    check(!lstatSync(path).isSymbolicLink(), '插件包不接受符号链接 ' + path)
  }
  check(lstatSync(path).isFile(), '插件资源不是普通文件 ' + path)
  return readFileSync(path, 'utf8')
}

function readPackage(dir, id) {
  check(validId(id), '无效的插件目录名')
  const manifest = JSON.parse(file(dir, id + '/manifest.json'))
  const key = manifest.package_id ?? id
  check(validId(key) && manifest.platform_id === id, id + ' 的插件标识不一致')
  check(manifest.schema_version === 1 && /^\d+\.\d+\.\d+$/.test(manifest.version), id + ' 版本无效')
  for (const name of ['actions', 'network_hosts', 'context_fields'])
    check(Array.isArray(manifest.capabilities?.[name]), id + ' 未声明 ' + name)
  const files = new Map()
  function include(path) {
    if (!files.has(path))
      files.set(path, file(dir, path.startsWith('_shared/') ? path : id + '/' + path))
    return files.get(path)
  }
  function script(ref) {
    check(typeof ref === 'string' && /^(?:@shared\/)?[\w.-]+\.js$/.test(ref), id + ' 脚本引用无效')
    return include(ref.startsWith('@shared/') ? '_shared/' + ref.slice(8) : 'scripts/' + ref)
  }
  function references(node) {
    if (!node || typeof node !== 'object') return
    for (const [field, value] of Object.entries(node)) {
      if (field === 'script_files') value.forEach(script)
      else if (field === 'script_file' || field === 'token_script_file') script(value)
      else references(value)
    }
  }
  references(manifest)
  for (const name of manifest.package_assets ?? []) {
    check(/^(?:scripts\/[\w.-]+\.cjs|[\w.-]+\.ipynb)$/.test(name), id + ' 非法插件资源')
    include(name)
  }
  const models = new Set()
  const flows = new Set()
  for (const profile of [manifest, manifest.gateway ?? {}]) {
    const actions = new Set([
      ...manifest.capabilities.actions,
      ...(profile.capabilities?.actions ?? []),
    ])
    for (const model of profile.models ?? []) {
      check(model.model_id && !models.has(model.model_id), id + ' 模型标识为空或重复')
      models.add(model.model_id)
      const r = model.capabilities?.reasoning
      check(
        !r?.default_effort || r.efforts.includes(r.default_effort),
        model.model_id + ' 默认推理档位无效'
      )
    }
    for (const [name, flow] of Object.entries(profile.flows ?? {})) {
      check(!flows.has(name) && flow.steps?.length, id + ' 流程重复或为空 ' + name)
      flows.add(name)
      for (const step of flow.steps) {
        if (step.action !== 'plugin.run_js') continue
        const refs = step.script_files ?? [step.script_file]
        const source = refs.map(script).join('\n;\n')
        check(/\bfunction\s+main\s*\(/.test(source), id + '/' + name + ' 缺少 main')
        new Script(source, { filename: id + '/' + name })
        for (const ref of refs.filter((ref) => !ref.startsWith('@shared/'))) {
          for (const [, action] of script(ref).matchAll(
            /\bhost\.(?:call|tryCall|stream)\(\s*['"]([\w.]+)['"]/g
          ))
            check(actions.has(action), id + '/' + name + ' 未声明原子能力 ' + action)
        }
      }
    }
  }
  check(flows.size, id + ' 未配置流程')
  for (const id of Object.keys(manifest.gateway?.model_capabilities ?? {}))
    check(models.has(id), '网关模型不存在 ' + id)
  return { id, key, manifest, files }
}

function catalog(project) {
  const dir = existsSync(join(project, 'desktop/plugins/plugins.index.json'))
    ? join(project, 'desktop/plugins')
    : join(project, 'plugins')
  check(lstatSync(dir).isDirectory(), '无效插件根目录')
  const { plugins } = JSON.parse(file(dir, 'plugins.index.json'))
  check(Array.isArray(plugins) && plugins.length, '插件索引无效 ' + dir)
  const packages = new Map()
  for (const id of plugins) {
    const entry = readPackage(dir, id)
    check(!packages.has(entry.key), '重复插件包 ' + entry.key)
    packages.set(entry.key, entry)
  }
  return { dir, packages }
}

function compare(local, peer) {
  const shared = []
  for (const [key, current] of local.packages) {
    const other = peer.packages.get(key)
    if (!other) continue
    shared.push(key)
    const normalized = { ...other.manifest, platform_id: current.id }
    check(isDeepStrictEqual(current.manifest, normalized), key + ' 清单不同')
    for (const [name, content] of current.files)
      check(other.files.get(name) === content, key + ' 脚本不同 ' + name)
    check(other.files.size === current.files.size, key + ' 资源数不同')
  }
  check(shared.length, '没有可比对的插件包')
  console.log('共同插件包一致', shared.join(', '))
}

// 从明确指定的受信任源码目录同步单个包。独有平台仅落盘，不自动授予权限或启用。
function sync(local, peer, key) {
  const source =
    peer.packages.get(key) ?? [...peer.packages.values()].find((item) => item.id === key)
  check(source, '请指定来源索引中的 package_id 或 platform_id')
  const target = local.packages.get(source.key)
  const id = target?.id ?? source.id
  const dir = join(local.dir, id)
  if (!target) check(!existsSync(dir), '目标目录已存在，拒绝覆盖未启用的插件')
  const pending = new Map()
  for (const [name, content] of source.files) {
    const path = name.startsWith('_shared/') ? name : id + '/' + name
    if (existsSync(join(local.dir, path))) {
      if (file(local.dir, path) === content) continue
      check(!name.startsWith('_shared/'), '共享依赖有差异，请先核对所有使用方 ' + name)
      check(target?.files.has(name), '拒绝覆盖未声明文件 ' + name)
    }
    pending.set(path, content)
  }
  const json = file(peer.dir, source.id + '/manifest.json')
  const manifest = json.replace(/("platform_id"\s*:\s*)"[^"]+"/, '$1"' + id + '"')
  check(JSON.parse(manifest).platform_id === id, '目标平台标识替换失败')
  pending.set(id + '/manifest.json', manifest)
  for (const [path, content] of pending) {
    const folder = path.slice(0, path.lastIndexOf('/'))
    for (const part of [folder.split('/')[0], folder]) {
      const dest = join(local.dir, part)
      if (!existsSync(dest)) mkdirSync(dest)
      check(lstatSync(dest).isDirectory(), '目标目录无效 ' + dest)
    }
    const out = join(local.dir, path)
    writeFileSync(out, content, { flag: existsSync(out) && target ? 'w' : 'wx' })
  }
  readPackage(local.dir, id)
  console.log('已同步', id, '，启用列表未更改')
}

try {
  const [command, other, key] = process.argv.slice(2)
  const local = catalog(root)
  if (command === 'check') {
    console.log('插件包检查通过', local.packages.size)
    if (other) compare(local, catalog(resolve(other)))
  } else if (command === 'sync' && other && key) {
    sync(local, catalog(resolve(other)), key)
  } else throw new Error('用法：check [另一项目根目录] 或 sync <来源项目根目录> <包名>')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
