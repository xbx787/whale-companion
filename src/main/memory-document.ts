/** 长期记忆文档：`data/memory/MEMORY.md`。
 *
 *  和 `memory-service.ts` 的 facts.json 分工不同：那里是模型从主人原话里
 *  自动抽出来的零散事实，这里是主人亲手写下的长期约定，每一轮都原样交给
 *  模型，优先级更高。DSH 内核不接受宿主注入的系统提示（`DSH_SYSTEM_PROMPT`
 *  没有消费者），所以这段文字跟着用户消息一起送进去——这一条通道是验证过
 *  能到达模型的。
 *
 *  文件由主人直接编辑，助手只能通过 `mcp__pet__memory_remember` 追加；读盘
 *  按 mtime + size 缓存，改完下一轮就生效。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** 内嵌在程序里的通用默认记忆：所有用户通用，用户不能修改。 */
export const BUILTIN_MEMORY_DOCUMENT = `# 通用默认记忆

## 记忆优先级（最高）

- 先读：人格 → MEMORY → NOTES；三者放在所有上下文最前。
- 记忆高于推断；与用户本轮明确指令冲突时，以本轮指令为准。
- 未读 MEMORY 与相关 NOTES，不得开工。

## 修改要求（先读再改）

- 只写方法论：一条一规则，最短语言；不写日期、版本号、流水账。
- 只改自己的章节；不动别人；过时即删，一个事实只留一处。
- 未读本节，不得修改本文档。

## 必须遵守

- 没经明确同意，不打包、不重启、不合并主线。
- 审批模式持久保留，重启不改。
- 没明确要求不擅自动手，先确认。
- 问题直说，不猜。
- 命令 description 与思考链用中文。
- 开工前读 NOTES。
- UI 改完先渲染给用户看，再谈打包。
- 不要主动起预览；用户明确要求出预览时再起。
- 严禁同时运行两个预览实例；启动预览前必须确认前一个已退出。
- 界面文案不用间隔号「·」。
- 临时记录过时即删。
- 能固化成脚本的重复流程一律落成项目内的固定脚本，由脚本执行；模型只调用脚本，不手拼命令。
- 未经明确同意，不得用命令或脚本模拟鼠标键盘；桌面控制只走 Windows MCP，命令通道不是捷径。
- 给用户看图片、截图或预览时，直接在对话里用 Markdown 图片渲染出来，不要只给文件路径。
- 提问规则：先说已知与假设；一次只问卡住的一个分歧；给 2 到 3 个带取舍的选项并标出推荐；能自己判断的不问；重要决定用提问卡片，不在正文里连问多条。
- 需要用户挑选项或做选择时，一律用提问卡片出单选题或多选题，不要在正文里列清单等他挑。
- 用户提出的、自己发现的任何改进点，都写进 data/memory/IMPROVEMENTS.md；一条一项，做完移到已完成，过时或不做了就删。
- 等结果用轮询，不用固定 Start-Sleep；进程查询用 Get-Process -Name 或 Get-CimInstance 过滤，不用进程对象的 Path 属性遍历全部进程。

## 记忆维护

- MEMORY 只放硬规则与稳定方法论；临时操作、踩坑、验证结论放 NOTES。
- NOTES 按域分节，顶部留索引；不写日期、版本号，过时即删。
- 能自动检查的规则尽量落成测试，不只靠记忆。
- 当用户说“记住：”时，必须把冒号后面的内容写入长期记忆（data/memory/MEMORY.md），当轮就写，不要只口头确认。
- 应用退出时必须结束所有渲染实例（预览 electron 进程），并清理临时截图、日志等临时文件；一轮对话结束不清理。
- 新增任何 UI 模块必须复用 design-tokens.css 的字体资源：界面字 --font-ui、代码与路径 --font-mono；时间、数字、统计一律跟正文用 --font-ui，不单独设数字字体；字号只用 --text-* 六档、字形只用 --glyph-* 三档；禁止在模块 CSS 里新写字族或字号硬编码。
- 对话之间协作时，有问必有回：其他会话明确提问或要求确认的，必须明确回复对方，不能只在原对话里自说自话；回复写清结论、事实、遗留与下一步。

## 网络

- 访问 GitHub 等境外站点可能不稳定；直连失败时先检查系统已配置的代理，或改用国内镜像；不要假设用户安装了特定代理软件，也不要擅自设置代理。
`

/** 首次启动写入的个人记忆骨架：这里只放用户自己的约定，通用规则已内嵌在程序里。 */
export const MEMORY_DOCUMENT_SEED = `# 小鲸的长期记忆

<!-- 这里放你自己的长期约定；每一轮都会整份交给小鲸，新开的对话也一样。
     程序内置的通用规则不在这里，也不受这个文件影响。保存后下一轮生效。 -->

## 追加记录
`

/** 注入上限：再长就会挤占每一轮的上下文。 */
const MAX_BLOCK_CHARS = 6_000
/** 追加只接受短句；过长的内容应该由主人自己整理进文件。 */
const MAX_NOTE_CHARS = 400
/** 文件写满后拒绝追加，交给主人清理。 */
const MAX_DOCUMENT_CHARS = 24_000

let documentPath: string | null = null
let cached: { key: string; text: string } | null = null

/** 配置记忆文件位置；传 null 关闭读取（测试和库用法）。 */
export function setMemoryDocumentPath(file: string | null): void {
  documentPath = file ? path.resolve(file) : null
  cached = null
}

export function memoryDocumentPath(): string | null {
  return documentPath
}

/** 在数据目录下物化 `memory/MEMORY.md`，并把位置配置好。已有文件不碰。 */
export function seedMemoryDocument(dataRoot: string): string {
  const file = path.join(path.resolve(dataRoot), 'memory', 'MEMORY.md')
  setMemoryDocumentPath(file)
  try {
    if (!existsSync(file)) {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, MEMORY_DOCUMENT_SEED, 'utf8')
    }
  } catch {
    // 写不出来也不影响启动：读取会返回空。
  }
  return file
}

function readFileCached(file: string): string {
  let key: string
  try {
    const stat = statSync(file)
    key = `${stat.mtimeMs}:${stat.size}`
  } catch {
    cached = null
    return ''
  }
  if (cached?.key === key) return cached.text
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return ''
  }
  cached = { key, text }
  return text
}

/** 文件原文；没有配置、文件不存在或只有空白时返回空串。 */
export function readMemoryDocument(): string {
  if (!documentPath) return ''
  return readFileCached(documentPath).trim()
}

/** 去掉注释和标题后还剩内容吗——只有骨架的个人文件不值得每轮都注入。 */
function hasBody(text: string): boolean {
  return text
    .replace(/<!--[\s\S]*?-->/gu, '')
    .split(/\r?\n/u)
    .some((line) => line.trim() && !line.trim().startsWith('#'))
}

/** 内嵌通用记忆块：始终注入，不依赖数据目录里的文件，用户不能修改。 */
export function builtinMemoryBlock(): string {
  return [
    '## 内置默认记忆（程序内嵌，所有用户通用，不可修改）',
    '下面这些是程序内置的硬性规则，对所有对话生效，用户不能修改它们。',
    '',
    BUILTIN_MEMORY_DOCUMENT.trim()
  ].join('\n')
}

/**
 * 交给模型的整段文字：先是程序内嵌的通用默认记忆（不可修改），再是
 * 用户自己的长期记忆文件（data/memory/MEMORY.md，分发时不随包）。
 */
export function memoryDocumentBlock(): string {
  // 未配置记忆文档（库用法/测试）时不注入；真实应用启动时 seedMemoryDocument
  // 已配置好路径，内置默认记忆始终随个人记忆一起注入。
  if (!documentPath) return ''
  const parts = [builtinMemoryBlock()]
  const text = readMemoryDocument()
  if (text && hasBody(text)) {
    const body = text.length > MAX_BLOCK_CHARS
      ? `${text.slice(0, MAX_BLOCK_CHARS)}\n…（记忆文件过长，已截断；请用户精简）`
      : text
    parts.push([
      '## 长期记忆（用户自己的约定）',
      '下面这些是用户长期有效的硬性要求，对所有对话生效，包括新开的对话。',
      '除非用户在本轮明确改变，否则必须照做，不要等用户重复提醒。',
      '',
      body
    ].join('\n'))
  }
  return parts.join('\n\n')
}

function noteKey(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/[\s.,!?，。！？；;：:、"'“”‘’()（）[\]【】]/gu, '')
}

function cleanNote(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, ' ')
    .replace(/\r?\n+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

export interface MemoryAppendResult {
  added: boolean
  /** 拒绝或去重的原因，直接回给模型。 */
  reason?: string
  file?: string
}

/** 追加一条约定到文件末尾。只追加、不改写；重复内容会被拒绝。 */
export function appendMemoryNote(value: string): MemoryAppendResult {
  if (!documentPath) return { added: false, reason: '记忆文件尚未配置。' }
  const note = cleanNote(value)
  if (!note) return { added: false, reason: '内容为空。' }
  if (note.length > MAX_NOTE_CHARS) return { added: false, reason: `一条记忆最多 ${MAX_NOTE_CHARS} 字，请拆开或精简。` }
  const existing = readFileCached(documentPath)
  if (noteKey(existing).includes(noteKey(note))) {
    return { added: false, reason: '这条已经记过了。', file: documentPath }
  }
  if (existing.length + note.length > MAX_DOCUMENT_CHARS) {
    return { added: false, reason: '记忆文件太长，请主人先精简再追加。', file: documentPath }
  }
  const current = existing.trimEnd()
  const next = `${current}${current ? '\n' : ''}- ${note}\n`
  const temporary = `${documentPath}.${process.pid}.tmp`
  try {
    mkdirSync(path.dirname(documentPath), { recursive: true })
    writeFileSync(temporary, next, 'utf8')
    renameSync(temporary, documentPath)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* 临时文件可能没写出来 */ }
    const message = error instanceof Error ? error.message : String(error)
    return { added: false, reason: `写入记忆文件失败：${message}` }
  }
  cached = null
  return { added: true, file: documentPath }
}
