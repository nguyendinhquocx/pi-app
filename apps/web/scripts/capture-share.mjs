import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

/** Visual QA of the share sheet against the synthetic workbench fixture (never live-host evidence). */
const ROOT = resolve(import.meta.dirname, '../../..')
const OUT = resolve(ROOT, '.agent-workbench/share-create-web')
const PORT = 5197
mkdirSync(OUT, { recursive: true })

const server = spawn(process.execPath, [resolve(ROOT, 'node_modules/vite/bin/vite.js'), '--config', resolve(ROOT, 'apps/web/vite.config.ts'), '--port', String(PORT), '--strictPort'], { cwd: resolve(ROOT, 'apps/web'), stdio: 'ignore' })
const url = `http://127.0.0.1:${PORT}/dev/workbench-preview.html`
for (let i = 0; i < 60; i++) {
  try { if ((await fetch(url)).ok) break } catch { /* starting */ }
  await new Promise((r) => setTimeout(r, 500))
}

const browser = await chromium.launch()
const problems = []
try {
  for (const scheme of ['light', 'dark']) {
    for (const width of [320, 375, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: width < 768 ? 700 : 800 }, colorScheme: scheme, permissions: ['clipboard-read', 'clipboard-write'], hasTouch: width < 768 })
      const page = await context.newPage()
      page.on('pageerror', (e) => problems.push(`${width}/${scheme} pageerror ${e.message}`))
      await page.goto(url, { waitUntil: 'networkidle' })
      await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), scheme === 'dark')
      const openRail = async () => { if (width <= 768) await page.getByRole('button', { name: 'Mở danh sách phiên' }).click() }
      const shot = async (name) => {
        await page.waitForTimeout(250)
        const bad = await page.evaluate(() => {
          const overflow = ['html', 'body', '.host-dialog', '.session-rail.mobile-visible'].flatMap((s) => {
            const el = document.querySelector(s)
            return el && el.clientWidth && el.scrollWidth > el.clientWidth ? [`${s} overflow ${el.scrollWidth - el.clientWidth}`] : []
          })
          const small = [...document.querySelectorAll('.host-dialog button, .host-dialog .share-choice, .context-menu button')].flatMap((el) => {
            const r = el.getBoundingClientRect()
            return r.width && (r.height < 43.5 || r.width < 43.5) ? [`small ${el.textContent?.trim() || el.getAttribute('aria-label')} ${Math.round(r.width)}x${Math.round(r.height)}`] : []
          })
          return [...overflow, ...small]
        })
        for (const item of bad) problems.push(`${name}-${width}-${scheme}: ${item}`)
        await page.screenshot({ path: resolve(OUT, `${name}-${width}-${scheme}.png`) })
      }
      const openMenu = async (title) => {
        await openRail()
        await page.getByRole('button', { name: `Tuỳ chọn phiên ${title}` }).click()
      }
      await openMenu('Fix parser edge case')
      await shot('1-menu')
      await page.getByRole('menuitem', { name: 'Chia sẻ' }).click()
      await page.getByRole('button', { name: 'Tạo link', exact: true }).waitFor()
      await shot('2-create-view')
      await page.getByRole('radio', { name: 'Chỉnh sửa' }).check()
      await page.getByLabel('Mật khẩu').fill('123')
      await shot('3-create-edit')
      await page.getByRole('radio', { name: 'Chỉ xem' }).check()
      await page.getByRole('button', { name: 'Tạo link', exact: true }).click()
      await page.getByRole('button', { name: 'Copy link' }).waitFor()
      await shot('4-result')
      await page.getByRole('button', { name: 'Copy link' }).click()
      await page.getByRole('button', { name: 'Đã copy' }).waitFor()
      await page.getByRole('button', { name: 'Xong' }).click()
      await page.getByRole('button', { name: 'Tạo link mới' }).waitFor()
      await shot('5-list')
      await page.getByRole('button', { name: 'Thu hồi link Chỉ xem' }).click()
      await shot('6-revoke-confirm')
      await context.close()
    }
  }
} finally {
  await browser.close()
  server.kill()
}
console.log(problems.length ? problems.join('\n') : 'NO_PROBLEMS')
console.log(OUT)
