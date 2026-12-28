import { fileURLToPath } from 'node:url'
import { chromium, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { compareOrRefreshGolden, launchWebScaffold, watchConsole, webSnapshotMode } from './scaffold.ts'

const EXPECTED = fileURLToPath(new URL('./expected/plugin-manager/header-natural-motion.expected.md', import.meta.url))

const options = '[data-shortcut-modal="settings"] > [class*="_options"]'

async function openPlugins(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.locator('[data-shortcut-modal="settings"]').getByRole('button', { name: 'Plugins', exact: true }).click()
  await page.locator('[data-plugin-package]').first().waitFor()
  await page.evaluate(() => document.fonts.ready)
}

/** Wait for scroll delivery before sampling the resulting layout. */
async function scrollTo(page: Page, offset: number): Promise<void> {
  await page.locator(options).evaluate(async (body, offset) => {
    body.scrollTop = offset
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => { requestAnimationFrame(() => { resolve() }) })
    })
  }, offset)
}

async function geometry(page: Page) {
  return page.locator(options).evaluate((pane) => {
    const bar = pane.querySelector('[data-plugin-bar]')!
    const body = pane.querySelector('[data-plugin-body]')!
    const bounds = pane.getBoundingClientRect()
    const header = bar.getBoundingClientRect()
    const top = (selector: string) => bar.querySelector(selector)?.getBoundingClientRect().top
    return {
      top: header.top, height: header.height, paneTop: bounds.top,
      title: top('h1')!, intro: top('p')!, toolbar: top('[data-plugin-toolbar]')!, tabs: top('[role="tablist"]'),
      range: pane.scrollHeight - pane.clientHeight, offset: pane.scrollTop,
      innerRange: body.scrollHeight - body.clientHeight,
      first: body.querySelector('[data-plugin-group]')!.getBoundingClientRect().top,
    }
  })
}

it('scrolls the entire plugin section with Settings in both directions without replacing controls', async () => {
  const browser = await chromium.launch()
  const facts: string[] = []
  try {
    for (const hasTabs of [false, true]) {
      const scaffold = await launchWebScaffold(hasTabs ? {
        profile: { packages: [], bundles: ['@deepseek-ai/dsh-experimental-plugin-market-bundle'] },
      } : {})
      try {
        await scaffold.ctx.settings.update('locale', { preference: 'en' })
        const page = await browser.newPage({ viewport: { width: 1280, height: 480 }, locale: 'en-US' })
        const consoleWatch = watchConsole(page)
        try {
          await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
          await openPlugins(page)
          if (hasTabs) await page.locator('[data-plugin-bar]').getByRole('tablist').waitFor()
          for (const width of hasTabs ? [1280, 600, 470, 390, 320] : [1280, 600, 390]) {
            await page.setViewportSize({ width, height: 480 })
            await scrollTo(page, 0)
            const initial = await geometry(page)
            expect(initial.tabs !== undefined).toBe(hasTabs)
            expect(initial.innerRange).toBe(0)
            expect(initial.range).toBeGreaterThan(initial.height)
            expect(initial.top).toBeCloseTo(initial.paneTop, 0)
            const refresh = await page.locator('[data-plugin-toolbar]').getByRole('button', { name: 'Refresh', exact: true }).elementHandle()
            if (refresh === null) throw new Error('The refresh control is missing')
            for (const offset of [8, Math.ceil(initial.height), initial.range, 8, 0]) {
              await scrollTo(page, offset)
              const current = await geometry(page)
              expect(current.offset).toBe(offset)
              expect(current.range).toBe(initial.range)
              expect(current.innerRange).toBe(0)
              expect(current.height).toBe(initial.height)
              expect(current.paneTop).toBe(initial.paneTop)
              for (const key of ['top', 'title', 'intro', 'toolbar', 'first'] as const) {
                expect(current[key]).toBeCloseTo(initial[key] - offset, 1)
              }
              if (hasTabs) expect(current.tabs).toBeCloseTo(initial.tabs! - offset, 1)
              if (offset === initial.range) expect(current.top + current.height).toBeLessThanOrEqual(current.paneTop)
            }
            expect(await geometry(page)).toEqual(initial)
            await refresh.focus()
            expect(await refresh.evaluate(element => element.isConnected && element === document.activeElement)).toBe(true)
            facts.push(`- ${hasTabs ? 'Tabs' : 'Title'} / ${width}px: header and cards scroll together in Settings, stable range, reversible positions, same controls.`)
          }
          expect(consoleWatch.pageErrors).toEqual([])
          expect(consoleWatch.warnings).toEqual([])
        } finally { await page.close() }
      } finally { await scaffold.close() }
    }
  } finally { await browser.close() }
  await compareOrRefreshGolden(EXPECTED, `# Plugin header natural scrolling\n\n${facts.join('\n')}`, webSnapshotMode())
})

it('aligns the header and cards inside the Settings scrollbar gutter', async () => {
  const scaffold = await launchWebScaffold({
    profile: { packages: [], bundles: ['@deepseek-ai/dsh-experimental-plugin-market-bundle'] },
  })
  try {
    await scaffold.ctx.settings.update('locale', { preference: 'en' })
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 480 }, locale: 'en-US' })
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await openPlugins(page)
      await page.locator('[data-plugin-bar]').getByRole('tablist').waitFor()
      const pane = page.locator(options)
      await pane.evaluate((element) => { element.style.scrollbarGutter = 'stable' })
      const layout = await pane.evaluate((element) => {
        const box = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        const left = box.left + parseFloat(style.paddingLeft)
        const right = box.left + element.clientWidth - parseFloat(style.paddingRight)
        const aligned = ['[data-plugin-bar]', '[data-plugin-group] li'].every((selector) => {
          const rect = element.querySelector(selector)!.getBoundingClientRect()
          return Math.abs(rect.left - left) < 1 && Math.abs(rect.right - right) < 1
        })
        return { aligned, overflow: element.scrollWidth > element.clientWidth }
      })
      expect(layout).toEqual({ aligned: true, overflow: false })
    } finally { await browser.close() }
  } finally { await scaffold.close() }
})

it('lets the Settings pane scroll a nearly fitting plugin list to both ends', async () => {
  const scaffold = await launchWebScaffold()
  try {
    await scaffold.ctx.settings.update('locale', { preference: 'en' })
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport: { width: 1000, height: 480 }, locale: 'en-US' })
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await openPlugins(page)
      // Below the desktop breakpoint the Settings panel occupies the viewport without a height cap.
      await page.setViewportSize({ width: 600, height: 480 })
      await scrollTo(page, 0)
      const initial = await geometry(page)
      await page.setViewportSize({ width: 600, height: 480 + initial.range - 12 })
      await scrollTo(page, 0)
      const before = await geometry(page)
      expect(before.range).toBe(12)
      await page.locator(options).hover()
      await page.mouse.wheel(0, 200)
      await expect.poll(async () => (await geometry(page)).offset).toBe(12)
      const bottom = await geometry(page)
      expect(bottom.range).toBe(12)
      expect(bottom.height).toBe(before.height)
      expect(bottom.top).toBeCloseTo(before.top - 12, 1)
      await page.mouse.wheel(0, -200)
      await expect.poll(async () => (await geometry(page)).offset).toBe(0)
      expect(await geometry(page)).toEqual(before)
    } finally { await browser.close() }
  } finally { await scaffold.close() }
})
