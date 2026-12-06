/** Masks things that look like secrets before any text leaves for a chat. */
const RULES = [
  [/Bearer\s+[A-Za-z0-9._~+/-]{16,}=*/g, 'Bearer [redacted]'],
  [/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g, '[redacted-token]'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, '[redacted-token]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted-key]'],
  [/(:\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[redacted]@'],
  [/\b(password|passwd|pwd|secret|token|api[_-]?key)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1$2[redacted]'],
];

export function redact(text) {
  return RULES.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), String(text));
}

export function clip(text, max) {
  const value = String(text).trim();
  return value.length <= max ? value : `${value.slice(0, max - 20).trimEnd()}\n[cut for length]`;
}
