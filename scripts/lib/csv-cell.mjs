/**
 * One CSV cell for the offline King reports, safe to open in a spreadsheet. A spreadsheet reads text that
 * starts with `=`, `+`, `-` or `@` (also full width, also after whitespace), or with a tab or carriage return,
 * as a formula, whatever the CSV quoting says. Such text gets a leading apostrophe, so the CSV cell differs from
 * the JSON report by exactly that character. Numbers and booleans are written as they are.
 */
export function csvCell(value) {
  let text = String(value ?? '');
  if (typeof value === 'string' && /^(?:[\t\r]|\s*[=+\-@＝＋－＠])/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
