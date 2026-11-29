/** 第二实例换版参数的解析：只做纯字符串判断，方便单测。
 *
 *  踩过的坑：`--restart-to` 后面不一定紧跟版本号，Electron 会在参数之间插
 *  自己的 Chromium 开关（实测夹进过 `--allow-file-access-from-files`）。
 *  原来只看紧邻的下一个参数，取到开关就判非法，然后静默退回“原地重启同一
 *  版本”，表现是打了新包却一直停在旧版本。 */

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/

function restartFlagIndex(commandLine: readonly string[]): number {
  return commandLine.findIndex((arg) => arg === '--restart-to' || arg.startsWith('--restart-to='))
}

/** 命令行里有没有换版指令（不管版本号是否合法）。 */
export function hasRestartTarget(commandLine: readonly string[]): boolean {
  return restartFlagIndex(commandLine) >= 0
}

/** 取 `--restart-to` 的目标版本，支持 `--restart-to x.y.z` 与 `--restart-to=x.y.z`。
 *  空格分隔时允许中间夹别的开关，取其后第一个纯版本号。 */
export function parseRestartVersion(commandLine: readonly string[]): string | undefined {
  const index = restartFlagIndex(commandLine)
  if (index < 0) return undefined
  const flag = commandLine[index]
  if (flag.includes('=')) {
    const inline = flag.slice(flag.indexOf('=') + 1)
    return VERSION_PATTERN.test(inline) ? inline : undefined
  }
  for (const arg of commandLine.slice(index + 1)) {
    if (VERSION_PATTERN.test(arg)) return arg
  }
  return undefined
}
