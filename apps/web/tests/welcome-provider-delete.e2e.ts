import { createServer } from 'node:http'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { connectDesktopWelcome } from '../../desktop/src/welcome-backend.ts'
import { authenticateWebHost } from '../../desktop/src/web-document.ts'
import { chromium, type Browser } from 'playwright'
import { expect, it } from 'vitest'
import { launchWebScaffold } from './scaffold.ts'
import { ZH_BROWSER_LOCALE } from './support.ts'

it('disconnects a welcome API from Models and keeps the built-in route available', async () => {
  const scaffold = await launchWebScaffold({ deepSeekMissingCredential: true })
  let browser: Browser | undefined
  try {
    browser = await chromium.launch(process.env['DSH_TEST_CHROME'] ? { channel: 'chrome' } : {})
    const endpoint = 'http://127.0.0.1:1/old-welcome'
    const welcome = connectDesktopWelcome(scaffold.baseUrl, await authenticateWebHost(scaffold.authenticatedUrl))
    // Reproduce an existing installation created by the old welcome window.
    await scaffold.ctx.settings.mutate('llm-deepseek', [{ op: 'set', path: ['baseURL'], value: endpoint }])
    await scaffold.ctx.credentials.set(credentialRef('DEEPSEEK_API_KEY'), 'fixture-welcome-key')
    expect((await welcome.read()).hasApiKey).toBe(true)
    const page = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
    page.setDefaultTimeout(10000)
    async function models() {
      await page.goto(scaffold.authenticatedUrl)
      await page.waitForSelector('[class*="frame"]')
      await page.getByRole('button', { name: '设置', exact: true }).click()
      const settings = page.getByRole('dialog', { name: '设置' })
      await settings.getByRole('button', { name: '模型', exact: true }).click()
      await settings.getByRole('button', { name: '添加模型提供商' }).waitFor()
      return settings
    }
    const settings = await models()
    const remove = settings.getByRole('button', { name: /删除 (DeepSeek|CoServe AI)/i })
    await remove.click()
    const confirm = page.getByRole('dialog', { name: /删除 (DeepSeek|CoServe AI)/i })
    await confirm.getByRole('button', { name: '取消', exact: true }).click()
    const stored = async () => readFile(join(scaffold.harnessHome, '.credentials.yaml'), 'utf8')
    expect(await stored()).toContain('DEEPSEEK_API_KEY')
    await remove.click()
    await confirm.getByRole('button', { name: /删除 (DeepSeek|CoServe AI)/i }).click()
    await confirm.waitFor({ state: 'hidden' })
    await remove.waitFor({ state: 'hidden' })
    expect(await stored()).not.toContain('DEEPSEEK_API_KEY')
    expect(await readFile(join(scaffold.harnessHome, 'profiles', 'scaffold', 'cordis.patch.yml'), 'utf8')).not.toContain(endpoint)
    expect((await welcome.read()).hasApiKey).toBe(false)
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await page.reload()
    const onboarding = page.getByRole('dialog', { name: '添加一个 API Key 开始使用' })
    await onboarding.waitFor()
    expect(await onboarding.getByRole('textbox', { name: 'API 密钥' }).inputValue()).toBe('')
    expect(await onboarding.getByRole('textbox', { name: 'API 地址' }).inputValue()).toBe('')
    await onboarding.getByRole('button', { name: '稍后配置' }).click()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await settings.getByRole('button', { name: '模型', exact: true }).click()
    const add = settings.getByRole('button', { name: '添加模型提供商' })
    await add.click()
    expect(await remove.count()).toBe(0)
    await settings.locator('option[value="deepseek-official"]').waitFor({ state: 'attached' })
    expect(await welcome.save('fixture-readded-key', {
      api: 'anthropic-messages', baseURL: endpoint, model: 'fixture',
    })).toEqual({ ok: false, saved: true })
    expect(await stored()).toContain('CUSTOM_ANTHROPIC_MESSAGES_API_KEY')
    expect(await stored()).not.toContain('DEEPSEEK_API_KEY')
    expect((await welcome.read()).hasApiKey).toBe(true)
    expect(await stored()).not.toContain('fixture-welcome-key')
  } finally {
    await browser?.close()
    await scaffold.close()
  }
}, 90000)

it('adds standard routes in the web and native forms without claiming the legacy DeepSeek key', async () => {
  const scaffold = await launchWebScaffold({ deepSeekMissingCredential: true })
  let browser: Browser | undefined
  const calls: string[] = []
  const server = createServer((request, response) => {
    request.resume()
    if (request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    calls.push(request.headers.authorization ?? '')
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const choice of [
      { index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: 'stop' },
    ]) {
      response.write('data: ' + JSON.stringify({
        id: 'chatcmpl-fixture', object: 'chat.completion.chunk', model: 'test-chat', created: 1, choices: [choice],
      }) + '\n\n')
    }
    response.end('data: [DONE]\n\n')
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing loopback endpoint')
    const baseURL = 'http://127.0.0.1:' + String(address.port) + '/v1'
    browser = await chromium.launch(process.env['DSH_TEST_CHROME'] ? { channel: 'chrome' } : {})
    const page = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
    page.setDefaultTimeout(10000)
    await page.goto(scaffold.authenticatedUrl)
    const dialog = page.getByRole('dialog', { name: '添加一个 API Key 开始使用' })
    const protocol = dialog.getByRole('combobox', { name: 'API 协议' })
    await protocol.waitFor()
    expect(await protocol.locator('option').allTextContents()).toEqual([
      'OpenAI Chat Completions', 'OpenAI Responses', 'Anthropic Messages',
    ])
    await dialog.getByLabel('API 地址', { exact: true }).fill(baseURL)
    await dialog.getByLabel('API 密钥', { exact: true }).fill('web-fixture')
    await dialog.getByRole('button', { name: '添加模型', exact: true }).click()
    await dialog.getByLabel('模型 ID 1').fill('test-chat')
    await dialog.getByRole('button', { name: '保存并继续' }).click()
    await dialog.waitFor({ state: 'detached' })
    expect(calls).toContain('Bearer web-fixture')
    const stored = async () => readFile(join(scaffold.harnessHome, '.credentials.yaml'), 'utf8')
    expect(await stored()).not.toContain('DEEPSEEK_API_KEY')
    await scaffold.ctx.credentials.set(credentialRef('DEEPSEEK_API_KEY'), 'legacy-fixture')
    const welcome = connectDesktopWelcome(scaffold.baseUrl, await authenticateWebHost(scaffold.authenticatedUrl))
    expect(await welcome.save('desktop-fixture', {
      api: 'openai-completions', baseURL, model: 'test-chat',
    })).toEqual({ ok: true })
    expect(calls.at(-1)).toBe('Bearer desktop-fixture')
    const keys = await stored()
    expect(keys).toContain('DEEPSEEK_API_KEY: legacy-fixture')
    expect(keys).toContain('web-fixture')
    expect(keys).toContain('desktop-fixture')
    await page.reload()
    await page.waitForSelector('[class*="frame"]')
    expect(await dialog.count()).toBe(0)
  } finally {
    server.closeAllConnections()
    server.close()
    await browser?.close()
    await scaffold.close()
  }
}, 90000)
