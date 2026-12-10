import path from 'node:path'

/**
 * 本机 Orca CLI 的候选路径，按可信度排序。
 *
 * Windows 上必须给出绝对路径：裸 `orca` 会被解析成 `Orca.exe`（Electron 主程序），
 * 它以 ELECTRON_RUN_AS_NODE 起 Node，把第一个参数当成脚本路径，
 * 于是 `orca bot list` 变成 `node …\bot list`，报 MODULE_NOT_FOUND。
 */
export function orcaBinCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (platform === 'win32') {
    const dirs = [
      env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin'),
      env.ProgramFiles && path.win32.join(env.ProgramFiles, 'Orca', 'resources', 'bin')
    ].filter((dir): dir is string => Boolean(dir))
    return dirs.map((dir) => path.win32.join(dir, 'orca.exe'))
  }
  return [
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    path.posix.join(env.HOME || '', '.local', 'bin', 'orca'),
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca'
  ]
}
