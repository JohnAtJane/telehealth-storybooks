const SECRET_QUERY_PARAM = /\b(eventClaim|token|roomKey)=[^&\s"'\\]*/g
const JWT = /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g
const TEMP_WORKTREE_PREFIX = /(?:\/private)?\/var\/folders\/[^/\s"]+\/[^/\s"]+\/T\/+tsb-e2e\.[A-Za-z0-9]+/g

export function redactEvidence(text: string): string {
  return text
    .replace(SECRET_QUERY_PARAM, '$1=REDACTED')
    .replace(JWT, 'REDACTED')
    .replace(TEMP_WORKTREE_PREFIX, '<tmp>')
}
