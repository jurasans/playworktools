/**
 * The prompt a generation job sends to the model. The runners record it on the job when they start; spec-web shows that, or rebuilds it
 * for a job that has not run yet (or ran before prompts were recorded).
 */
import { readImageQueue } from './images-lib.mjs'
import { readQueue } from './audio-lib.mjs'
import { buildPrompt } from './audio-prompt.mjs'
import { composePrompt } from '../generate/spacechase-prompts.mjs'

// The job's own wording: notes that say what to leave out go to the negative prompt, the rest is extra wording.
export function imageWording(job) {
  if (typeof job.promptOverride === 'string' && job.promptOverride.trim()) return { positive: job.promptOverride.trim().slice(0, 600), negative: '' }
  if (typeof job.extraPositive === 'string' || typeof job.extraNegative === 'string') return { positive: (job.extraPositive || '').slice(0, 600), negative: (job.extraNegative || '').slice(0, 600) }
  const notes = [job.feedbackSnapshot, ...(job.candidateFeedback || []).map((c) => c.feedback)].filter(Boolean).join('. ')
  const p = composePrompt(job.group, job.subject, notes)
  return { positive: p.extraPositive.slice(0, 600), negative: p.extraNegative.slice(0, 600) }
}

export function imagePrompt(job) {
  const p = composePrompt(job.group, job.subject, '', imageWording(job))
  return { positive: p.positive, negative: p.negative }
}

export const audioRewrite = (job) => (job.extraSource === 'claude' ? { positive: job.extraPositive || '', negative: job.extraNegative || '' } : null)
export const fullAudioPrompt = (p) => ({ positive: p.template.replaceAll('{{VAR}}', p.desc), negative: p.negative })

export async function jobPrompt(kind, id) {
  const q = kind === 'image' ? await readImageQueue() : await readQueue()
  const job = q.jobs.find((j) => j.id === id)
  if (!job) return null
  if (job.prompt) return { ...job.prompt, recorded: true }
  try {
    return { ...(kind === 'image' ? imagePrompt(job) : fullAudioPrompt(buildPrompt(job, audioRewrite(job)))), recorded: false }
  } catch (e) { return { error: e.message } }
}
