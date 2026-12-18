.pragma library

// Pure parsing and arithmetic for Sleep Report, kept free of QML so the tests
// in tests/ can run it under node. Every input is command output, so it is
// bounded and checked before use; nothing here throws on bad input.
//
// A "rest" is a stretch of time the machine was put away: from the lid
// closing (or, with no lid, from going to sleep) until the lid opens again.
// During a rest the machine can sleep, wake up for a moment and sleep again,
// or never sleep at all. Rests separated by less than MERGE_GAP (a peek
// under the lid, a dark wake) count as one.

var DAYS = 14               // how far back the log is read
var MAX_INPUT = 4000000     // characters of command output accepted
var MAX_EVENTS = 5000
var MERGE_GAP = 3 * 60 * 1000          // rests this close together are one
var MIN_REST = 10 * 60 * 1000          // shorter rests aren't worth a line
var LEVEL_AFTER = 20 * 60 * 1000       // a battery reading this soon after a rest counts for its end
var LEVEL_BEFORE = 24 * 3600 * 1000    // a reading this old still counts for its start
var DRAIN_ALERT = 1.5       // % an hour asleep on battery past which it's a problem
var AWAKE_SHARE = 0.5       // awake more than this much of a rest counts as "stayed awake"
var AWAKE_MIN = 30 * 60 * 1000
var RESTLESS = 5            // wake-ups in one rest that count as restless
var RECENT = 48 * 3600 * 1000          // only a rest this recent can raise the icon
var MAX_REASON = 64
var SECTION = "--8<--"

// What journalctl is asked to match (`-g`). `classify` decides what each
// line really is.
var PATTERN = "Lid (closed|opened)\\.|PM: suspend (entry|exit)|hibernation (entry|exit)|" +
  "wakeup source|Wakeup pending|wakeup from IRQ|Waking up from system sleep"

// A whole number from text, or -1.
function count(value) {
  var s = String(value === undefined || value === null ? "" : value).trim()
  if (!/^\d{1,16}$/.test(s)) return -1
  var n = Number(s)
  return n <= 9007199254740991 ? n : -1
}

function bootId(value) {
  var s = String(value === undefined || value === null ? "" : value).trim().toLowerCase().replace(/-/g, "")
  return /^[0-9a-f]{32}$/.test(s) ? s : ""
}

// A wake reason as the kernel names it, made safe to show.
function cleanReason(value) {
  var s = typeof value === "string" ? value : ""
  s = s.replace(/[^A-Za-z0-9 _.:\-]/g, "").trim()
  return s.length > MAX_REASON ? s.slice(0, MAX_REASON) : s
}

// What kind of device a wake source is, from the names firmware and the
// kernel commonly give them: "usb", "network", "timer", "button", "lid",
// "keyboard", or "" when it isn't clear.
function reasonKind(name) {
  var n = typeof name === "string" ? name.toUpperCase() : ""
  if (/^(XHC|XHCI|EHC|EHCI|USB|UHC)/.test(n) || /USB/.test(n)) return "usb"
  if (/^(GLAN|LAN|PXSX|RP\d|WLAN|WIFI|NIC)/.test(n) || /(ETH|WLAN|WIFI|IWLWIFI|R8169|E1000)/.test(n)) return "network"
  if (/^(RTC|ALARM)/.test(n) || /ALARMTIMER|RTC/.test(n)) return "timer"
  if (/^(PWRB|PBTN|SLPB)/.test(n) || /POWER.?BUTTON/.test(n)) return "button"
  if (/^LID/.test(n)) return "lid"
  if (/^(PS2K|KBD|I8042)/.test(n) || /KEYBOARD/.test(n)) return "keyboard"
  return ""
}

// What one log line means, or null:
//   { type: "lidClose" | "lidOpen" | "sleep" | "wake" | "reason", mode, reason }
function classify(message) {
  var m = typeof message === "string" ? message : ""
  var r
  if (/^Lid closed\.$/.test(m)) return { type: "lidClose" }
  if (/^Lid opened\.$/.test(m)) return { type: "lidOpen" }
  if ((r = /PM: suspend entry \(([a-z0-9]+)\)/.exec(m))) return { type: "sleep", mode: r[1] }
  if (/PM: suspend exit/.test(m)) return { type: "wake" }
  if (/PM: hibernation: hibernation entry/.test(m)) return { type: "sleep", mode: "hibernate" }
  if (/PM: hibernation: hibernation exit/.test(m)) return { type: "wake" }
  if ((r = /last active wakeup source: (\S+)/.exec(m))) return { type: "reason", reason: cleanReason(r[1]) }
  if ((r = /[Ww]akeup from IRQ (\d+)/.exec(m))) return { type: "reason", reason: "IRQ " + r[1] }
  if (/Wakeup pending, aborting suspend/.test(m)) return { type: "reason", reason: "pending" }
  return null
}

// `journalctl -o json` lines as events, oldest first:
//   [{ type, time, boot, mode?, reason? }]   (time in ms since the epoch)
function parseLog(text) {
  var raw = typeof text === "string" ? text : ""
  if (raw.length > MAX_INPUT) raw = raw.slice(raw.length - MAX_INPUT)
  var out = []
  var lines = raw.split("\n")
  for (var i = 0; i < lines.length; i++) {
    var s = lines[i].trim()
    if (s.charAt(0) !== "{" || s.length > 65536) continue
    var e
    try { e = JSON.parse(s) } catch (err) { continue }
    if (!e || typeof e !== "object" || typeof e.MESSAGE !== "string") continue
    var what = classify(e.MESSAGE)
    var t = count(e.__REALTIME_TIMESTAMP)
    if (!what || t <= 0) continue
    what.time = Math.floor(t / 1000)
    what.boot = bootId(e._BOOT_ID)
    out.push(what)
  }
  out.sort(function(a, b) { return a.time - b.time })
  return out.slice(-MAX_EVENTS)
}

// UPower's charge history, from `busctl --json=short call ... GetHistory`:
//   [{ time, level, state }] oldest first. State is UPower's: 1 charging,
//   2 discharging, 3 empty, 4 fully charged, 5/6 pending. The placeholder
//   (level 0, state 0) UPower writes when it starts is dropped.
function parseHistory(text) {
  var raw = typeof text === "string" ? text.trim() : ""
  if (raw === "" || raw.length > MAX_INPUT) return []
  var data
  try { data = JSON.parse(raw) } catch (e) { return [] }
  var list = data && Array.isArray(data.data) && Array.isArray(data.data[0]) ? data.data[0] : []
  var out = []
  for (var i = 0; i < list.length && out.length < 20000; i++) {
    var p = list[i]
    if (!Array.isArray(p) || p.length < 3) continue
    var t = Number(p[0]), v = Number(p[1]), st = Number(p[2])
    if (!(t > 0) || !isFinite(v) || v < 0 || v > 100 || !(st >= 0 && st <= 6)) continue
    if (st === 0 && v === 0) continue
    out.push({ time: Math.floor(t) * 1000, level: v, state: Math.floor(st) })
  }
  out.sort(function(a, b) { return a.time - b.time })
  return out
}

// The battery right now, from /sys: "capacity\nstatus". Added to the history
// so a rest that just ended has an end level.
function parseNow(text, now) {
  var lines = (typeof text === "string" ? text : "").split("\n")
  var level = count(lines[0])
  var status = (lines[1] || "").trim()
  if (level < 0 || level > 100) return null
  var state = status === "Discharging" ? 2 : status === "Charging" ? 1 : status === "Full" ? 4 : status === "Not charging" ? 4 : 0
  return { time: now, level: level, state: state }
}

function levelBefore(points, t) {
  var best = null
  for (var i = 0; i < points.length && points[i].time <= t; i++) best = points[i]
  return best && t - best.time <= LEVEL_BEFORE ? best : null
}

function levelAfter(points, t) {
  for (var i = 0; i < points.length; i++)
    if (points[i].time >= t) return points[i].time - t <= LEVEL_AFTER ? points[i] : null
  return null
}

// Whether the machine ran on battery at any point from `a` to `b`.
function onBatteryBetween(points, a, b) {
  var start = levelBefore(points, a)
  if (start && start.state === 2) return true
  for (var i = 0; i < points.length; i++)
    if (points[i].time > a && points[i].time < b && points[i].state === 2) return true
  return false
}

// The rests in the log, newest first:
//   { start, end, ongoing, duration, slept, awake, sleeps, wakeups, modes,
//     reasons: [{ reason, count }], startLevel, endLevel, onBattery,
//     drain, perHour, problems: [...], notes: [...] }
// Levels are -1 when unknown; perHour is the % lost an hour, or -1.
function rests(events, points, now) {
  var list = []
  var cur = null

  function open(t, boot, byLid) {
    cur = { start: t, end: t, boot: boot, byLid: byLid, sleeps: [], reasons: {}, ongoing: false }
  }
  function close(t) {
    if (!cur) return
    var last = cur.sleeps.length > 0 ? cur.sleeps[cur.sleeps.length - 1] : null
    if (last && last.end < 0) last.end = t
    cur.end = t
    list.push(cur)
    cur = null
  }

  for (var i = 0; i < events.length; i++) {
    var e = events[i]
    // The machine was switched off or restarted meanwhile: what happened
    // in between isn't known, so the rest is dropped.
    if (cur && e.boot && cur.boot && e.boot !== cur.boot) cur = null
    if (e.type === "lidClose") {
      if (!cur) open(e.time, e.boot, true)
      else cur.byLid = true
    } else if (e.type === "sleep") {
      if (!cur) open(e.time, e.boot, false)
      var prev = cur.sleeps.length > 0 ? cur.sleeps[cur.sleeps.length - 1] : null
      if (prev && prev.end < 0) prev.end = e.time
      cur.sleeps.push({ start: e.time, end: -1, mode: e.mode || "" })
    } else if (e.type === "wake") {
      if (!cur) continue
      var s = cur.sleeps.length > 0 ? cur.sleeps[cur.sleeps.length - 1] : null
      if (s && s.end < 0) s.end = e.time
      if (!cur.byLid) close(e.time)
    } else if (e.type === "lidOpen") {
      if (cur) close(e.time)
    } else if (e.type === "reason") {
      var target = cur || (list.length > 0 && e.time - list[list.length - 1].end < 60000 ? list[list.length - 1] : null)
      if (target && e.reason) target.reasons[e.reason] = (target.reasons[e.reason] || 0) + 1
    }
  }
  if (cur) { cur.ongoing = true; close(now) }

  // Rests a moment apart are one.
  var merged = []
  for (var j = 0; j < list.length; j++) {
    var r = list[j], m = merged.length > 0 ? merged[merged.length - 1] : null
    if (m && r.start - m.end < MERGE_GAP && r.boot === m.boot) {
      m.end = r.end
      m.ongoing = r.ongoing
      m.byLid = m.byLid || r.byLid
      m.sleeps = m.sleeps.concat(r.sleeps)
      for (var k in r.reasons) m.reasons[k] = (m.reasons[k] || 0) + r.reasons[k]
    } else merged.push(r)
  }

  var out = []
  for (var n = merged.length - 1; n >= 0; n--) {
    var x = merged[n]
    var duration = x.end - x.start
    if (duration < MIN_REST || x.ongoing) continue
    out.push(describe(x, duration, points))
  }
  return out
}

function describe(x, duration, points) {
  var slept = 0, modes = []
  for (var i = 0; i < x.sleeps.length; i++) {
    var s = x.sleeps[i]
    var end = s.end > 0 ? Math.min(s.end, x.end) : x.end
    slept += Math.max(0, end - Math.max(s.start, x.start))
    if (s.mode && modes.indexOf(s.mode) < 0) modes.push(s.mode)
  }
  slept = Math.min(slept, duration)
  var reasons = []
  for (var k in x.reasons) reasons.push({ reason: k, count: x.reasons[k] })
  reasons.sort(function(a, b) { return b.count - a.count || (a.reason < b.reason ? -1 : 1) })

  var a = levelBefore(points, x.start), b = levelAfter(points, x.end)
  var startLevel = a ? a.level : -1, endLevel = b ? b.level : -1
  var onBattery = onBatteryBetween(points, x.start, x.end)
  var drain = startLevel >= 0 && endLevel >= 0 ? startLevel - endLevel : 0
  var hours = duration / 3600000
  var perHour = onBattery && startLevel >= 0 && endLevel >= 0 && hours >= 1 ? Math.max(0, drain) / hours : -1
  var wakeups = Math.max(0, x.sleeps.length - 1)
  var awake = duration - slept

  var problems = [], notes = []
  var stayedAwake = awake >= AWAKE_MIN && awake > duration * AWAKE_SHARE
  if (stayedAwake && onBattery) problems.push("awakeOnBattery")
  else if (stayedAwake) notes.push(x.byLid ? "awakeOnPower" : "awake")
  if (perHour > DRAIN_ALERT) problems.push("highDrain")
  if (wakeups >= RESTLESS) problems.push("restless")
  if (modes.indexOf("s2idle") >= 0) notes.push("lightSleep")

  return {
    start: x.start, end: x.end, duration: duration, slept: slept, awake: awake,
    sleeps: x.sleeps.length, wakeups: wakeups, modes: modes, reasons: reasons.slice(0, 5),
    byLid: x.byLid, startLevel: startLevel, endLevel: endLevel, onBattery: onBattery,
    drain: drain, perHour: perHour, problems: problems, notes: notes
  }
}

// What the bar shows: the newest rest, if it was recent, had a problem, and
// ended after "Got it" was last pressed.
//   { show, rest }
function alert(restList, seen, now) {
  var r = restList.length > 0 ? restList[0] : null
  var show = !!r && r.problems.length > 0 && now - r.end <= RECENT && r.end > (seen && seen.time > 0 ? seen.time : 0)
  return { show: show, rest: show ? r : null }
}

// The "Got it" file: { time } of the newest rest seen.
function parseSeen(text) {
  var raw = typeof text === "string" ? text.trim() : ""
  if (raw === "" || raw.length > 4096) return { time: 0 }
  var data
  try { data = JSON.parse(raw) } catch (e) { return { time: 0 } }
  var t = data && typeof data === "object" ? count(data.time) : -1
  return { time: t > 0 ? t : 0 }
}

function seenJson(seen) {
  return JSON.stringify({ time: Math.max(0, Math.floor((seen && seen.time) || 0)) })
}

function acknowledge(restList) {
  return { time: restList.length > 0 ? restList[0].end : 0 }
}

// The machine's sleep settings:
//   memSleep from /sys/power/mem_sleep ("s2idle [deep]"): { current, options }
//   lid from logind: { battery, power, docked } actions such as "suspend"
function parseMemSleep(text) {
  var s = typeof text === "string" ? text.trim() : ""
  var options = [], current = ""
  var parts = s.split(/\s+/)
  for (var i = 0; i < parts.length && i < 8; i++) {
    var m = /^\[?([a-z0-9]{1,16})\]?$/.exec(parts[i])
    if (!m) continue
    options.push(m[1])
    if (parts[i].charAt(0) === "[") current = m[1]
  }
  return { current: current, options: options }
}

function parseLid(text) {
  var lines = (typeof text === "string" ? text : "").split("\n")
  function action(i) {
    var m = /^s "([a-z-]{1,24})"$/.exec((lines[i] || "").trim())
    return m ? m[1] : ""
  }
  return { battery: action(0), power: action(1), docked: action(2) }
}

function splitStatus(text) {
  var raw = typeof text === "string" ? text : ""
  if (raw.length > MAX_INPUT) raw = ""
  var parts = raw.split("\n" + SECTION + "\n")
  return {
    seen: parts[0] || "",
    memSleep: parts.length > 1 ? parts[1] : "",
    lid: parts.length > 2 ? parts[2] : "",
    battery: parts.length > 3 ? parts[3] : "",
    history: parts.length > 4 ? parts[4] : ""
  }
}

// A duration in ms split for display.
function duration(ms) {
  var m = Math.max(0, Math.round((ms > 0 ? ms : 0) / 60000))
  if (m < 60) return { unit: "min", a: m, b: 0 }
  return { unit: "h", a: Math.floor(m / 60), b: m % 60 }
}
