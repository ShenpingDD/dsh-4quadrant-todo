// lark-cli 解析顺序验证：LARK_CLI 环境变量 > 飞书连接器 binDir > @larksuite/cli 默认 bin/ > PATH
// 用临时目录里造的可执行假文件当 CLI，不调用真实的 lark-cli；结束时清理自己造的目录。

import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../../lib/index.js'
import { resolveLarkCli, setConnectorBinDir } from '../../lib/sync.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const exeName = process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli'
const work = mkdtempSync(path.join(tmpdir(), 'dsh-4quadrant-cli-'))

let passed = 0
let failed = 0
function check(name, condition, actual) {
  if (condition) {
    passed += 1
    console.log(`ok   ${name}`)
  } else {
    failed += 1
    console.log(`FAIL ${name}`)
    console.log(`      实际: ${JSON.stringify(actual)}`)
  }
}

function fakeCli(dir) {
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, exeName)
  writeFileSync(file, '#!/bin/sh\necho "lark-cli fake 0.0.0"\n')
  chmodSync(file, 0o755)
  return file
}

const savedEnv = process.env.LARK_CLI
const fakeBin = fakeCli(path.join(work, 'connector-bin'))
const envBin = fakeCli(path.join(work, 'env-bin'))
const fixtureDir = path.join(repoRoot, 'node_modules', '@larksuite', 'cli')
const fixtureCreated = existsSync(fixtureDir) === false
const fixtureBin = fakeCli(path.join(fixtureDir, 'bin'))

try {
  // 1. 环境变量优先级最高，即使连接器 binDir 可用也用它
  process.env.LARK_CLI = envBin
  setConnectorBinDir(path.dirname(fakeBin))
  let resolved = resolveLarkCli()
  check('LARK_CLI 环境变量优先于连接器 binDir', resolved.source === 'env' && resolved.command === envBin, resolved)

  // 2. 没有环境变量时，用连接器配置的 binDir
  delete process.env.LARK_CLI
  setConnectorBinDir(path.dirname(fakeBin))
  resolved = resolveLarkCli()
  check('连接器 binDir 命中时使用其下的 lark-cli', resolved.source === 'connector' && resolved.command === fakeBin, resolved)

  // 3. binDir 是空串或无效目录时，看 @larksuite/cli 包的默认 bin 目录
  setConnectorBinDir('')
  resolved = resolveLarkCli()
  check('binDir 为空时使用 profile 里 @larksuite/cli 的默认 bin', resolved.source === 'connector' && resolved.command === fixtureBin, resolved)
  setConnectorBinDir(path.join(work, 'missing-dir'))
  resolved = resolveLarkCli()
  check('binDir 无效时改为找 @larksuite/cli 的默认 bin', resolved.source === 'connector' && resolved.command === fixtureBin, resolved)

  // 4. 连接器没装时回到 PATH 的 lark-cli
  rmSync(path.join(repoRoot, 'node_modules'), { recursive: true, force: true })
  setConnectorBinDir('')
  resolved = resolveLarkCli()
  check('连接器未安装时使用 PATH 里的 lark-cli', resolved.source === 'path' && resolved.command === 'lark-cli', resolved)

  // 5. 插件加载时从宿主 configEditor 读出飞书连接器配置的 binDir 并交给解析逻辑
  const handlers = new Map()
  const ctx = {
    get(serviceName) {
      if (serviceName === 'webServer') {
        return {
          register(route) {
            handlers.set(route.path, route)
            return () => handlers.delete(route.path)
          }
        }
      }
      if (serviceName === 'std:timer') return { interval: () => () => {}, timeout: () => () => {} }
      if (serviceName === 'configEditor') {
        return {
          configuration() {
            return [
              {
                entry: { options: { name: '@deepseek-ai/dsh-feishu', config: {} } },
                inherited: { binDir: path.dirname(fakeBin) },
                override: {}
              }
            ]
          }
        }
      }
      return undefined
    },
    effect(fn) {
      return fn()
    },
    on() {
      return () => {}
    }
  }
  apply(ctx, { dataDir: path.join(work, 'data') })
  resolved = resolveLarkCli()
  check('apply 时读取连接器配置 binDir', resolved.source === 'connector' && resolved.command === fakeBin, resolved)
  check('apply 仍注册 26 条路由', handlers.size === 26, handlers.size)
} finally {
  if (savedEnv === undefined) delete process.env.LARK_CLI
  else process.env.LARK_CLI = savedEnv
  setConnectorBinDir('')
  if (fixtureCreated) rmSync(path.join(repoRoot, 'node_modules'), { recursive: true, force: true })
  rmSync(work, { recursive: true, force: true })
}

console.log(`\n共 ${passed + failed} 项，失败 ${failed}`)
process.exit(failed === 0 ? 0 : 1)
