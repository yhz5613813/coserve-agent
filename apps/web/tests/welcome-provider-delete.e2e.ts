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
    // The loopback probe fails after saving, as it does for an unreachable legacy endpoint.
    await welcome.save('fixture-welcome-key', endpoint)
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
    await welcome.save('fixture-readded-key', endpoint)
    expect((await welcome.read()).hasApiKey).toBe(true)
    expect(await stored()).not.toContain('fixture-welcome-key')
  } finally {
    await browser?.close()
    await scaffold.close()
  }
}, 90000)
