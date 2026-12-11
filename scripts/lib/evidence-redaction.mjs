const SECRET_TEXT = /\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g;
const JWE_TEXT =
  /\beyJ[A-Za-z0-9_-]+={0,2}\.(?:[A-Za-z0-9_-]*={0,2})\.(?:[A-Za-z0-9_-]*={0,2})\.(?:[A-Za-z0-9_-]*={0,2})\.(?:[A-Za-z0-9_-]*={0,2})(?![A-Za-z0-9_.-])/g;
const JWT_TEXT = /\beyJ[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}(?![A-Za-z0-9_.-])/g;
const SECRET_KEY_VALUE =
  /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|x-github-token|github[_-]?token|token|password|secret)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\{[^\r\n]*|\[[^\r\n]*|(?:[^,\r\n;]|,(?!\s*[A-Za-z_][A-Za-z0-9_-]*\s*=)|;(?!\s*(?:[A-Za-z_][A-Za-z0-9_-]*\s*=|authorization\s*:)))+)/gi;
const JSON_AUTHORIZATION_FIELD =
  /((["'])authorization\2\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"'`,;}]+)/gi;
const AUTHORIZATION_ASSIGNMENT =
  /(\bauthorization\s*=\s*)(?:(?:Api-?Key|Bearer|Basic|DPoP|Digest|Negotiate|NTLM|OAuth|Token)\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+))/gi;
const UNKNOWN_AUTHORIZATION_ASSIGNMENT = /(\bauthorization\s*=\s*)([A-Za-z][A-Za-z0-9_-]*)(\s+)([^\r\n]+)/gi;
const AUTHORIZATION_TOKEN_SCHEMES = new Set([
  'api-key',
  'apikey',
  'basic',
  'bearer',
  'dpop',
  'negotiate',
  'ntlm',
  'token',
]);
const AUTHORIZATION_REST_SCHEMES = new Set(['aws4-hmac-sha256', 'digest', 'oauth', 'scram-sha-1', 'scram-sha-256']);
const STRUCTURED_SECRET_VALUE =
  /(?<![A-Za-z0-9_-])(["']?(?:authorization|proxy[_-]?authorization|www[_-]?authenticate|x[_-]?amz[_-]?security[_-]?token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|x[_-]?github[_-]?token|github[_-]?token|token|password|secret)["']?\s*[:=]\s*)([\[{"'])/gi;
const AUTHORIZATION_HEADER =
  /(\bauthorization\s*:\s*)([A-Za-z][A-Za-z0-9_-]*)(\s+)(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^,\s;]+))([^\r\n]*)/gi;
const AUTHORIZATION_LOG_BOUNDARY =
  /^\s*(?:##\[(?:error|warning|notice)\]|(?:FAIL|FATAL|ERROR|WARN(?:ING)?|INFO|DEBUG)\b|[A-Za-z_$][\w$]*(?:Error|Exception):|\d{4}-\d\d-\d\dT|at\s+\S|\[[^\]]+\] › )/i;
const BEARER_CREDENTIAL =
  /(\bBearer[ \t]+)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[A-Za-z0-9._~+\/-]+=*(?:[ \t]+(?!(?:user|username)=)[^\s,;:]+)*)/gi;
const isAuthorizationDiagnostic = (scheme, value) => {
  const normalizedScheme = scheme.toLowerCase();
  const normalizedValue = value.trimStart();
  return (
    (normalizedScheme === 'required' && /^(?:permissions?|scopes?|access)\s*:/i.test(normalizedValue)) ||
    (['missing', 'insufficient'].includes(normalizedScheme) &&
      /^(?:required\s+)?(?:permissions?|scopes?|access)\s*:/i.test(normalizedValue)) ||
    (normalizedScheme === 'permission' && /^denied\b/i.test(normalizedValue)) ||
    (normalizedScheme === 'access' && /^denied\b/i.test(normalizedValue)) ||
    (normalizedScheme === 'denied' && /^(?:by|for|due to|because)\b/i.test(normalizedValue))
  );
};
const redactKeyValue = (match, prefix) => {
  const value = match.slice(prefix.length);
  const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : '';
  return `${prefix}${quote}[REDACTED]${quote}`;
};

function unterminatedStructuredValueEnd(text, start) {
  let lineBreak = text.indexOf('\n', start);
  if (lineBreak < 0) return text.length;

  while (lineBreak >= 0) {
    const lineStart = lineBreak + 1;
    const nextBreak = text.indexOf('\n', lineStart);
    const lineEnd = nextBreak < 0 ? text.length : nextBreak;
    if (AUTHORIZATION_LOG_BOUNDARY.test(text.slice(lineStart, lineEnd).replace(/\r$/, ''))) return lineBreak;
    if (nextBreak < 0) return text.length;
    lineBreak = nextBreak;
  }

  return text.length;
}

function structuredValueEnd(text, start) {
  const first = text[start];
  const stack = [first === '{' ? '}' : ']'];
  let quote = '';
  let escaped = false;

  for (let index = start + 1; index < text.length; index += 1) {
    const character = text[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = '';
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '{' || character === '[') {
      stack.push(character === '{' ? '}' : ']');
    } else if (character === '}' || character === ']') {
      if (stack.pop() !== character) {
        // Keep hiding malformed structured content until a recognizable CI log line starts.
        return unterminatedStructuredValueEnd(text, index);
      }
      if (stack.length === 0) return index + 1;
    }
  }
  // A line that looks like a log message may still be part of a malformed quoted
  // credential. Without a closing quote, fail closed for the rest of the excerpt.
  return quote ? text.length : unterminatedStructuredValueEnd(text, start);
}

function quotedValueEnd(text, start) {
  const quote = text[start];
  let escaped = false;

  for (let index = start + 1; index < text.length; index += 1) {
    const character = text[index];
    if (escaped) escaped = false;
    else if (character === '\\') escaped = true;
    else if (character === quote) return index + 1;
  }

  return text.length;
}

function redactStructuredSecrets(text) {
  let output = '';
  let cursor = 0;
  let match;
  STRUCTURED_SECRET_VALUE.lastIndex = 0;

  while ((match = STRUCTURED_SECRET_VALUE.exec(text))) {
    const valueStart = match.index + match[0].length - 1;
    const valueEnd =
      text[valueStart] === '{' || text[valueStart] === '['
        ? structuredValueEnd(text, valueStart)
        : quotedValueEnd(text, valueStart);
    const opening = text[valueStart];
    const keyQuote = /["']/.exec(match[1])?.[0] ?? (/^\s*authorization\s*[:=]\s*$/i.test(match[1]) ? '"' : '');
    const replacement =
      opening === '{' || opening === '['
        ? keyQuote
          ? `${keyQuote}[REDACTED]${keyQuote}`
          : '[REDACTED]'
        : `${opening}[REDACTED]${opening}`;
    output += `${text.slice(cursor, match.index)}${match[1]}${replacement}`;
    cursor = valueEnd;
    STRUCTURED_SECRET_VALUE.lastIndex = valueEnd;
  }

  return cursor === 0 ? text : output + text.slice(cursor);
}

function redactAuthorizationSuffix(suffix) {
  const parts = suffix.split(/([,;])/);
  let output = '';

  for (let index = 0; index < parts.length; index += 2) {
    const delimiter = parts[index - 1] ?? '';
    const segment = parts[index];
    if (!segment?.trim()) {
      output += `${delimiter}${segment ?? ''}`;
      continue;
    }

    const leading = /^\s*/.exec(segment)[0];
    const trailing = /\s*$/.exec(segment)[0];
    const content = segment.slice(leading.length).trimEnd();
    const safeAttribute = /^(user|username)=([^\s,;]+)(?:\s+(.*))?$/i.exec(content);
    if (safeAttribute) {
      const remainder = safeAttribute[3];
      output += `${delimiter}${leading}${safeAttribute[1]}=${safeAttribute[2]}${remainder ? ' [REDACTED]' : ''}${trailing}`;
      continue;
    }

    const [scheme, ...valueParts] = content.split(/\s+/);
    const value = valueParts.join(' ');
    if (isAuthorizationDiagnostic(scheme, value)) {
      output += `${delimiter}${segment}`;
      continue;
    }

    if (/^[A-Za-z][A-Za-z0-9_-]*=[^\s]+$/.test(content)) {
      output += `${delimiter}${leading}${content.slice(0, content.indexOf('=') + 1)}[REDACTED]${trailing}`;
      continue;
    }

    output += `${delimiter}${leading}${scheme} [REDACTED]${trailing}`;
  }

  return output;
}

/** Redact common credential forms before CI evidence is displayed or persisted. */
export function redactEvidence(text) {
  const source = redactStructuredSecrets(String(text));
  return source
    .replace(SECRET_TEXT, '[REDACTED_TOKEN]')
    .replace(JWE_TEXT, '[REDACTED_JWE]')
    .replace(JSON_AUTHORIZATION_FIELD, redactKeyValue)
    .replace(AUTHORIZATION_ASSIGNMENT, redactKeyValue)
    .replace(UNKNOWN_AUTHORIZATION_ASSIGNMENT, (match, prefix, scheme, separator, credentials) => {
      if (isAuthorizationDiagnostic(scheme, credentials)) return match;
      return `${prefix}${scheme}${separator}[REDACTED]`;
    })
    .replace(BEARER_CREDENTIAL, (match, prefix) => {
      const value = match.slice(prefix.length);
      const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : '';
      return `${prefix}${quote}[REDACTED]${quote}`;
    })
    .replace(AUTHORIZATION_HEADER, (match, prefix, scheme, separator, doubleQuoted, singleQuoted, bare, suffix) => {
      const normalizedScheme = scheme.toLowerCase();
      const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : '';
      const credential = doubleQuoted ?? singleQuoted ?? bare;
      if (AUTHORIZATION_TOKEN_SCHEMES.has(normalizedScheme)) {
        const delimiter = suffix.search(/[,;]/);
        const trailing = delimiter < 0 ? '' : redactAuthorizationSuffix(suffix.slice(delimiter));
        return `${prefix}${scheme}${separator}${quote}[REDACTED]${quote}${trailing}`;
      }
      if (AUTHORIZATION_REST_SCHEMES.has(normalizedScheme)) return `${prefix}${scheme} [REDACTED]`;
      if (isAuthorizationDiagnostic(scheme, `${credential ?? ''}${suffix}`)) return match;
      return `${prefix}${scheme}${separator}[REDACTED]`;
    })
    .replace(JWT_TEXT, '[REDACTED_JWT]')
    .replace(SECRET_KEY_VALUE, redactKeyValue);
}
