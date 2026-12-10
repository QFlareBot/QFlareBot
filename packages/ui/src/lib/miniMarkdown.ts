/**
 * 调试页预览 QQ markdown 用的极简解析：代码块、标题、引用、列表、分隔线，行内的代码、粗体、斜体、链接、图片。
 * 只产出结构，由模板渲染成节点——不拼 HTML，插件回复里的内容不会被当成标签执行。
 * 链接和图片只认 http(s)；QQ 图片语法里的尺寸（![描述 #208px #320px](url)）从描述里去掉。
 */

export type Inline =
  | { t: 'text' | 'code' | 'bold' | 'italic'; v: string }
  | { t: 'link'; v: string; href: string }
  | { t: 'image'; alt: string; src: string }

export type Block =
  | { t: 'p' | 'quote'; inl: Inline[] }
  | { t: 'h'; level: number; inl: Inline[] }
  | { t: 'li'; marker: string; inl: Inline[] }
  | { t: 'code'; v: string }
  | { t: 'hr' }

const ASCII_PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/
const unescape = (s: string) => s.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1')

function pushText(out: Inline[], v: string): void {
  if (!v) return
  const prev = out[out.length - 1]
  if (prev?.t === 'text') prev.v += v
  else out.push({ t: 'text', v })
}

/** 在当前行内查找未转义的结束分隔符，跳过反斜杠转义的 ASCII 标点 */
function findClosing(text: string, from: number, delim: string): number {
  for (let j = from; j < text.length && text[j] !== '\n'; j++) {
    if (text[j] === '\\' && j + 1 < text.length && ASCII_PUNCT.test(text[j + 1]!)) j++
    else if (text.startsWith(delim, j)) return j
  }
  return -1
}

export function parseInline(text: string): Inline[] {
  const out: Inline[] = []
  for (let i = 0; i < text.length; ) {
    const ch = text[i]!

    // 反斜杠转义 ASCII 标点：渲染字面字符，不触发后续行内语法
    if (ch === '\\' && i + 1 < text.length && ASCII_PUNCT.test(text[i + 1]!)) {
      pushText(out, text[i + 1]!)
      i += 2
      continue
    }

    // 行内代码：单/多反引号围栏，内容不反转义，首尾单空格（非纯空格）按 CommonMark 裁剪
    if (ch === '`') {
      let len = 1
      while (text[i + len] === '`') len++
      let j = i + len
      while (j < text.length && text[j] !== '\n') {
        if (text[j] !== '`') { j++; continue }
        let k = j
        while (text[k] === '`') k++
        if (k - j === len) break
        j = k
      }
      if (text[j] === '`') {
        let v = text.slice(i + len, j)
        if (v.length >= 2 && v.startsWith(' ') && v.endsWith(' ') && /[^ ]/.test(v)) v = v.slice(1, -1)
        out.push({ t: 'code', v })
      } else pushText(out, text.slice(i, i + len))
      i = (text[j] === '`' ? j : i) + len
      continue
    }

    // 图片 ![alt](url) 与链接 [label](url)
    if (ch === '[' || (ch === '!' && text[i + 1] === '[')) {
      const image = ch === '!'
      const start = image ? i + 2 : i + 1
      const close = findClosing(text, start, ']')
      if (close !== -1 && (image || close > start) && text[close + 1] === '(') {
        let u = close + 2
        for (let depth = 0; u < text.length && !/\s/.test(text[u]!); u++) {
          if (text[u] === '(') depth++
          else if (text[u] === ')' && --depth < 0) break
        }
        if (u > close + 2 && text[u] === ')') {
          const label = unescape(text.slice(start, close))
          const href = text.slice(close + 2, u)
          if (!/^https?:\/\//i.test(href)) pushText(out, label)
          else if (image) out.push({ t: 'image', alt: label.replace(/\s*#\d+px/g, '').trim(), src: href })
          else out.push({ t: 'link', v: label, href })
          i = u + 1
          continue
        }
      }
    }

    // 粗体 **...** 与斜体 *...*（单星号后紧跟空白不触发，避免 2 * 3 * 4 误判）
    if (ch === '*') {
      if (text[i + 1] === '*' && text[i + 2] === '*') {
        // 暂不嵌套粗斜体：对称的 ***...*** 拆成 * + **...** + *，避免尾星号误开后续斜体
        const close = text[i + 3] === '*' ? -1 : findClosing(text, i + 3, '**')
        if (close > i + 3 && text[close + 2] === '*') {
          pushText(out, '*')
          out.push({ t: 'bold', v: unescape(text.slice(i + 3, close)) })
          pushText(out, '*')
          i = close + 3
          continue
        }
        pushText(out, '*')
        i++
        continue
      }
      const bold = text[i + 1] === '*'
      const step = bold ? 2 : 1
      if (bold || (i + 1 < text.length && !/\s/.test(text[i + 1]!))) {
        const close = findClosing(text, i + step, bold ? '**' : '*')
        if (close > i + step) {
          out.push({ t: bold ? 'bold' : 'italic', v: unescape(text.slice(i + step, close)) })
          i = close + step
          continue
        }
        if (bold) { pushText(out, '**'); i += 2; continue }
      }
    }

    pushText(out, ch)
    i++
  }
  return out
}

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let para: string[] = []
  const flush = (b?: Block) => {
    if (para.length) blocks.push({ t: 'p', inl: parseInline(para.join('\n')) })
    para = []
    if (b) blocks.push(b)
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    let m: RegExpExecArray | null
    if (/^\s*```/.test(line)) {
      const code: string[] = []
      while (++i < lines.length && !/^\s*```/.test(lines[i]!)) code.push(lines[i]!)
      flush({ t: 'code', v: code.join('\n') })
    } else if (!line.trim()) flush()
    else if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) flush({ t: 'h', level: m[1]!.length, inl: parseInline(m[2]!) })
    else if (/^\s*(\*{3,}|-{3,}|_{3,})\s*$/.test(line)) flush({ t: 'hr' })
    else if ((m = /^>\s?(.*)$/.exec(line))) flush({ t: 'quote', inl: parseInline(m[1]!) })
    else if ((m = /^\s*(?:([-*+])|(\d+)\.)\s+(.*)$/.exec(line))) flush({ t: 'li', marker: m[2] ? `${m[2]}.` : '•', inl: parseInline(m[3]!) })
    else para.push(line)
  }
  flush()
  return blocks
}
