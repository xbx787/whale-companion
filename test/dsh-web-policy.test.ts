import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BROWSER_MCP_INSTALL_PROMPT, browserMcpAvailability, syncDshAcpModelPatch, syncDshBrowserMcpPatch, syncDshCompactPatch, syncDshCuaMcpPatch, syncDshGoalToolPatch, syncDshWebPatch } from '../src/main/dsh-web-policy'

const root = path.join(process.cwd(), '.cache', 'tests', `dsh-web-policy-${randomUUID()}`)
const patchFile = path.join(root, 'cordis.patch.yml')

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 })
})

describe('DSH ACP 模型托管块', () => {
  it('把 profile 默认模型钉到目录 id，重复写入不叠加，并保留用户自己的 patch', async () => {
    const profile = path.join(root, 'profiles', 'acp')
    await fs.mkdir(profile, { recursive: true })
    await fs.writeFile(path.join(profile, 'package.json'), '{}\n', 'utf8')
    await fs.writeFile(path.join(profile, 'cordis.patch.yml'), '- id: user-row\n  disabled: true\n', 'utf8')

    syncDshAcpModelPatch(root, 'deepseek-official', 'deepseek-flash')
    syncDshAcpModelPatch(root, 'deepseek-official', 'deepseek-flash')

    const text = await fs.readFile(path.join(profile, 'cordis.patch.yml'), 'utf8')
    expect(text).toContain('- id: user-row')
    expect(text.match(/- id: acp/gu)).toHaveLength(1)
    expect(text).toContain('provider: deepseek-official')
    expect(text).toContain('model: deepseek-flash')
    expect(text).not.toContain('deepseek-v4-flash')
  })

  it('注释加空数组的 profile 追加托管块后不会留下孤立的 []', async () => {
    const profile = path.join(root, 'profiles', 'acp')
    await fs.mkdir(profile, { recursive: true })
    await fs.writeFile(path.join(profile, 'package.json'), '{}\n', 'utf8')
    await fs.writeFile(path.join(profile, 'cordis.patch.yml'),
      '# Your patch layer for this dsh profile, applied after every bundle layer:\n# a top-level YAML array of loader patch entries.\n[]\n', 'utf8')

    syncDshAcpModelPatch(root, 'deepseek-official', 'deepseek-flash')

    const text = await fs.readFile(path.join(profile, 'cordis.patch.yml'), 'utf8')
    expect(text).toContain('# Your patch layer for this dsh profile')
    const meaningful = text.split(/\r?\n/u).map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'))
    expect(meaningful).not.toContain('[]')
    expect(meaningful[0]).toBe('- id: acp')
  })

  it('写入函数自身也能把 [1m] 别名规范化，不再抛非法配置', async () => {
    const profile = path.join(root, 'profiles', 'acp')
    await fs.mkdir(profile, { recursive: true })
    await fs.writeFile(path.join(profile, 'package.json'), '{}\n', 'utf8')
    await fs.writeFile(path.join(profile, 'cordis.patch.yml'), '[]\n', 'utf8')

    expect(() => syncDshAcpModelPatch(root, 'deepseek-official', 'deepseek-flash[1m]')).not.toThrow()

    const text = await fs.readFile(path.join(profile, 'cordis.patch.yml'), 'utf8')
    expect(text).toContain('model: deepseek-flash')
    expect(text).not.toContain('[1m]')
  })

  it('profile 还没生成时不去造半套目录', async () => {
    await fs.mkdir(root, { recursive: true })
    syncDshAcpModelPatch(root, 'deepseek-official', 'deepseek-flash')
    await expect(fs.readFile(path.join(root, 'profiles', 'acp', 'cordis.patch.yml'), 'utf8'))
      .rejects.toThrow()
  })

  it('拒绝可能破坏 YAML 的非法 id', () => {
    expect(() => syncDshAcpModelPatch(root, 'deepseek-official', 'bad model: x')).toThrow('非法的 DSH 模型配置')
  })

  it('自定义供应商地址会同时注入 baseURL 和该模型目录条目', async () => {
    const profile = path.join(root, 'profiles', 'acp')
    await fs.mkdir(profile, { recursive: true })
    await fs.writeFile(path.join(profile, 'package.json'), '{}\n', 'utf8')
    await fs.writeFile(path.join(profile, 'cordis.patch.yml'), '[]\n', 'utf8')

    syncDshAcpModelPatch(root, 'deepseek-official', 'Kimi-K3', 'https://api.moonshot.cn/anthropic')
    const text = await fs.readFile(path.join(profile, 'cordis.patch.yml'), 'utf8')
    expect(text).toContain('- id: llm-deepseek')
    expect(text).toContain("baseURL: 'https://api.moonshot.cn/anthropic'")
    expect(text).toContain("- id: 'Kimi-K3'")
    expect(text).toContain("- id: acp")
    expect(text).toContain('model: Kimi-K3')

    // 切回官方地址时移除自定义目录，恢复 DSH 自带目录。
    syncDshAcpModelPatch(root, 'deepseek-official', 'deepseek-flash', 'https://api.deepseek.com/anthropic')
    const official = await fs.readFile(path.join(profile, 'cordis.patch.yml'), 'utf8')
    expect(official).not.toContain('llm-deepseek')
    expect(official).not.toContain('baseURL')
    expect(official).toContain('model: deepseek-flash')
  })
})

describe('DSH 联网搜索开关', () => {
  it('关闭时禁用 tool-web，重新打开时只留下空数组', async () => {
    await fs.mkdir(root, { recursive: true })
    syncDshWebPatch(root, false)
    const disabled = await fs.readFile(patchFile, 'utf8')
    expect(disabled).toContain('- id: tool-web')
    expect(disabled).toContain('disabled: true')

    syncDshWebPatch(root, true)
    expect((await fs.readFile(patchFile, 'utf8')).trim()).toBe('[]')
  })

  it('保留用户自己写的 patch 行，并且重复开关不叠加', async () => {
    await fs.mkdir(root, { recursive: true })
    await fs.writeFile(patchFile, '- id: user-row\n  disabled: true\n', 'utf8')

    syncDshWebPatch(root, false)
    syncDshWebPatch(root, false)
    const disabled = await fs.readFile(patchFile, 'utf8')
    expect(disabled).toContain('- id: user-row')
    expect(disabled.match(/- id: tool-web/gu)).toHaveLength(1)

    syncDshWebPatch(root, true)
    const enabled = await fs.readFile(patchFile, 'utf8')
    expect(enabled).toContain('- id: user-row')
    expect(enabled).not.toContain('tool-web')
  })

  it('把自动压缩阈值写成 compaction-basic，并和联网块共存', async () => {
    await fs.mkdir(root, { recursive: true })
    syncDshWebPatch(root, false)
    syncDshCompactPatch(root, 65)
    const text = await fs.readFile(patchFile, 'utf8')
    expect(text).toContain('- id: tool-web')
    expect(text).toContain('thresholdRatio: 0.65')

    syncDshCompactPatch(root, 90)
    const updated = await fs.readFile(patchFile, 'utf8')
    expect(updated).toContain('thresholdRatio: 0.9')
    expect(updated).toContain('- id: tool-web')
    expect(updated.match(/- id: compaction-basic/gu)).toHaveLength(1)
  })

  it('禁用 DSH 自带的目标工具，并且和联网/压缩块共存', async () => {
    await fs.mkdir(root, { recursive: true })
    syncDshWebPatch(root, false)
    syncDshCompactPatch(root, 70)
    syncDshGoalToolPatch(root)
    syncDshGoalToolPatch(root)
    const text = await fs.readFile(patchFile, 'utf8')
    expect(text).toContain('- id: tool-goal')
    expect(text.match(/- id: tool-goal/gu)).toHaveLength(1)
    expect(text).toContain('- id: tool-web')
    expect(text).toContain('thresholdRatio: 0.7')
  })
})

describe('DSH Computer Use 系统级输入与浏览器 MCP', () => {
  it('给 cua-mcp profile 写完整 provider 配置，开启系统级输入且不叠加', async () => {
    const profile = path.join(root, 'profiles', 'acp')
    await fs.mkdir(profile, { recursive: true })
    await fs.writeFile(path.join(profile, 'package.json'), '{}\n', 'utf8')
    await fs.writeFile(path.join(profile, 'cordis.patch.yml'), '- id: user-row\n  disabled: true\n', 'utf8')

    syncDshCuaMcpPatch(root, 'D:\\dsh\\bin.js')
    syncDshCuaMcpPatch(root, 'D:\\dsh\\bin.js')

    const acp = await fs.readFile(path.join(profile, 'cordis.patch.yml'), 'utf8')
    expect(acp).toContain('- id: user-row')
    expect(acp).toContain('- id: mcp-cua')
    expect(acp).toContain("DSH_CUA_CONSENT: 'allow'")
    expect(acp).toContain(`DSH_HOME: '${root}'`)
    expect(acp.match(/- id: mcp-cua/gu)).toHaveLength(1)

    const cua = await fs.readFile(path.join(root, 'profiles', 'cua-mcp', 'cordis.patch.yml'), 'utf8')
    expect(cua).toContain('- id: cua-mcp-provider-windows')
    expect(cua).toContain('agentPreset: ptc')
    expect(cua).toContain('longEdge: 2048')
    expect(cua).toContain('maxBytes: 2097152')
    expect(cua).toContain('blockSystemInput: false')
    expect(cua).toContain('requireSystemInputApproval: false')
    expect(cua.match(/- id: cua-mcp-provider-windows/gu)).toHaveLength(1)
  })

  it('浏览器 MCP 写进主会话 ACP profile，带隔离参数并关闭遥测', async () => {
    const profile = path.join(root, 'profiles', 'acp')
    await fs.mkdir(profile, { recursive: true })
    await fs.writeFile(path.join(profile, 'package.json'), '{}\n', 'utf8')
    await fs.writeFile(path.join(profile, 'cordis.patch.yml'), '- id: user-row\n  disabled: true\n', 'utf8')

    const options = { script: 'C:\\mcp\\chrome-devtools-mcp.js', node: 'C:\\nodejs\\node.exe', executable: 'C:\\Edge\\msedge.exe' }
    syncDshBrowserMcpPatch(root, options)
    syncDshBrowserMcpPatch(root, options)

    const text = await fs.readFile(path.join(profile, 'cordis.patch.yml'), 'utf8')
    expect(text).toContain('- id: user-row')
    expect(text).toContain('- id: mcp-browser')
    expect(text).toContain('serverName: browser')
    expect(text).toContain("transport: stdio")
    expect(text).toContain("command: 'C:\\nodejs\\node.exe'")
    expect(text).toContain("'--executablePath=C:\\Edge\\msedge.exe'")
    expect(text).toContain("'--isolated'")
    expect(text).toContain("'--no-usage-statistics'")
    expect(text).toContain("'--no-performance-crux'")
    expect(text).toContain("CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1'")
    expect(text).toContain("CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1'")
    expect(text).toContain('toolCallTimeoutMs: 120000')
    expect(text.match(/- id: mcp-browser/gu)).toHaveLength(1)

    syncDshBrowserMcpPatch(root, { ...options, userDataDir: 'D:\\browser-profile' })
    const persistent = await fs.readFile(path.join(profile, 'cordis.patch.yml'), 'utf8')
    expect(persistent).toContain("'--userDataDir=D:\\browser-profile'")
    expect(persistent).not.toContain("'--isolated'")
  })

  it('浏览器探测不到时移除托管块，保留用户手写行', async () => {
    const profile = path.join(root, 'profiles', 'acp')
    await fs.mkdir(profile, { recursive: true })
    await fs.writeFile(path.join(profile, 'package.json'), '{}\n', 'utf8')
    await fs.writeFile(path.join(profile, 'cordis.patch.yml'), '- id: user-row\n  disabled: true\n', 'utf8')

    syncDshBrowserMcpPatch(root, { script: 'C:\\mcp\\x.js', node: 'C:\\nodejs\\node.exe', executable: 'C:\\Edge\\msedge.exe' })
    syncDshBrowserMcpPatch(root, { enabled: false })
    const text = await fs.readFile(path.join(profile, 'cordis.patch.yml'), 'utf8')
    expect(text).toContain('- id: user-row')
    expect(text).not.toContain('mcp-browser')
  })

  it('用户自己写了 mcp-browser 时保留用户配置，不写托管块', async () => {
    const profile = path.join(root, 'profiles', 'acp')
    await fs.mkdir(profile, { recursive: true })
    await fs.writeFile(path.join(profile, 'package.json'), '{}\n', 'utf8')
    await fs.writeFile(path.join(profile, 'cordis.patch.yml'),
      '- insert:\n    - id: mcp-browser\n      name: my-browser-mcp\n      config:\n        command: my-custom-node\n', 'utf8')

    syncDshBrowserMcpPatch(root, { script: 'C:\\mcp\\x.js', node: 'C:\\nodejs\\node.exe', executable: 'C:\\Edge\\msedge.exe' })
    const text = await fs.readFile(path.join(profile, 'cordis.patch.yml'), 'utf8')
    expect(text).toContain('my-custom-node')
    expect(text).not.toContain('小鲸：浏览器操作')
  })

  it('检测用户自行安装到数据目录 browser-mcp 的脚本，并给出固定安装提示词', async () => {
    const home = path.join(root, 'dsh-home')
    const script = path.join(root, 'browser-mcp', 'node_modules', 'chrome-devtools-mcp', 'build', 'src', 'bin', 'chrome-devtools-mcp.js')
    await fs.mkdir(path.dirname(script), { recursive: true })
    await fs.writeFile(script, '// test\n', 'utf8')

    const status = browserMcpAvailability(home)
    expect(status.installed).toBe(true)
    expect(status.script).toBe(script)
    expect(BROWSER_MCP_INSTALL_PROMPT).toContain('chrome-devtools-mcp')
    expect(BROWSER_MCP_INSTALL_PROMPT).toContain('npmmirror')
    expect(BROWSER_MCP_INSTALL_PROMPT).toContain('browser-mcp')
    expect(BROWSER_MCP_INSTALL_PROMPT).toContain('browser-mcp/node_modules/chrome-devtools-mcp')
  })
})
