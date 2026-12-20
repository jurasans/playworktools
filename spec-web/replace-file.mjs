import { rename } from 'node:fs/promises'

// Windows refuses to rename over a file another process has open (server, container or runner reading it), so wait and try again.
export async function replaceFile(tmp, file, tries = 20) {
  for (let i = 1; ; i++) {
    try { return await rename(tmp, file) } catch (err) {
      if (i >= tries || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err
      await new Promise((r) => setTimeout(r, Math.min(500, 25 * i)))
    }
  }
}
