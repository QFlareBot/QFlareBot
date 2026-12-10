import { describe, expect, it } from 'vitest'
import { parseInline, parseMarkdown } from './miniMarkdown.js'

describe('parseMarkdown', () => {
  it('代码块原样保留，前后的段落分开', () => {
    expect(parseMarkdown('用户 OpenID\n```\ntest-user\n```\n头像')).toEqual([
      { t: 'p', inl: [{ t: 'text', v: '用户 OpenID' }] },
      { t: 'code', v: 'test-user' },
      { t: 'p', inl: [{ t: 'text', v: '头像' }] },
    ])
  })

  it('标题、引用、列表、分隔线', () => {
    expect(parseMarkdown('## 排行\n> 注意\n- 一\n2. 二\n***').map((b) => b.t)).toEqual(['h', 'quote', 'li', 'li', 'hr'])
    expect(parseMarkdown('2. 二')[0]).toMatchObject({ t: 'li', marker: '2.' })
  })

  it('没闭合的代码块吃到结尾，不抛', () => {
    expect(parseMarkdown('```\na\nb')).toEqual([{ t: 'code', v: 'a\nb' }])
  })
})

describe('parseInline', () => {
  it('行内代码、粗体、斜体', () => {
    expect(parseInline('用 `/sid` 查 **自己** 的 *id*')).toEqual([
      { t: 'text', v: '用 ' },
      { t: 'code', v: '/sid' },
      { t: 'text', v: ' 查 ' },
      { t: 'bold', v: '自己' },
      { t: 'text', v: ' 的 ' },
      { t: 'italic', v: 'id' },
    ])
  })

  it('图片去掉 QQ 的尺寸标记；链接和图片只认 http(s)', () => {
    expect(parseInline('![头像 #208px #320px](https://a.test/x.png)')).toEqual([{ t: 'image', alt: '头像', src: 'https://a.test/x.png' }])
    expect(parseInline('[官网](https://a.test)')).toEqual([{ t: 'link', v: '官网', href: 'https://a.test' }])
    expect(parseInline('[维基](https://a.test/Foo_(bar))')).toEqual([{ t: 'link', v: '维基', href: 'https://a.test/Foo_(bar)' }])
    const unsafe = parseInline('[点我](javascript:alert(1))')
    expect(unsafe).toEqual([{ t: 'text', v: '点我' }])
  })

  it('反斜杠转义 ASCII 标点渲染字面字符，不误触发斜体/粗体/行内代码/链接', () => {
    expect(parseInline('个人昵称：\\*Alice\\_\\[1\\]\\*')).toEqual([{ t: 'text', v: '个人昵称：*Alice_[1]*' }])
    expect(parseInline('反斜杠 \\\\ 与反引号 \\`code\\` 与链接 \\[官网\\](https://a.test)')).toEqual([
      { t: 'text', v: '反斜杠 \\ 与反引号 `code` 与链接 [官网](https://a.test)' },
    ])
    expect(parseInline('非标点 \\a 保留原样，末尾 \\')).toEqual([{ t: 'text', v: '非标点 \\a 保留原样，末尾 \\' }])
  })

  it('粗体、斜体与链接标签内部同样正确反转义（兼容 plugins/help 与 plugins/sid 输出）', () => {
    expect(parseInline('**Foo\\_Bar \\*Pro\\* \\[v2\\]**（foo\\_bar）')).toEqual([
      { t: 'bold', v: 'Foo_Bar *Pro* [v2]' },
      { t: 'text', v: '（foo_bar）' },
    ])
    expect(parseInline('**Star\\*** 与 **Path\\\\**')).toEqual([
      { t: 'bold', v: 'Star*' },
      { t: 'text', v: ' 与 ' },
      { t: 'bold', v: 'Path\\' },
    ])
    expect(parseInline('*a\\*b* 与 [a\\]b](https://a.test)')).toEqual([
      { t: 'italic', v: 'a*b' },
      { t: 'text', v: ' 与 ' },
      { t: 'link', v: 'a]b', href: 'https://a.test' },
    ])
  })

  it('三连星号 ***...*** 对称渲染为 * + bold + *，不破坏边界星号与乘号表达式', () => {
    expect(parseInline('***bold+italic?***')).toEqual([
      { t: 'text', v: '*' },
      { t: 'bold', v: 'bold+italic?' },
      { t: 'text', v: '*' },
    ])
    expect(parseInline('***a*b***')).toEqual([
      { t: 'text', v: '*' },
      { t: 'bold', v: 'a*b' },
      { t: 'text', v: '*' },
    ])
    expect(parseInline('***a***与***b***')).toEqual([
      { t: 'text', v: '*' },
      { t: 'bold', v: 'a' },
      { t: 'text', v: '*与*' },
      { t: 'bold', v: 'b' },
      { t: 'text', v: '*' },
    ])
    expect(parseInline('***')).toEqual([{ t: 'text', v: '***' }])
    expect(parseInline('****')).toEqual([{ t: 'text', v: '****' }])
    expect(parseInline('**a*b**')).toEqual([{ t: 'bold', v: 'a*b' }])
    expect(parseInline('**a\\*b**')).toEqual([{ t: 'bold', v: 'a*b' }])
    expect(parseInline('*a*')).toEqual([{ t: 'italic', v: 'a' }])
    expect(parseInline('2 * 3 * 4')).toEqual([{ t: 'text', v: '2 * 3 * 4' }])
  })

  it('支持多反引号行内代码与 CommonMark 首尾单空格裁剪，且代码内部不反转义', () => {
    expect(parseInline('``a`b``')).toEqual([{ t: 'code', v: 'a`b' }])
    expect(parseInline('`` `x` ``')).toEqual([{ t: 'code', v: '`x`' }])
    expect(parseInline('``` ``a`` ```')).toEqual([{ t: 'code', v: '``a``' }])
    expect(parseInline('`` ` ``')).toEqual([{ t: 'code', v: '`' }])
    // 纯空格或仅单侧有空格时不裁剪
    expect(parseInline('``  ``')).toEqual([{ t: 'code', v: '  ' }])
    expect(parseInline('`` a``')).toEqual([{ t: 'code', v: ' a' }])
    expect(parseInline('``a ``')).toEqual([{ t: 'code', v: 'a ' }])
    // 代码内部保留反斜杠原样
    expect(parseInline('`\\*\\\\`')).toEqual([{ t: 'code', v: '\\*\\\\' }])
    // 未闭合的多反引号不误配更短的反引号
    expect(parseInline('``a`')).toEqual([{ t: 'text', v: '``a`' }])
    expect(parseInline('`a``b`')).toEqual([{ t: 'code', v: 'a``b' }])
  })

  it('行首转义的列表/标题/分隔线符号在 parseMarkdown 中作为普通段落还原', () => {
    expect(parseMarkdown('\\- 不是列表\n\\# 不是标题\n\\-\\-\\-')).toEqual([
      { t: 'p', inl: [{ t: 'text', v: '- 不是列表\n# 不是标题\n---' }] },
    ])
  })
})
