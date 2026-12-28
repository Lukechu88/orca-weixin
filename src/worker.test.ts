import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { FetchLike } from './ilink'
import * as main from './worker'

let tmpDir: string | null = null

afterEach(() => {
  main.__setBridgeTestOptions(null)
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    tmpDir = null
  }
})

function makeMockOrca() {
  return (args: string[]) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      return JSON.stringify({
        result: {
          bots: [
            { id: 'b1', name: 'WeChat-Bot', agent: 'claude' },
            { id: 'b2', name: 'Codex', agent: 'codex' },
            { id: 'b3', name: 'Grok', agent: 'grok' }
          ]
        }
      })
    }
    if (args[0] === 'orchestration' && args[1] === 'check') {
      return JSON.stringify({ result: { messages: [] } })
    }
    return JSON.stringify({ result: { messageId: 'msg_test_1' } })
  }
}

test('worker answers snapshot, config updates, QR generation with verify code, and logout cleanly', async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-weixin-worker-'))
  const stateDir = path.join(tmpDir, 'state')
  const assetsDir = path.join(tmpDir, 'assets')

  let pollStep = 0
  const mockFetch: FetchLike = async (input, init) => {
    const url = String(input)
    if (url.includes('ilink/bot/get_bot_qrcode')) {
      return new Response(
        JSON.stringify({
          qrcode: 'qr_token_123',
          qrcode_img_content: 'https://liteapp.weixin.qq.com/q/test123'
        }),
        { status: 200 }
      )
    }
    if (url.includes('ilink/bot/get_qrcode_status')) {
      if (url.includes('verify_code=4321')) {
        return new Response(
          JSON.stringify({
            status: 'confirmed',
            ilink_bot_id: 'bot_confirmed_1',
            bot_token: 'tok_live_abc',
            baseurl: 'https://ilinkai.weixin.qq.com',
            ilink_user_id: 'wxid_owner_999@im.wechat'
          }),
          { status: 200 }
        )
      }
      pollStep++
      if (pollStep === 1) {
        return new Response(JSON.stringify({ status: 'need_verifycode' }), { status: 200 })
      }
      return new Response(JSON.stringify({ status: 'wait' }), { status: 200 })
    }
    if (url.includes('ilink/bot/msg/notifystart') || url.includes('ilink/bot/msg/notifystop')) {
      return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
    }
    if (url.includes('ilink/bot/getupdates')) {
      return await new Promise<Response>((resolve, reject) => {
        const sig = init?.signal
        if (sig?.aborted) {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          return
        }
        sig?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          { once: true }
        )
      })
    }
    return new Response('{}', { status: 200 })
  }

  main.__setBridgeTestOptions({
    stateDir,
    assetsDir,
    fetchFn: mockFetch,
    runOrca: makeMockOrca()
  })

  const host = mockHost({
    settings: { routingMode: 'unified', entryBot: 'WeChat-Bot', defaultBot: 'WeChat-Bot', autoStart: false }
  })
  const worker = await mountWorker(main, { host })

  try {
    const initial = await worker.request('weixin.snapshot')
    assert.equal(initial.bound, false)
    assert.equal(initial.running, false)
    assert.equal(initial.connectionState, 'unbound')
    assert.equal(initial.bots.length, 3)

    // Update routing config
    const updated = await worker.request('weixin.config.update', {
      routingMode: 'direct',
      defaultBot: 'Codex'
    })
    assert.equal(updated.config.routingMode, 'direct')
    assert.equal(updated.config.defaultBot, 'Codex')
    assert.deepEqual(updated.config.sessionPolicy, {
      idleMinutes: 60, maxMessages: 30, dailyResetHour: 4, allowManualReset: true
    })
    await worker.request('weixin.config.update', { sessionPolicy: { idleMinutes: 0 } })
    await worker.request('weixin.config.update', { sessionPolicy: { dailyResetHour: 24, maxMessages: 10 } })
    assert.deepEqual((await worker.request('weixin.snapshot')).config.sessionPolicy, {
      idleMinutes: 0, maxMessages: 10, dailyResetHour: 4, allowManualReset: true
    })

    // Start QR login
    const qrSnap = await worker.request('weixin.qr.generate')
    assert.equal(qrSnap.qr.active, true)
    assert.ok(qrSnap.qr.imagePath.startsWith('assets/qr-live-'))
    assert.ok(qrSnap.qr.svgQr.startsWith('<svg '))
    assert.ok(fs.existsSync(path.join(stateDir, 'qrcode.png')))

    // Wait briefly for poll loop to hit need_verifycode, then submit verify code
    await new Promise((r) => setTimeout(r, 60))
    await worker.request('weixin.qr.verify', { code: '4321' })

    // Wait briefly for confirmation & auto-start of listener
    await new Promise((r) => setTimeout(r, 80))
    const boundSnap = await worker.request('weixin.snapshot')
    assert.equal(boundSnap.bound, true)
    assert.equal(boundSnap.botId, 'bot_confirmed_1')
    assert.equal(boundSnap.maskedOwnerUserId, 'wxid***999@im.wechat')
    assert.equal(boundSnap.running, true)

    // Verify state dir has 0700 and account.json has 0600 permissions (POSIX only;
    // Windows has no POSIX mode bits and chmod there only toggles the read-only flag).
    if (process.platform !== 'win32') {
      const dirMode = fs.statSync(stateDir).mode & 0o777
      const accMode = fs.statSync(path.join(stateDir, 'account.json')).mode & 0o777
      assert.equal(dirMode, 0o700)
      assert.equal(accMode, 0o600)
    }

    // Stop and clear activity
    const stopped = await worker.request('weixin.daemon.stop')
    assert.equal(stopped.running, false)
    assert.equal(stopped.connectionState, 'stopped')

    const cleared = await worker.request('weixin.activity.clear')
    assert.equal(cleared.activity.length, 0)

    // Logout removes local account credentials
    const loggedOut = await worker.request('weixin.account.logout')
    assert.equal(loggedOut.bound, false)
    assert.equal(loggedOut.connectionState, 'unbound')
    assert.equal(fs.existsSync(path.join(stateDir, 'account.json')), false)

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})
