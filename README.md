# Sleep Report

An Omarchy bar widget that tells you what your laptop did while it was put away, and what it cost. It stays out of your bar after a normal night, and shows up when one needs a look.

![Sleep Report demo](demo.gif)

You close the lid at 80% and open it the next morning at 45%, and nothing tells you why. Sleep Report reads what Linux already records and shows up in the bar when:

- **The battery drained fast**: over 1.5% an hour while put away. A laptop that's really asleep loses under 1% an hour.
- **It kept waking up**: five or more times in one night. Each wake-up costs battery.
- **It never slept on battery**: the lid was closed but the machine stayed awake for most of the time.

Click it to see the last time it was put away: how long, how long it slept and stayed awake, how often it woke up and what woke it (USB, network, a timer, the power button), and the battery it lost. Under that:

- **Your earlier nights**, one line each, from the last 14 days
- **Your sleep settings**: whether it uses deep sleep or light sleep (`s2idle`, which drains several times faster), and how to switch if your machine can; and what closing the lid does on battery and when plugged in

The demo above shows a sample bad night. After a normal night the icon stays hidden, and the card still shows the report when you open it with a key.

**Got it** hides the icon until the next time sleep needs a look.

## Install

```bash
omarchy plugin add https://github.com/taatzone/omarchy-sleepreport --enable
```

Bind a key to open the card, even while the icon is hidden:

```
omarchy-shell io.github.taatzone.sleepreport toggle
```

or to press Got it without opening it:

```
omarchy-shell io.github.taatzone.sleepreport gotIt
```

## What it runs

Nothing leaves your machine. It runs fixed commands with no user input in them:

- `journalctl --since=-14d -o json -g <pattern>` when the shell starts, when the card opens and every 30 minutes, to find lid, sleep and wake-up lines from the last 14 days. It's stopped after 30 seconds.
- `journalctl -f -g <pattern>`, which waits for new lid and sleep lines. It sleeps until one comes, so it costs nothing in between. 30 seconds after the machine wakes or the lid opens, it reads everything again.
- A short `sh` script, at the same times, which reads the Got it file, the sleep mode from `/sys/power/mem_sleep`, the lid settings from logind (`busctl get-property org.freedesktop.login1 ... HandleLidSwitch*`), the battery level from `/sys/class/power_supply/BAT*`, and UPower's battery history for the last 14 days (`busctl call org.freedesktop.UPower ... GetHistory`). It's stopped after 10 seconds.

The pattern is `PATTERN` in [Model.js](Model.js).

The one file it writes is `~/.local/state/io.github.taatzone.sleepreport/seen.json` (under `$XDG_STATE_HOME` if you set it). It holds the time the last night you've seen ended.

It needs UPower for the battery figures, which Omarchy has. Without a battery, or without UPower, it still reports sleep and wake-ups. The system journal is readable if your user is in the `wheel` or `systemd-journal` group, and Omarchy's default user is in `wheel`. If it can't read it, the card says so.

## How it counts

A night (or any time put away) starts when the lid closes, or when the machine goes to sleep if there's no lid, and ends when the lid opens. Two of them less than three minutes apart, like a peek under the lid, count as one. Ones under 10 minutes aren't listed, and a restart in between drops it, since what happened is unknown.

The battery lost is the level UPower recorded before the lid closed against the first one after it opened. If the machine was plugged in at any point it isn't counted as drain. If either reading is missing, the card says so rather than guessing.

## Tests

```bash
node tests/model.test.js
```

The tests include two weeks of the real log and battery history of a Dell Inspiron 7347, set to stay awake with the lid closed on mains power, with one real deep sleep, plus made-up nights on battery: a bad one, a good one, one that never slept, and ones with missing readings.

## Remove

```bash
omarchy plugin remove io.github.taatzone.sleepreport
rm -rf ~/.local/state/io.github.taatzone.sleepreport
```

## License

MIT
