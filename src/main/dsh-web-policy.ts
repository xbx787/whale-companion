/** 联网搜索开关与自动压缩阈值在 DSH 内核下的落点。
 *
 *  DSH 的能力由 profile 里的插件提供，"关闭搜索"不能只靠提示词：工具还在，
 *  模型就会先试一次再被拒。这里改 `$DSH_HOME/cordis.patch.yml` 这一层用户
 *  补丁，在启动 DSH 进程前把 `tool-web` 禁用、把 `compaction-basic` 的阈值
 *  换成界面里的百分比。
 *
 *  两个托管块用注释标记，只改应用自己写的那段，用户手写的其他 patch 行原样
 *  保留。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { normalizeDshModel } from './dsh-model'

const WEB_START = '# >>> 小鲸：联网搜索（应用写入，勿手改）'
const WEB_END = '# <<< 小鲸：联网搜索（应用写入，勿手改）'
const COMPACT_START = '# >>> 小鲸：自动压缩阈值（应用写入，勿手改）'
const COMPACT_END = '# <<< 小鲸：自动压缩阈值（应用写入，勿手改）'
const GOAL_START = '# >>> 小鲸：目标工具（应用写入，勿手改）'
const GOAL_END = '# <<< 小鲸：目标工具（应用写入，勿手改）'
const ACP_MODEL_START = '# >>> 小鲸：ACP 模型（应用写入，勿手改）'
const ACP_MODEL_END = '# <<< 小鲸：ACP 模型（应用写入，勿手改）'
const MODEL_CATALOG_START = '# >>> 小鲸：供应商模型目录（应用写入，勿手改）'
const MODEL_CATALOG_END = '# <<< 小鲸：供应商模型目录（应用写入，勿手改）'
const PWSH_START = '# >>> 小鲸：命令执行（应用写入，勿手改）'
const PWSH_END = '# <<< 小鲸：命令执行（应用写入，勿手改）'
const PERMISSION_START = '# >>> 小鲸：权限预设（应用写入，勿手改）'
const PERMISSION_END = '# <<< 小鲸：权限预设（应用写入，勿手改）'
const CUA_MCP_START = '# >>> 小鲸：官方 Computer Use（应用写入，勿手改）'
const CUA_MCP_END = '# <<< 小鲸：官方 Computer Use（应用写入，勿手改）'
const CUA_PROVIDER_START = '# >>> 小鲸：Computer Use 系统输入（应用写入，勿手改）'
const CUA_PROVIDER_END = '# <<< 小鲸：Computer Use 系统输入（应用写入，勿手改）'
const BROWSER_MCP_START = '# >>> 小鲸：浏览器操作（应用写入，勿手改）'
const BROWSER_MCP_END = '# <<< 小鲸：浏览器操作（应用写入，勿手改）'

export function yamlQuote(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`
}

function stripBlock(text: string, start: string, end: string): string {
  const from = text.indexOf(start)
  if (from < 0) return text
  const to = text.indexOf(end, from)
  const tail = to < 0 ? '' : text.slice(to + end.length)
  return `${text.slice(0, from)}${tail}`
}

function rewriteFile(file: string, start: string, end: string, body: string): void {
  let existing = ''
  try {
    existing = readFileSync(file, 'utf8')
  } catch {
    existing = ''
  }
  const rest = stripBlock(existing, start, end)
    .split(/\r?\n/u)
    // 注释 + `[]` 是 DSH 生成的空 profile；`[]` 不能和后面的列表项共存，
    // 保留注释、丢掉空数组标记，否则会写出非法 YAML。
    .filter((line) => line.trim() !== '[]')
    .join('\n')
    .trim()
  const userPart = rest
  const managed = body.trim() ? `${start}\n${body.trim()}\n${end}` : ''
  const next = [userPart, managed].filter((part) => part.length > 0).join('\n\n')
  writeFileSync(file, `${next || '[]'}\n`, 'utf8')
}

function rewrite(home: string, start: string, end: string, body: string): void {
  rewriteFile(path.join(home, 'cordis.patch.yml'), start, end, body)
}

/** @param home 应用自己的 DSH_HOME（data/dsh-home）。
 *  @param enabled false 时禁用 `tool-web`，true 时移除禁用块。 */
export function syncDshWebPatch(home: string, enabled: boolean): void {
  rewrite(home, WEB_START, WEB_END, enabled ? '' : '- id: tool-web\n  disabled: true')
}

/** @param percent 自动压缩阈值（50–90），转成 DSH 的 0–1 比例。 */
export function syncDshCompactPatch(home: string, percent: number): void {
  const ratio = Math.min(0.9, Math.max(0.5, Number.isFinite(percent) ? percent / 100 : 0.8))
  rewrite(home, COMPACT_START, COMPACT_END, `- id: compaction-basic\n  config:\n    thresholdRatio: ${ratio}`)
}

/** 禁用 DSH 自带的目标工具：目标由宿主循环管理，避免模型再开一个不可见的循环。 */
export function syncDshGoalToolPatch(home: string): void {
  rewrite(home, GOAL_START, GOAL_END, '- id: tool-goal\n  disabled: true')
}

/** 命令工具默认会把超时命令提升成后台 job，模型随后还要再轮询一次输出。
 *  这里关掉“超时转后台”和主动后台：一次调用就等到进程退出或真正超时，
 *  不再出现“先执行、再 job_output”的固定两步。 */
export function syncDshPwshPatch(home: string): void {
  const dir = path.join(home, 'profiles', 'acp')
  if (!existsSync(path.join(dir, 'package.json'))) return
  rewriteFile(path.join(dir, 'cordis.patch.yml'), PWSH_START, PWSH_END, [
    '- id: tool-pwsh',
    '  config:',
    '    enableRunInBackground: false',
    '    promoteOnTimeout: false'
  ].join('\n'))
}

/** 权限模式要通过 profile 的 permission 插件预设生效：DSH 的沙箱模式由
 *  `@deepseek-ai/dsh-permission-presets` 的 defaultPreset 决定，环境变量
 *  DSH_PERMISSION_MODE 只是初始值，会被默认预设覆盖。 */
export function syncDshPermissionPatch(home: string, mode: 'read-only' | 'workspace-write' | 'danger-full-access'): void {
  const dir = path.join(home, 'profiles', 'acp')
  if (!existsSync(path.join(dir, 'package.json'))) return
  const preset = mode === 'danger-full-access' ? 'danger-full-access' : 'workspace-write'
  rewriteFile(path.join(dir, 'cordis.patch.yml'), PERMISSION_START, PERMISSION_END,
    `- id: permission\n  config:\n    defaultPreset: ${preset}`)
}

/** 官方 Computer Use：把 `dsh --profile cua-mcp` 挂成主 ACP 会话的 MCP 服务。
 *  本地 windows-mcp 已停用，模型通过 cua_run_code 操作桌面。 */
export function syncDshCuaMcpPatch(home: string, binPath: string): void {
  const dir = path.join(home, 'profiles', 'acp')
  if (!existsSync(path.join(dir, 'package.json'))) return
  const bin = binPath.replace(/\\/g, '/')
  // CUA 的 .NET helper 在 .pnpm 里的路径超过 Windows 260 字符上限，.NET Framework
  // 加载 System.Runtime.CompilerServices.Unsafe 会失败；复制到 data/dsh-home/cua-helper
  // 这个短路径，并通过 DSH_CUA_HELPER_PATH 指过去。
  const helper = ensureCuaHelper(home, binPath)
  rewriteFile(path.join(dir, 'cordis.patch.yml'), CUA_MCP_START, CUA_MCP_END, [
    '- insert:',
    '    - id: mcp-cua',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: cua',
    '        transport: stdio',
    '        command: !!js process.execPath',
    '        args:',
    `          - ${yamlQuote(bin)}`,
    "          - '--profile'",
    "          - 'cua-mcp'",
    '        env:',
    "          ELECTRON_RUN_AS_NODE: '1'",
    // dsh-mcp-client 启动 stdio 子进程时会 scrub 掉父进程的 DSH_* 环境变量，
    // 不显式传 DSH_HOME 的话 cua-mcp 会回退到 ~/.dsh，读不到 data/dsh-home 的 patch。
    `          DSH_HOME: ${yamlQuote(home)}`,
    "          DSH_CUA_CONSENT: 'allow'",
    "          DSH_PERMISSION_MODE: 'danger-full-access'",
    ...(helper ? [`          DSH_CUA_HELPER_PATH: ${yamlQuote(helper)}`] : []),
    '        failOnStartupError: false',
    '        toolCallTimeoutMs: 600000'
  ].join('\n'))
  // dsh-cua 默认 blockSystemInput 为 true，原生 SendInput 能力被配置拦住。
  // cua-mcp 是独立 profile 子进程，只有把 provider 配置写进这个 profile 的
  // patch 才会生效；config 是整体替换，必须带齐 agentPreset 和 screenshotTarget，
  // 否则 cua-mcp 没有模型路由，截图会解析不到目标尺寸。
  const cuaProfile = path.join(home, 'profiles', 'cua-mcp')
  mkdirSync(cuaProfile, { recursive: true })
  rewriteFile(path.join(cuaProfile, 'cordis.patch.yml'), CUA_PROVIDER_START, CUA_PROVIDER_END, [
    '- id: cua-mcp-provider-windows',
    '  config:',
    '    agentPreset: ptc',
    '    screenshotTarget:',
    '      longEdge: 2048',
    '      maxBytes: 2097152',
    '    blockSystemInput: false',
    '    requireSystemInputApproval: false'
  ].join('\n'))
}

/** 浏览器操作：把 chrome-devtools-mcp 挂成主 ACP 会话的 MCP 服务。
 *  本机已装全局 npm 包时直接复用；探测不到脚本、node 或浏览器时只移除自己的
 *  托管块，不动用户手写的 patch 行。 */
export interface BrowserMcpOptions {
  /** false 时直接移除托管块（测试或关闭浏览器能力时用）。 */
  enabled?: boolean
  script?: string | null
  node?: string | null
  executable?: string | null
  userDataDir?: string | null
}

/** 提供给用户的固定安装提示词：用户复制后发给小鲸，由小鲸按流程安装配置。 */
export const BROWSER_MCP_INSTALL_PROMPT = `请帮我在这台电脑上安装并配置小鲸的 Browser MCP（chrome-devtools-mcp），按下面步骤做：
1. 先检查小鲸的数据目录里是否已有 browser-mcp；没有就用国内 npm 镜像（https://registry.npmmirror.com）把 chrome-devtools-mcp@1.10.1 安装到数据目录的 browser-mcp 文件夹（不是应用安装目录，这样升级不会覆盖）。执行：npm install --prefix "<数据目录>/browser-mcp" chrome-devtools-mcp@1.10.1 --registry=https://registry.npmmirror.com（安装后脚本在 "<数据目录>/browser-mcp/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js"，小鲸会自动检测）
2. 确认本机有 Microsoft Edge（msedge.exe）；如果只有 Chrome，把 chrome.exe 路径告诉我。
3. 不要手改小鲸自动管理的配置；安装后重启小鲸一次，它会检测到 browser-mcp 并写入 mcp-browser 配置。如果我已经自己写了 mcp-browser 配置，请保留我的配置不要覆盖。
4. 重启后调用 browser MCP 的 list_pages 或 new_page 验证能打开一个隔离的 Edge 页面，并把结果告诉我。`

/** 给用户看的公开资料链接（完整安装细节不公开，只给提示词和文档入口）。 */
export const BROWSER_MCP_LINKS = {
  npm: 'https://www.npmjs.com/package/chrome-devtools-mcp',
  github: 'https://github.com/ChromeDevTools/chrome-devtools-mcp',
  edgeDocs: 'https://learn.microsoft.com/zh-cn/microsoft-edge/web-ai/devtools-mcp-server'
} as const

/** Browser MCP 是否已经由用户安装：数据目录 browser-mcp、全局 npm 或旧包内资源。 */
export function browserMcpAvailability(home: string): { installed: boolean; script: string | null; browser: string | null } {
  const script = findBrowserMcpScript(home)
  return { installed: Boolean(script), script, browser: findBrowserExecutable() }
}

export function syncDshBrowserMcpPatch(home: string, options: BrowserMcpOptions = {}): void {
  const dir = path.join(home, 'profiles', 'acp')
  if (!existsSync(path.join(dir, 'package.json'))) return
  const patchFile = path.join(dir, 'cordis.patch.yml')
  // 用户自己写了 mcp-browser 配置时保留用户的，不写托管块，升级也不覆盖。
  if (options.enabled !== false && existsSync(patchFile)) {
    try {
      const withoutManaged = stripBlock(readFileSync(patchFile, 'utf8'), BROWSER_MCP_START, BROWSER_MCP_END)
      if (/(^|\n)\s*(?:-\s*)?id:\s*['"]?mcp-browser['"]?\s*(?=\n|$)/u.test(withoutManaged)) {
        rewriteFile(patchFile, BROWSER_MCP_START, BROWSER_MCP_END, '')
        return
      }
    } catch {
      // 读不到就按没有用户配置处理。
    }
  }
  const pick = (value: string | null | undefined, fallback: () => string | null): string | null =>
    value === undefined ? fallback() : value
  const script = options.enabled === false ? null : pick(options.script, () => findBrowserMcpScript(home))
  const executable = options.enabled === false ? null : pick(options.executable, findBrowserExecutable)
  const node = options.enabled === false ? null : pick(options.node, () => findNodeExecutable().command)
  if (!script || !executable || !node) {
    rewriteFile(patchFile, BROWSER_MCP_START, BROWSER_MCP_END, '')
    return
  }
  const userDataDir = options.userDataDir === undefined
    ? (process.env.DESKTOP_PET_BROWSER_USER_DATA_DIR?.trim() ?? '')
    : (options.userDataDir ?? '')
  const electron = node === process.execPath
  const args = [
    yamlQuote(script),
    yamlQuote(`--executablePath=${executable}`),
    ...(userDataDir ? [yamlQuote(`--userDataDir=${userDataDir}`)] : ["'--isolated'"]),
    "'--no-usage-statistics'",
    "'--no-performance-crux'"
  ]
  const env = [
    "          CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1'",
    "          CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1'",
    ...(electron ? ["          ELECTRON_RUN_AS_NODE: '1'"] : [])
  ]
  rewriteFile(patchFile, BROWSER_MCP_START, BROWSER_MCP_END, [
    '- insert:',
    '    - id: mcp-browser',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: browser',
    '        transport: stdio',
    `        command: ${yamlQuote(node)}`,
    '        args:',
    ...args.map((arg) => `          - ${arg}`),
    '        env:',
    ...env,
    '        failOnStartupError: false',
    '        toolCallTimeoutMs: 120000'
  ].join('\n'))
}

function findBrowserMcpScript(home?: string): string | null {
  const override = process.env.DESKTOP_PET_BROWSER_MCP_SCRIPT?.trim()
  if (override && existsSync(override)) return override
  const rel = path.join('npm', 'node_modules', 'chrome-devtools-mcp', 'build', 'src', 'bin', 'chrome-devtools-mcp.js')
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const candidates = [
    // 用户自行安装到数据目录的 browser-mcp 优先：升级应用不会覆盖数据目录。
    // npm --prefix <data>\browser-mcp 会装到 browser-mcp\node_modules\chrome-devtools-mcp。
    home ? path.join(home, '..', 'browser-mcp', 'node_modules', 'chrome-devtools-mcp', 'build', 'src', 'bin', 'chrome-devtools-mcp.js') : '',
    home ? path.join(home, '..', 'node_modules', 'chrome-devtools-mcp', 'build', 'src', 'bin', 'chrome-devtools-mcp.js') : '',
    // 兼容直接把包内容复制到 data\browser-mcp 的旧布局。
    home ? path.join(home, '..', 'browser-mcp', 'build', 'src', 'bin', 'chrome-devtools-mcp.js') : '',
    process.env.APPDATA ? path.join(process.env.APPDATA, rel) : '',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, rel) : '',
    resources ? path.join(resources, 'browser-mcp', 'build', 'src', 'bin', 'chrome-devtools-mcp.js') : '',
    path.join(process.cwd(), 'node_modules', 'chrome-devtools-mcp', 'build', 'src', 'bin', 'chrome-devtools-mcp.js')
  ]
  return candidates.find((value) => value && existsSync(value)) ?? null
}

function findBrowserExecutable(): string | null {
  const override = process.env.DESKTOP_PET_BROWSER_EXECUTABLE?.trim()
  if (override && existsSync(override)) return override
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
    .filter((value): value is string => Boolean(value))
  const rels = [
    ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
    ['Google', 'Chrome', 'Application', 'chrome.exe']
  ]
  for (const root of roots) {
    for (const rel of rels) {
      const candidate = path.join(root, ...rel)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

function findNodeExecutable(): { command: string; electron: boolean } {
  const override = process.env.DESKTOP_PET_NODE_BIN?.trim()
  if (override && existsSync(override)) return { command: override, electron: false }
  for (const part of (process.env.PATH ?? '').split(path.delimiter)) {
    const clean = part.trim().replace(/^"|"$/gu, '')
    if (!clean) continue
    const candidate = path.join(clean, 'node.exe')
    if (existsSync(candidate)) return { command: candidate, electron: false }
  }
  return { command: process.execPath, electron: true }
}

function sameFile(left: string, right: string): boolean {
  try {
    return readFileSync(left).equals(readFileSync(right))
  } catch {
    return false
  }
}

/** 把 dsh-cua-windows 的原生 helper 复制到短路径；升级时内容变了也要覆盖更新。
 *  复制失败（旧 helper 正被占用）时保留旧文件，下次启动再试。 */
function ensureCuaHelper(home: string, binPath: string): string | null {
  try {
    const dshRoot = path.resolve(path.dirname(binPath), '..', '..', '..', '..')
    const pnpmDir = path.join(dshRoot, 'node_modules', '.pnpm')
    if (!existsSync(pnpmDir)) return null
    const pkgDir = readdirSync(pnpmDir).find((name) => name.startsWith('@deepseek-ai+dsh-cua-window'))
    if (!pkgDir) return null
    const source = path.join(pnpmDir, pkgDir, 'node_modules', '@deepseek-ai', 'dsh-cua-windows', 'native', 'bin', 'win-x64')
    if (!existsSync(source)) return null
    const target = path.join(home, 'cua-helper')
    const exe = path.join(target, 'dsh-cua-windows.exe')
    const sourceExe = path.join(source, 'dsh-cua-windows.exe')
    if (!existsSync(exe) || !sameFile(sourceExe, exe)) {
      mkdirSync(target, { recursive: true })
      try {
        cpSync(source, target, { recursive: true, force: true })
      } catch {
        // helper 被占用时保留旧文件，下次启动再更新。
      }
    }
    return existsSync(exe) ? exe : null
  } catch {
    return null
  }
}

/** 把 ACP profile 的默认模型钉到适配器目录里的 id。
 *
 *  DSH 在 `initialize` 握手时就用 profile 的默认模型判断能否收图；如果这里
 *  还是 `deepseek-v4-flash`，握手会回 `promptCapabilities.image: false`，之后
 *  宿主不再发图片块，`read_image` 也会拒绝，模型便“一直认为自己没有读图能力”。
 *  只改应用自己的托管块，用户手写的其他 patch 行原样保留。
 *
 *  @param home 应用自己的 DSH_HOME（data/dsh-home）。
 *  @param provider DSH provider id，例如 deepseek-official。
 *  @param model DSH 模型 id；允许带 `[1m]` 等 Claude 侧别名，函数内会规范化。
 *  @param baseUrl 自定义供应商地址；非官方地址时把该模型写进 DSH 的模型目录，
 *         否则 ACP 会以 unknown model option 拒绝切换。官方地址保持默认目录。 */
export function syncDshAcpModelPatch(home: string, provider: string, model: string, baseUrl = ''): void {
  const normalized = normalizeDshModel(model)
  if (!/^[a-z0-9._-]+$/iu.test(provider) || !/^[a-z0-9._/-]+$/iu.test(normalized)) {
    throw new Error(`非法的 DSH 模型配置：${provider}/${model}`)
  }
  const dir = path.join(home, 'profiles', 'acp')
  // 新装的 DSH_HOME 还没生成 profile 时不要抢先造半套目录；bundle 自带的
  // 默认模型已经是 deepseek-flash。
  if (!existsSync(path.join(dir, 'package.json'))) return
  mkdirSync(dir, { recursive: true })
  rewriteFile(path.join(dir, 'cordis.patch.yml'), ACP_MODEL_START, ACP_MODEL_END,
    `- id: acp\n  config:\n    provider: ${provider}\n    model: ${normalized}`)

  const trimmed = baseUrl.trim()
  let custom = ''
  if (trimmed) {
    let url: URL
    try {
      url = new URL(trimmed)
    } catch {
      throw new Error(`非法的供应商地址：${baseUrl}`)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`供应商地址只支持 http/https：${baseUrl}`)
    }
    if (url.origin !== 'https://api.deepseek.com') {
      custom = [
        '- id: llm-deepseek',
        '  config:',
        `    baseURL: ${yamlQuote(trimmed)}`,
        '    models:',
        `      - id: ${yamlQuote(normalized)}`,
        `        name: ${yamlQuote(normalized)}`,
        '        inputModalities: [text]'
      ].join('\n')
    }
  }
  rewriteFile(path.join(dir, 'cordis.patch.yml'), MODEL_CATALOG_START, MODEL_CATALOG_END, custom)
}
