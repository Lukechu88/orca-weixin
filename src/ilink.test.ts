import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  MessageItemType,
  STALE_TOKEN_ERRCODE,
  decryptAesEcb,
  detectUploadMediaType,
  downloadInboundMedia,
  encryptAesEcb,
  extractMessageContent,
  getUpdates,
  parseAesKey,
  parseWeixinApiJson,
  pollQRStatus,
  reconstructPartialQuote,
  sendMediaFile,
  sendText,
  splitLongText,
  UploadMediaType,
  type FetchLike
} from './ilink'

test('parseWeixinApiJson preserves 64-bit unsigned IDs without precision loss', () => {
  const raw = `{
    "ret": 0,
    "message_id": 18446744073709551615,
    "msgs": [
      {
        "message_id": 9007199254740993123,
        "seq": 42,
        "item_list": [
          {
            "type": 1,
            "msg_id": 12345678901234567890,
            "svr_id": 9876543210987654321,
            "text_item": { "text": "value with \\"message_id\\": 999 inside string" }
          }
        ]
      }
    ]
  }`

  const parsed = parseWeixinApiJson<{
    ret: number
    message_id: string
    msgs: Array<{
      message_id: string
      seq: number
      item_list: Array<{ msg_id: string; svr_id: string; text_item: { text: string } }>
    }>
  }>(raw)

  assert.equal(parsed.ret, 0)
  assert.equal(parsed.message_id, '18446744073709551615')
  assert.equal(parsed.msgs[0].message_id, '9007199254740993123')
  assert.equal(parsed.msgs[0].seq, 42)
  assert.equal(parsed.msgs[0].item_list[0].msg_id, '12345678901234567890')
  assert.equal(parsed.msgs[0].item_list[0].svr_id, '9876543210987654321')
  assert.equal(
    parsed.msgs[0].item_list[0].text_item.text,
    'value with "message_id": 999 inside string'
  )
})

test('splitLongText chunks long replies cleanly along paragraph/line boundaries', () => {
  const short = 'hello wechat'
  assert.deepEqual(splitLongText(short, 100), ['hello wechat'])

  const para1 = 'A'.repeat(60)
  const para2 = 'B'.repeat(60)
  const chunks = splitLongText(`${para1}\n\n${para2}`, 80)
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0], para1)
  assert.equal(chunks[1], para2)
})

test('extractMessageContent extracts text, voice STT, ref_msg quote, and media items', () => {
  const extracted = extractMessageContent({
    item_list: [
      {
        type: MessageItemType.TEXT,
        text_item: { text: '看下这个截图' },
        ref_msg: {
          title: '历史消息',
          message_item: { text_item: { text: '之前的报错日志' } }
        }
      },
      {
        type: MessageItemType.VOICE,
        voice_item: { text: '请帮我总结一下' }
      },
      {
        type: MessageItemType.IMAGE,
        image_item: { media: { encrypt_query_param: 'enc123' } }
      }
    ]
  })

  assert.equal(extracted.text, '看下这个截图\n[语音转文字] 请帮我总结一下')
  assert.equal(extracted.quoteSummary, '历史消息 | 之前的报错日志')
  assert.equal(extracted.mediaItems.length, 1)
  assert.equal(extracted.mediaItems[0].type, MessageItemType.IMAGE)
})

test('parseWeixinApiJson preserves nested ref_msg IDs and extractMessageContent parses real ref_msg shapes', () => {
  const raw = `{"ret":0,"msgs":[{"message_id":7541194350443398664,"seq":23,"item_list":[{"type":1,"msg_id":"v1:15485516251173917588","ref_msg":{"message_item":{"type":0,"create_time_ms":1797960824000,"is_completed":true,"msg_id":7541194275067674248,"button_item_list":[],"at_bot_username_list":[]},"partial_text":{"start":"样","end":"己","startindex":0,"endindex":0,"quotemd5":"ea6f1937fde55ea851cefc48ed8fec28"}},"text_item":{"text":"测试1引用mojo"}}]}]}`
  const parsed = parseWeixinApiJson<{
    msgs: Array<{
      message_id: string
      item_list: Array<{
        ref_msg?: {
          message_item?: { msg_id?: string }
          partial_text?: { quotemd5?: string }
        }
      }>
    }>
  }>(raw)
  assert.equal(parsed.msgs[0].message_id, '7541194350443398664')
  assert.equal(parsed.msgs[0].item_list[0].ref_msg?.message_item?.msg_id, '7541194275067674248')
  assert.equal(parsed.msgs[0].item_list[0].ref_msg?.partial_text?.quotemd5, 'ea6f1937fde55ea851cefc48ed8fec28')

  const mojoQuote = extractMessageContent({
    message_id: '7541194350443398664',
    item_list: [
      {
        type: MessageItemType.TEXT,
        msg_id: 'v1:15485516251173917588',
        ref_msg: {
          message_item: {
            type: 0,
            msg_id: '7541194275067674248',
            button_item_list: [],
            at_bot_username_list: []
          }
        },
        text_item: { text: '测试1引用mojo' }
      }
    ]
  })
  assert.equal(mojoQuote.text, '测试1引用mojo')
  assert.equal(mojoQuote.quoteSummary, '')
  assert.equal(mojoQuote.quote?.refId, '7541194275067674248')
  assert.equal(mojoQuote.quote?.summary, '')
  assert.equal(mojoQuote.quote?.partial, undefined)

  // svr_id fallback (older/hypothesized shape) and message_item.msg_id priority.
  const svrFallback = extractMessageContent({
    item_list: [
      {
        type: MessageItemType.TEXT,
        text_item: { text: 'q' },
        ref_msg: { svr_id: '9876543210987654321' }
      }
    ]
  })
  assert.equal(svrFallback.quote?.refId, '9876543210987654321')
  const bothIds = extractMessageContent({
    item_list: [
      {
        type: MessageItemType.TEXT,
        text_item: { text: 'q' },
        ref_msg: { svr_id: '111', message_item: { msg_id: '222' } }
      }
    ]
  })
  assert.equal(bothIds.quote?.refId, '222')

  // partial_text parsed with boundaries and lowercase-normalized quotemd5.
  const partial = extractMessageContent({
    item_list: [
      {
        type: MessageItemType.TEXT,
        text_item: { text: '测试3局部引用' },
        ref_msg: {
          message_item: { type: 0, msg_id: '7541194428415607048' },
          partial_text: {
            start: '样',
            end: '己',
            startindex: 0,
            endindex: 0,
            quotemd5: 'EA6F1937FDE55EA851CEFC48ED8FEC28'
          }
        }
      }
    ]
  })
  assert.equal(partial.quote?.refId, '7541194428415607048')
  assert.deepEqual(partial.quote?.partial, {
    start: '样',
    end: '己',
    startindex: 0,
    endindex: 0,
    quotemd5: 'ea6f1937fde55ea851cefc48ed8fec28'
  })
})

test('reconstructPartialQuote recovers selected text via start/end chars and quotemd5', () => {
  const fullText =
    '收到「测试1引用mojo」✓ 如实说：我这边收到的这条还是只有文字，没带引用原文（和之前现象一样）。\n下一步：请引用你自己那条「抓包测试A」，发「测试2引用自己」。'
  const partial = {
    start: '样',
    end: '己',
    startindex: 0,
    endindex: 0,
    quotemd5: 'ea6f1937fde55ea851cefc48ed8fec28'
  }
  assert.equal(reconstructPartialQuote(fullText, partial), '样）。\n下一步：请引用你自己')

  // Mismatched md5 must not return an arbitrary substring.
  assert.equal(
    reconstructPartialQuote(fullText, { ...partial, quotemd5: '00000000000000000000000000000000' }),
    null
  )

  // Repeated boundary chars are disambiguated by quotemd5.
  const repeated = '甲甲A甲B甲'
  const selected = '甲B甲'
  const selectedMd5 = crypto.createHash('md5').update(selected, 'utf-8').digest('hex')
  assert.equal(reconstructPartialQuote(repeated, { start: '甲', end: '甲', quotemd5: selectedMd5 }), selected)

  // Explicit consistent indices still work; missing boundary chars return null.
  const indexed = 'bcd'
  assert.equal(
    reconstructPartialQuote('abcdef', {
      start: 'b',
      end: 'd',
      startindex: 1,
      endindex: 4,
      quotemd5: crypto.createHash('md5').update(indexed, 'utf-8').digest('hex')
    }),
    indexed
  )
  assert.equal(reconstructPartialQuote(fullText, { quotemd5: partial.quotemd5 }), null)
})

test('sendText returns per-chunk text and serverMessageId for long replies', async () => {
  const text = '甲'.repeat(3600) + '乙'.repeat(80)
  let calls = 0
  const mockFetch: FetchLike = async (input) => {
    const url = String(input)
    if (url.includes('ilink/bot/sendmessage')) {
      calls += 1
      return new Response(
        calls === 1
          ? '{"ret":0,"message_id":9007199254740993001}'
          : '{"ret":0,"message_id":9007199254740993002}',
        { status: 200 }
      )
    }
    return new Response('{}', { status: 200 })
  }

  const results = await sendText({ token: 'tok', to: 'owner', text, fetchFn: mockFetch })
  assert.equal(results.length, 2)
  assert.equal(results[0].serverMessageId, '9007199254740993001')
  assert.equal(results[0].text, '甲'.repeat(3600))
  assert.equal(results[1].serverMessageId, '9007199254740993002')
  assert.equal(results[1].text, '乙'.repeat(80))
})

test('sendText reports each accepted chunk before a later chunk fails', async () => {
  const text = '甲'.repeat(3600) + '乙'.repeat(80)
  const sent: Array<{ id?: string; text: string }> = []
  let calls = 0
  const mockFetch: FetchLike = async (input) => {
    const url = String(input)
    if (url.includes('ilink/bot/sendmessage')) {
      calls += 1
      if (calls === 1) {
        return new Response('{"ret":0,"message_id":9007199254740993003}', { status: 200 })
      }
      return new Response('server failure', { status: 500 })
    }
    return new Response('{}', { status: 200 })
  }

  let caught: unknown = null
  try {
    await sendText({
      token: 'tok',
      to: 'owner',
      text,
      fetchFn: mockFetch,
      onSent: (result) => sent.push({ id: result.serverMessageId, text: result.text })
    })
  } catch (err) {
    caught = err
  }
  assert.ok(caught, 'second chunk failure should still reject')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].id, '9007199254740993003')
  assert.equal(sent[0].text, '甲'.repeat(3600))
})

test('reconstructPartialQuote requires md5 verification for ambiguous boundary candidates', () => {
  // Without md5, a single unambiguous boundary candidate is accepted.
  assert.equal(reconstructPartialQuote('prefix[selected]suffix', { start: '[', end: ']' }), '[selected]')
  // Repeated boundary chars without md5 are ambiguous and must fail.
  assert.equal(reconstructPartialQuote('甲甲A甲B甲', { start: '甲', end: '甲' }), null)
  // Integer index hint cannot bypass ambiguity rejection when md5 is missing.
  assert.equal(reconstructPartialQuote('[A]SECRET[B]', { start: '[', end: ']' }), null)
  assert.equal(
    reconstructPartialQuote('[A]SECRET[B]', {
      start: '[',
      end: ']',
      startindex: 0,
      endindex: 12
    }),
    null
  )
  // Non-integer / invalid indices are ignored instead of being trusted.
  assert.equal(
    reconstructPartialQuote('甲甲甲', { start: '甲', end: '甲', startindex: 0.5, endindex: 2 }),
    null
  )
  // Emoji boundaries + multiline selection with md5.
  const emojiSource = '😀abc😀第一行\n第二行😀'
  const emojiSelected = '😀第一行\n第二行😀'
  const emojiMd5 = crypto.createHash('md5').update(emojiSelected, 'utf-8').digest('hex')
  assert.equal(
    reconstructPartialQuote(emojiSource, { start: '😀', end: '😀', quotemd5: emojiMd5 }),
    emojiSelected
  )
  // Candidate cap: millions of repeated-char candidates must stop and return null.
  assert.equal(
    reconstructPartialQuote('甲'.repeat(210), {
      start: '甲',
      end: '甲',
      quotemd5: '00000000000000000000000000000000'
    }),
    null
  )
  // Oversized source text is rejected before scanning.
  assert.equal(
    reconstructPartialQuote('甲'.repeat(16_001), {
      start: '甲',
      end: '甲',
      quotemd5: crypto.createHash('md5').update('甲甲', 'utf-8').digest('hex')
    }),
    null
  )
})

test('extractMessageContent keeps quote and quoteSummary aligned across multiple ref items', () => {
  const inlineThenId = extractMessageContent({
    item_list: [
      {
        type: MessageItemType.TEXT,
        text_item: { text: 'q' },
        ref_msg: { title: '旧内联', message_item: { text_item: { text: '旧正文' } } }
      },
      {
        type: MessageItemType.TEXT,
        text_item: { text: '' },
        ref_msg: { message_item: { msg_id: '999' } }
      }
    ]
  })
  assert.equal(inlineThenId.quoteSummary, '旧内联 | 旧正文')
  assert.equal(inlineThenId.quote?.summary, '旧内联 | 旧正文')

  const idThenInline = extractMessageContent({
    item_list: [
      {
        type: MessageItemType.TEXT,
        text_item: { text: 'q' },
        ref_msg: { message_item: { msg_id: '999' } }
      },
      {
        type: MessageItemType.TEXT,
        text_item: { text: '' },
        ref_msg: { title: '后到内联', message_item: { text_item: { text: '后到正文' } } }
      }
    ]
  })
  assert.equal(idThenInline.quoteSummary, '后到内联 | 后到正文')
  assert.equal(idThenInline.quote?.summary, '后到内联 | 后到正文')

  const onlyIds = extractMessageContent({
    item_list: [
      {
        type: MessageItemType.TEXT,
        text_item: { text: 'q' },
        ref_msg: { message_item: { msg_id: 'first-id' } }
      },
      {
        type: MessageItemType.TEXT,
        text_item: { text: '' },
        ref_msg: { message_item: { msg_id: 'second-id' } }
      }
    ]
  })
  assert.equal(onlyIds.quoteSummary, '')
  assert.equal(onlyIds.quote?.summary, '')
  assert.equal(onlyIds.quote?.refId, 'first-id')

  // Non-string fields from untrusted payloads must not throw.
  const nonString = extractMessageContent({
    item_list: [
      {
        type: MessageItemType.TEXT,
        text_item: { text: 'q' },
        ref_msg: {
          title: 123 as unknown as string,
          message_item: { text_item: { text: { bad: true } as unknown as string } }
        }
      }
    ]
  })
  assert.equal(nonString.quoteSummary, '')

  // Presence of partial_text must survive empty / unknown / wrong-type payloads.
  const emptyPartial = extractMessageContent({
    item_list: [
      {
        type: MessageItemType.TEXT,
        text_item: { text: 'q' },
        ref_msg: { message_item: { msg_id: 'id' }, partial_text: {} }
      }
    ]
  })
  assert.deepEqual(emptyPartial.quote?.partial, {})
  assert.equal(emptyPartial.quote?.refId, 'id')
  const badPartial = extractMessageContent({
    item_list: [
      {
        type: MessageItemType.TEXT,
        text_item: { text: 'q' },
        ref_msg: { message_item: { msg_id: 'id' }, partial_text: 'bad' as unknown as object }
      }
    ]
  })
  assert.deepEqual(badPartial.quote?.partial, {})
})

test('AES-128-ECB encryption, key parsing, media upload & inbound download roundtrip', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-weixin-ilink-'))
  try {
    const key = crypto.randomBytes(16)
    const rawKeyB64 = key.toString('base64')
    const hexKeyB64 = Buffer.from(key.toString('hex'), 'utf-8').toString('base64')
    assert.deepEqual(parseAesKey(rawKeyB64), key)
    assert.deepEqual(parseAesKey(hexKeyB64), key)

    const samplePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const encrypted = encryptAesEcb(samplePng, key)
    assert.deepEqual(decryptAesEcb(encrypted, key), samplePng)

    assert.equal(detectUploadMediaType('photo.png'), UploadMediaType.IMAGE)
    assert.equal(detectUploadMediaType('clip.mp4'), UploadMediaType.VIDEO)
    assert.equal(detectUploadMediaType('report.pdf'), UploadMediaType.FILE)

    // Mock CDN upload + sendmessage flow
    const srcImgPath = path.join(tmpDir, 'test.png')
    fs.writeFileSync(srcImgPath, samplePng)
    let uploadedCiphertext: Buffer | null = null
    let uploadedAesKeyHex = ''

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input)
      if (url.includes('ilink/bot/getuploadurl')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { aeskey: string }
        uploadedAesKeyHex = body.aeskey
        return new Response(
          JSON.stringify({ upload_full_url: 'https://mock-cdn.local/upload/1' }),
          { status: 200 }
        )
      }
      if (url === 'https://mock-cdn.local/upload/1') {
        uploadedCiphertext = Buffer.from(init?.body as Uint8Array)
        return new Response('', {
          status: 200,
          headers: { 'x-encrypted-param': 'dl_param_abc' }
        })
      }
      if (url.includes('ilink/bot/sendmessage')) {
        return new Response('{"ret":0,"message_id":9007199254740993999}', { status: 200 })
      }
      if (url.includes('download?encrypted_query_param=dl_param_abc')) {
        return new Response(uploadedCiphertext ? new Uint8Array(uploadedCiphertext) : new Uint8Array(), {
          status: 200
        })
      }
      return new Response('not found', { status: 404 })
    }

    const sendRes = await sendMediaFile({
      token: 'tok-1',
      to: 'wx_user_1',
      filePath: srcImgPath,
      fetchFn: mockFetch
    })
    assert.equal(sendRes.serverMessageId, '9007199254740993999')
    assert.ok(uploadedCiphertext)

    // Download & decrypt inbound image using the uploaded ciphertext + key
    const inboundDir = path.join(tmpDir, 'inbound')
    const downloaded = await downloadInboundMedia(
      {
        type: MessageItemType.IMAGE,
        image_item: {
          media: {
            encrypt_query_param: 'dl_param_abc',
            aes_key: Buffer.from(uploadedAesKeyHex, 'utf-8').toString('base64')
          }
        }
      },
      inboundDir,
      'https://mock-cdn.local',
      mockFetch
    )
    assert.ok(downloaded)
    assert.equal(downloaded.kind, 'image')
    assert.ok(downloaded.path.endsWith('.png'))
    assert.deepEqual(fs.readFileSync(downloaded.path), samplePng)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('pollQRStatus & getUpdates handle redirect, verify_code, and -14 stale token', async () => {
  const seenUrls: string[] = []
  const mockFetch: FetchLike = async (input) => {
    const url = String(input)
    seenUrls.push(url)
    if (url.includes('verify_code=8842')) {
      return new Response(
        JSON.stringify({
          status: 'confirmed',
          ilink_bot_id: 'bot_42',
          bot_token: 'secret_tok',
          ilink_user_id: 'wx_owner@im.wechat'
        }),
        { status: 200 }
      )
    }
    if (url.includes('get_qrcode_status')) {
      return new Response(
        JSON.stringify({ status: 'scaned_but_redirect', redirect_host: 'idc2.weixin.qq.com' }),
        { status: 200 }
      )
    }
    if (url.includes('ilink/bot/getupdates')) {
      return new Response(
        JSON.stringify({ ret: STALE_TOKEN_ERRCODE, errcode: STALE_TOKEN_ERRCODE, errmsg: 'expired' }),
        { status: 200 }
      )
    }
    return new Response('{}', { status: 200 })
  }

  const redir = await pollQRStatus({ qrcode: 'qr-1', fetchFn: mockFetch })
  assert.equal(redir.status, 'scaned_but_redirect')
  assert.equal(redir.redirect_host, 'idc2.weixin.qq.com')

  const confirmed = await pollQRStatus({
    baseUrl: `https://${redir.redirect_host}`,
    qrcode: 'qr-1',
    verifyCode: '8842',
    fetchFn: mockFetch
  })
  assert.equal(confirmed.status, 'confirmed')
  assert.equal(confirmed.ilink_bot_id, 'bot_42')
  assert.ok(seenUrls[1].startsWith('https://idc2.weixin.qq.com/'))

  const updates = await getUpdates({ token: 'old-tok', fetchFn: mockFetch })
  assert.equal(updates.errcode, STALE_TOKEN_ERRCODE)
})
