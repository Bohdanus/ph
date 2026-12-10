const SECRET_TEXT = /\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g;

/** Redact common credential forms before CI evidence is displayed or persisted. */
export function redactEvidence(text) {
  return String(text)
    .replace(SECRET_TEXT, '[REDACTED_TOKEN]')
    .replace(/(authorization\s*:\s*(?:bearer|token)\s+)[^\s]+/gi, '$1[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]')
    .replace(
      /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|password|secret)["']?\s*[:=]\s*["']?)[^\s"'`,;}]+/gi,
      '$1[REDACTED]'
    );
}
