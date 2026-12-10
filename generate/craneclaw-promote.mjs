#!/usr/bin/env node
// Crane Claw picks -> public/images/craneclaw. Usage: node craneclaw-promote.mjs [--dry-run]
import { promoteSet } from './art-promote.mjs'

await promoteSet('craneclaw')
