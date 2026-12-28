const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(path.resolve(__dirname, '../runner-quality.js'), 'utf8')

function loadQuality() {
  const context = {
    console,
    scorePage: () => ({ scores: { ui: 100, performance: 100, accessibility: 100, console: 100, network: 100, overall: 100 }, reasons: { ui: [], performance: [], accessibility: [], console: [], network: [] } }),
    buildTopIssues: () => [],
    severityWeight: severity => ({ critical: 4, serious: 3, moderate: 2, minor: 1 }[severity] || 0),
    clamp: (n, min, max) => Math.max(min, Math.min(max, n))
  }
  vm.createContext(context)
  vm.runInContext(source, context)
  return context
}

test('browser extension console noise does not affect scored errors', () => {
  const quality = loadQuality()
  const summary = quality.consoleSummary([
    { kind: 'exception', level: 'error', url: 'chrome-extension://abc/content.js' },
    { kind: 'console', level: 'error', stack: [{ url: 'https://app.test/main.js' }] },
    { kind: 'console', level: 'warn', stack: [{ url: 'moz-extension://abc/content.js' }] }
  ])

  assert.equal(summary.observedTotal, 3)
  assert.equal(summary.browserExtensionEntries, 2)
  assert.equal(summary.total, 1)
  assert.equal(summary.errors, 1)
  assert.equal(summary.warnings, 0)
})

test('browser extension requests stay observable but are excluded from network score', () => {
  const quality = loadQuality()
  const summary = quality.networkSummary([
    { url: 'chrome-extension://abc/content.js', failed: true, durationMs: 40 },
    { url: 'https://app.test/api/items', status: 200, durationMs: 120, encodedDataLength: 12 },
    { url: 'https://app.test/api/fail', status: 500, failed: true, durationMs: 180, encodedDataLength: 8 }
  ])

  assert.equal(summary.observedTotal, 3)
  assert.equal(summary.browserExtensionRequests, 1)
  assert.equal(summary.total, 2)
  assert.equal(summary.failed, 1)
  assert.equal(summary.status5xx, 1)
  assert.equal(summary.totalBytes, 20)
})

test('responsive findings lower UI score and become top issues', () => {
  const quality = loadQuality()
  const page = {
    url: 'https://app.test/duplicates',
    screenshots: [{
      profile: 'mobile-390x844',
      viewport: { width: 390, height: 844 },
      expectedViewport: { width: 390, height: 844 },
      viewportMismatch: { width: false, height: false },
      responsiveAudit: { hasHorizontalOverflow: true, horizontalOverflowPx: 115 }
    }]
  }

  const score = quality.scorePage(page)
  const issues = quality.buildTopIssues([page])

  assert.equal(score.scores.ui, 92)
  assert.match(score.reasons.ui[0].reason, /responsive-horizontal-overflow/)
  assert.equal(issues[0].type, 'responsive')
  assert.match(issues[0].detail, /115px/)
})

test('short pages are complete; very tall pages are clipped before CDP', () => {
  const q = loadQuality()
  const info = { viewport: { width: 1440, height: 900, devicePixelRatio: 1 }, document: { height: 1200 } }
  assert.equal(q.boundedScreenshotClip(info).clip.height, 1200)
  assert.equal(q.boundedScreenshotClip(info).truncated, false)
  const plan = q.boundedScreenshotClip(info, { height: 200000 })
  assert.equal(plan.clip.width, 1440)
  assert.equal(plan.clip.height, 2400)
  assert.equal(plan.documentHeight, 200000)
  assert.equal(plan.truncated, true)
})

test('retina and huge viewports obey physical pixel and dimension budgets', () => {
  const q = loadQuality()
  for (const [width, height, dpr] of [[1440, 900, 2], [12000, 8000, 3], [390, 844, 3]]) {
    const p = q.boundedScreenshotClip({viewport:{width,height,devicePixelRatio:dpr},document:{height:1e6}})
    assert.ok(p.clip.width*dpr <= 4096)
    assert.ok(p.clip.height*dpr <= 4096)
    assert.ok(p.clip.width*p.clip.height*dpr*dpr <= 6000000)
  }
  assert.throws(() => q.boundedScreenshotClip({viewport:{width:0,height:900}}), /Invalid viewport/)
})

function mockCapture(q, failFirst = false) {
  const info = { href:'https://app.test/offres',viewport:{width:1440,height:900,devicePixelRatio:1},document:{width:1440,height:200000} }
  const commands = []
  const png = Buffer.alloc(24)
  Buffer.from([137,80,78,71,13,10,26,10]).copy(png)
  png.write('IHDR',12)
  png.writeUInt32BE(1440,16)
  png.writeUInt32BE(900,20)
  Object.assign(q,{
    applyViewport:async()=>{},primeLazyContent:async()=>{throw Error('long page should not prime')},
    evaluate:async()=>true,sleep:async()=>{},config:{settleMs:200},
    pageInfo:async()=>info,
    responsiveAudit:async()=>({viewport:info.viewport,expectedViewport:null,viewportMismatch:{},hasHorizontalOverflow:false}),
    command:async(method,params)=>{
      if(method==='Page.getLayoutMetrics') return {cssContentSize:{height:200000}}
      commands.push(params)
      if(failFirst && commands.length===1) throw Error('capture failed')
      return {data:png.toString('base64')}
    },
    base64ToBytes:s=>Uint8Array.from(Buffer.from(s,'base64')),
    isPng:bytes=>bytes[0]===137,zip:{add:()=>{}},stats:{captures:0},report:{errors:[]},safeUrl:s=>s,redactText:s=>s
  })
  return commands
}

test('fallback always sends an explicit smaller clip; partial result remains indexed', async () => {
  const q=loadQuality(), commands=mockCapture(q,true)
  const shot=await q.captureScreenshot({id:'desktop',label:'Desktop'},'pages/001')
  assert.equal(commands.length,2)
  assert.equal(commands[0].clip.height,2400)
  assert.equal(commands[1].clip.height,900)
  assert.equal(shot.status,'partial')
  assert.equal(shot.documentHeight,200000)
  assert.equal(q.stats.captures,1)
})

test('exhausted screenshot budget does not invoke CDP capture or hide responsive metadata', async () => {
  const q=loadQuality(), commands=mockCapture(q)
  vm.runInContext('retainedScreenshotBytes = SCREENSHOT_LIMITS.maxRunBytes',q)
  const shot=await q.captureScreenshot({id:'desktop',label:'Desktop'},'pages/001')
  assert.equal(commands.length,0)
  assert.equal(shot.status,'skipped')
  assert.equal(shot.file,null)
  assert.ok(shot.responsiveAudit)
})

test('oversized encoded image is rejected before decoding', () => {
  const q=loadQuality()
  q.base64ToBytes=()=>{throw Error('must not decode')}
  assert.throws(()=>q.checkedScreenshotBytes('A'.repeat(100),12),/encoded byte budget/)
})
