/**
 * Keeps dollar amounts from turning into inline math.
 *
 * remark-math reads every single `$` as a math delimiter, so "costs $200 in Bedrock vs. a
 * $200/month plan" renders the text between the two `$` as a KaTeX formula. This applies
 * Pandoc's rule for `$…$` before the markdown is parsed: an opening `$` must be followed by a
 * non-space character, and a closing `$` must be preceded by a non-space character and not be
 * followed by a digit. An opener pairs only with the next `$` in its paragraph. A `$` that
 * doesn't pair up under that rule is escaped as `\$`, so it renders as a plain dollar sign.
 * Real math (`$x^2$`, `$2^n$`) keeps working.
 *
 * Code is left alone: fenced and indented code blocks and inline code spans pass through
 * untouched, and so do `$$…$$` display math and dollar signs that are already escaped.
 */
export function escapeCurrencyDollars(markdown: string): string {
  if (!markdown.includes('$')) return markdown
  const lines = markdown.split('\n')
  const out: string[] = []
  let paragraph: string[] = []
  let fence: string | null = null

  const flush = (): void => {
    if (paragraph.length) out.push(...escapeParagraph(paragraph.join('\n')).split('\n'))
    paragraph = []
  }

  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence !== null) {
      out.push(line)
      // A closing fence is the same character, at least as long, with nothing after it.
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) {
        if (line.trim() === fenceMatch[1]) fence = null
      }
      continue
    }
    if (fenceMatch) {
      flush()
      fence = fenceMatch[1]
      out.push(line)
      continue
    }
    if (line.trim() === '') {
      flush()
      out.push(line)
      continue
    }
    // An indented code block can only start after a blank line (it can't interrupt a paragraph).
    if (paragraph.length === 0 && /^( {4}|\t)/.test(line)) {
      out.push(line)
      continue
    }
    paragraph.push(line)
  }
  flush()
  return out.join('\n')
}

/** Escape the unpaired dollar signs in one paragraph (no blank lines, no code fences). */
function escapeParagraph(text: string): string {
  // Indexes of the single `$` that are candidates, outside code spans and `$$` runs.
  const dollars: number[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') {
      const run = /^`+/.exec(text.slice(i))![0]
      const close = text.indexOf(run, i + run.length)
      // A code span ends at the next backtick run of the same length; unmatched backticks are text.
      if (close !== -1 && text[close + run.length] !== '`') {
        i = close + run.length
        continue
      }
      i += run.length
      continue
    }
    if (ch === '$') {
      const run = /^\$+/.exec(text.slice(i))![0]
      if (run.length === 1) dollars.push(i)
      i += run.length
      continue
    }
    i++
  }
  if (dollars.length === 0) return text

  const isSpace = (c: string | undefined): boolean => c === undefined || /\s/.test(c)
  const escape = new Set<number>()
  let k = 0
  while (k < dollars.length) {
    const open = dollars[k]
    let closeAt = -1
    // An opener pairs only with the very next `$`: if that one can't close, the opener is a plain
    // dollar sign (so "$5, formula $x$" keeps `$x$` as math instead of "5, formula $x").
    const next = dollars[k + 1]
    if (
      next !== undefined &&
      !isSpace(text[open + 1]) &&
      !isSpace(text[next - 1]) &&
      !/\d/.test(text[next + 1] ?? '')
    ) {
      closeAt = k + 1
    }
    if (closeAt === -1) {
      escape.add(open)
      k++
    } else {
      k = closeAt + 1
    }
  }

  let result = ''
  let last = 0
  for (const pos of [...escape].sort((a, b) => a - b)) {
    result += text.slice(last, pos) + '\\$'
    last = pos + 1
  }
  return result + text.slice(last)
}
