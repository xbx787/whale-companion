/** 打包版把 DSH 运行时压成单个 resources/dsh.7z：安装器只写一个大文件，
 *  不再逐个写一万多个小文件（安装慢的主因）。首次启动解压到数据目录，
 *  再按随包的 dsh-links.json 重建 pnpm junction，后续启动直接复用。 */
import { spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync, symlinkSync } from 'node:fs'
import path from 'node:path'

const DSH_BIN_REL = path.join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')

export interface DshLinkEntry {
  path: string
  target: string
}

function runProcess(command: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore' })
    child.once('error', () => resolve(-1))
    child.once('exit', (code) => resolve(code ?? -1))
  })
}

/** 按清单把 pnpm 的 junction 重建到解压目录；解压时链接位置可能是空目录。 */
export function relinkDshRuntime(targetRoot: string, links: DshLinkEntry[]): { made: number; skipped: number; failed: number } {
  let made = 0
  let skipped = 0
  let failed = 0
  for (const link of links) {
    if (!link || typeof link.path !== 'string' || typeof link.target !== 'string') {
      skipped += 1
      continue
    }
    const linkPath = path.join(targetRoot, link.path)
    const linkTarget = path.join(targetRoot, link.target)
    if (!existsSync(linkTarget)) {
      skipped += 1
      continue
    }
    try {
      let existing: ReturnType<typeof lstatSync> | null = null
      try {
        existing = lstatSync(linkPath)
      } catch {
        existing = null
      }
      if (existing) {
        if (existing.isSymbolicLink()) {
          rmSync(linkPath, { force: true })
        } else if (existing.isDirectory()) {
          // 7z 把链接条目解压成了空目录；非空目录不动，避免误删数据。
          if (readdirSync(linkPath).length === 0) rmdirSync(linkPath)
          else {
            skipped += 1
            continue
          }
        } else {
          rmSync(linkPath, { force: true })
        }
      }
      mkdirSync(path.dirname(linkPath), { recursive: true })
      symlinkSync(linkTarget, linkPath, 'junction')
      made += 1
    } catch {
      failed += 1
    }
  }
  return { made, skipped, failed }
}

/** 返回可用的 DSH bin.js 路径：旧布局 resources/dsh 直接用；否则首次启动
 *  从 resources/dsh.7z 解压到 dataRoot/dsh-runtime/<版本-包大小> 并重建链接。 */
export async function resolveDshRuntimeBin(
  resourcesPath: string,
  dataRoot: string,
  version: string
): Promise<string | null> {
  const direct = path.join(resourcesPath, 'dsh', DSH_BIN_REL)
  if (existsSync(direct)) return direct
  const archive = path.join(resourcesPath, 'dsh.7z')
  if (!existsSync(archive)) return null
  let archiveSize = 0
  try {
    archiveSize = statSync(archive).size
  } catch {
    archiveSize = 0
  }
  const key = `${version}-${archiveSize}`
  const target = path.join(dataRoot, 'dsh-runtime', key)
  const bin = path.join(target, DSH_BIN_REL)
  if (existsSync(bin)) return bin
  const extractor = path.join(resourcesPath, '7z.exe')
  if (!existsSync(extractor)) return null
  mkdirSync(target, { recursive: true })
  const code = await runProcess(extractor, ['x', archive, `-o${target}`, '-y', '-bd'])
  const linksFile = path.join(resourcesPath, 'dsh-links.json')
  if (existsSync(linksFile)) {
    try {
      const parsed = JSON.parse(readFileSync(linksFile, 'utf8')) as unknown
      const links = Array.isArray(parsed) ? parsed as DshLinkEntry[] : []
      relinkDshRuntime(target, links)
    } catch {
      // 清单读不出来时保留 7z 已解压内容，下面按 bin 是否存在判断。
    }
  }
  if (code !== 0 && !existsSync(bin)) return null
  return existsSync(bin) ? bin : null
}
