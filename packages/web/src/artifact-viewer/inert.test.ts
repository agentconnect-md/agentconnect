// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { disarm, inlineImagesOnly } from './inert'

describe('disarm', () => {
  it('unlinks every link that leaves the document and keeps its address as a tooltip', () => {
    const body = document.createElement('div')
    body.innerHTML =
      '<a id="web" href="https://example.test/a">web</a>' +
      '<a id="mail" href="mailto:someone@example.test">mail</a>' +
      '<a id="script" href="javascript:alert(1)">script</a>' +
      '<a id="data" href="data:text/html,x">data</a>' +
      '<a id="inner" href="#chapter-2">inner</a>'
    disarm(body)
    expect(body.querySelector('#web')!.hasAttribute('href')).toBe(false)
    expect(body.querySelector('#web')!.getAttribute('title')).toBe('https://example.test/a')
    expect(body.querySelector('#mail')!.getAttribute('title')).toBe('mailto:someone@example.test')
    expect(body.querySelector('#script')!.hasAttribute('href')).toBe(false)
    expect(body.querySelector('#script')!.hasAttribute('title')).toBe(false)
    expect(body.querySelector('#data')!.hasAttribute('href')).toBe(false)
    expect(body.querySelector('#inner')!.getAttribute('href')).toBe('#chapter-2')
  })

  it('unlinks an SVG link by either attribute, and drops what would submit or ping', () => {
    const body = document.createElement('div')
    body.innerHTML =
      '<svg><a id="plain" href="https://example.test/a"><text>a</text></a>' +
      '<a id="xlink" xlink:href="https://example.test/b"><text>b</text></a></svg>' +
      '<map><area href="https://example.test/area"></map>' +
      '<button id="go" formaction="https://example.test/f">go</button><a id="ping" href="#top" ping="https://example.test/p" target="_top">top</a>'
    disarm(body)
    expect(body.querySelector('#plain')!.hasAttribute('href')).toBe(false)
    expect(body.querySelector('#xlink')!.hasAttribute('xlink:href')).toBe(false)
    expect(body.querySelector('map, area')).toBeNull()
    expect(body.querySelector('#go')!.hasAttribute('formaction')).toBe(false)
    expect(body.querySelector('#ping')!.getAttribute('href')).toBe('#top')
    expect(body.querySelector('#ping')!.hasAttribute('ping')).toBe(false)
    expect(body.querySelector('#ping')!.hasAttribute('target')).toBe(false)
  })

  it('removes anything that would load or run on its own', () => {
    const body = document.createElement('div')
    body.innerHTML = '<p>kept</p><iframe srcdoc="x"></iframe><object data="x"></object><embed src="x"><form></form>'
    disarm(body)
    expect(body.innerHTML).toBe('<p>kept</p>')
  })
})

describe('inlineImagesOnly', () => {
  it('keeps a picture the viewer inlined and drops every address that would be fetched', () => {
    const body = document.createElement('div')
    body.innerHTML =
      '<img id="kept" src="data:image/png;base64,AAAA">' +
      '<img id="remote" src="https://example.test/pixel.png" srcset="https://example.test/2x.png 2x">' +
      '<img id="relative" src="/other.png">' +
      '<img id="html" src="data:text/html,x">' +
      '<svg><image id="vector" href="https://example.test/pixel.png"></image></svg>' +
      '<video src="https://example.test/a.mp4" poster="https://example.test/p.png"></video>' +
      '<table id="legacy" background="https://example.test/t.png"></table>'
    inlineImagesOnly(body)
    expect(body.querySelector('#kept')!.getAttribute('src')).toBe('data:image/png;base64,AAAA')
    expect(body.querySelector('#remote')!.hasAttribute('src')).toBe(false)
    expect(body.querySelector('#remote')!.hasAttribute('srcset')).toBe(false)
    expect(body.querySelector('#relative')!.hasAttribute('src')).toBe(false)
    expect(body.querySelector('#html')!.hasAttribute('src')).toBe(false)
    expect(body.querySelector('#vector')!.hasAttribute('href')).toBe(false)
    expect(body.querySelector('video')!.hasAttribute('poster')).toBe(false)
    expect(body.querySelector('#legacy')!.hasAttribute('background')).toBe(false)
  })
})
