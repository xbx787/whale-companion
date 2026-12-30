/** 更新检查与安装包下载：读 GitHub Release 最新版本，按需下载安装包并校验；
 *  不自动重启应用，安装完成后由用户确认运行安装器。 */
import { app, net, shell } from 'electron'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { UpdateDownloadProgress, UpdateDownloadResult, UpdateStatus } from '../shared/contracts'

const REPO = 'xbx787/whale-companion'
const RELEASES_URL = `https://github.com/${REPO}/releases`
const CHECK_TIMEOUT_MS = 10_000
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000

export interface ReleaseAsset {
  name?: unknown
  browser_download_url?: unknown
  size?: unknown
}

/** 从 Release 资源里挑 Windows 安装包：优先名字含 Setup 的 exe，排除 portable。 */
export function pickInstallerAsset(assets: ReleaseAsset[]): { name: string; url: string; size: number } | null {
  const candidates = assets
    .map((asset) => ({
      name: typeof asset.name === 'string' ? asset.name : '',
      url: typeof asset.browser_download_url === 'string' ? asset.browser_download_url : '',
      size: typeof asset.size === 'number' && asset.size > 0 ? asset.size : 0
    }))
    .filter((asset) => asset.name && asset.url && /\.exe$/iu.test(asset.name) && !/portable/iu.test(asset.name))
  return candidates.find((asset) => /setup|installer|小鲸/iu.test(asset.name)) ?? candidates[0] ?? null
}

function versionParts(version: string): number[] {
  return version.replace(/^v/iu, '').split(/[.\-+]/u).map((part) => Number.parseInt(part, 10) || 0)
}

/** 只比较数字段：v0.0.151 > v0.0.150。 */
export function isNewer(latest: string, current: string): boolean {
  const a = versionParts(latest)
  const b = versionParts(current)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const left = a[index] ?? 0
    const right = b[index] ?? 0
    if (left !== right) return left > right
  }
  return false
}

function statusFor(current: string, latest: string, url: string, checkedAt: string): UpdateStatus {
  const available = isNewer(latest, current)
  return {
    current,
    latest,
    url,
    updateAvailable: available,
    checkedAt,
    message: available ? `发现新版本 ${latest}。` : '已经是最新版本。'
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return '请求超时'
    return error.message
  }
  return String(error)
}

export class UpdateService {
  /** 上次检查结果：设置页和面板都从这里读，避免每次打开都打一次 GitHub。 */
  private last: UpdateStatus | null = null

  constructor(private readonly dataRoot: string) {}

  lastStatus(): UpdateStatus | null {
    return this.last
  }

  private settingsPath(): string {
    return path.join(this.dataRoot, 'update.json')
  }

  autoEnabled(): boolean {
    try {
      const parsed = JSON.parse(readFileSync(this.settingsPath(), 'utf8')) as { auto?: unknown }
      return parsed.auto !== false
    } catch {
      return true
    }
  }

  setAuto(enabled: boolean): void {
    writeFileSync(this.settingsPath(), JSON.stringify({ auto: enabled }), 'utf8')
  }

  async check(): Promise<UpdateStatus> {
    this.last = await this.fetchStatus()
    return this.last
  }

  private async fetchStatus(): Promise<UpdateStatus> {
    const current = app.getVersion()
    const checkedAt = new Date().toISOString()
    // 匿名 API 每个出口 IP 每小时只有 60 次，常被限流（403）。先走 API，
    // 失败再读 Release 的 Atom 订阅（不受 API 限流），两路都不行才报错。
    const api = await this.fromApi(current, checkedAt).catch((error: unknown) => ({
      current, latest: '', url: RELEASES_URL, updateAvailable: false, checkedAt,
      message: `检查更新失败：${errorText(error)}。请检查网络连接。`
    }))
    if (api.latest) return api
    const atom = await this.fromAtom(current, checkedAt).catch(() => null)
    if (atom) return atom
    return {
      current,
      latest: '',
      url: RELEASES_URL,
      updateAvailable: false,
      checkedAt,
      message: `${api.message || '检查更新失败：无法连接 GitHub。'}请检查网络连接。`
    }
  }

  private async fromApi(current: string, checkedAt: string): Promise<UpdateStatus> {
    const response = await net.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'whale-companion' },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
    })
    if (!response.ok) {
      return {
        current, latest: '', url: RELEASES_URL, updateAvailable: false, checkedAt,
        message: `检查失败：GitHub 返回 ${response.status}。`
      }
    }
    const body = await response.json() as { tag_name?: unknown; html_url?: unknown }
    const latest = typeof body.tag_name === 'string' ? body.tag_name.replace(/^v/iu, '') : ''
    if (!latest) {
      return { current, latest: '', url: RELEASES_URL, updateAvailable: false, checkedAt, message: '没有找到可用的版本号。' }
    }
    const url = typeof body.html_url === 'string' ? body.html_url : RELEASES_URL
    return statusFor(current, latest, url, checkedAt)
  }

  /** 不碰 API：Release 的 Atom 订阅里第一条 entry 就是最新版本。 */
  private async fromAtom(current: string, checkedAt: string): Promise<UpdateStatus | null> {
    const response = await net.fetch(`https://github.com/${REPO}/releases.atom`, {
      headers: { 'User-Agent': 'whale-companion' },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
    })
    if (!response.ok) return null
    const text = await response.text()
    const match = /<entry>[\s\S]*?<link[^>]*href="([^"]*\/releases\/tag\/v?(\d+(?:\.\d+)*))"/iu.exec(text)
    if (!match) return null
    return statusFor(current, match[2], match[1], checkedAt)
  }

  /** 下载最新版安装包到 data/updates，校验字节数并记录 SHA256；不自动运行、不自动重启。 */
  async download(onProgress?: (progress: UpdateDownloadProgress) => void): Promise<UpdateDownloadResult> {
    let partial = ''
    try {
      const status = this.last?.updateAvailable ? this.last : await this.check()
      if (!status.updateAvailable) {
        return { ok: false, message: status.latest ? '已经是最新版本，不需要下载。' : status.message }
      }
      const response = await net.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'whale-companion' },
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
      })
      if (!response.ok) {
        return { ok: false, message: `无法获取安装包地址（GitHub 返回 ${response.status}），请打开 Release 页面手动下载。` }
      }
      const body = await response.json() as { assets?: unknown }
      const assets = Array.isArray(body.assets) ? body.assets as ReleaseAsset[] : []
      const asset = pickInstallerAsset(assets)
      if (!asset) {
        return { ok: false, message: '最新版本没有找到可下载的安装包，请打开 Release 页面手动下载。' }
      }
      const dir = path.join(this.dataRoot, 'updates')
      mkdirSync(dir, { recursive: true })
      const target = path.join(dir, asset.name.replace(/[\\/:*?"<>|]/gu, '_'))
      partial = `${target}.part`
      const download = await net.fetch(asset.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
      if (!download.ok || !download.body) {
        return { ok: false, message: `下载失败（HTTP ${download.status}）。` }
      }
      const total = asset.size || Number(download.headers.get('content-length') ?? 0) || 0
      const hash = createHash('sha256')
      let received = 0
      const stream = createWriteStream(partial)
      try {
        const chunks = Readable.fromWeb(download.body as never) as AsyncIterable<Uint8Array>
        for await (const chunk of chunks) {
          const buffer = Buffer.from(chunk)
          hash.update(buffer)
          received += buffer.length
          if (!stream.write(buffer)) {
            await new Promise<void>((resolve, reject) => {
              stream.once('drain', () => resolve())
              stream.once('error', reject)
            })
          }
          onProgress?.({ receivedBytes: received, totalBytes: total })
        }
        await new Promise<void>((resolve, reject) => {
          stream.end(() => resolve())
          stream.once('error', reject)
        })
      } catch (error) {
        stream.destroy()
        throw error
      }
      if (total > 0 && received !== total) {
        try { unlinkSync(partial) } catch { /* 清理失败忽略 */ }
        partial = ''
        return { ok: false, message: `下载不完整（${received}/${total} 字节），请重试。` }
      }
      renameSync(partial, target)
      partial = ''
      const sha256 = hash.digest('hex')
      try {
        writeFileSync(path.join(dir, 'latest.json'), JSON.stringify({
          version: status.latest, file: path.basename(target), bytes: received, sha256,
          downloadedAt: new Date().toISOString()
        }, null, 2), 'utf8')
      } catch {
        // 记录文件写不了不影响安装包。
      }
      return {
        ok: true,
        message: `安装包已下载并校验（${received} 字节）。确认后运行安装包完成升级。`,
        path: target,
        sha256,
        bytes: received
      }
    } catch (error) {
      if (partial) { try { unlinkSync(partial) } catch { /* 清理失败忽略 */ } }
      return { ok: false, message: `下载失败：${errorText(error)}` }
    }
  }

  /** 运行已下载到 data/updates 的安装包；只接受该目录下的 exe，不自动重启应用。 */
  install(file: string): { ok: boolean; message: string } {
    const dir = path.resolve(this.dataRoot, 'updates')
    const resolved = path.resolve(file)
    if (!resolved.startsWith(dir + path.sep) || !/\.exe$/iu.test(resolved) || !existsSync(resolved)) {
      return { ok: false, message: '安装包路径无效。' }
    }
    void shell.openPath(resolved).then((error) => {
      if (error) console.error('Update installer open failed:', error)
    })
    return { ok: true, message: '已启动安装包。按安装向导完成升级，安装完成后手动打开小鲸。' }
  }
}
