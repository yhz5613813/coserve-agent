/** Check custom gateway discovery through the built settings page and the live request planner. */
import { createServer } from 'node:http'
import { chromium } from 'playwright'
import { expect, it, onTestFailed } from 'vitest'
import { launchWebScaffold } from './scaffold.ts'
import { openSettings, saveFailureShot, ZH_BROWSER_LOCALE } from './support.ts'

it('fills a typed model from its endpoint and keeps manual limits when it is edited', async () => {
  const app = await launchWebScaffold({})
  const gateway = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/v1/models') return response.writeHead(404).end()
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ data: [
      { id: 'custom-chat', max_model_len: 204_800, max_completion_tokens: 16_384, input_modalities: ['text'] },
    ] }))
  })
  try {
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
    const address = gateway.address()
    if (!address || typeof address === 'string') throw new Error('Missing test port')
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ locale: ZH_BROWSER_LOCALE, viewport: { width: 1280, height: 860 } })
      page.setDefaultTimeout(8000)
      onTestFailed(() => saveFailureShot(page, 'model-capacity'))
      await page.goto(app.authenticatedUrl)
      await openSettings(page, 'zh')
      const dialog = page.getByRole('dialog', { name: '设置' })
      const button = (name: string) => dialog.getByRole('button', { name, exact: true })
      await button('模型').click()
      await button('添加模型提供商').click()
      await dialog.getByRole('tab', { name: '自定义模型 API' }).click()
      const custom = dialog.getByRole('tabpanel', { name: '自定义模型 API' })
      await custom.getByLabel('Provider ID').fill('capacity-test')
      await custom.getByLabel('显示名称').fill('Capacity Test')
      await custom.getByLabel('API 地址').fill('http://127.0.0.1:' + String(address.port) + '/v1')
      await button('添加模型').click()
      await dialog.getByLabel('模型 ID 1').fill('custom-chat')
      await button('模型选项 1').click()
      const windowSize = dialog.getByLabel('上下文窗口 1')
      const output = dialog.getByLabel('最大输出 token 数 1')
      for (const input of [windowSize, output]) {
        expect(await input.inputValue()).toBe('')
        expect(await input.getAttribute('placeholder')).toBe('自动识别')
      }
      await button('创建提供商').click()
      await button('编辑 Capacity Test (capacity-test)').click()
      await dialog.getByText('自定义设置').click()
      await button('模型选项 1').click()
      expect(await windowSize.inputValue()).toBe('204800')
      expect(await output.inputValue()).toBe('16384')
      await output.fill('8192')
      await button('保存').click()
      const info = () => app.ctx.llm.resolveModelInfo('capacity-test', 'custom-chat')
      await expect.poll(info).toMatchObject({ context: { contextWindow: 204_800 }, defaultMaxTokens: 8192 })
    } finally {
      await browser.close()
    }
  } finally {
    gateway.closeAllConnections()
    gateway.close()
    await app.close()
  }
}, 90_000)
