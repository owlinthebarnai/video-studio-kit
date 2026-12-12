// Downloads the PS2 cast and the six shared animations from Mixamo into assets/models/ps2/inbox/ (then run: node ps2-ingest.mjs --share-anims --force).
//   node mixamo-fetch.mjs [--only characters|animations|gestures] [--list]
//   --safari: no Chrome window; the API calls run inside your already logged-in mixamo.com tab in Safari (needs Develop > Allow JavaScript from Apple Events).
//   --only gestures: the six comic gestures (anim_shrug, anim_point, anim_dismiss, anim_argue, anim_laugh, anim_defeated), each skipped if its .fbx / .glb
//   already exists in inbox/, inbox/_done/ or animations/. Export settings for every clip: FBX binary (fbx7_2019), without skin, 30 fps, keyframe reduction none.
// A visible Chrome window opens with a saved profile (.mixamo-profile/, git-ignored). The first time, log in to Adobe in that window yourself;
// the script notices the session and goes on by itself. Later runs reuse the session. The password is never typed by the script or sent anywhere.
// NOTE: written against Mixamo's web API as the site's own page uses it; if Mixamo changes it the script prints the raw response and stops.
// Mixamo content is licensed by Adobe for use in your projects, not for redistribution: inbox/*.fbx and the .glb files made from them stay out of git.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import cp from 'node:child_process'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer'

const HERE = path.dirname(fileURLToPath(import.meta.url)), INBOX = path.join(HERE, 'assets/models/ps2/inbox')
const args = process.argv.slice(2), only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null
const CAST = [
  ['actor_male_casual', ['Remy', 'David', 'Liam']], ['actor_male_worker', ['Douglas', 'Leonard', 'Joe']],
  ['actor_male_suit', ['Malcolm', 'Bryce', 'Adam']], ['actor_female_casual', ['Megan', 'Sophie', 'Claire']],
]
const ANIMS = [
  ['idle', ['Breathing Idle', 'Idle']], ['talk', ['Talking']], ['angry', ['Angry', 'Yelling']],
  ['shock', ['Terrified', 'Reacting', 'Surprised']], ['walk', ['Walking']], ['fall', ['Falling Flat Impact']],
]
const GESTURES = [
  ['anim_shrug', ['Shrugging']], ['anim_point', ['Pointing']], ['anim_dismiss', ['Dismissing Gesture']],
  ['anim_argue', ['Standing Arguing']], ['anim_laugh', ['Laughing']], ['anim_defeated', ['Disappointed', 'Defeated']],
]
const have = (file) => [path.join(INBOX, file + '.fbx'), path.join(INBOX, file + '.glb'), path.join(INBOX, '_done', file + '.fbx'), path.join(HERE, 'assets/models/ps2/animations', file + '.glb')].some((f) => fs.existsSync(f))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
fs.mkdirSync(INBOX, { recursive: true })

const SAFARI = args.includes('--safari')
// Safari mode: JS runs inside the logged-in mixamo.com tab through AppleScript. The page itself makes the fetch() calls with its own token, which never leaves Safari.
const OSA = 'on run argv\n tell application "Safari"\n repeat with w in windows\n repeat with t in tabs of w\n if (URL of t) contains "mixamo.com" then return (do JavaScript (item 1 of argv) in t)\n end repeat\n end repeat\n end tell\n return "NO_TAB"\nend run'
const safariJs = (js) => cp.execFileSync('osascript', ['-e', OSA, js], { encoding: 'utf8' }).trim()
let browser = null, page = null
if (!SAFARI) {
  browser = await puppeteer.launch({ headless: false, userDataDir: path.join(HERE, '.mixamo-profile'), defaultViewport: null, args: ['--window-size=1200,900'] })
  page = (await browser.pages())[0] || (await browser.newPage())
  await page.goto('https://www.mixamo.com/', { waitUntil: 'domcontentloaded' })
}

const token = SAFARI ? async () => { const r = safariJs("localStorage.getItem('access_token') || ''"); return r === 'NO_TAB' ? null : r || null } : () => page.evaluate(() => localStorage.getItem('access_token')).catch(() => null)
if (SAFARI && (await token()) === null) { console.error('Safari: no mixamo.com tab found (open mixamo.com logged in, in Safari)'); process.exit(1) }
if (!(await token())) {
  console.log('\n>>> Mixamo: no session. Log in to Adobe in the open window (the script waits up to 10 minutes and continues by itself).\n')
  for (let i = 0; i < 300 && !(await token()); i++) await sleep(2000)
  if (!(await token())) { console.error('no login detected, giving up'); await browser?.close(); process.exit(1) }
  console.log('session detected')
}
await sleep(1500)

// every call goes through the page, with the site's own bearer token
const apiPage = (p, body) => page.evaluate(async (p, body) => {
  const h = { Authorization: 'Bearer ' + localStorage.getItem('access_token'), 'X-Api-Key': 'mixamo2', Accept: 'application/json', 'Content-Type': 'application/json' }
  const r = await fetch('https://www.mixamo.com/api/v1' + p, { method: body ? 'POST' : 'GET', headers: h, body: body ? JSON.stringify(body) : undefined })
  const t = await r.text(); let j; try { j = JSON.parse(t) } catch { j = { raw: t.slice(0, 400) } }
  return { status: r.status, json: j }
}, p, body)
const apiSafari = async (p, body) => {
  const id = '__mx' + Date.now() + Math.floor(Math.random() * 1e6), call = `(async () => { try { const h = { Authorization: 'Bearer ' + localStorage.getItem('access_token'), 'X-Api-Key': 'mixamo2', Accept: 'application/json', 'Content-Type': 'application/json' }; const r = await fetch('https://www.mixamo.com/api/v1' + ${JSON.stringify(p)}, { method: ${body ? "'POST'" : "'GET'"}, headers: h, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); window.${id} = JSON.stringify({ status: r.status, text: await r.text() }) } catch (e) { window.${id} = JSON.stringify({ status: 599, text: String(e) }) } })(); 'started'`
  window_ = safariJs(`window.${id} = ''; ` + call)
  for (let i = 0; i < 120; i++) { await sleep(500); const r = safariJs(`window.${id} || ''`); if (r) { const o = JSON.parse(r); let j; try { j = JSON.parse(o.text) } catch { j = { raw: o.text.slice(0, 400) } } return { status: o.status, json: j } } }
  throw new Error('Safari fetch timed out: ' + p)
}
let window_ = null
const api = SAFARI ? apiSafari : apiPage
const must = (r, what) => { if (r.status >= 300) { console.error(`${what}: HTTP ${r.status}`, JSON.stringify(r.json).slice(0, 500)); throw new Error(what) } return r.json }

async function find(type, names) {
  for (const n of names) {
    const j = must(await api(`/products?page=1&limit=48&order=&type=${type}&query=${encodeURIComponent(n)}`), 'search ' + n)
    const hit = (j.results || []).find((x) => x.name.toLowerCase() === n.toLowerCase()) || (j.results || [])[0]
    if (hit) return { id: hit.id, name: hit.name }
    console.log(`  "${n}" not found, trying the next one`)
  }
  throw new Error('none of ' + names.join(', ') + ' found')
}
async function waitJob(characterId) {
  for (let i = 0; i < 120; i++) {
    const j = must(await api(`/characters/${characterId}/monitor`), 'monitor')
    if (j.status === 'completed') return j.job_result
    if (j.status === 'failed') throw new Error('export failed: ' + JSON.stringify(j).slice(0, 300))
    await sleep(2000)
  }
  throw new Error('export timed out')
}
async function save(url, outName) {
  const buf = Buffer.from(await (await fetch(url)).arrayBuffer()), out = path.join(INBOX, outName + '.fbx')
  if (buf.slice(0, 2).toString() === 'PK') {   // zip (character + textures): take the .fbx inside
    const tmp = fs.mkdtempSync(path.join(process.env.CLAUDE_JOB_DIR || os.tmpdir(), 'mixamo-'))
    fs.writeFileSync(path.join(tmp, 'x.zip'), buf); cp.execFileSync('unzip', ['-o', '-q', path.join(tmp, 'x.zip'), '-d', path.join(tmp, 'x')])
    const f = fs.readdirSync(path.join(tmp, 'x')).find((n) => n.toLowerCase().endsWith('.fbx')); if (!f) throw new Error('no .fbx in the zip')
    fs.copyFileSync(path.join(tmp, 'x', f), out); fs.rmSync(tmp, { recursive: true, force: true })
  } else fs.writeFileSync(out, buf)
  console.log(`  saved ${path.relative(HERE, out)} (${(fs.statSync(out).size / 1e6).toFixed(1)} MB)`)
}

let lastChar = null; const report = []
const doAll = !only, doChars = doAll || only === 'characters', doAnims = doAll || only === 'animations', doGest = doAll || only === 'gestures'
async function exportAnim(file, names, label) {
  const a = await find('Motion%2CMotionPack', names); console.log(`${file}: ${a.name}`)
  const d = must(await api(`/products/${a.id}?similar=0&character_id=${lastChar.id}`), 'animation details').details
  const g = d.gms_hash, params = (g.params || []).map((p) => p[1]).join(',')
  must(await api('/animations/export', {
    character_id: lastChar.id, product_name: a.name, type: 'Motion',
    gms_hash: [{ ...g, params, 'arm-space': 0, inplace: false, mirror: false, trim: [0, 100], overdrive: 0 }],
    preferences: { format: 'fbx7_2019', fps: '30', reducekf: '0', skin: 'false' },
  }), 'export animation')
  await save(await waitJob(lastChar.id), file); report.push(`${file}.fbx <- ${a.name} (without skin, 30 fps${label || ''})`)
}
if (doChars) for (const [file, names] of CAST) {
  const c = await find('Character', names); console.log(`${file}: ${c.name}`)
  must(await api('/animations/export', { character_id: c.id, preferences: { format: 'fbx7_2019', mesh_motionpack: 't-pose' }, product_name: c.name, type: 'Character' }), 'export character')
  await save(await waitJob(c.id), file); lastChar = c; report.push(`${file} <- ${c.name}`)
}
if (doAnims || doGest) {
  lastChar ||= await find('Character', CAST[CAST.length - 1][1])
  must(await api('/characters/update_primary', { primary_character_id: lastChar.id }), 'set primary character')
  if (doAnims) for (const [file, names] of ANIMS) await exportAnim(file, names)
  if (doGest) for (const [file, names] of GESTURES) {
    if (have(file)) { console.log(`${file}: already there, skipped`); report.push(`${file}: already there`); continue }
    try { await exportAnim(file, names) } catch (e) { console.error(`${file}: FAILED (${e.message}); the engine falls back to "talk" for it`); report.push(`${file}: FAILED, falls back to talk`) }
  }
}
console.log('\nDownloaded:\n  ' + report.join('\n  ') + '\n\nNext: node ps2-ingest.mjs')
await browser?.close()
