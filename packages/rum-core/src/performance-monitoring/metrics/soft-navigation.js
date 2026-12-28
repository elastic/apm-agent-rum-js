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
  EVENT,
  INTERACTION_CONTENTFUL_PAINT,
  LAYOUT_SHIFT,
  SOFT_NAVIGATION
} from '../../common/constants'
import { isPerfTypeSupported, now } from '../../common/utils'
import { slugifyUrl } from '../../common/url'
import {
  calculateCumulativeLayoutShift,
  createClsState,
  PerfEntryRecorder
} from './metrics'
import {
  calculateInp,
  interactionCount,
  INP_THRESHOLD,
  INTERACTION_ID_STEP,
  updateInteraction
} from './inp/process'

// A route-change can end before the browser detects a soft navigation.
// Keep one set of vitals until the next navigation or page hide, independent
// of the current managed transaction and the document-wide INP.
export function observeSoftNavigations(transactionService) {
  if (!isPerfTypeSupported(SOFT_NAVIGATION)) {
    return
  }

  const observedFrom = now()
  let current
  const recorder = new PerfEntryRecorder(list =>
    list.getEntries().forEach(processEntry)
  )
  if (!recorder.start(SOFT_NAVIGATION)) {
    return
  }
  recorder.start(INTERACTION_CONTENTFUL_PAINT)
  const trackCls = recorder.start(LAYOUT_SHIFT)
  const trackInp = recorder.start(EVENT, {
    buffered: true,
    durationThreshold: INP_THRESHOLD
  })

  function visitInp(visit, nextInteractionId) {
    // Buffered visits share the same document counter at delivery.
    // The next navigation's interaction closes the preceding visit.
    let count
    if (nextInteractionId) {
      count = (nextInteractionId - visit.interactionId) / INTERACTION_ID_STEP
    } else if (visit.initialCount != null) {
      count = interactionCount() - visit.initialCount
    }
    if (Number.isInteger(count) && count >= 0) {
      return calculateInp(visit.interactions, count)
    }
  }

  function report(nextInteractionId) {
    if (!current) {
      return
    }
    const visit = current
    current = undefined
    const { name, startTime, marks } = visit
    const tr = transactionService.startTransaction(
      slugifyUrl(name),
      SOFT_NAVIGATION,
      { startTime }
    )
    tr.addContext({ page: { url: name } })
    if (tr.sampled) {
      tr.addMarks({ agent: marks })
      if (trackCls) {
        tr.experience = { cls: visit.cls.score }
      }
      if (trackInp) {
        const inp = visitInp(visit, nextInteractionId)
        if (inp >= 0) tr.addLabels({ inp_value: inp })
      }
    }
    // Exclude dwell time. A zero-duration transaction is discarded.
    const duration = Math.max(
      1,
      marks.largestContentfulPaint || 0,
      marks.firstContentfulPaint || 0
    )
    tr.end(startTime + duration)
    return tr
  }

  function startNavigation(entry) {
    const { name, startTime, navigationId, interactionId } = entry
    if (
      !name ||
      !interactionId ||
      !navigationId ||
      !Number.isFinite(startTime) ||
      startTime < 0
    ) {
      return
    }
    if (
      current &&
      (navigationId === current.navigationId || startTime < current.startTime)
    ) {
      return
    }
    report(interactionId)
    current = {
      name,
      startTime,
      navigationId,
      interactionId,
      marks: {},
      cls: createClsState(),
      interactions: [],
      initialCount: startTime >= observedFrom ? interactionCount() : undefined
    }
    const fcp = entry.presentationTime || entry.paintTime
    if (fcp >= startTime) {
      current.marks.firstContentfulPaint = Math.floor(fcp - startTime)
    }
    // The first paint may precede the URL change and have the previous
    // navigationId. Match paints by the initiating interaction instead.
    if (typeof entry.getLargestInteractionContentfulPaint === 'function') {
      updateLcp(entry.getLargestInteractionContentfulPaint())
    }
  }

  function processEntry(entry) {
    const { entryType, interactionId } = entry
    if (entryType === SOFT_NAVIGATION) {
      startNavigation(entry)
    } else if (!current) {
      return
    } else if (entryType === INTERACTION_CONTENTFUL_PAINT) {
      updateLcp(entry)
    } else if (
      entry.navigationId === current.navigationId &&
      entry.startTime >= current.startTime
    ) {
      if (entryType === LAYOUT_SHIFT) {
        calculateCumulativeLayoutShift([entry], current.cls)
      } else if (
        entryType === EVENT &&
        interactionId &&
        interactionId !== current.interactionId
      ) {
        updateInteraction(current.interactions, entry)
      }
    }
  }

  function updateLcp(entry) {
    if (!entry || entry.interactionId !== current.interactionId) {
      return
    }
    const paint = entry.largestContentfulPaint
    if (paint && paint.startTime >= current.startTime) {
      current.marks.largestContentfulPaint = Math.max(
        current.marks.largestContentfulPaint || 0,
        Math.floor(paint.startTime - current.startTime)
      )
    }
  }

  return {
    flush() {
      recorder.po.takeRecords().forEach(processEntry)
      return report()
    },
    stop() {
      recorder.stop()
    }
  }
}
