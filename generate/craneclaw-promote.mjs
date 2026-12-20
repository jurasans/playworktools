#!/usr/bin/env node
// Crane Claw picks -> public/images/craneclaw. Usage: node craneclaw-promote.mjs --force [--dry-run]
import { promoteSet } from './art-promote.mjs'

// The game uses programmer art by the owner's decision (2026-12-13); --force stops an agent from shipping the old picks by accident.
if (!process.argv.includes('--force')) {
  console.error('Crane Claw uses programmer art (docs/spec/games.md, Crane Claw). Pass --force only if a person decided to bring the art back.')
  process.exit(1)
}
await promoteSet('craneclaw')
