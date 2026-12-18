import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// Sleep Report: what your laptop did while it was put away, and what it
// cost. It stays out of the bar unless the last time the lid was closed (or
// the machine slept) needs a look: it lost battery fast, it woke up again
// and again, or it never slept at all while on battery. Click it for how
// long it slept, how often and why it woke, the battery it lost, and the
// sleep settings behind it. "Got it" hides it until the next one.
//
// Everything comes from the system journal, UPower and /sys; nothing leaves
// the machine. When the shell starts it reads the last 14 days once, then a
// `journalctl -f` waits for the lid and sleep lines (it sleeps until one
// comes) and reads again 30 seconds after the machine wakes or the lid
// opens. The only file it writes is the "Got it" file, in
// $XDG_STATE_HOME/io.github.taatzone.sleepreport/.
BarWidget {
  id: root
  moduleName: "io.github.taatzone.sleepreport"

  readonly property string icon: "\u{F0904}"
  readonly property var formatLocale: Qt.locale(Commons.I18n.formatLocale)

  // "loading" until the first read, then "ready" or "unreadable".
  property string status: "loading"
  property bool journalReadable: true
  property bool statusDone: false
  property bool scanDone: false
  property var events: []
  property var points: []
  property var nowPoint: null
  property var seen: ({ time: 0 })
  property var memSleep: ({ current: "", options: [] })
  property var lid: ({ battery: "", power: "", docked: "" })
  property var restList: []
  property real readAt: 0
  property bool popupOpen: false

  readonly property var latest: restList.length > 0 ? restList[0] : null
  readonly property var earlier: restList.slice(1, 7)
  readonly property var verdict: Model.alert(restList, seen, readAt)

  visible: verdict.show || popupOpen
  implicitWidth: visible ? button.implicitWidth : 0
  implicitHeight: button.implicitHeight

  // Open, close or toggle the card from a key, even while the icon is hidden,
  // or press Got it:
  //   omarchy-shell io.github.taatzone.sleepreport toggle
  //   omarchy-shell io.github.taatzone.sleepreport gotIt
  readonly property bool opened: popupOpen
  function open() { popupOpen = true }
  function close() { popupOpen = false }
  function toggle() { popupOpen = !popupOpen }
  function reload() { root.refresh() }

  Commons.ShellIpc {
    target: "io.github.taatzone.sleepreport"
    function open(): void { root.open() }
    function close(): void { root.close() }
    function toggle(): void { root.toggle() }
    function gotIt(): void { root.acknowledge() }
  }

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  function durationText(ms) {
    var d = Model.duration(ms)
    if (d.unit === "min") return strings.t("duration.min").arg(Commons.I18n.formatNumber(d.a))
    return strings.t("duration.h").arg(Commons.I18n.formatNumber(d.a)).arg(Commons.I18n.formatNumber(d.b))
  }

  function whenText(ms) {
    return ms > 0 ? new Date(ms).toLocaleString(root.formatLocale, Locale.ShortFormat) : ""
  }

  function dayText(ms) {
    return ms > 0 ? new Date(ms).toLocaleDateString(root.formatLocale, Locale.ShortFormat) : ""
  }

  function batteryText(r) {
    if (!r) return ""
    if (r.startLevel < 0 || r.endLevel < 0) return r.onBattery ? strings.t("battery.unknown") : strings.t("battery.plugged")
    if (!r.onBattery) return strings.t("battery.plugged")
    var s = strings.t("battery.change").arg(Commons.I18n.formatNumber(Math.round(r.startLevel))).arg(Commons.I18n.formatNumber(Math.round(r.endLevel)))
    if (r.perHour >= 0) s += " · " + strings.t("battery.rate").arg(Commons.I18n.formatNumber(r.perHour, 1))
    return s
  }

  function reasonsText(r) {
    var parts = []
    for (var i = 0; i < r.reasons.length; i++) {
      var x = r.reasons[i], kind = Model.reasonKind(x.reason), n = Commons.I18n.formatNumber(x.count)
      parts.push(kind !== "" ? strings.t("reason.kindItem").arg(x.reason).arg(strings.t("reason.kind." + kind)).arg(n)
                             : strings.t("reason.item").arg(x.reason).arg(n))
    }
    return strings.t("reasons").arg(parts.join(", "))
  }

  function problemText(r, p) {
    if (p === "highDrain") return strings.t("problem.highDrain").arg(Commons.I18n.formatNumber(r.perHour, 1))
    if (p === "awakeOnBattery") return strings.t("problem.awakeOnBattery").arg(durationText(r.awake))
    if (p === "restless") return strings.tn("problem.restless", r.wakeups).arg(Commons.I18n.formatNumber(r.wakeups))
    return ""
  }

  function actionText(a) {
    if (a === "") return "?"
    var key = "action." + a
    var s = strings.t(key)
    return s === key ? strings.t("action.other").arg(a) : s
  }

  function modeText() {
    var m = root.memSleep
    if (m.current === "deep") return strings.t("settings.mode.deep")
    if (m.current === "s2idle") return m.options.indexOf("deep") >= 0 ? strings.t("settings.mode.s2idle") : strings.t("settings.mode.s2idleOnly")
    return m.current !== "" ? strings.t("settings.mode.other").arg(m.current) : ""
  }

  function recompute() {
    if (!root.statusDone || !root.scanDone) return
    root.readAt = Date.now()
    var pts = root.nowPoint ? root.points.concat([root.nowPoint]) : root.points
    root.restList = Model.rests(root.events, pts, root.readAt)
    root.status = root.journalReadable ? "ready" : "unreadable"
  }

  // ---- Reading. Fixed commands only: nothing is interpolated.

  // The "Got it" file, the sleep mode, logind's lid settings, the battery
  // now, UPower's charge history for the last 14 days, and whether the
  // journal can be read at all.
  Process {
    id: statusProcess
    command: ["timeout", "-k", "1", "10", "sh", "-c",
      "f=\"${XDG_STATE_HOME:-$HOME/.local/state}/io.github.taatzone.sleepreport/seen.json\"; " +
      "[ -f \"$f\" ] && head -c 4096 -- \"$f\"; printf '\\n%s\\n' '" + Model.SECTION + "'; " +
      "head -c 256 /sys/power/mem_sleep 2>/dev/null; printf '%s\\n' '" + Model.SECTION + "'; " +
      "busctl get-property org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager " +
      "HandleLidSwitch HandleLidSwitchExternalPower HandleLidSwitchDocked 2>/dev/null; printf '%s\\n' '" + Model.SECTION + "'; " +
      "for b in /sys/class/power_supply/BAT*; do [ -r \"$b/capacity\" ] || continue; head -c 8 \"$b/capacity\"; head -c 32 \"$b/status\"; break; done; " +
      "printf '%s\\n' '" + Model.SECTION + "'; " +
      "d=$(upower -e 2>/dev/null | grep -m 1 '/battery_'); " +
      "case \"$d\" in /org/freedesktop/UPower/devices/battery_*) busctl --json=short call org.freedesktop.UPower \"$d\" " +
      "org.freedesktop.UPower.Device GetHistory suu charge " + (Model.DAYS * 86400) + " 5000 2>/dev/null | head -c 2000000;; esac; " +
      "printf '\\n%s\\n' '" + Model.SECTION + "'; " +
      "[ -n \"$(journalctl -q -n 1 -o cat 2>/dev/null)\" ] && echo readable"]
    stdout: StdioCollector {
      onStreamFinished: {
        var parts = Model.splitStatus(text)
        root.seen = Model.parseSeen(parts.seen)
        root.memSleep = Model.parseMemSleep(parts.memSleep)
        root.lid = Model.parseLid(parts.lid)
        root.nowPoint = Model.parseNow(parts.battery, Date.now())
        root.points = Model.parseHistory(parts.history)
        root.journalReadable = text.indexOf("\n" + Model.SECTION + "\nreadable") >= 0
        root.statusDone = true
        root.recompute()
      }
    }
  }

  Process {
    id: scanProcess
    command: ["timeout", "-k", "1", "30", "journalctl", "--no-pager", "-q",
      "--since=-" + Model.DAYS + "d", "-n", "5000", "-o", "json",
      "--output-fields=MESSAGE,_BOOT_ID", "-g", Model.PATTERN]
    stdout: StdioCollector {
      onStreamFinished: {
        root.events = Model.parseLog(text)
        root.scanDone = true
        root.recompute()
        if (!followProcess.running) followProcess.running = true
      }
    }
  }

  function refresh() {
    root.statusDone = false
    root.scanDone = false
    if (!statusProcess.running) statusProcess.running = true
    if (!scanProcess.running) scanProcess.running = true
  }

  // Lid and sleep lines as they're written. After a wake-up, UPower needs a
  // moment to record the battery, so everything is read again 30 s later.
  Process {
    id: followProcess
    command: ["journalctl", "--no-pager", "-q", "-f", "-n", "0", "-o", "cat", "-g", Model.PATTERN]
    stdout: SplitParser {
      onRead: function(line) {
        var e = Model.classify(String(line).trim())
        if (e && (e.type === "lidOpen" || e.type === "wake")) afterWake.restart()
      }
    }
    onExited: followRestart.running = true
  }

  Timer { id: afterWake; interval: 30000; onTriggered: root.broadcast("reload") }

  Timer {
    id: followRestart
    interval: 60000
    onTriggered: if (!followProcess.running) followProcess.running = true
  }

  // A rest stops counting as recent after two days; read again now and then.
  Timer {
    interval: 1800000
    repeat: true
    running: root.status !== "loading"
    onTriggered: root.refresh()
  }

  // ---- "Got it"
  Process {
    id: saveProcess
    command: []
    onExited: root.broadcast("reload")
  }

  function acknowledge() {
    var next = Model.acknowledge(root.restList)
    root.seen = next
    // The JSON comes from Model.seenJson: one number. It is passed as an
    // argument, never spliced into the script.
    saveProcess.command = ["timeout", "-k", "1", "8", "sh", "-c",
      "d=\"${XDG_STATE_HOME:-$HOME/.local/state}/io.github.taatzone.sleepreport\"; " +
      "mkdir -p -- \"$d\" && printf '%s\\n' \"$1\" > \"$d/seen.json.tmp\" && mv -f -- \"$d/seen.json.tmp\" \"$d/seen.json\"",
      "sh", Model.seenJson(next)]
    saveProcess.running = true
    root.popupOpen = false
  }

  Component.onCompleted: refresh()
  onPopupOpenChanged: if (popupOpen) refresh()

  // ---- Bar
  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    active: root.verdict.show
    text: root.verdict.show && root.verdict.rest.onBattery && root.verdict.rest.drain > 0
      ? root.icon + " −" + Commons.I18n.formatNumber(Math.round(root.verdict.rest.drain)) + "%"
      : root.icon
    tooltipText: root.verdict.show ? strings.t("tooltip") : strings.t("title")
    onPressed: function(mouseButton) { root.popupOpen = !root.popupOpen }
  }

  // ---- Card
  component Label: Text {
    textFormat: Text.PlainText
    color: Commons.Color.popups.text
    font.family: Style.font.family
    font.pixelSize: Style.font.body
    wrapMode: Text.Wrap
  }

  component Caption: Label {
    color: Commons.Color.muted
    font.pixelSize: Style.font.caption
  }

  component Divider: Rectangle {
    width: parent ? parent.width : 0
    height: 1
    color: Qt.rgba(Commons.Color.popups.text.r, Commons.Color.popups.text.g, Commons.Color.popups.text.b, 0.12)
  }

  component Stat: Item {
    property string label: ""
    property string value: ""
    property color valueColor: Commons.Color.popups.text
    property real split: 0.4
    width: parent ? parent.width : 0
    implicitHeight: Math.max(statLabel.implicitHeight, statValue.implicitHeight)
    Label {
      id: statLabel
      anchors.left: parent.left
      width: parent.width * parent.split
      wrapMode: Text.NoWrap
      elide: Text.ElideRight
      color: Commons.Color.muted
      text: parent.label
    }
    Label {
      id: statValue
      anchors.right: parent.right
      width: parent.width * (1 - parent.split)
      horizontalAlignment: Text.AlignRight
      color: parent.valueColor
      text: parent.value
    }
  }

  PopupCard {
    id: popup
    anchorItem: root
    bar: root.bar
    owner: root
    open: root.popupOpen
    contentWidth: popup.fittedContentWidth(Style.space(340))
    contentHeight: popup.fittedContentHeight(column.implicitHeight, Style.space(640))

    Flickable {
      id: flick
      anchors.fill: parent
      contentWidth: width
      contentHeight: column.implicitHeight
      // Scroll only when the card is too tall to fit, so a tap on a touchpad
      // that moves a little can't turn into a flick and swallow a click.
      interactive: contentHeight > height
      clip: true
      boundsBehavior: Flickable.StopAtBounds

      Column {
        id: column
        width: flick.width
        spacing: Style.space(10)

        Label {
          width: parent.width
          text: strings.t("title")
          font.pixelSize: Style.font.subtitle
          font.bold: true
        }

        Label {
          visible: root.status !== "ready" || !root.latest
          width: parent.width
          color: root.status === "unreadable" ? Commons.Color.warning : Commons.Color.muted
          text: root.status === "loading" ? strings.t("loading")
              : root.status === "unreadable" ? strings.t("unreadable")
              : strings.tn("none", Model.DAYS).arg(Commons.I18n.formatNumber(Model.DAYS))
        }

        // The latest rest, in full.
        Column {
          visible: root.status === "ready" && !!root.latest
          width: parent.width
          spacing: Style.space(4)

          Caption { width: parent.width; text: strings.t("last") }
          Label {
            width: parent.width
            font.bold: true
            text: root.latest ? strings.t("range").arg(root.whenText(root.latest.start)).arg(root.whenText(root.latest.end)) : ""
          }
          Stat { label: strings.t("stat.duration"); value: root.latest ? root.durationText(root.latest.duration) : "" }
          Stat { label: strings.t("stat.slept"); value: root.latest ? root.durationText(root.latest.slept) : "" }
          Stat { label: strings.t("stat.awake"); value: root.latest ? root.durationText(root.latest.awake) : "" }
          Stat {
            visible: !!root.latest && root.latest.sleeps > 0
            label: strings.t("stat.wakeups")
            value: !root.latest ? "" : root.latest.wakeups === 0 ? strings.t("wakeups.none")
                 : strings.tn("wakeups", root.latest.wakeups).arg(Commons.I18n.formatNumber(root.latest.wakeups))
          }
          Stat {
            label: strings.t("stat.battery")
            value: root.batteryText(root.latest)
            valueColor: root.latest && root.latest.problems.indexOf("highDrain") >= 0 ? Commons.Color.urgent : Commons.Color.popups.text
          }
          Caption {
            visible: !!root.latest && root.latest.reasons.length > 0
            width: parent.width
            text: root.latest ? root.reasonsText(root.latest) : ""
          }
        }

        // What it means.
        Column {
          visible: root.status === "ready" && !!root.latest
          width: parent.width
          spacing: Style.space(6)

          Repeater {
            model: root.latest ? root.latest.problems : []
            delegate: Label {
              required property var modelData
              width: column.width
              font.pixelSize: Style.font.bodySmall
              color: Commons.Color.warning
              text: root.problemText(root.latest, modelData)
            }
          }
          Repeater {
            model: root.latest ? root.latest.notes : []
            delegate: Label {
              required property var modelData
              width: column.width
              font.pixelSize: Style.font.bodySmall
              color: Commons.Color.muted
              text: strings.t("note." + modelData)
            }
          }
          Label {
            visible: !!root.latest && root.latest.problems.length === 0 && root.latest.notes.length === 0 && root.latest.slept > 0
            width: parent.width
            font.pixelSize: Style.font.bodySmall
            color: Commons.Color.accent
            text: strings.t("verdict.good")
          }
        }

        // Earlier rests, one line each.
        Column {
          visible: root.status === "ready" && root.earlier.length > 0
          width: parent.width
          spacing: Style.space(3)
          Divider {}
          Label { width: parent.width; text: strings.t("earlier"); font.bold: true }
          Repeater {
            model: root.earlier
            delegate: Stat {
              required property var modelData
              width: column.width
              split: 0.55
              label: strings.t("earlier.row").arg(root.dayText(modelData.start)).arg(root.durationText(modelData.duration))
              value: (modelData.slept > modelData.duration / 2 ? strings.t("earlier.slept").arg(root.durationText(modelData.slept)) : strings.t("earlier.awake"))
                + (modelData.onBattery && modelData.perHour >= 0 ? " · " + strings.t("battery.rate").arg(Commons.I18n.formatNumber(modelData.perHour, 1)) : "")
              valueColor: modelData.problems.length > 0 ? Commons.Color.warning : Commons.Color.popups.text
            }
          }
        }

        // The settings behind it.
        Column {
          visible: root.modeText() !== "" || root.lid.battery !== ""
          width: parent.width
          spacing: Style.space(3)
          Divider {}
          Label { width: parent.width; text: strings.t("settings"); font.bold: true }
          Label {
            visible: text !== ""
            width: parent.width
            font.pixelSize: Style.font.bodySmall
            text: root.modeText()
          }
          Label {
            visible: root.lid.battery !== ""
            width: parent.width
            font.pixelSize: Style.font.bodySmall
            text: strings.t("settings.lid").arg(root.actionText(root.lid.battery)).arg(root.actionText(root.lid.power))
          }
        }

        Divider { visible: root.verdict.show }

        Row {
          visible: root.verdict.show
          width: parent.width
          spacing: Style.space(10)
          Button {
            id: gotIt
            text: strings.t("gotIt")
            bordered: true
            onClicked: root.acknowledge()
          }
          Caption {
            width: parent.width - gotIt.width - parent.spacing
            anchors.verticalCenter: gotIt.verticalCenter
            text: strings.t("gotIt.hint")
          }
        }

        Caption {
          visible: root.status === "ready"
          width: parent.width
          text: strings.tn("window", Model.DAYS).arg(Commons.I18n.formatNumber(Model.DAYS))
        }
      }
    }
  }
}
