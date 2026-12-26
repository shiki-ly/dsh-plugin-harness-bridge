import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MetricsSampler,
  cpuUsage,
  downsample,
  parseDiskCounters,
  parseGpu,
  parseNetstat,
  parsePmset,
  parseCpuTime,
  parseProcessTable,
  parseTopMem,
  parseSmartBattery,
  parseVmStat,
  pickInterface,
  processName,
  mergeProcesses
} from '../lib/metrics.mjs'

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    74413.
Pages active:                                 701078.
Pages inactive:                               702774.
Pages speculative:                              1151.
Pages wired down:                             374190.
Pages purgeable:                                3430.
"Translation faults":                     4810641182.
Pages copy-on-write:                         261905421.
File-backed pages:                            458300.
Anonymous pages:                              946703.
Pages stored in compressor:                   989068.
Pages occupied by compressor:                 450360.`

const NETSTAT = `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                      44213360     0 74860567746 44213360     0 74860567746     0
gif0*      1280  <Link#2>                             0     0          0        0     0          0     0
en0        1500  <Link#5>    06:09:c9:c1:5d:06  9000000     0 1234567890  7000000     0 3600000000     0
en0        1500  192.168.1.9  192.168.1.9       9000000     - 1234567890  7000000     - 3600000000     -`

const GPU = `      "model" = "Apple M3 Max"
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=8322072576,"Tiler Utilization %"=80,"Renderer Utilization %"=79,"Device Utilization %"=80,"In use system memory"=3260645376}`

const DISK = `      "Statistics" = {"Operations (Write)"=5834,"Bytes (Read)"=276127232,"Bytes (Write)"=102816768}
      "Statistics" = {"Operations (Write)"=41438230,"Bytes (Read)"=810822688768,"Bytes (Write)"=758066233344}
      "Statistics" = {"Operations (Write)"=0,"Bytes (Read)"=6030052352,"Bytes (Write)"=0}`

const SMART = `  |   "ExternalConnected" = Yes
  |   "AdapterDetails" = {"Watts"=65}
  |   "MaxCapacity" = 100
  |   "CycleCount" = 84
  |   "Voltage" = 12839
  |   "PowerTelemetryData" = {"SystemPowerIn"=36365,"BatteryPower"=0}
  |   "IsCharging" = No
  |   "BatteryData" = {"DesignCapacity"=6249,"NominalChargeCapacity"=5809,"CurrentCapacity"=95}`

const PMS_AC = `Now drawing from 'AC Power'
 -InternalBattery-0 (id=8061027)\t95%; AC attached; not charging present: true`

const PMS_BATTERY = `Now drawing from 'Battery Power'
 -InternalBattery-0 (id=8061027)\t62%; discharging; 3:14 remaining present: true`

const PS = `  /System/Library/CoreServices/WindowServer 210000 180
/Applications/Bilibili Helper.app/Contents/MacOS/Bilibili Helper 355328 97610
/Applications/NeteaseMusic.app/Contents/MacOS/NeteaseMusic 588800 18432
/usr/libexec/diskimagesiod 74752 99070`

const TOP = `
PID    COMMAND          POWER %CPU MEM
1      WindowServer     0.0   0.0  100M
2      Other            0.0   0.0  10M

PID    COMMAND          POWER %CPU MEM
180    WindowServer     81.6  81.6 1736M+
97610  Bilibili Helper  47.8  47.8 139M+
18432  NeteaseMusic     36.0  36.0 227M-`

test('parseVmStat reads page counts off both quoted and bare keys', () => {
  const vm = parseVmStat(VM_STAT)
  assert.equal(vm.pageSize, 16384)
  assert.equal(vm.free, 74413)
  assert.equal(vm.wired, 374190)
  assert.equal(vm.anonymous, 946703)
  assert.equal(vm.compressed, 450360)
  assert.equal(vm.fileBacked, 458300)
  assert.equal(vm.purgeable, 3430)
})

test('parseNetstat keeps the <Link#> rows and prefers en0', () => {
  const rows = parseNetstat(NETSTAT)
  assert.equal(rows.length, 3)
  const en0 = pickInterface(rows)
  assert.equal(en0.name, 'en0')
  assert.equal(en0.receiveBytes, 1234567890)
  assert.equal(en0.sendBytes, 3600000000)
})

test('parseGpu takes utilisation and avoids the (driver) key', () => {
  const gpu = parseGpu(GPU)
  assert.equal(gpu.name, 'Apple M3 Max')
  assert.equal(gpu.usagePct, 80)
  assert.equal(gpu.rendererPct, 79)
  assert.equal(gpu.vramBytes, 3260645376)
})

test('parseDiskCounters picks the busiest driver, not the sum', () => {
  const disk = parseDiskCounters(DISK)
  assert.equal(disk.readBytes, 810822688768)
  assert.equal(disk.writeBytes, 758066233344)
})

test('the battery parsers agree on charge, source, watts and health', () => {
  const ac = parsePmset(PMS_AC)
  assert.equal(ac.present, true)
  assert.equal(ac.percent, 95)
  assert.equal(ac.onAC, true)
  assert.equal(ac.charging, false)

  const battery = parsePmset(PMS_BATTERY)
  assert.equal(battery.onAC, false)
  assert.equal(battery.charging, false)
  assert.equal(battery.remaining, '3:14')
  const charging = parsePmset(PMS_BATTERY.replace('discharging;', 'charging;'))
  assert.equal(charging.charging, true)

  const smart = parseSmartBattery(SMART)
  assert.equal(smart.cycles, 84)
  assert.equal(smart.healthPct, 93)
  assert.equal(smart.powerInMw, 36365)
  assert.equal(smart.adapterWatts, 65)
})

test('parseCpuTime reads ps TIME in its three shapes', () => {
  assert.equal(parseCpuTime('0:03.42'), 3.42)
  assert.equal(parseCpuTime('12:34'), 754)
  assert.equal(parseCpuTime('1-02:03:04'), 86400 + 2 * 3600 + 3 * 60 + 4)
  assert.equal(parseCpuTime(''), 0)
})

test('parseProcessTable recovers names macOS truncates out of comm', () => {
  const rows = parseProcessTable(`    1  26736      0:01.20 /sbin/launchd
97610 355328  1:02:03.40 /Applications/Bilibili Helper.app/Contents/MacOS/Bilibili Helper --type=gpu
 1234   8192 12:34.00 /usr/libexec/UserEventAgent (System) -x`)
  assert.deepEqual(rows.map((row) => row.name), ['launchd', 'Bilibili Helper', 'UserEventAgent'])
  assert.equal(rows[1].bytes, 355328 * 1024)
  assert.equal(rows[1].cpuSeconds, 3723.4)
  assert.equal(rows[2].cpuSeconds, 754)
  assert.equal(processName('/usr/libexec/diskimagesiod'), 'diskimagesiod')
})

test('parseTopMem reads top MEM with K/M/G suffixes', () => {
  const rows = parseTopMem(`PID    COMMAND              MEM
677    ControlCenter        4242M
33682  devecostudio         1896M
78787  PodcastContentSe     3328K
`)
  assert.equal(rows.length, 3)
  assert.equal(rows[0].bytes, 4242 * 1024 ** 2)
  assert.equal(rows[1].name, 'devecostudio')
  assert.equal(rows[2].bytes, 3328 * 1024)
})

test('mergeProcesses folds one app\u2019s helpers into a single row', () => {
  const merged = mergeProcesses([
    { name: 'NeteaseMusic', bytes: 100, cpuPct: 30, power: 1.0 },
    { name: 'NeteaseMusic', bytes: 50, cpuPct: 10, power: 0.5 },
    { name: 'ZCode', bytes: 300, cpuPct: 5, power: 0.2 }
  ], 'bytes')
  assert.deepEqual(merged.map((row) => row.name), ['ZCode', 'NeteaseMusic'])
  assert.equal(merged[1].bytes, 150)
  assert.equal(merged[1].power, 1.5)
  assert.equal(merged[1].count, 2)
  assert.equal(merged[0].count, 1)

  const byPower = mergeProcesses([
    { name: 'A', power: 1 },
    { name: 'B', power: 3 },
    { name: 'A', power: 1 }
  ], 'power')
  assert.deepEqual(byPower.map((row) => row.name), ['B', 'A'])
  assert.equal(byPower[1].power, 2)
})

test('cpuUsage turns cumulative ticks into percentages', () => {
  const previous = [{ total: 100, idle: 60, user: 30, system: 10 }]
  const next = [{ total: 200, idle: 120, user: 60, system: 20 }]
  const usage = cpuUsage(previous, next)
  assert.equal(usage.usagePct, 40)
  assert.equal(usage.userPct, 30)
  assert.equal(usage.systemPct, 10)
  assert.deepEqual(usage.perCore, [40])
  // A single read has no delta to stand on.
  assert.equal(cpuUsage(undefined, next), undefined)
})

test('downsample averages buckets and caps the point count', () => {
  assert.deepEqual(downsample([1, 2, 3], 10), [1, 2, 3])
  const values = Array.from({ length: 120 }, (_v, i) => i)
  const out = downsample(values, 60)
  assert.equal(out.length, 60)
  assert.equal(out[0], 0.5)
  assert.equal(out[59], 118.5)
})

function fakeClock(start = 1_000_000) {
  let value = start
  return {
    now: () => value,
    advance: (ms) => { value += ms }
  }
}

function fakeCollector() {
  let reads = 0
  return async (_platform, state) => {
    reads += 1
    return {
      at: state.at,
      ticks: [{ total: reads * 100, idle: reads * 60, user: reads * 30, system: reads * 10 }],
      memory: {
        totalBytes: 16 * 1024 ** 3,
        usedBytes: 8 * 1024 ** 3,
        appBytes: 5 * 1024 ** 3,
        wiredBytes: 2 * 1024 ** 3,
        compressedBytes: 1 * 1024 ** 3,
        cachedBytes: 4 * 1024 ** 3,
        freeBytes: 8 * 1024 ** 3
      },
      gpu: { name: 'Apple M3 Max', usagePct: 40, rendererPct: 35, vramBytes: 1024 ** 3 },
      diskCounters: { readBytes: reads * 1000, writeBytes: reads * 2000 },
      diskSpace: { totalBytes: 1000 * 1024 ** 3, freeBytes: 400 * 1024 ** 3 },
      network: { iface: 'en0', receivedBytes: reads * 500, sentBytes: reads * 100 },
      battery: {
        present: true,
        percent: 95,
        onAC: true,
        charging: false,
        remaining: '',
        watts: 30,
        adapterWatts: 65,
        healthPct: 93,
        cycles: 84
      }
    }
  }
}

test('MetricsSampler assembles rates and windows the series', async () => {
  const clock = fakeClock()
  const sampler = new MetricsSampler({
    platform: 'test',
    tickMs: 1000,
    now: clock.now,
    collect: fakeCollector()
  })
  sampler.processes = { memory: [], energy: [], energyUnit: 'cpu', at: clock.now() }
  await sampler.tick(true)
  clock.advance(2000)
  await sampler.tick(true)
  const snapshot = await sampler.snapshot({ range: '1m' })
  sampler.stop()

  assert.equal(snapshot.range, '1m')
  assert.equal(snapshot.cpu.usagePct, 40)
  assert.equal(snapshot.memory.usedPct, 50)
  assert.equal(snapshot.disk.readBytesPerSec, 500)
  assert.equal(snapshot.disk.writeBytesPerSec, 1000)
  assert.equal(snapshot.network.downBytesPerSec, 250)
  assert.equal(snapshot.network.upBytesPerSec, 50)
  assert.deepEqual(snapshot.series.cpu, [0, 40])
  assert.equal(snapshot.series.battery.length, 2)
  // An unknown window falls back to the minute rather than throwing.
  const fallback = await sampler.snapshot({ range: '3h' })
  sampler.stop()
  assert.equal(fallback.range, '1m')
})

test('MetricsSampler stops itself after an idle window', async () => {
  const clock = fakeClock()
  const sampler = new MetricsSampler({
    platform: 'test',
    tickMs: 1000,
    now: clock.now,
    collect: fakeCollector()
  })
  sampler.processes = { memory: [], energy: [], energyUnit: 'cpu', at: clock.now() }
  await sampler.snapshot({ range: '1m' })
  clock.advance(11 * 60 * 1000)
  await sampler.tick()
  assert.equal(sampler.timer, undefined)
})
