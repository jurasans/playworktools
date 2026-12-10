#!/usr/bin/env node
// Space Chase picks -> public/images/spacechase. Usage: node spacechase-promote.mjs [--dry-run]
import { promoteSet } from './art-promote.mjs'

await promoteSet('spacechase')
