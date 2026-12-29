// Collects the snow report. Plain Node with no packages, because the live site also runs it on a schedule.
//   Troll's Morning Report: lifts, base and new snow, typed in by staff at trollresort.com
//   Barkerville snow station 1A03P, Province of BC: hourly snow depth and temperature
//   Environment Canada: the Quesnel forecast
// Run: node scripts/report.mjs [file]   A source that fails keeps its last saved numbers and date.
import { readFile, writeFile } from 'node:fs/promises'

const file = process.argv[2] || 'src/data/report.json'
// BC stays on UTC-7 all year. A fixed zone avoids computers whose time zone list still has the old winter time.
const zone = 'Etc/GMT+7'
const day = (date) => date.toLocaleDateString('en-CA', { timeZone: zone })

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) })
  if (!res.ok) throw Error(url + ' returned ' + res.status)
  return res.text()
}
function within(value, low, high, name) {
  if (!Number.isFinite(value) || value < low || value > high) throw Error('Check ' + name + ': ' + value)
  return value
}

async function troll() {
  const source = 'https://www.trollresort.com/'
  const lines = (await get(source))
    .replace(/<(script|style)[\s\S]*?<\/\1>/g, '')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;|\u00a0/g, ' ')
    .replace(/&minus;|\u2212|\u2013/g, '-')
    .replace(/[ \t]*\n\s*/g, '\n')
  const field = (pattern) => {
    const text = lines.match(pattern)?.[1]
    if (!text) throw Error('Troll changed the report format near ' + pattern)
    return text.trim()
  }
  const cm = (label, high) =>
    within(+field(RegExp(label + ':\\s*(\\d+(?:\\.\\d+)?)\\s*cm', 'i')), 0, high, label)
  const lift = (label) => field(RegExp(label + ':\\s*(open|closed)', 'i')).toUpperCase()
  const stamp = field(/Morning Report\s+(\w+,? \w+ \d{1,2})/i).replace(',', '')
  const now = new Date()
  const year = now.getUTCFullYear()
  const date = [year - 1, year, year + 1]
    .map((y) => new Date(stamp + ' ' + y + ' 12:00 UTC'))
    .find((d) => Math.abs(d - now) < 35 * 864e5 && d.toUTCString().startsWith(stamp.slice(0, 3)))
  if (!date) throw Error('Check the report date ' + stamp)
  const both = lift('Yellow\\s*\\+\\s*Red Lifts?')
  return {
    source,
    date: date.toISOString().slice(0, 10),
    time: field(/Report Time:\s*(.+)/i).replace(/\s*([ap]m)/i, ' $1'),
    conditions: field(/conditions are\s+([A-Za-z -]+)\./i).toLowerCase(),
    overnight: cm('Overnight snowfall', 150),
    day: cm('Last 24 hours', 150),
    base: cm('Total Base', 600),
    season: cm('Total Snowfall', 2000),
    temperature: within(+field(/Temperature:\s*(-?\d+(?:\.\d+)?)/i), -50, 30, 'temperature'),
    lifts: { Yellow: both, Red: both, Silver: lift('Silver Lift'), Black: lift('Black Lift') },
    park: lift('Terrain Park'),
  }
}

/** @returns {Promise<{updated: string, depth: number, temperature: number, days: any[]}>} */
async function station() {
  const id = '1A03P Barkerville'
  /** @returns {Promise<[Date, number][]>} */
  const read = async (name) => {
    const rows = (await get('https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/data/' + name + '.csv'))
      .trim()
      .split(/\r?\n/)
      .map((row) => row.split(','))
    const column = rows[0].findIndex((head) => head.trim() === id)
    if (column < 0) throw Error(id + ' is missing from ' + name)
    return rows
      .slice(1)
      .filter((row) => row[column]?.trim() && Number.isFinite(+row[column]))
      .map((row) => [new Date(row[0].replace(' ', 'T') + ':00Z'), +row[column]])
  }
  const [depth, air] = await Promise.all([read('SD'), read('TA')])
  // The sensor wobbles by a centimetre or two, so each day is the middle of its hourly readings.
  const byDay = {}
  for (const [time, cm] of depth) (byDay[day(time)] ||= []).push(within(cm, -20, 600, 'station depth'))
  const middle = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)]
  const [updated, latest] = depth.at(-1)
  const start = updated.getUTCFullYear() - (updated.getUTCMonth() < 8 ? 1 : 0) + '-11-01'
  return {
    updated: updated.toISOString(),
    depth: Math.max(0, Math.round(latest)),
    temperature: Math.round(within(air.at(-1)[1], -55, 40, 'station temperature')),
    days: Object.entries(byDay)
      .filter(([date]) => date >= start)
      .map(([date, list]) => [date, Math.max(0, Math.round(middle(list)))]),
  }
}

async function forecast() {
  const page = JSON.parse(
    await get('https://api.weather.gc.ca/collections/citypageweather-realtime/items/bc-64?f=json'),
  ).properties
  const group = page.forecastGroup
  const issued = new Date(group.timestamp.en)
  const days = []
  for (const item of group.forecasts) {
    const label = item.period.textForecastName.en
    const night = /night/i.test(label)
    const degrees = item.temperatures.temperature?.[0]?.value.en
    if (!Number.isFinite(degrees)) throw Error('Check the forecast for ' + label)
    const icon = item.abbreviatedForecast.icon.value
    const text = item.abbreviatedForecast.textSummary.en
    if (night && days.length && days.at(-1).low === null) days.at(-1).low = degrees
    else days.push({ name: label, icon, text, high: night ? null : degrees, low: night ? degrees : null })
  }
  if (days.length < 3) throw Error('The forecast is too short')
  return { issued: issued.toISOString(), days }
}

const before = await readFile(file, 'utf8').then(JSON.parse, () => ({}))
const [a, b, c] = await Promise.allSettled([troll(), station(), forecast()])
for (const [name, result] of Object.entries({ Troll: a, Barkerville: b, Forecast: c }))
  if (result.status === 'rejected') console.warn(name + ' kept its last numbers. ' + result.reason.message)
const { station: oldStation, forecast: oldForecast, ...oldReport } = before
const report = {
  ...(a.value || oldReport),
  station: b.value || oldStation,
  forecast: c.value || oldForecast,
}
if (!report.date || !report.station || !report.forecast)
  throw Error('Nothing saved. A source has never worked.')
await writeFile(file, JSON.stringify(report) + '\n')
console.log('Saved the report for', report.date, report.time + '. Station', report.station.updated + '.')
if ([a, b, c].every((r) => r.status === 'rejected')) process.exitCode = 1
