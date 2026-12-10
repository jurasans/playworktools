// Prompt templates for the Crane Claw art. Merged into ALL_GROUPS by spacechase-prompts.mjs, the one module the scripts and spec-web import.
// Subjects go to generate.mjs as a comma-separated list and become file names, so they must contain no commas or pipes.

// One shared look clause: the sprites are layered in one scene, so perspective and light must match across assets.
const LOOK = 'colorful polished arcade crane machine game art, top-down view seen from directly above with slight 2.5D depth, soft light from the upper left, glossy, rounded friendly shapes'
const NO = 'text, letters, numbers, watermark, logo, signature, grid, collage, sprite sheet, multiple views, human, hands, side view, front view, horizon, blurry, photo, gloomy, scary'
const SPRITE = 'one single object centered, whole object visible, 2D game sprite, isolated on a plain flat white background, no cast shadow, no text'
const SPRITE_NO = `${NO}, multiple objects, drop shadow, scenery, background details, cropped`

export const GROUPS = {
  scene: {
    prompt: `{{VAR}}, full-frame game background seen from above, ${LOOK}, decoration toward the edges, calm uncluttered center, no characters, no crane, no claw, no text`,
    neg: `${NO}, claw, crane`,
    vars: [
      'background candy shop floor with sweets and sprinkles', 'background toy room rug with building blocks', 'background underwater reef with coral and bubbles',
      'background outer space with little planets and stars', 'background jungle floor with big leaves and flowers', 'background snowy winter village with pine trees',
      'background sunny beach with sand and seashells', 'background fairytale castle courtyard with flags', 'background funfair with striped tents and balloons',
      'background farm meadow with hay bales and vegetables',
    ],
    out: 'data/craneclaw/scene', w: 1344, h: 768,
  },
  machine: {
    prompt: `{{VAR}}, rectangular arcade crane machine cabinet frame around one large empty flat playfield, ${LOOK}, symmetrical, whole frame visible, isolated on a plain flat white background, no toys, no claw, no text`,
    neg: `${NO}, toys, prizes, claw, drop shadow, cropped`,
    vars: ['crane machine frame with empty playfield'],
    out: 'data/craneclaw/machine', w: 1344, h: 768,
  },
  claw: {
    prompt: `{{VAR}}, shiny chrome and red arcade crane claw grabber with three prongs, looking straight down on its round hub, ${LOOK}, ${SPRITE}`,
    neg: `${SPRITE_NO}, robot arm, animal claw, cable, rope`,
    vars: ['claw open with prongs spread wide', 'claw closed with prongs pinched together', 'claw holding with prongs curled around an empty gap'],
    out: 'data/craneclaw/claw', w: 1024, h: 1024,
  },
  chute: {
    prompt: `{{VAR}}, square prize delivery chute opening in the floor of an arcade crane machine, raised colorful rim around a deep hole, ${LOOK}, ${SPRITE}`,
    neg: `${SPRITE_NO}, toys, claw`,
    vars: ['chute idle with a calm blue rim', 'chute highlighted with a bright glowing golden rim and lights'],
    out: 'data/craneclaw/chute', w: 1024, h: 1024,
  },
  prize: {
    prompt: `{{VAR}}, cute plush crane machine prize toy lying face up, bright saturated colors, ${LOOK}, ${SPRITE}`,
    neg: SPRITE_NO,
    vars: [
      'brown teddy bear', 'white rabbit with long ears', 'striped bouncy ball', 'small friendly toy robot', 'red toy car',
      'golden smiling star', 'wrapped gift box with a ribbon bow', 'yellow rubber duck', 'green friendly alien',
    ],
    out: 'data/craneclaw/prize', w: 1024, h: 1024,
  },
}
