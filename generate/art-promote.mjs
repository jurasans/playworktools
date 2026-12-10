// Promotes the picks saved in spec-web's Images tab into public/images/<game>/*.webp, then marks them integrated in the Images tab
// and in that game's selection.json. Run through spacechase-promote.mjs or craneclaw-promote.mjs [--dry-run].
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { markIntegrated, writeSelectionManifest, keptKey, SET_DIRS, IMG_STATE_FILE } from '../spec-web/images-lib.mjs'
import { IMAGE_CATALOG } from '../spec-web/images-catalog.mjs'
import { setOfGroup } from './spacechase-prompts.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')

// Scenes keep their background; the machine frame is cut out but stays wide; every other asset becomes a square transparent sprite.
const KINDS = {
  sprite: ['--size', '512'],
  frame: ['--size', '1280', '--no-pad'],
  scene: ['--no-remove-bg', '--size', '1280', '--quality', '82'],
}
const kindOf = (group) => (group === 'background' || group === 'scene' ? 'scene' : group === 'machine' ? 'frame' : 'sprite')

/** asset id -> [file stem the game loads, kind], for one game. */
export const targetsFor = (set) => Object.fromEntries(IMAGE_CATALOG.filter((e) => setOfGroup(e.group) === set)
  .map((e) => [e.asset, [e.file.replace(/\.webp$/, ''), kindOf(e.group)]]))

// The picked candidates are 4-ship / 3-ship sheets; the person chose one ship in the sheet (QA rework), so it is cut out
// here (pixels of the 1024px candidate: left, top, width, height) before background removal. Keyed by the picked file.
const CROPS = {
  'player/player_spaceship_standard_flight_v20.png': { left: 30, top: 245, width: 960, height: 250 },
  'enemy/enemy_spaceship_pursuit_v5.png': { left: 95, top: 615, width: 850, height: 260 },
}

export async function promoteSet(set) {
  const dry = process.argv.includes('--dry-run')
  const stateFile = process.env.IMG_STATE || IMG_STATE_FILE
  const outDir = process.env.IMG_OUT || path.join(repo, 'public', 'images', set)
  const targets = targetsFor(set)
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {}
  // Already-integrated picks are skipped: promoting them again changes nothing and would reopen a completed asset.
  const picks = Object.entries(state.assets || {}).filter(([k, v]) => v.pick && targets[k] && !(v.integratedKey && v.integratedKey === keptKey(v)))
  if (!picks.length) { console.log(`[promote] ${set}: nothing to integrate - choose versions in spec-web > Assets > Images (already integrated assets are skipped)`); return }

  const started = Date.now()
  if (!dry) fs.mkdirSync(outDir, { recursive: true })
  for (const [kind, flags] of Object.entries(KINDS)) {
    const mine = picks.filter(([k]) => targets[k][1] === kind)
    if (!mine.length) continue
    console.log(`[promote] ${kind}: ${mine.map(([k]) => targets[k][0]).join(', ')} -> ${path.relative(repo, outDir)}`)
    if (dry) continue
    const stage = path.join(here, 'data', `.promote-${set}-${kind}`)
    fs.rmSync(stage, { recursive: true, force: true }); fs.mkdirSync(stage, { recursive: true })
    for (const [k, v] of mine) {
      const src = path.join(SET_DIRS[set], v.pick)
      const dest = path.join(stage, `${targets[k][0]}.png`)
      if (CROPS[v.pick]) await sharp(src).extract(CROPS[v.pick]).toFile(dest)
      else fs.copyFileSync(src, dest)
    }
    const r = spawnSync('node', ['postprocess.mjs', '--in', stage, '--out', outDir, ...flags], { cwd: here, stdio: 'inherit' })
    fs.rmSync(stage, { recursive: true, force: true })
    if (r.status !== 0) process.exit(r.status || 1)
  }
  if (dry) return
  const r = spawnSync('npm', ['run', 'gen:assets'], { cwd: repo, stdio: 'inherit', shell: true })
  if (r.status) process.exit(r.status)
  // postprocess.mjs exits 0 when single images fail, so only files it really wrote now count as integrated.
  const written = picks.filter(([k]) => {
    const file = path.join(outDir, `${targets[k][0]}.webp`)
    return fs.existsSync(file) && fs.statSync(file).mtimeMs >= started - 2000
  })
  const done = await markIntegrated(written.map(([k]) => k))
  await writeSelectionManifest()
  console.log(`[promote] marked integrated: ${done.join(', ') || 'none'}`)
  if (written.length < picks.length) { console.error(`[promote] ${picks.length - written.length} image(s) failed and were not marked integrated`); process.exitCode = 1 }
}
