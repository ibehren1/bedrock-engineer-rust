import Markdown, { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import style from './styles.module.css'
import { useMemo, type ReactNode } from 'react'
import LocalImage from '../LocalImage'
import { RemoteImage, TrustedRemoteImage } from '../RemoteImage'
import { FilePathAnchor, FilePathCode } from '../FilePathLink'
import rehypeKatex from 'rehype-katex'
import remarkMath from 'remark-math'
import 'katex/dist/katex.min.css' // `rehype-katex` does not import the CSS for you
import { rehypeHeadingIds } from './slug'
import { rehypeSoftBreaks } from './softBreaks'
import { escapeCurrencyDollars } from './dollarSigns'

type MDProps = {
  children: string | null | undefined
  /** Give headings GitHub-style `id`s (`#26-accounting-…`), for long documents like the guide. */
  headingIds?: boolean
  /**
   * Content that isn't model-written (the changelog, the user's own files): remote images load
   * without a click. Model-written content leaves this off (see `RemoteImage`).
   */
  trustedImages?: boolean
  /** Handles `#…` links (scroll in-page) instead of opening them; the app uses a hash router. */
  onAnchorClick?: (id: string) => void
}

type AnchorProps = {
  href?: string
  title?: string
  children?: React.ReactNode
}

type CodeProps = {
  className?: string
  children?: React.ReactNode
}

type ImgProps = {
  src?: string
  alt?: string
  className?: string
}

const MD = (props: MDProps) => {
  const { headingIds, onAnchorClick, trustedImages } = props
  const components: Partial<Components> = useMemo(() => {
    return {
      // Links and inline code naming a project file open it in the chat's Files panel
      // (only inside ChatPage, which provides FilesPanelContext; plain elsewhere).
      // Wide tables scroll inside their own box instead of widening the whole transcript.
      table: ({ children }: { children?: ReactNode }) => (
        <div className={style.tableScroll}>
          <table>{children}</table>
        </div>
      ),
      a: ({ href, title, children }: AnchorProps) =>
        onAnchorClick && href?.startsWith('#') ? (
          <a
            href={href}
            title={title}
            onClick={(e) => {
              e.preventDefault()
              onAnchorClick(decodeURIComponent(href.slice(1)))
            }}
          >
            {children}
          </a>
        ) : (
          <FilePathAnchor href={href} title={title}>
            {children}
          </FilePathAnchor>
        ),
      code: ({ className, children }: CodeProps) => {
        const text = String(children ?? '')
        // Fenced blocks carry a language class or span lines; only inline code is a candidate.
        if (className || text.includes('\n')) return <code className={className}>{children}</code>
        return <FilePathCode text={text}>{children}</FilePathCode>
      },
      img: ({ src, alt, ...props }: ImgProps) => {
        // Check if it's a remote URL (has a valid protocol)
        const isRemoteUrl = (() => {
          if (!src) return false
          try {
            const url = new URL(src)
            return ['http:', 'https:', 'data:', 'blob:'].includes(url.protocol)
          } catch {
            // If URL parsing fails, it's likely a local path
            return false
          }
        })()

        if (isRemoteUrl) {
          const remote = !!src && /^https?:/i.test(src)
          if (remote && !trustedImages) return <RemoteImage src={src} alt={alt} {...props} />
          if (remote) return <TrustedRemoteImage src={src} alt={alt} {...props} />
          return <img src={src} alt={alt} {...props} />
        }

        // Treat everything else as local path
        return <LocalImage src={src || ''} alt={alt || ''} {...props} />
      }
    }
  }, [onAnchorClick, trustedImages])
  const rehypePlugins = useMemo(
    () =>
      headingIds
        ? [rehypeKatex, rehypeSoftBreaks, rehypeHeadingIds]
        : [rehypeKatex, rehypeSoftBreaks],
    [headingIds]
  )

  return (
    // react-markdown 10 no longer takes className; this is the wrapper it used to render.
    <div className={style.reactMarkDown}>
      <Markdown
        remarkPlugins={[[remarkGfm, { singleTilde: false }], [remarkMath]]}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {props.children && escapeCurrencyDollars(props.children)}
      </Markdown>
    </div>
  )
}

export default MD
