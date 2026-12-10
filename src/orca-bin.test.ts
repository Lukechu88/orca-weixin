import { assert, test } from 'orca/testing'
import { orcaBinCandidates } from './orca-bin'

test('Windows 上返回 orca.exe 的绝对路径，而不是裸命令', () => {
  const list = orcaBinCandidates('win32', {
    LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
    ProgramFiles: 'C:\\Program Files'
  })
  assert.deepEqual(list, [
    'C:\\Users\\me\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe',
    'C:\\Program Files\\Orca\\resources\\bin\\orca.exe'
  ])
})

test('Windows 上缺少环境变量时跳过对应候选', () => {
  const list = orcaBinCandidates('win32', { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' })
  assert.deepEqual(list, ['C:\\Users\\me\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'])
})

test('Windows 上两个环境变量都没有时返回空列表，交给调用方兜底', () => {
  assert.deepEqual(orcaBinCandidates('win32', {}), [])
})

test('macOS 上保持原有候选顺序', () => {
  const list = orcaBinCandidates('darwin', { HOME: '/Users/me' })
  assert.equal(list[0], '/Applications/Orca.app/Contents/Resources/bin/orca')
  assert.ok(list.includes('/Users/me/.local/bin/orca'))
})
