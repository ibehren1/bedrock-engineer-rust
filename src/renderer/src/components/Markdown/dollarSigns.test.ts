import { escapeCurrencyDollars as esc } from './dollarSigns'

describe('escapeCurrencyDollars', () => {
  it('escapes dollar amounts that would pair up as math', () => {
    expect(esc('$200 in Bedrock vs. a $200/month subscription')).toBe(
      '\\$200 in Bedrock vs. a \\$200/month subscription'
    )
    expect(esc('I assumed **Ultra at $200/month**. Or $200 of AWS credits.')).toBe(
      'I assumed **Ultra at \\$200/month**. Or \\$200 of AWS credits.'
    )
    expect(esc('between $5-$10 per day')).toBe('between \\$5-\\$10 per day')
    expect(esc('costs $1,000.50 and $0.25')).toBe('costs \\$1,000.50 and \\$0.25')
    expect(esc('A lone $ sign')).toBe('A lone \\$ sign')
  })

  it('keeps inline math', () => {
    expect(esc('Let $x^2 + y^2 = r^2$ hold.')).toBe('Let $x^2 + y^2 = r^2$ hold.')
    expect(esc('There are $2^n$ subsets.')).toBe('There are $2^n$ subsets.')
    expect(esc('$a$ and $b$')).toBe('$a$ and $b$')
    expect(esc('Price $5, formula $x$')).toBe('Price \\$5, formula $x$')
  })

  it('keeps display math, escaped dollars and code', () => {
    expect(esc('$$\nE = mc^2\n$$')).toBe('$$\nE = mc^2\n$$')
    expect(esc('$$a$$ costs $5')).toBe('$$a$$ costs \\$5')
    expect(esc('already \\$5 and $6')).toBe('already \\$5 and \\$6')
    expect(esc('run `echo $HOME $PATH` for $5')).toBe('run `echo $HOME $PATH` for \\$5')
    expect(esc('```sh\necho $1 $2\n```\nthen $3')).toBe('```sh\necho $1 $2\n```\nthen \\$3')
    expect(esc('text\n\n    echo $1 $2\n')).toBe('text\n\n    echo $1 $2\n')
  })

  it('pairs within a paragraph only', () => {
    expect(esc('$x\n\ny$')).toBe('\\$x\n\ny\\$')
    expect(esc('$x\ny$')).toBe('$x\ny$')
  })

  it('leaves text without dollar signs alone', () => {
    const text = 'Nothing to see here.'
    expect(esc(text)).toBe(text)
  })
})
