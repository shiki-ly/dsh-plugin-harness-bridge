import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const html = fs.readFileSync(new URL('../lib/panel.html', import.meta.url), 'utf8')

test('the panel carries the FlClash palette and surface ladder', () => {
  // The seed FlClash renders with, sampled off its own dashboard.
  assert.match(html, /--primary: #4BA64A;/)
  // page -> card -> block -> inset, one tone apart.
  assert.match(html, /--page: #ECECE7;/)
  assert.match(html, /--card: #FAF9F6;/)
  assert.match(html, /--block: #EEEEE9;/)
  assert.match(html, /--inset: #E3E3DB;/)
  // FlClash's own corner scale.
  assert.match(html, /--r-card: 32px;/)
  assert.match(html, /--r-block: 20px;/)
  assert.match(html, /--r-tab: 16px;/)
  assert.match(html, /--r-head: 12px;/)
  assert.match(html, /--r-badge: 14px;/)
})

test('a card is drawn by fill and shadow, never by an outline', () => {
  const card = html.match(/\.card \{[^}]*\}/)
  assert.ok(card, 'the card rule must exist')
  assert.match(card[0], /background: var\(--card\)/)
  assert.match(card[0], /box-shadow: var\(--e1\)/)
  assert.doesNotMatch(card[0], /border:/)
})

test('the panel has one identity now, and it follows the host for light and dark', () => {
  assert.match(html, /:root\[data-theme="dark"\] \{/)
  // The two old skins and their switch are gone with the redesign.
  assert.doesNotMatch(html, /data-skin-set=/)
  assert.doesNotMatch(html, /harness-bridge-skin/)
  assert.doesNotMatch(html, /porcelain/)
  assert.doesNotMatch(html, /sand"/)
})

test('the overview keeps its live hooks after the layout rewrite', () => {
  // Uptime moved into a tile, so the id is stamped by the tile builder; the
  // per-second tick still owns that element by id.
  assert.match(html, /label: '运行时长', value: clock\(s\.uptimeMs \|\| 0\), id: 'statUptime'/)
  assert.match(html, /getElementById\('statUptime'\)/)
  assert.match(html, /data-countdown=/)
})

test('the overview puts the pending decision beside the connection state', () => {
  assert.match(html, /class="todo\$\{approvals\.length > 0 \? ' hot' : ''\}"/)
  assert.match(html, /data-action="approve-command"/)
  assert.match(html, /data-action="deny-command"/)
  // Live devices and their route belong under the address, not in a table at
  // the bottom of the page.
  assert.match(html, /class="route-list">\$\{routeRows\}/)
})

test('the frame-rate pair lives on diagnostics and never claims to be bandwidth', () => {
  // The gateway counts protocol frames and has no byte counter anywhere, so
  // the cards are labelled by direction and explicitly not by traffic.
  assert.match(html, /发往手机/)
  assert.match(html, /来自手机/)
  assert.match(html, /class="spark /)
  assert.match(html, /function sparkline\(values, tone\)/)
  // The rate is derived from the counter deltas, since the gateway only
  // reports cumulative frames.
  assert.match(html, /function trackRates\(status\)/)
  // The old "上行 / 下行" headings invited a bandwidth reading. They are gone.
  assert.doesNotMatch(html, />上行</)
  assert.doesNotMatch(html, />下行</)
})

test('the temporary-mode countdown counts down without waiting for a repaint', () => {
  // It used to be baked into head.innerHTML, so with nobody connecting — the
  // exact case the mode exists for — the number stood still.
  assert.match(html, /id="modePill" data-deadline=/)
  assert.match(html, /function tickClocks\(\)/)
  assert.match(html, /tickPanel\(\)/)
})

test('polling cannot stack overlapping status requests', () => {
  assert.match(html, /let refreshInFlight = false/)
  assert.match(html, /if \(refreshInFlight\) return/)
  // The old `busy` flag was declared and never read.
  assert.doesNotMatch(html, /\bbusy: false\b/)
})

test('the rail is only rebuilt when its own content changes', () => {
  // A 4-second rebuild destroyed the button under the pointer, so clicks
  // could miss, and dropped keyboard focus every few seconds.
  assert.match(html, /function navSignature\(\)/)
  assert.match(html, /if \(signature === state\.navSignature && \$\('nav'\)\.childElementCount > 0\) return/)
})

test('the desktop can finally see what the phone already could', () => {
  assert.match(html, /\['monitor', '监控'/)
  assert.match(html, /\['usage', '用量'/)
  assert.match(html, /api\(`\/api\/metrics\?range=/)
  assert.match(html, /api\(`\/api\/usage\?/)
})

test('every destructive action asks in the panel, never in a native dialog', () => {
  // A native dialog shipped different chrome for four of these actions and
  // blocked the renderer instead of participating in the page.
  assert.match(html, /function openConfirm\(/)
  assert.doesNotMatch(html, /[^\w.]confirm\(/)
  // Closing the modal must resolve a pending question, or the handler awaiting
  // it would hang forever.
  assert.match(html, /if \(pending && typeof pending\.settle === 'function'\) pending\.settle\(false\)/)
})

test('the scope checkbox row has one implementation, not three', () => {
  assert.match(html, /function scopeRows\(scopes, services, \{ locked = \[\], checked = null \} = \{\}\)/)
  assert.equal(html.match(/class="scope-row\$/g)?.length ?? 0, 1)
  // Pairing shows the base grants as chips; listing twelve checkboxes hid the
  // only question the page is actually asking.
  assert.match(html, /class="always-on"/)
})

test('the meter only colours a full battery when it is empty', () => {
  // A 90% battery scored as "danger" through the shared fullness thresholds.
  assert.match(html, /function meterTone\(ratio, invert = false\)/)
  assert.match(html, /invert: true/)
})

test('the gateway mode and the approval mode do not share one attribute', () => {
  assert.match(html, /data-gw-mode="persistent"/)
  assert.match(html, /data-action="set-approval-mode" data-mode="desktop"/)
  // One element carrying both used to fire two requests at once.
  assert.doesNotMatch(html, /data-action="set-approval-mode"[^>]*data-gw-mode/)
})

test('the rail keeps grouped navigation', () => {
  assert.match(html, /\['grp', '连接'\]/)
  assert.match(html, /\['grp', '安全'\]/)
  assert.match(html, /\['grp', '系统'\]/)
})
