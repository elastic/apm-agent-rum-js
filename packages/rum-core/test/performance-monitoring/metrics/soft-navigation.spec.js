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
import {
  createServiceFactory,
  hidePageSynthetically,
  setDocumentVisibilityState
} from '../..'
import {
  APM_SERVER,
  CONFIG_SERVICE,
  PERFORMANCE_MONITORING,
  QUEUE_ADD_TRANSACTION,
  QUEUE_FLUSH,
  TRANSACTION_IGNORE,
  TRANSACTION_SERVICE
} from '../../../src/common/constants'
import * as utils from '../../../src/common/utils'
import { compressTransaction } from '../../../src/common/compress'
import { observePageVisibility } from '../../../src/common/observers'
import { state } from '../../../src/state'
import { metrics } from '../../../src/performance-monitoring/metrics/metrics'
import * as inp from '../../../src/performance-monitoring/metrics/inp/process'
import { observeSoftNavigations } from '../../../src/performance-monitoring/metrics/soft-navigation'
import { spyOnFunction } from '../../../../../dev-utils/jasmine'

describe('Soft navigation vitals', () => {
  let service, config, server, observer, deliver, stop, lastHiddenStart
  const url = 'https://example.com/products/12345?q=1'
  const paint = {
    entryType: 'interaction-contentful-paint',
    interactionId: 2782,
    navigationId: 3190,
    startTime: 175.8,
    largestContentfulPaint: { startTime: 288, size: 52525 }
  }
  const navigation = {
    entryType: 'soft-navigation',
    name: url,
    startTime: 175.8,
    navigationId: 3197,
    interactionId: 2782,
    presentationTime: 288,
    paintTime: 281.6,
    getLargestInteractionContentfulPaint: () => paint
  }
  const nextNavigation = {
    ...navigation,
    name: 'https://example.com/checkout',
    startTime: 3000,
    presentationTime: 3075,
    interactionId: navigation.interactionId + 52 * 7,
    navigationId: 3204,
    getLargestInteractionContentfulPaint: () => null
  }
  const shift = {
    entryType: 'layout-shift',
    navigationId: 3197,
    startTime: 900,
    value: 0.1
  }
  const event = {
    entryType: 'event',
    navigationId: 3197,
    startTime: 700,
    interactionId: 2789,
    duration: 80
  }

  beforeEach(() => {
    const factory = createServiceFactory()
    service = factory.getService(TRANSACTION_SERVICE)
    config = factory.getService(CONFIG_SERVICE)
    server = factory.getService(APM_SERVER)
    spyOn(server, 'addTransaction')
    factory.getService(PERFORMANCE_MONITORING).init()
    lastHiddenStart = state.lastHiddenStart
    state.lastHiddenStart = -1
    observer = jasmine.createSpyObj('observer', [
      'observe',
      'takeRecords',
      'disconnect'
    ])
    observer.takeRecords.and.returnValue([])
    spyOn(window, 'PerformanceObserver').and.callFake(callback => {
      deliver = entries => callback({ getEntries: () => entries })
      return observer
    })
    window.PerformanceObserver.supportedEntryTypes = [
      'soft-navigation',
      'interaction-contentful-paint',
      'layout-shift',
      'event'
    ]
    stop = undefined
  })

  afterEach(() => {
    if (stop) stop()
    state.lastHiddenStart = lastHiddenStart
    setDocumentVisibilityState('visible')
  })

  function start() {
    const tracker = observeSoftNavigations(service)
    stop = tracker.stop
    return tracker
  }

  it('leaves unsupported browsers and disabled history instrumentation alone', () => {
    stop = observePageVisibility(config, service, { history: false })
    expect(window.PerformanceObserver).not.toHaveBeenCalled()
    window.PerformanceObserver.supportedEntryTypes = ['event']
    expect(observeSoftNavigations(service)).toBeUndefined()
    expect(window.PerformanceObserver).not.toHaveBeenCalled()
  })

  it('does not start the remaining observers if registration throws', () => {
    observer.observe.and.throwError('Unsupported')
    expect(observeSoftNavigations(service)).toBeUndefined()
    expect(observer.observe).toHaveBeenCalledTimes(1)
  })

  it('omits unsupported metrics when only navigation entries are available', () => {
    window.PerformanceObserver.supportedEntryTypes = ['soft-navigation']
    const tracker = start()
    deliver([
      {
        ...navigation,
        presentationTime: 0,
        getLargestInteractionContentfulPaint: () => null
      }
    ])
    const tr = tracker.flush()
    expect(tr.marks.agent).toEqual({ firstContentfulPaint: 105 })
    expect(tr.experience).toBeUndefined()
    expect(tr.context.tags).toBeUndefined()
  })

  it('uses the initial paint even if it preceded the URL change', () => {
    const tracker = start()
    expect(observer.observe).toHaveBeenCalledWith({
      type: 'soft-navigation',
      buffered: true
    })
    expect(observer.observe).toHaveBeenCalledWith({
      type: 'interaction-contentful-paint',
      buffered: true
    })
    deliver([paint, navigation])
    const tr = tracker.flush()
    expect(tr.type).toBe('soft-navigation')
    expect(tr.name).toBe('/products/:id?{query}')
    expect(tr.marks.agent).toEqual({
      firstContentfulPaint: 112,
      largestContentfulPaint: 112
    })
    expect(tr.duration()).toBe(112)
    expect(tr.context.tags).toBeUndefined()
    expect(tracker.flush()).toBeUndefined()
  })

  it('drains pending paints and ignores unrelated interactions and stale candidates', () => {
    const tracker = start()
    deliver([navigation])
    observer.takeRecords.and.returnValue([
      { ...paint, largestContentfulPaint: { startTime: 340, size: 90160 } },
      {
        ...paint,
        interactionId: 2789,
        navigationId: 3197,
        largestContentfulPaint: { startTime: 500 }
      },
      paint,
      { ...paint, largestContentfulPaint: null }
    ])
    const tr = tracker.flush()
    expect(tr.marks.agent.largestContentfulPaint).toBe(164)
    expect(tr.duration()).toBe(164)
  })

  it('keeps marks, CLS sessions and interaction candidates local to a visit', async () => {
    const tracker = start()
    const hardCls = metrics.cls.score
    const hardInp = inp.inpState.longestInteractions.slice()
    const managed = service.startTransaction('checkout', 'route-change', {
      managed: true
    })
    spyOn(service.recorder, 'stop')
    deliver([
      navigation,
      event,
      { ...event, duration: 96 },
      { ...event, navigationId: 3190, duration: 400 },
      shift,
      { ...shift, startTime: 950 },
      { ...shift, startTime: 1000, hadRecentInput: true },
      { ...shift, startTime: 2100 },
      { ...shift, navigationId: 3190, value: 1 },
      {
        ...navigation,
        navigationId: 3204,
        interactionId: 2796,
        startTime: 3000,
        presentationTime: null,
        paintTime: 3075,
        getLargestInteractionContentfulPaint: () => null
      }
    ])
    await Promise.resolve()
    expect(server.addTransaction).toHaveBeenCalledTimes(1)
    const first = server.addTransaction.calls.first().args[0]
    expect(first.context.page.url).toBe(url)
    expect(first.experience.cls).toBeCloseTo(0.2)
    expect(first.context.tags.inp_value).toBe(96)
    const compressed = compressTransaction(first)
    expect(compressed.k.a).toEqual({ fp: 112, lp: 112 })
    expect(compressed.exp.cls).toBeCloseTo(0.2)
    expect(compressed.c.g.inp_value).toBe(96)
    expect(compressed.c.p.url).toBe(url)
    deliver([paint, shift, event])
    const second = tracker.flush()
    expect(second.marks.agent).toEqual({ firstContentfulPaint: 75 })
    expect(second.experience.cls).toBe(0)
    expect(second.context.tags).toBeUndefined()
    expect(service.getCurrentTransaction()).toBe(managed)
    expect(service.recorder.stop).not.toHaveBeenCalled()
    expect(metrics.cls.score).toBe(hardCls)
    expect(inp.inpState.longestInteractions).toEqual(hardInp)
    managed.end()
  })

  it('uses the interaction count since this navigation for INP p98', () => {
    spyOnFunction(utils, 'now').and.returnValue(0)
    const count = spyOnFunction(inp, 'interactionCount').and.returnValue(150)
    const tracker = start()
    deliver([
      navigation,
      { ...event, duration: 300 },
      event,
      { ...event, interactionId: 2796, duration: 64 }
    ])
    count.and.returnValue(200)
    expect(tracker.flush().context.tags.inp_value).toBe(64)
  })

  it('uses the interaction IDs at both ends of a buffered visit for p98', async () => {
    // The document count already includes both navigations and 51 clicks.
    spyOnFunction(inp, 'interactionCount').and.returnValue(53)
    spyOnFunction(utils, 'now').and.returnValue(4000)
    const tracker = start()
    deliver([
      navigation,
      { ...event, duration: 240 },
      { ...event, interactionId: 2796, duration: 112 },
      nextNavigation
    ])
    await Promise.resolve()
    const first = server.addTransaction.calls.first().args[0]
    expect(first.context.tags.inp_value).toBe(112)
    expect(tracker.flush().context.tags).toBeUndefined()
  })

  it('omits INP for a buffered visit with no closing interaction ID', () => {
    spyOnFunction(utils, 'now').and.returnValue(4000)
    const tracker = start()
    deliver([navigation, event])
    expect(tracker.flush().context.tags).toBeUndefined()
  })

  it('ignores duplicate and malformed navigations and tolerates a missing paint API', () => {
    const tracker = start()
    deliver([shift, event, { ...navigation, interactionId: 0 }])
    expect(tracker.flush()).toBeUndefined()
    deliver([
      { ...navigation, getLargestInteractionContentfulPaint: undefined },
      navigation,
      { ...navigation, navigationId: 3190, startTime: 100 },
      { ...paint, largestContentfulPaint: { startTime: 1 } }
    ])
    expect(tracker.flush().marks.agent).toEqual({ firstContentfulPaint: 112 })
    expect(server.addTransaction).not.toHaveBeenCalled()
  })

  it('keeps both destination URLs without vitals on unsampled payloads', async () => {
    config.setConfig({ transactionSampleRate: 0 })
    const tracker = start()
    deliver([navigation, shift, event, nextNavigation])
    tracker.flush()
    await Promise.resolve()
    const payloads = server.addTransaction.calls.allArgs().map(args => args[0])
    expect(payloads.map(tr => tr.context.page.url)).toEqual([
      navigation.name,
      nextNavigation.name
    ])
    payloads.forEach(tr => {
      expect(tr.sampled).toBe(false)
      expect(tr.experience).toBeUndefined()
      expect(tr.marks).toBeUndefined()
      expect(tr.context.tags).toBeUndefined()
    })
  })

  it('flushes queued vitals when a standalone span is open at pagehide', async () => {
    server.init()
    server.addTransaction.and.callThrough()
    const send = spyOn(server, 'sendEvents')
    stop = observePageVisibility(config, service, { history: true })
    deliver([navigation])
    const span = service.startSpan('standalone', 'app')
    hidePageSynthetically('pagehide')
    await Promise.resolve()
    expect(span.ended).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.calls.first().args[0][0].transactions.type).toBe(
      'soft-navigation'
    )
    expect(server.queue.items).toEqual([])
    expect(state.lastHiddenStart).toBeGreaterThan(-1)
    expect(config.events.observers[QUEUE_ADD_TRANSACTION] || []).toEqual([])
    expect(config.events.observers[TRANSACTION_IGNORE] || []).toEqual([])
  })

  it('queues the last visit and the page-wide INP before flushing on hide', async () => {
    spyOnFunction(inp, 'calculateInp').and.returnValue(88)
    const flush = jasmine.createSpy('flush')
    config.observeEvent(QUEUE_FLUSH, () =>
      flush(server.addTransaction.calls.count())
    )
    stop = observePageVisibility(config, service, { history: true })
    observer.takeRecords.and.returnValue([navigation, shift])
    hidePageSynthetically()
    hidePageSynthetically('pagehide')
    await Promise.resolve()
    expect(observer.takeRecords).toHaveBeenCalledTimes(1)
    expect(flush).toHaveBeenCalledTimes(1)
    expect(flush).toHaveBeenCalledWith(2)
    const transactions = server.addTransaction.calls
      .allArgs()
      .map(args => args[0])
    expect(transactions.map(tr => tr.type)).toEqual([
      'soft-navigation',
      'page-exit'
    ])
    expect(transactions[0].context.page.url).toBe(url)
    expect(transactions[1].context.page.url).toBe(
      performance.getEntriesByType('navigation')[0].name
    )
    stop()
    stop = undefined
    expect(observer.disconnect).toHaveBeenCalledTimes(1)
  })
})
