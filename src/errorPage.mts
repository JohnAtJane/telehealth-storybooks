import type { RouteError } from './route.mts'
import { localStackUrl, stackUrl } from './slug.mts'
import type { Stack } from './state.mts'

export type PageError = RouteError | 'upstream-unreachable'

const HTML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => HTML_ENTITIES[char])

function headline(error: PageError, slug: string | null): string {
  const name = slug ? `<code>${escapeHtml(slug)}</code>` : 'this host'
  switch (error) {
    case 'unknown-slug':
      return `No stack for ${name}`
    case 'no-origin':
      return 'Cannot tell which stack this request belongs to'
    case 'upstream-unreachable':
      return `Stack ${name} is not responding`
  }
}

function hint(error: PageError): string {
  switch (error) {
    case 'unknown-slug':
      return 'Run <code>tsb start</code> in its worktree, or pick a running stack below.'
    case 'no-origin':
      return 'Open a stack through one of its URLs below.'
    case 'upstream-unreachable':
      return 'Its dev server may still be starting or may have crashed. Run <code>tsb start</code> in its worktree to restart it.'
  }
}

function stackList(stacks: Stack[] | null, port: number): string {
  if (stacks === null) return '<p>Run <code>tsb ls</code> to list running stacks.</p>'
  if (stacks.length === 0) return '<p>No stacks are running.</p>'
  const items = stacks
    .map(({ slug, storybookPort }) => {
      const url = `${stackUrl(escapeHtml(slug), port)}/`
      const localUrl = `${localStackUrl(storybookPort)}/`
      return `<li><a href="${url}">${escapeHtml(slug)}</a> (<a href="${localUrl}">${localUrl}</a>)</li>`
    })
    .join('')
  return `<p>Running stacks:</p><ul>${items}</ul>`
}

export function errorPage(error: PageError, slug: string | null, stacks: Stack[] | null, port = 9000): string {
  const title = headline(error, slug)
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>tsb: ${title.replace(/<[^>]+>/g, '')}</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; line-height: 1.5">
<h1>${title}</h1>
<p>${hint(error)}</p>
${stackList(stacks, port)}
</body>
</html>
`
}
