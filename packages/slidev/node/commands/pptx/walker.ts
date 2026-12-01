import type { RawNode, RawSlide, RawSnapshot, RawStyle, RawSvgShape } from './ir'

/**
 * The one function that runs inside the browser. Invariant: zero free variables.
 * Playwright serializes this function's source and evaluates it where none of this
 * module's imports exist, so everything it needs is nested inside it or passed as a
 * parameter; `walker.test.ts` enforces this mechanically. The type-only import above
 * is erased at compile time and is safe.
 *
 * It extracts facts only a live layout engine can supply and makes no decisions;
 * every judgement lives in `normalize.ts`, where it can be unit-tested.
 */
export function collectSnapshot(options: {
  containerSelector: string
  idAttribute: string
  allowRasterSelectors?: string[]
}): RawSnapshot {
  const STYLE_KEYS = [
    'display',
    'position',
    'zIndex',
    'visibility',
    'opacity',
    'color',
    'backgroundColor',
    'backgroundImage',
    'backgroundSize',
    'backgroundPosition',
    'backgroundClip',
    'backgroundBlendMode',
    'backgroundAttachment',
    'fontFamily',
    'fontSize',
    'fontWeight',
    'fontStyle',
    'textAlign',
    'textDecorationLine',
    'textTransform',
    'letterSpacing',
    'lineHeight',
    'whiteSpace',
    'paddingLeft',
    'paddingRight',
    'borderTopWidth',
    'borderTopStyle',
    'borderTopColor',
    'borderRightWidth',
    'borderRightStyle',
    'borderRightColor',
    'borderBottomWidth',
    'borderBottomStyle',
    'borderBottomColor',
    'borderLeftWidth',
    'borderLeftStyle',
    'borderLeftColor',
    'borderTopLeftRadius',
    'boxShadow',
    'filter',
    'backdropFilter',
    'mixBlendMode',
    'isolation',
    'clipPath',
    'maskImage',
    'transform',
    'scale',
    'rotate',
    'zoom',
    'writingMode',
    'webkitBackgroundClip',
    'top',
    'right',
    'bottom',
    'left',
    'width',
    'height',
    'overflow',
  ] as const

  /** Strips the quotes CSS keeps around a `content` or font family value. */
  const RE_QUOTES = /^["']|["']$/g

  const styles: RawStyle[] = []
  const styleIndex = new Map<string, number>()

  /**
   * Intern a computed style: `getComputedStyle` exposes several hundred properties,
   * so serializing a full style per node turns a snapshot into megabytes crossing
   * the CDP boundary. A few hundred nodes collapse to a few dozen distinct styles.
   */
  function intern(computed: CSSStyleDeclaration): number {
    const record: Record<string, string> = {}
    for (const key of STYLE_KEYS)
      record[key] = computed[key as any] ?? ''
    const key = JSON.stringify(record)
    const existing = styleIndex.get(key)
    if (existing !== undefined)
      return existing
    const index = styles.length
    // Complete by construction: every `RawStyle` key comes from `STYLE_KEYS`.
    styles.push(record as unknown as RawStyle)
    styleIndex.set(key, index)
    return index
  }

  /**
   * Which family a CSS font stack actually resolves to on this machine, measured by
   * rendering a probe string and comparing widths: `document.fonts.check()` returns
   * true for families that do not exist.
   */
  const unplaceablePseudos: string[] = []
  const fontResolution: Record<string, string> = {}
  const probeCanvas = document.createElement('canvas')
  const probeContext = probeCanvas.getContext('2d')!
  const PROBE = 'mmmmmmmmmmlliWWWWWW0Oo'
  const BASES = ['monospace', 'sans-serif', 'serif']
  const baseWidths: Record<string, number> = {}
  for (const base of BASES) {
    probeContext.font = `72px ${base}`
    baseWidths[base] = probeContext.measureText(PROBE).width
  }

  function isAvailable(family: string): boolean {
    for (const base of BASES) {
      probeContext.font = `72px "${family}", ${base}`
      // A missing family falls through to the base, so an identical width
      // against every base means it never took effect.
      if (probeContext.measureText(PROBE).width !== baseWidths[base])
        return true
    }
    return false
  }

  // CSS keywords, not typefaces; naming one in a .pptx makes PowerPoint substitute its default.
  const GENERIC = [
    'system-ui',
    'ui-sans-serif',
    'ui-serif',
    'ui-monospace',
    'ui-rounded',
    'sans-serif',
    'serif',
    'monospace',
    'cursive',
    'fantasy',
    'math',
    'emoji',
    'fangsong',
    'inherit',
    'initial',
    'unset',
  ]

  function resolveStack(stack: string): void {
    if (stack in fontResolution)
      return
    for (const raw of stack.split(',')) {
      const family = raw.trim().replace(RE_QUOTES, '')
      if (!family)
        continue
      if (GENERIC.includes(family.toLowerCase()) || family.charAt(0) === '-')
        continue
      // `@fontsource-variable` names its family "Inter Variable"; the face
      // people actually have installed is "Inter". So the stack is probed
      // under the name the page really registered, and only the name written
      // into the file is stripped. Testing the stripped name first finds
      // nothing whenever the theme ships the font as a webfont and the machine
      // has no static copy, which is the usual case, and the whole deck then
      // falls through to a system face the author never chose.
      const cleaned = family.replace(/\s+Variable$/, '')
      if (isAvailable(family) || isAvailable(cleaned)) {
        fontResolution[stack] = cleaned
        return
      }
    }
    fontResolution[stack] = ''
  }

  /**
   * The nearest painted background color at or above the slide container; themes
   * can put `bg-main` on an ancestor rather than on the container itself.
   */
  function backgroundOf(container: Element): string | undefined {
    // Any fully transparent color ends nothing: matching only the literal
    // `rgba(0, 0, 0, 0)` misses `rgba(255, 255, 255, 0)` and `oklch(... / 0)`.
    // The browser judges, since it accepts syntaxes no parser here does.
    const probe = document.createElement('canvas').getContext('2d')
    let node: Element | null = container
    while (node) {
      const color = getComputedStyle(node).backgroundColor
      if (color && color !== 'transparent') {
        if (!probe)
          return color
        // Painting over an opaque backdrop leaves it untouched only when the color contributes nothing.
        probe.clearRect(0, 0, 1, 1)
        probe.fillStyle = color
        probe.fillRect(0, 0, 1, 1)
        if (probe.getImageData(0, 0, 1, 1).data[3] !== 0)
          return color
      }
      node = node.parentElement
    }
    return undefined
  }

  /**
   * The text an ordinary list marker renders, which the DOM never exposes; ordered
   * lists need the ordinal counted over previous list-item siblings.
   */
  function markerGlyph(el: Element, listStyleType: string): string {
    const BULLETS: Record<string, string> = {
      'disc': '\u2022 ',
      'circle': '\u25E6 ',
      'square': '\u25AA ',
      'disclosure-open': '\u25BE ',
      'disclosure-closed': '\u25B8 ',
    }
    if (listStyleType in BULLETS)
      return BULLETS[listStyleType]

    let ordinal = 1
    let sibling = el.previousElementSibling
    while (sibling) {
      if (getComputedStyle(sibling).display === 'list-item')
        ordinal++
      sibling = sibling.previousElementSibling
    }
    const parent = el.parentElement
    const start = parent && parent.tagName.toUpperCase() === 'OL'
      ? Number(parent.getAttribute('start') || '1')
      : 1
    const value = ordinal + (Number.isFinite(start)
      ? start
      : 1) - 1

    if (listStyleType === 'lower-alpha' || listStyleType === 'lower-latin')
      return `${String.fromCharCode(96 + ((value - 1) % 26) + 1)}. `
    if (listStyleType === 'upper-alpha' || listStyleType === 'upper-latin')
      return `${String.fromCharCode(64 + ((value - 1) % 26) + 1)}. `
    return `${value}. `
  }

  const containers = Array.from(document.querySelectorAll(options.containerSelector))
  const allowedRaster = new Set<Element>()
  for (const selector of options.allowRasterSelectors ?? []) {
    try {
      for (const match of document.querySelectorAll(selector))
        allowedRaster.add(match)
    }
    catch {
      throw new Error(`Invalid PPTX raster selector: ${selector}`)
    }
  }
  const slides: RawSlide[] = []
  let nextId = 0

  for (const container of containers) {
    const containerRect = container.getBoundingClientRect()

    // A print page stacks every slide into one tall viewport; a container not
    // being rendered has a zero-sized rect. `--range` is the caller's filter.
    if (containerRect.width === 0 || containerRect.height === 0)
      continue

    // `003-02` is slide 3, click step 2 (1-based in the id).
    const parts = (container.id || '').split('-')
    const no = Number(parts[0])
    const clickIndex = Number(parts[1]) - 1
    if (!Number.isFinite(no))
      continue

    const nodes: RawNode[] = []

    function relative(rect: DOMRect | { left: number, top: number, width: number, height: number }) {
      return {
        x: rect.left - containerRect.left,
        y: rect.top - containerRect.top,
        w: rect.width,
        h: rect.height,
      }
    }

    function setSvgColors(element: SVGElement): void {
      const style = element.style
      for (const [property, opacity] of [
        ['fill', 'fill-opacity'],
        ['stroke', 'stroke-opacity'],
        ['stop-color', 'stop-opacity'],
        ['flood-color', 'flood-opacity'],
      ]) {
        const color = style.getPropertyValue(property)
        if (!/^(?:color|oklch|oklab|lab|lch|rgba)\(/i.test(color) || !CSS.supports('color', color))
          continue
        probeContext.clearRect(0, 0, 1, 1)
        probeContext.fillStyle = color
        probeContext.fillRect(0, 0, 1, 1)
        const [r, g, b, a] = probeContext.getImageData(0, 0, 1, 1).data
        element.removeAttribute(property)
        style.setProperty(property, `rgb(${r}, ${g}, ${b})`)
        style.setProperty(opacity, String(Number(style.getPropertyValue(opacity) || 1) * a / 255))
      }
    }

    function svgMarkup(el: Element, width: number, height: number): string | undefined {
      if (el.querySelector('foreignObject, script, style, animate, animateTransform, animateMotion, set') || !width || !height)
        return undefined
      const clone = el.cloneNode(true) as SVGSVGElement
      const originals = [
        el,
        ...el.querySelectorAll('*'),
      ]
      const copies = [
        clone,
        ...clone.querySelectorAll('*'),
      ] as SVGElement[]
      const properties = 'color fill fill-opacity fill-rule clip-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset opacity visibility display font-family font-size font-style font-weight text-anchor dominant-baseline paint-order mask mask-image mask-type clip-path filter marker-start marker-mid marker-end stop-color stop-opacity flood-color flood-opacity vector-effect transform transform-origin transform-box'.split(' ')
      for (const [index, original] of originals.entries()) {
        const copy = copies[index]
        const computed = getComputedStyle(original)
        copy.removeAttribute('style')
        for (const attr of [...copy.attributes]) {
          if (attr.name.startsWith('on'))
            copy.removeAttribute(attr.name)
          if (attr.localName === 'href' && !/^(?:#|data:image\/)/i.test(attr.value))
            return undefined
        }
        for (const property of properties) {
          if (index === 0 && property.startsWith('transform'))
            continue
          const value = computed.getPropertyValue(property)
          if (!value)
            continue
          const portable = value.replace(/url\(["']?([^"')]+)["']?\)/g, (match, url: string) =>
            url.startsWith(`${document.URL}#`)
              ? `url(#${url.split('#').at(-1)})`
              : match)
          if (/url\(["']?(?![#"']|data:image\/)/i.test(portable))
            return undefined
          copy.style.setProperty(property, portable)
        }
        setSvgColors(copy)
      }
      clone.setAttribute('width', String(width))
      clone.setAttribute('height', String(height))
      return new XMLSerializer().serializeToString(clone)
    }

    function rotatedBox(el: Element, css: CSSStyleDeclaration): RawNode['rotatedBox'] {
      if (!css.transform?.startsWith('matrix(') || el.childNodes.length || !(el instanceof HTMLElement)
        || el instanceof HTMLImageElement || css.boxShadow !== 'none' || css.backgroundImage !== 'none'
        || css.rotate !== 'none' || css.scale !== 'none') {
        return undefined
      }
      const [a, b, c, d] = css.transform.slice(7, -1).split(',').map(Number)
      if (!b || Math.abs(a - d) > 0.00001 || Math.abs(b + c) > 0.00001 || Math.abs(Math.hypot(a, b) - 1) > 0.00001)
        return undefined
      const borderWidths = [
        css.borderTopWidth,
        css.borderRightWidth,
        css.borderBottomWidth,
        css.borderLeftWidth,
      ]
      if (!borderWidths.every(width => width === borderWidths[0])
        || new Set([
          css.borderTopColor,
          css.borderRightColor,
          css.borderBottomColor,
          css.borderLeftColor,
        ]).size > 1
        || new Set([
          css.borderTopStyle,
          css.borderRightStyle,
          css.borderBottomStyle,
          css.borderLeftStyle,
        ]).size > 1) {
        return undefined
      }
      return { width: el.offsetWidth, height: el.offsetHeight, degrees: (Math.atan2(b, a) * 180 / Math.PI + 360) % 360 }
    }

    function measurePseudo(el: Element, id: number, which: '::before' | '::after', opacity: number): RawNode | undefined {
      const pseudo = getComputedStyle(el, which)
      if (!pseudo.content || ['none', 'normal'].includes(pseudo.content) || pseudo.display === 'none'
        || pseudo.visibility === 'hidden' || Number(pseudo.opacity) === 0) {
        return undefined
      }
      const fail = () => {
        unplaceablePseudos.push(`slide ${no}, element ${id} (${el.tagName.toLowerCase()}${which})`)
        return undefined
      }
      if (!(el instanceof HTMLElement) || !/^"[^"]*"$/.test(pseudo.content))
        return fail()
      const text = pseudo.content.slice(1, -1)
      const probe = document.createElement('span')
      for (const key of Array.from(pseudo))
        probe.style.setProperty(key, pseudo.getPropertyValue(key))
      probe.style.setProperty('content', 'normal')
      probe.textContent = text
      const sheet = document.createElement('style')
      sheet.textContent = `[${options.idAttribute}="${id}"]${which}{content:none!important}`
      const root = el.getRootNode()
      const attach = root instanceof ShadowRoot
        ? root
        : document.head
      try {
        attach.append(sheet)
        if (which === '::before')
          el.prepend(probe)
        else
          el.append(probe)
        const style = intern(getComputedStyle(probe))
        const box = probe.getBoundingClientRect()
        if (!box.width || !box.height)
          return fail()
        return {
          id: nextId++,
          parent: id,
          tag: which.toUpperCase(),
          style,
          rect: relative(box),
          pageRect: {
            x: box.left + window.scrollX,
            y: box.top + window.scrollY,
            w: box.width,
            h: box.height,
          },
          text,
          opacity: opacity * Number(probe.style.opacity || 1),
          measuredPseudo: true,
        }
      }
      finally {
        probe.remove()
        sheet.remove()
      }
    }

    function walk(node: Node, parent: number, fromShadowRoot: boolean, inheritedOpacity: number): void {
      if (node.nodeType === 3) {
        const text = node.textContent ?? ''
        // A whitespace-only node can hold the only space between two inline
        // elements; kept when it occupies a line box, ignored when collapsed.
        if (!text)
          return
        const range = document.createRange()
        range.selectNodeContents(node)
        const rects = Array.from(range.getClientRects())
        range.detach()
        // A rect-less node still matters twice over: inside `white-space: pre`
        // a newline is the only record of where a line ends, and a
        // whitespace-only node is the only record that two inline elements are
        // separated at all. Chromium reports no rect for the space between two
        // inline-blocks, and without it `<kbd>shift</kbd> <kbd>space</kbd>`
        // came out as "shiftspace".
        if (!rects.length) {
          if (text.trim())
            return
          nodes.push({
            id: nextId++,
            parent,
            tag: '#text',
            style: -1,
            rect: { x: 0, y: 0, w: 0, h: 0 },
            glyphRects: [],
            text,
          })
          return
        }
        // Glyph rects, not the element box: positioned from the element rect the text lands offset and re-wraps.
        const bounds = {
          left: Math.min(...rects.map(r => r.left)),
          top: Math.min(...rects.map(r => r.top)),
          width: Math.max(...rects.map(r => r.right)) - Math.min(...rects.map(r => r.left)),
          height: Math.max(...rects.map(r => r.bottom)) - Math.min(...rects.map(r => r.top)),
        }
        nodes.push({
          id: nextId++,
          parent,
          tag: '#text',
          style: -1,
          rect: relative(bounds),
          glyphRects: rects.map(relative),
          text,
          // A text node inherits the compounded opacity; without it a greyed paragraph exports solid.
          ...(inheritedOpacity < 1
            ? { opacity: inheritedOpacity }
            : {}),
        })
        return
      }

      if (node.nodeType !== 1)
        return

      const el = node as Element
      const id = nextId++
      const computed = getComputedStyle(el)

      // `visibility: hidden` and `opacity: 0` still have boxes: a not-yet-revealed
      // v-click element sits at opacity 0 and would export onto every click step.
      if (computed.display === 'none' || computed.visibility === 'hidden' || computed.clipPath === 'inset(50%)')
        return
      const own = Number(computed.opacity)
      // CSS `opacity` does not inherit, and DrawingML has no group opacity to stand
      // in for a wrapper's, so it is compounded here while the tree is available.
      const effectiveOpacity = inheritedOpacity * (Number.isFinite(own)
        ? own
        : 1)
      if (effectiveOpacity === 0)
        return

      el.setAttribute(options.idAttribute, String(id))
      resolveStack(computed.fontFamily)

      const box = el.getBoundingClientRect()
      const record: RawNode = {
        id,
        parent,
        tag: el.tagName.toUpperCase(),
        style: intern(computed),
        rect: relative(box),
        // Document coordinates too: an element overflowing the slide is
        // captured as a page clip, which needs a page-space rectangle.
        pageRect: {
          x: box.left + window.scrollX,
          y: box.top + window.scrollY,
          w: box.width,
          h: box.height,
        },
      }
      if (effectiveOpacity < 1)
        record.opacity = effectiveOpacity
      if (el.getAttribute('data-slidev-pptx-raster') !== null || allowedRaster.has(el))
        record.allowRaster = true
      record.rotatedBox = rotatedBox(el, computed)
      if (record.tag === 'SVG') {
        if (!computed.transform || computed.transform === 'none' || /^matrix\([\d.]+, 0, 0, [\d.]+, /.test(computed.transform))
          record.svgMarkup = svgMarkup(el, box.width, box.height)
        const shapes: RawSvgShape[] = []
        let supported = true
        const measureSvg = (element: Element, opacity: number): void => {
          const tag = element.tagName.toUpperCase()
          if (['DEFS', 'TITLE', 'DESC'].includes(tag))
            return
          const css = getComputedStyle(element)
          if (css.display === 'none' || css.visibility === 'hidden' || Number(css.opacity) === 0)
            return
          let solidStroke = !css.strokeDasharray || css.strokeDasharray === 'none'
          const geometry = element as SVGGeometryElement
          if (!solidStroke && typeof geometry.getTotalLength === 'function' && Number.parseFloat(css.strokeDashoffset) === 0) {
            // Rough Notation reveals a line with one dash as long as its path.
            // At offset zero the final state is a solid stroke, not a dashed one.
            const firstDash = css.strokeDasharray.split(/[\s,]+/)[0]
            const length = Number(element.getAttribute('pathLength')) || geometry.getTotalLength()
            solidStroke = !firstDash.includes('%') && Number.parseFloat(firstDash) + 0.001 >= length
          }
          // Group compositing, clipping, paint servers and stroke effects need
          // separate support. Reject the whole SVG rather than lose a part.
          if ((css.filter && css.filter !== 'none')
            || (css.clipPath && css.clipPath !== 'none')
            || (css.maskImage && css.maskImage !== 'none')
            || (css.mixBlendMode && css.mixBlendMode !== 'normal')
            || !solidStroke
            || (css.stroke !== 'none' && css.strokeLinecap !== 'butt')
            || (css.stroke !== 'none' && css.strokeLinejoin !== 'miter')
            || (css.markerStart && css.markerStart !== 'none')
            || (css.markerMid && css.markerMid !== 'none')
            || (css.markerEnd && css.markerEnd !== 'none')
            || css.fillRule === 'evenodd'
            || (css.vectorEffect && css.vectorEffect !== 'none')) {
            supported = false
            return
          }
          const alpha = opacity * Number(css.opacity || 1)
          if (tag === 'SVG' || tag === 'G') {
            // Multiple translucent children need true group opacity, not per-shape alpha.
            if (Number(css.opacity) < 1 && element.children.length > 1)
              supported = false
            for (const child of Array.from(element.children))
              measureSvg(child, alpha)
            return
          }
          if (![
            'PATH',
            'RECT',
            'CIRCLE',
            'ELLIPSE',
            'LINE',
            'POLYLINE',
            'POLYGON',
          ].includes(tag)) {
            supported = false
            return
          }
          const matrix = (element as SVGGraphicsElement).getScreenCTM()
          if (!matrix) {
            supported = false
            return
          }
          // Do not discard clipping established by any enclosing SVG viewport.
          const bounds = element.getBoundingClientRect()
          let ancestor = element.parentElement
          while (ancestor && ancestor !== el.parentElement) {
            if (ancestor.tagName.toUpperCase() === 'SVG' && getComputedStyle(ancestor).overflow !== 'visible') {
              const viewport = ancestor.getBoundingClientRect()
              if (bounds.left < viewport.left || bounds.top < viewport.top || bounds.right > viewport.right || bounds.bottom > viewport.bottom)
                supported = false
            }
            ancestor = ancestor.parentElement
          }
          const attributes: Record<string, string> = {}
          for (const attr of Array.from(element.attributes))
            attributes[attr.name] = attr.value
          // Resolve CSS geometry and SVG units in the browser, not with parseFloat.
          for (const key of [
            'x',
            'y',
            'width',
            'height',
            'rx',
            'ry',
            'cx',
            'cy',
            'r',
            'x1',
            'x2',
            'y1',
            'y2',
          ]) {
            const length = (element as any)[key]?.baseVal
            if (length && typeof length.value === 'number')
              attributes[key] = String(length.value)
          }
          shapes.push({
            tag,
            attributes,
            matrix: [
              matrix.a,
              matrix.b,
              matrix.c,
              matrix.d,
              matrix.e - containerRect.left,
              matrix.f - containerRect.top,
            ],
            fill: css.fill,
            stroke: css.stroke,
            strokeWidth: Number.parseFloat(css.strokeWidth),
            opacity: alpha,
            fillOpacity: Number(css.fillOpacity),
            strokeOpacity: Number(css.strokeOpacity),
          })
        }
        measureSvg(el, inheritedOpacity)
        if (supported)
          record.svg = shapes
      }
      // An inline box that wraps paints once per line, so backgrounds belong to
      // the fragments. Only `inline` proper: an inline-block has one rect.
      if (computed.display === 'inline') {
        const fragments = Array.from(el.getClientRects())
        if (fragments.length > 1)
          record.fragments = fragments.map(relative)
      }
      if (fromShadowRoot)
        record.fromShadowRoot = true
      // KaTeX marks its root by class; the MathML it writes for screen readers is display:none.
      if (el.classList.contains('katex'))
        record.isMath = true
      if (el.tagName.toUpperCase() === 'IMG') {
        const image = el as HTMLImageElement
        record.src = image.currentSrc || image.src
        record.objectFit = {
          fit: computed.objectFit,
          position: computed.objectPosition,
          width: image.naturalWidth,
          height: image.naturalHeight,
        }
        const alt = image.alt
        if (alt)
          record.alt = alt
      }
      if (el.tagName.toUpperCase() === 'A') {
        const href = (el as HTMLAnchorElement).href
        if (href) {
          const url = new URL(href)
          record.href = url.origin === location.origin
            ? `${url.pathname.slice(1)}${url.search}${url.hash}`
            : href
        }
      }
      if (el.tagName.toUpperCase() === 'SVG' && el.querySelector('foreignObject'))
        // Mermaid puts its labels in <foreignObject> HTML with no <text>
        // element; the normalizer routes these to a picture.
        record.hasForeignObject = true

      // `::marker` is a pseudo-element, so a bullet has no text node. Reading
      // `content` alone recovers only custom markers: Chromium reports it as
      // `normal` for ordinary lists and leaves the glyph to `list-style-type`.
      if (computed.display === 'list-item') {
        const marker = getComputedStyle(el, '::marker')
        const explicit = marker && marker.content
          && marker.content !== 'none'
          && marker.content !== 'normal'
        if (explicit) {
          record.marker = marker.content.replace(RE_QUOTES, '')
        }
        else if (computed.listStyleType !== 'none') {
          record.marker = markerGlyph(el, computed.listStyleType)
        }
      }

      nodes.push(record)

      // Replace each generated decoration with a temporary element to measure its
      // real box, including inline or flex layout. Restore it before the walk.
      const before = measurePseudo(el, id, '::before', effectiveOpacity)
      if (before)
        nodes.push(before)

      // Descend into the shadow root as well; Mermaid renders into one.
      const shadow = (el as any).shadowRoot
      if (shadow) {
        for (const child of Array.from(shadow.childNodes) as Node[])
          walk(child, id, true, effectiveOpacity)
      }

      // Recurse through zero-sized boxes rather than pruning them: a cover
      // slide commonly hangs its title off a wrapper that measures 0 high.
      for (const child of Array.from(el.childNodes) as Node[])
        walk(child, id, fromShadowRoot, effectiveOpacity)
      const after = measurePseudo(el, id, '::after', effectiveOpacity)
      if (after)
        nodes.push(after)
    }

    for (const child of Array.from(container.childNodes) as Node[])
      walk(child, -1, false, 1)

    slides.push({
      no,
      clickIndex: Number.isFinite(clickIndex)
        ? clickIndex
        : 0,
      // The exact id: with `--with-clicks` a prefix match plus `.first()`
      // hands every step a picture of step one.
      containerId: container.id,
      size: { w: containerRect.width, h: containerRect.height },
      // The container's own background is never reached by a walk that starts
      // at its children; without it a dark theme exports onto default white.
      background: backgroundOf(container),
      nodes,
    })
  }

  return {
    slides,
    styles,
    fontResolution,
    unplaceablePseudos,
  } as RawSnapshot
}
