/**
 * Static catalog for the spec-web "Images" tab: every Space Chase and Crane Claw art asset with where the game uses it, so a
 * reviewer judging candidates knows what the picture has to do. Mirrors docs/spec/games.md -> Space Chase and Crane Claw.
 *
 *   asset    '<group>/<key>' — the folder and file stem under tools/generate/data/<game> (key = slug of `subject`)
 *   subject  the words spacechase-art.mjs puts in the prompt for this asset (a single-asset job regenerates by this text)
 *   file     the name the game loads from public/images/<game> once a pick is promoted
 */
import { GROUPS as CRANE_GROUPS } from '../generate/craneclaw-prompts.mjs'

const SHIP_NOTE = 'Side profile, nose pointing right; the game flips nothing, so a wrong direction is a reject.'
const ROCK = ['Hazard in every stage; five shapes alternate along the field.', 'Muted gray-blue and purple.']
const SPACE_ONLY = 'Space only (no ground, no horizon); must tile horizontally.'

const entry = (group, subject, title, file, triggers) => ({
  asset: `${group}/${subject.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')}`,
  group, subject, title, file, triggers,
})

export const IMAGE_CATALOG = [
  entry('player', 'player spaceship standard flight', 'Player ship', 'ship.webp', [
    'The friendly ship the patient flies: its engine flame is drawn in code and grows with speed.',
    'Turquoise and soft blue, clearly different from the enemy. ' + SHIP_NOTE,
  ]),
  entry('enemy', 'enemy spaceship pursuit', 'Enemy ship', 'enemy.webp', [
    'Trails the player and closes in only while Force is below threshold; it never fires. Its flame is drawn in code and grows as it closes in.',
    'Slightly larger, muted orange/red, not frightening. ' + SHIP_NOTE,
  ]),
  entry('asteroid', 'asteroid round smooth', 'Asteroid: round, smooth', 'asteroid_1.webp', ROCK),
  entry('asteroid', 'asteroid jagged angular', 'Asteroid: jagged, angular', 'asteroid_2.webp', ROCK),
  entry('asteroid', 'asteroid long oval', 'Asteroid: long oval', 'asteroid_3.webp', ROCK),
  entry('asteroid', 'asteroid cratered large', 'Asteroid: cratered, large', 'asteroid_4.webp', ROCK),
  entry('asteroid', 'asteroid small chunky', 'Asteroid: small, chunky', 'asteroid_5.webp', ROCK),
  entry('background', 'background deep space with scattered stars', 'Background 1: starfield', 'bg_1.webp', ['Stages 1-2. Dark-blue starfield, scrolls with parallax behind the ship.', SPACE_ONLY]),
  entry('background', 'background purple nebula clouds in space', 'Background 2: nebula', 'bg_2.webp', ['Stages 3-4. Planets and nebulae.', SPACE_ONLY]),
  entry('background', 'background ringed planet and moon in space', 'Background 3: ringed planet', 'bg_3.webp', ['Stages 5-6. Ringed planet and moon.', SPACE_ONLY]),
  entry('background', 'background distant asteroid belt in space', 'Background 4: asteroid belt', 'bg_4.webp', ['Stages 7-8. Distant purple asteroid belt.', SPACE_ONLY]),
  entry('background', 'background distant spiral galaxy in space', 'Background 5: spiral galaxy', 'bg_5.webp', ['Stages 9-10. Distant turquoise/dark-blue galaxy.', SPACE_ONLY]),
]

// ── Crane Claw: subjects come from craneclaw-prompts.mjs by position, so the prompt wording lives in one place. ──
const subjects = CRANE_GROUPS
const SCENE_NOTE = 'Opaque full scene. Cosmetic only: the machine covers the middle, so detail belongs at the edges and must not look like a prize or chute.'
const CLAW_NOTE = 'Same design, size, angle and light as the other two claw pictures; the game swaps them in place. Transparent background; the game draws the shadow.'
const CHUTE_NOTE = 'Moves to a new spot after every delivery and must be easy to tell from prizes and claw. Idle and highlighted should be the same chute. Transparent background.'
const PRIZE_NOTE = 'Lies on the field, seen from above, drawn at 0.8x to 1.2x size: readable when small, same light and perspective as the other prizes. Transparent background, no shadow.'

const stages = [
  'candy shop', 'toy room', 'underwater reef', 'outer space', 'jungle', 'winter village', 'beach', 'castle courtyard', 'funfair', 'farm meadow',
].map((name, i) => entry('scene', subjects.scene.vars[i], `Crane Claw background ${i + 1}: ${name}`, `bg_${i + 1}.webp`, [`Shown on stage ${i + 1}, behind the machine; clearly a different place from the other nine.`, SCENE_NOTE]))

const prizes = [
  ['teddy', 'teddy bear'], ['rabbit', 'rabbit'], ['ball', 'ball'], ['robot', 'robot'], ['car', 'toy car'],
  ['star', 'star (Special)'], ['gift', 'gift'], ['duck', 'duck'], ['alien', 'alien'],
].map(([file, name], i) => entry('prize', subjects.prize.vars[i], `Crane Claw prize: ${name}`, `prize_${file}.webp`,
  file === 'star' ? ['The Special prize (+250, about 1 in 10): must stand out from every other prize.', PRIZE_NOTE] : ['A prize the claw picks up, carries and delivers.', PRIZE_NOTE]))

const craneclaw = [
  ...stages,
  entry('machine', subjects.machine.vars[0], 'Crane Claw machine and playfield', 'machine.webp', [
    'The cabinet frame plus the playfield, seen from above, on every stage over the background. Transparent outside the frame.',
    'The playfield must be large, empty, flat and calm: prizes, claw and chute are drawn on top of it.',
  ]),
  entry('claw', subjects.claw.vars[0], 'Crane Claw claw: open', 'claw_open.webp', ['The claw while the squeeze is below Target Force: prongs clearly open.', CLAW_NOTE]),
  entry('claw', subjects.claw.vars[1], 'Crane Claw claw: closed', 'claw_closed.webp', ['The claw squeezed with nothing in it: prongs clearly shut.', CLAW_NOTE]),
  entry('claw', subjects.claw.vars[2], 'Crane Claw claw: holding', 'claw_holding.webp', ['The claw carrying a prize drawn under it: prongs curled around a free middle, no prize in the picture.', CLAW_NOTE]),
  entry('chute', subjects.chute.vars[0], 'Crane Claw chute: idle', 'chute.webp', ['The delivery target: reads as an opening a prize can go into.', CHUTE_NOTE]),
  entry('chute', subjects.chute.vars[1], 'Crane Claw chute: highlighted', 'chute_active.webp', ['The chute lit up to invite delivery: obviously brighter than idle.', CHUTE_NOTE]),
  ...prizes,
]

IMAGE_CATALOG.push(...craneclaw)

export const CATALOG_BY_ASSET = new Map(IMAGE_CATALOG.map((e) => [e.asset, e]))
