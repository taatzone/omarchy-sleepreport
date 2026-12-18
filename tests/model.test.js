// Run with: node tests/model.test.js
const fs = require("fs")
const path = require("path")
const assert = require("assert")

const source = fs.readFileSync(path.join(__dirname, "..", "Model.js"), "utf8").replace(/^\.pragma library\s*/, "")
const M = new Function(source + "\nreturn { classify, cleanReason, reasonKind, parseLog, parseHistory, parseNow, rests, alert, parseSeen, seenJson, acknowledge, parseMemSleep, parseLid, splitStatus, duration, PATTERN, SECTION, MIN_REST, DRAIN_ALERT }")()

let passed = 0
function test(name, fn) {
  try { fn(); passed++ } catch (e) { console.error("FAIL " + name + "\n  " + e.message); process.exitCode = 1 }
}

// Two weeks of a real Dell Inspiron 7347's log (boot IDs replaced) and its
// UPower history. It's set to ignore the lid on mains power, so most nights
// it stayed awake with the lid shut; once it really slept.
const REAL_LOG = fs.readFileSync(path.join(__dirname, "fixtures", "real-log.jsonl"), "utf8")
const REAL_HISTORY = fs.readFileSync(path.join(__dirname, "fixtures", "real-history.json"), "utf8")
const REAL_NOW = Date.parse("2026-12-18T19:00:00+04:00")

const BOOT = "a".repeat(32)
const T0 = Date.parse("2026-12-20T23:00:00Z")
const MIN = 60000, H = 3600000

function line(message, ms, boot) {
  return JSON.stringify({ MESSAGE: message, _BOOT_ID: boot || BOOT, __REALTIME_TIMESTAMP: String(ms * 1000) })
}
function history(points) {
  return JSON.stringify({ type: "a(udu)", data: [points.map(p => [Math.floor(p[0] / 1000), p[1], p[2]])] })
}

// ---- classify

test("log lines", () => {
  assert.deepStrictEqual(M.classify("Lid closed."), { type: "lidClose" })
  assert.deepStrictEqual(M.classify("Lid opened."), { type: "lidOpen" })
  assert.deepStrictEqual(M.classify("PM: suspend entry (deep)"), { type: "sleep", mode: "deep" })
  assert.deepStrictEqual(M.classify("PM: suspend entry (s2idle)"), { type: "sleep", mode: "s2idle" })
  assert.deepStrictEqual(M.classify("PM: suspend exit"), { type: "wake" })
  assert.deepStrictEqual(M.classify("PM: hibernation: hibernation entry"), { type: "sleep", mode: "hibernate" })
  assert.deepStrictEqual(M.classify("PM: hibernation: hibernation exit"), { type: "wake" })
  assert.deepStrictEqual(M.classify("PM: last active wakeup source: XHC"), { type: "reason", reason: "XHC" })
  assert.deepStrictEqual(M.classify("PM: Triggering wakeup from IRQ 9"), { type: "reason", reason: "IRQ 9" })
  assert.deepStrictEqual(M.classify("PM: Wakeup pending, aborting suspend"), { type: "reason", reason: "pending" })
})

test("the noise around them is ignored", () => {
  for (const m of ["PM: hibernation: Registered nosave memory: [mem 0x00000000-0x00000fff]",
    "ACPI: PM: Waking up from system sleep state S3", "Lid closed. extra", "", null, 5])
    assert.strictEqual(M.classify(m), null, String(m))
})

test("wake reasons are cleaned", () => {
  assert.strictEqual(M.cleanReason('XHC<img src="x">'), "XHCimg srcx")
  assert.strictEqual(M.cleanReason("a".repeat(200)).length, 64)
})

test("wake sources get a plain name", () => {
  const cases = { XHC: "usb", XHC1: "usb", EHC2: "usb", "1-1.2": "", GLAN: "network", PXSX: "network", RP05: "network",
    iwlwifi: "network", RTC: "timer", alarmtimer: "timer", PWRB: "button", LID0: "lid", PS2K: "keyboard", "IRQ 9": "", pending: "", "": "" }
  for (const [name, kind] of Object.entries(cases)) assert.strictEqual(M.reasonKind(name), kind, name)
  assert.strictEqual(M.reasonKind(null), "")
})

test("journalctl's pattern finds every line classify counts", () => {
  const re = new RegExp(M.PATTERN)
  for (const s of ["Lid closed.", "Lid opened.", "PM: suspend entry (deep)", "PM: suspend exit", "PM: hibernation: hibernation entry",
    "PM: last active wakeup source: XHC", "PM: Triggering wakeup from IRQ 9", "PM: Wakeup pending, aborting suspend"])
    assert.ok(re.test(s), s)
})

// ---- the real machine

test("real log: six rests, newest first", () => {
  const list = M.rests(M.parseLog(REAL_LOG), M.parseHistory(REAL_HISTORY), REAL_NOW)
  assert.strictEqual(list.length, 6)
  for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].start > list[i].start)
  const fmt = t => new Date(t).toISOString().slice(5, 16)
  assert.deepStrictEqual(list.map(r => fmt(r.start)), ["12-17T16:38", "12-17T07:46", "12-17T01:28", "12-15T20:08", "12-14T20:41", "12-13T19:41"])
})

test("real log: a peek under the lid joins two nights into one", () => {
  const r = M.rests(M.parseLog(REAL_LOG), M.parseHistory(REAL_HISTORY), REAL_NOW)[0]
  assert.strictEqual(M.duration(r.duration).a, 21)    // 20:38 to 18:23 the next day
  assert.strictEqual(M.duration(r.duration).b, 46)    // 21 h 45 min 41 s
  assert.strictEqual(r.slept, 0)
  assert.strictEqual(r.onBattery, false)
  assert.deepStrictEqual(r.problems, [])
  assert.deepStrictEqual(r.notes, ["awakeOnPower"])
})

test("real log: the one real sleep was deep, plugged in, and fine", () => {
  const r = M.rests(M.parseLog(REAL_LOG), M.parseHistory(REAL_HISTORY), REAL_NOW)[1]
  assert.strictEqual(r.byLid, false)
  assert.deepStrictEqual(r.modes, ["deep"])
  assert.strictEqual(r.sleeps, 1)
  assert.strictEqual(r.wakeups, 0)
  assert.strictEqual(Math.round(r.slept / MIN), 151)
  assert.strictEqual(r.awake, 0)
  assert.strictEqual(r.startLevel, 100)
  assert.strictEqual(r.onBattery, false)
  assert.strictEqual(r.perHour, -1, "no drain figure while plugged in")
  assert.deepStrictEqual(r.problems, [])
  assert.deepStrictEqual(r.notes, [])
})

test("real log: nothing raises the icon", () => {
  const list = M.rests(M.parseLog(REAL_LOG), M.parseHistory(REAL_HISTORY), REAL_NOW)
  assert.strictEqual(M.alert(list, M.parseSeen(""), REAL_NOW).show, false)
})

test("real history: UPower's start-up placeholders are dropped", () => {
  const h = M.parseHistory(REAL_HISTORY)
  assert.ok(h.length > 0)
  assert.ok(h.every(p => !(p.level === 0 && p.state === 0)))
  for (let i = 1; i < h.length; i++) assert.ok(h[i - 1].time <= h[i].time)
})

// ---- made-up nights on battery

// A bad night: light sleep, woken six times by USB, 80% to 45% in 9 hours.
function badNight() {
  const log = [line("Lid closed.", T0)]
  let t = T0 + MIN
  for (let i = 0; i < 7; i++) {
    log.push(line("PM: suspend entry (s2idle)", t))
    t += 75 * MIN
    log.push(line("PM: last active wakeup source: XHC", t - 1000))
    log.push(line("PM: suspend exit", t))
    t += 2 * MIN
  }
  log.push(line("Lid opened.", T0 + 9 * H))
  const hist = history([[T0 - 30 * MIN, 80, 2], [T0 + 9 * H + 2 * MIN, 45, 2]])
  return { log: log.join("\n"), hist }
}

test("a bad night: high drain, restless, light sleep", () => {
  const { log, hist } = badNight()
  const [r] = M.rests(M.parseLog(log), M.parseHistory(hist), T0 + 10 * H)
  assert.strictEqual(r.sleeps, 7)
  assert.strictEqual(r.wakeups, 6)
  assert.deepStrictEqual(r.modes, ["s2idle"])
  assert.deepStrictEqual(r.reasons, [{ reason: "XHC", count: 7 }])
  assert.strictEqual(r.startLevel, 80)
  assert.strictEqual(r.endLevel, 45)
  assert.strictEqual(r.onBattery, true)
  assert.strictEqual(r.drain, 35)
  assert.ok(Math.abs(r.perHour - 35 / 9) < 0.01)
  assert.deepStrictEqual(r.problems, ["highDrain", "restless"])
  assert.deepStrictEqual(r.notes, ["lightSleep"])
  const a = M.alert([r], M.parseSeen(""), T0 + 10 * H)
  assert.strictEqual(a.show, true)
  assert.strictEqual(a.rest, r)
})

test("Got it hides the bad night until the next one", () => {
  const { log, hist } = badNight()
  const list = M.rests(M.parseLog(log), M.parseHistory(hist), T0 + 10 * H)
  const seen = M.parseSeen(M.seenJson(M.acknowledge(list)))
  assert.strictEqual(M.alert(list, seen, T0 + 10 * H).show, false)
})

test("an old bad night doesn't raise the icon", () => {
  const { log, hist } = badNight()
  const list = M.rests(M.parseLog(log), M.parseHistory(hist), T0 + 10 * H)
  assert.strictEqual(M.alert(list, M.parseSeen(""), T0 + 60 * H).show, false)
})

test("lid closed on battery but it never slept", () => {
  const log = [line("Lid closed.", T0), line("Lid opened.", T0 + 6 * H)].join("\n")
  const hist = history([[T0 - MIN, 90, 2], [T0 + 3 * H, 70, 2], [T0 + 6 * H + MIN, 52, 2]])
  const [r] = M.rests(M.parseLog(log), M.parseHistory(hist), T0 + 7 * H)
  assert.strictEqual(r.slept, 0)
  assert.strictEqual(r.onBattery, true)
  assert.deepStrictEqual(r.problems, ["awakeOnBattery", "highDrain"])
})

test("a good night: deep sleep, under 1% an hour, no icon", () => {
  const log = [line("Lid closed.", T0), line("PM: suspend entry (deep)", T0 + MIN), line("PM: suspend exit", T0 + 8 * H), line("Lid opened.", T0 + 8 * H + MIN)].join("\n")
  const hist = history([[T0 - H, 80, 2], [T0 + 8 * H + 2 * MIN, 76, 2]])
  const [r] = M.rests(M.parseLog(log), M.parseHistory(hist), T0 + 9 * H)
  assert.ok(r.perHour > 0 && r.perHour < 1)
  assert.deepStrictEqual(r.problems, [])
  assert.deepStrictEqual(r.notes, [])
  assert.strictEqual(M.alert([r], M.parseSeen(""), T0 + 9 * H).show, false)
})

test("charging during a rest isn't counted as a drain", () => {
  const log = [line("Lid closed.", T0), line("Lid opened.", T0 + 4 * H)].join("\n")
  const hist = history([[T0 - MIN, 40, 1], [T0 + 4 * H + MIN, 90, 4]])
  const [r] = M.rests(M.parseLog(log), M.parseHistory(hist), T0 + 5 * H)
  assert.strictEqual(r.onBattery, false)
  assert.strictEqual(r.perHour, -1)
  assert.deepStrictEqual(r.problems, [])
})

test("a missing end reading leaves the drain unknown, not zero", () => {
  const log = [line("Lid closed.", T0), line("PM: suspend entry (deep)", T0 + MIN), line("PM: suspend exit", T0 + 8 * H), line("Lid opened.", T0 + 8 * H + MIN)].join("\n")
  const hist = history([[T0 - H, 80, 2]])
  const [r] = M.rests(M.parseLog(log), M.parseHistory(hist), T0 + 9 * H)
  assert.strictEqual(r.endLevel, -1)
  assert.strictEqual(r.perHour, -1)
  assert.ok(!r.problems.includes("highDrain"))
})

test("parseNow fills in the end of a rest that just finished", () => {
  const log = [line("Lid closed.", T0), line("PM: suspend entry (deep)", T0 + MIN), line("PM: suspend exit", T0 + 8 * H), line("Lid opened.", T0 + 8 * H + MIN)].join("\n")
  const now = T0 + 8 * H + 3 * MIN
  const points = M.parseHistory(history([[T0 - H, 80, 2]])).concat([M.parseNow("60\nDischarging\n", now)])
  const [r] = M.rests(M.parseLog(log), points, now)
  assert.strictEqual(r.endLevel, 60)
  assert.deepStrictEqual(r.problems, ["highDrain"])
  assert.deepStrictEqual(M.parseNow("Charging\n", now), null)
  assert.deepStrictEqual(M.parseNow("101\nFull", now), null)
  assert.strictEqual(M.parseNow("88\nNot charging", now).state, 4)
})

test("a restart during a rest drops it", () => {
  const log = [line("Lid closed.", T0, "b".repeat(32)), line("Lid opened.", T0 + 5 * H, "c".repeat(32))].join("\n")
  assert.deepStrictEqual(M.rests(M.parseLog(log), [], T0 + 6 * H), [])
})

test("a lid still closed, and short rests, aren't listed", () => {
  assert.deepStrictEqual(M.rests(M.parseLog(line("Lid closed.", T0)), [], T0 + 5 * H), [])
  const short = [line("Lid closed.", T0), line("Lid opened.", T0 + M.MIN_REST - 1000)].join("\n")
  assert.deepStrictEqual(M.rests(M.parseLog(short), [], T0 + H), [])
})

test("suspend without a lid, with dark wakes, is one rest", () => {
  const log = [line("PM: suspend entry (deep)", T0), line("PM: suspend exit", T0 + 2 * H),
    line("PM: suspend entry (deep)", T0 + 2 * H + MIN), line("PM: suspend exit", T0 + 5 * H)].join("\n")
  const list = M.rests(M.parseLog(log), [], T0 + 6 * H)
  assert.strictEqual(list.length, 1)
  assert.strictEqual(list[0].sleeps, 2)
  assert.strictEqual(list[0].wakeups, 1)
  assert.strictEqual(list[0].byLid, false)
})

test("hibernation counts as sleep", () => {
  const log = [line("Lid closed.", T0), line("PM: hibernation: hibernation entry", T0 + MIN), line("PM: hibernation: hibernation exit", T0 + 6 * H), line("Lid opened.", T0 + 6 * H)].join("\n")
  const [r] = M.rests(M.parseLog(log), [], T0 + 7 * H)
  assert.deepStrictEqual(r.modes, ["hibernate"])
  assert.strictEqual(r.awake, MIN)
})

// ---- bad input

test("junk input gives nothing, and never throws", () => {
  assert.deepStrictEqual(M.parseLog("nope\n{bad\n" + JSON.stringify({ MESSAGE: "Lid closed." })), [])
  for (const h of ["", "{", "[]", '{"data":5}', '{"data":[[["x",1,2],[1,500,2],[1,50,9]]]}', "x".repeat(5000000)])
    assert.deepStrictEqual(M.parseHistory(h), [], h.slice(0, 20))
  assert.deepStrictEqual(M.rests([], [], T0), [])
  assert.deepStrictEqual(M.alert([], { time: 0 }, T0), { show: false, rest: null })
})

test("the seen file reads back, and rejects junk", () => {
  assert.deepStrictEqual(M.parseSeen(M.seenJson({ time: 1797504150000 })), { time: 1797504150000 })
  for (const j of ["", "null", "[]", "{", '{"time":"-3"}', "x".repeat(5000)])
    assert.deepStrictEqual(M.parseSeen(j), { time: 0 })
  assert.strictEqual(M.seenJson({ time: 2.9 }), '{"time":2}')
})

// ---- settings

test("sleep mode and lid settings", () => {
  assert.deepStrictEqual(M.parseMemSleep("s2idle [deep]\n"), { current: "deep", options: ["s2idle", "deep"] })
  assert.deepStrictEqual(M.parseMemSleep("[s2idle]"), { current: "s2idle", options: ["s2idle"] })
  assert.deepStrictEqual(M.parseMemSleep(""), { current: "", options: [] })
  assert.deepStrictEqual(M.parseLid('s "suspend"\ns "ignore"\ns "ignore"\n'), { battery: "suspend", power: "ignore", docked: "ignore" })
  assert.deepStrictEqual(M.parseLid('s "rm -rf"\n'), { battery: "", power: "", docked: "" })
})

test("the status output splits into its parts", () => {
  const S = M.SECTION
  const p = M.splitStatus(['{"time":5}', S, "s2idle [deep]", S, 's "suspend"', S, "88\nDischarging", S, '{"data":[[]]}'].join("\n"))
  assert.strictEqual(M.parseSeen(p.seen).time, 5)
  assert.strictEqual(M.parseMemSleep(p.memSleep).current, "deep")
  assert.strictEqual(M.parseLid(p.lid).battery, "suspend")
  assert.strictEqual(M.parseNow(p.battery, 1).level, 88)
  assert.deepStrictEqual(M.parseHistory(p.history), [])
})

test("durations", () => {
  assert.deepStrictEqual(M.duration(45 * MIN), { unit: "min", a: 45, b: 0 })
  assert.deepStrictEqual(M.duration(21 * H + 45 * MIN), { unit: "h", a: 21, b: 45 })
  assert.deepStrictEqual(M.duration(-1), { unit: "min", a: 0, b: 0 })
})

console.log(passed + " tests passed")
