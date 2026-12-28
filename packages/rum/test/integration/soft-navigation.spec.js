/**
 * MIT License
 *
 * Copyright (c) 2017-present, Elasticsearch BV
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 *
 */

import puppeteer from 'puppeteer'

describe('Soft navigation metrics', () => {
  it('reports the browser paint timings relative to a real click', async () => {
    const browser = await puppeteer.launch({ args: ['--no-sandbox'] })
    try {
      const page = await browser.newPage()
      await page.goto('http://localhost:8000/healthcheck')
      const supported = await page.evaluate(() =>
        PerformanceObserver.supportedEntryTypes.includes('soft-navigation')
      )
      if (!supported) {
        pending('This browser does not expose soft navigation entries')
        return
      }

      await page.setContent('<button>Show products</button><main></main>')
      await page.addScriptTag({
        path: 'dist/bundles/elastic-apm-rum.umd.min.js'
      })
      await page.evaluate(() => {
        const apm = window.elasticApm.init({
          serviceName: 'soft-navigation-test'
        })
        apm.addFilter(() => false)
        apm.observe('transaction:end', tr => {
          if (tr.type === 'soft-navigation') {
            window.result = { url: tr.context.page.url, marks: tr.marks.agent }
          }
        })
        const observer = new PerformanceObserver(list => {
          window.navigationEntry = list.getEntries()[0]
        })
        observer.observe({ type: 'soft-navigation' })
        document.querySelector('button').onclick = () => {
          history.pushState({}, '', '/products')
          document.querySelector('main').innerHTML =
            '<h1 style="font-size: 48px">Products available today</h1>'
        }
      })
      await page.click('button')
      await page.waitForFunction(() => window.navigationEntry)
      const expected = await page.evaluate(() => {
        const entry = window.navigationEntry
        const paint = entry.getLargestInteractionContentfulPaint()
        window.dispatchEvent(new Event('pagehide'))
        return {
          url: entry.name,
          marks: {
            firstContentfulPaint: Math.floor(
              (entry.presentationTime || entry.paintTime) - entry.startTime
            ),
            largestContentfulPaint: Math.floor(
              paint.largestContentfulPaint.startTime - entry.startTime
            )
          }
        }
      })
      await page.waitForFunction(() => window.result)
      expect(await page.evaluate(() => window.result)).toEqual(expected)
    } finally {
      await browser.close()
    }
  }, 15000)
})
