// 打包冒烟用：把 dsh.7z 解压出的目录按 dsh-links.json 重建 pnpm junction。
// 用法：node scripts/dsh-relink.cjs <解压目录> <dsh-links.json>
const fs = require('node:fs')
const path = require('node:path')

const targetRoot = path.resolve(process.argv[2])
const linksFile = process.argv[3]
if (!targetRoot || !linksFile) {
  console.error('usage: node dsh-relink.cjs <dir> <links.json>')
  process.exit(1)
}
const links = JSON.parse(fs.readFileSync(linksFile, 'utf8'))
let made = 0
let skipped = 0
for (const link of Array.isArray(links) ? links : []) {
  const linkPath = path.join(targetRoot, link.path)
  const linkTarget = path.join(targetRoot, link.target)
  if (!fs.existsSync(linkTarget)) { skipped++; continue }
  try {
    const existing = fs.lstatSync(linkPath)
    if (existing.isSymbolicLink()) fs.rmSync(linkPath, { force: true })
    else if (existing.isDirectory()) {
      if (fs.readdirSync(linkPath).length === 0) fs.rmdirSync(linkPath)
      else { skipped++; continue }
    } else fs.rmSync(linkPath, { force: true })
  } catch { /* 不存在就直接建 */ }
  fs.mkdirSync(path.dirname(linkPath), { recursive: true })
  fs.symlinkSync(linkTarget, linkPath, 'junction')
  made++
}
console.log(`relinked ${made}, skipped ${skipped}`)
