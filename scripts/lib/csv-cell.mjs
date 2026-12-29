/**
 * One CSV cell for the offline King reports, safe to open in a spreadsheet. A spreadsheet reads text that
 * starts with `=`, `+`, `-` or `@` (also full width, also after whitespace), or with a tab, carriage return or line feed,
 * as a formula, whatever the CSV quoting says. Such text gets a leading apostrophe, so the CSV cell differs from
 * the JSON report by exactly that character. Numbers and booleans are written as they are. The files are
 * comma-separated: a spreadsheet told to split on `;` instead is not covered.
 */
export function csvCell(value) {
  let text = String(value ?? '');
  if (typeof value === 'string' && /^(?:[\t\r\n]|\s*[=+\-@＝＋－＠])/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
