#!/usr/bin/env node
/**
 * Manual translation CLI. The translation itself is written by the Claude run that changed the English; this only finds what
 * is new or stale and saves it through manual-lib (same validation as the spec-web tab). No model is called from here.
 *   node tools/i18n/manual-translate.mjs sync [--check]       what is pending per language (--check exits 1 when anything is)
 *   node tools/i18n/manual-translate.mjs export <out.json>    pending items, English once, with the UI labels to reuse
 *   node tools/i18n/manual-translate.mjs apply <in.json>      save the same items with "text": { "<lang>": "..." } filled in
 *   node tools/i18n/manual-translate.mjs progress             per-language done/total
 * --lang fr limits sync/export to one language; --prune (export) drops articles English no longer has.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as lib from '../spec-web/manual-lib.mjs'
import { parseGrid, LOC_REL } from '../spec-web/loc-lib.mjs'

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..')
const [cmd = 'help', ...rest] = process.argv.slice(2)
const flag = (n) => {
  const i = rest.indexOf('--' + n)
  if (i < 0) return undefined
  return rest[i + 1] == null || rest[i + 1].startsWith('--') ? true : rest[i + 1]
}
const langs = () => (!flag('lang') || flag('lang') === 'all' ? lib.MANUAL_LANGS : [flag('lang')])
const pendingOf = (plan) => plan.articles.reduce((k, a) => k + a.sections.length + (a.titleTodo ? 1 : 0), 0) + plan.groups.length

/** The **bold** labels of one section with the exact wording the app shows, so the manual matches the screen. */
function labelsFor(grid, lang, text) {
  const en = grid.header.indexOf('en'), col = grid.header.indexOf(lang)
  const out = {}
  for (const [, label] of text.matchAll(/\*\*([^*\n]+)\*\*/g)) {
    const row = grid.rows.find((r) => r[en]?.trim() === label.trim())
    if (row?.[col]) out[label] = row[col].trim()
  }
  return out
}

if (cmd === 'progress') {
  for (const l of lib.MANUAL_LANGS) {
    const ov = (await lib.overview(ROOT, l)).articles
    const secs = ov.reduce((n, a) => n + a.done, 0), tot = ov.reduce((n, a) => n + a.total, 0)
    console.log(`${l}: ${ov.filter((a) => a.published).length}/${ov.length} articles live, ${secs}/${tot} sections`)
  }
} else if (cmd === 'sync') {
  let pending = 0
  for (const lang of langs()) {
    const plan = await lib.syncPlan(ROOT, lang)
    pending += pendingOf(plan)
    console.log(`${lang}: ${pendingOf(plan)} item(s) to translate (${plan.articles.length} articles, ${plan.groups.length} chapters, ${plan.moved} re-indexed${plan.orphans.length ? ', orphans: ' + plan.orphans.join(',') : ''})`)
    for (const a of plan.articles) console.log(`  ${a.slug}: ${a.titleTodo ? 'title ' : ''}sections [${a.sections.join(',')}]`)
  }
  if (flag('check') && pending) process.exit(1)
} else if (cmd === 'export' && rest[0]) {
  const list = await lib.loadEnglish(ROOT)
  const grid = parseGrid(await readFile(resolve(ROOT, LOC_REL), 'utf8'))
  const items = new Map()
  const add = (key, base, lang) => {
    const it = items.get(key) ?? items.set(key, { ...base, langs: [], labels: {}, text: {} }).get(key)
    it.langs.push(lang)
    const labels = labelsFor(grid, lang, base.en)
    if (Object.keys(labels).length) it.labels[lang] = labels
  }
  for (const lang of langs()) {
    // Realign first: section ids are English positions, so stored text must move before anything is saved over an index.
    await lib.applyRealign(ROOT, lang, { prune: !!flag('prune') })
    const plan = await lib.syncPlan(ROOT, lang)
    for (const group of plan.groups) add(`g:${group}`, { kind: 'group', group, en: group }, lang)
    for (const a of plan.articles) {
      const en = list.find((x) => x.slug === a.slug)
      if (a.titleTodo) add(`t:${a.slug}`, { kind: 'title', slug: a.slug, en: en.title }, lang)
      for (const id of a.sections) add(`s:${a.slug}:${id}`, { kind: 'section', slug: a.slug, id, en: en.sections.find((x) => x.id === id).text }, lang)
    }
  }
  await writeFile(resolve(rest[0]), JSON.stringify([...items.values()], null, 2) + '\n')
  console.log(`${items.size} item(s) written to ${rest[0]}`)
} else if (cmd === 'apply' && rest[0]) {
  let saved = 0
  const failed = []
  for (const it of JSON.parse(await readFile(resolve(rest[0]), 'utf8'))) {
    for (const lang of it.langs) {
      const where = `${lang} ${it.kind} ${it.slug ?? it.group}${it.id != null ? `[${it.id}]` : ''}`
      const text = it.text?.[lang]
      if (!text?.trim()) { failed.push(`${where}: no text`); continue }
      try {
        if (it.kind === 'group') await lib.saveGroup(ROOT, lang, it.group, text)
        else if (it.kind === 'title') await lib.saveTitle(ROOT, lang, it.slug, text)
        else await lib.saveSection(ROOT, lang, it.slug, it.id, text)
        saved++
      } catch (e) { failed.push(`${where}: ${e.message}`) }
    }
  }
  console.log(`saved ${saved}${failed.length ? `, failed ${failed.length}:\n  ${failed.join('\n  ')}` : ''}`)
  if (failed.length) process.exit(1)
} else {
  console.log('Usage: sync [--check] | export <out.json> [--prune] | apply <in.json> | progress   (--lang x|all)')
}
