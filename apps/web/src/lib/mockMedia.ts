/**
 * 演示用的真实字节：1×1 之外的 PNG、一段 WAV、一小段 MP4。
 *
 * `?mock=1` 没有 HTTP 服务，`<img>` / `<audio>` / `<video>` 又只能吃 URL ——
 * 所以演示层要自己提供字节。这里就是那份字节，**只给 mock 用**：
 *
 *  - `MOCK_MEDIA_FILES` 是唯一真相，`mock.ts` 的 `GET /api/files/raw` 直接
 *    在这里取（同一份字节既走 transport 也被渲染层读，演示与测试不会各说一套）；
 *  - Range 语义（200 / 206 / 416）实现在 `mockRawRead`，所以「支持拖动」不是
 *    写死的布尔值，而是真的能切片；
 *  - 浏览器侧把字节装成 `data:` URL（`mockMediaDataUrl`），因为 demo 没有可挂
 *    的 HTTP 路由 —— 这是**唯一**的演示替代，真连接永远走 `files.raw`。
 *
 * 素材由本地 ffmpeg 生成，可复现（160×90 / 2s / 无音轨之外的修饰）：
 *
 *   ffmpeg -f lavfi -i "color=c=0x14142a:s=576x324" \
 *     -vf "drawbox=x=0:y=0:w=576:h=140:color=0x3a2f5e:t=fill,..." -frames:v 1 cover.png
 *   ffmpeg -f lavfi -i "color=c=0x1b1b2f:s=160x90:d=2" \
 *     -f lavfi -i "sine=frequency=330:duration=2" \
 *     -c:v libx264 -profile:v baseline -pix_fmt yuv420p -r 10 -b:v 20k \
 *     -c:a aac -b:a 16k -ac 1 -movflags +faststart -shortest demo.mp4
 *
 * 这个模块无 React、无 DOM（`mockMediaDataUrl` 之外），node 测试直接 import。
 */

const COVER_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAkAAAAFECAIAAABAgRbqAAAACXBIWXMAAAABAAAAAQBPJcTWAAAF' +
    'KUlEQVR4nO3doU1FQRRFUUheN5B8TaAGSqAIHAKFwBEckppIoB9amI+Zu8NaFRy3c83M5c3p4QIA' +
    'ao7dAwDgLwQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQB' +
    'AyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQM' +
    'gCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAA' +
    'kgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABI' +
    'EjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJ' +
    'wABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQB' +
    'AyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQM' +
    'gCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAA' +
    'kgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABIEjAAkgQMgCQBAyBJwABI' +
    'EjAAkgQMgCQBAyDp+Px4370BAM7mAgMgScAASBIwAJIEDIAkAQMgScAASBIwAJIEDIAkAQMgScAA' +
    'SBIwAJIEDIAkAQMgScAASBIwAJIEDIAkAQMgScAASBIwAJIEDIAkAQMgScAASBIwAJKO2/u73RsA' +
    '4GwuMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAED' +
    'IEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyA' +
    'JAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIGlcwL6/fnZP' +
    'gH/t+nS1ewIsGRcwAFghYAAkCRgASQIGQJKAAZAkYAAkCRgASQIGQJKAAZAkYAAkCRgASQIGQJKA' +
    'AZAkYAAkCRgASQIGQJKAAZA0LmB+gwVgxbiAAcAKAQMgScAASBIwAJIEDIAkAQMgScAASBIwAJIE' +
    'DIAkAQMgScAASBIwAJIEDICkcQF7fXnbPYGhnp4fd08ABhkXMABYIWAAJAkYAEkCBkCSgAGQJGAA' +
    'JAkYAEkCBkCSgAGQJGAAJAkYAEnjAua9OwBWjAsYAKwQMACSBAyAJAEDIEnAAEgSMACSBAyAJAED' +
    'IEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyA' +
    'JAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACS' +
    'BAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgS' +
    'MACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnAAEgSMACSBAyAJAEDIEnA' +
    'AEgSMACSBAyApF/H0BBNtHbZVwAAAABJRU5ErkJggg==';

const PANEL_1_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAASAAAACiCAIAAABu7oewAAAACXBIWXMAAAABAAAAAQBPJcTWAAAC' +
    'HUlEQVR4nO3asYlCQRhGUQX7WgysxkiwCnlgA1uIYCB2ZgGygjCXgbfnFDD8yeVLZns53jZAYzf7' +
    'AFgzgUFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQG' +
    'IYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGB' +
    'QUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQ2v3el9k3wGpZ' +
    'MAgJDEICg5DAICQwCAkMQgKDkMAgJDAICQxCAoOQwCAkMAgJDEICg5DAICQwCAkMQgKDkMAgJDAI' +
    'CQxCAoOQwCAkMAgJDEICg9CwwJ6P+6inWJmf/WH2CdNYMAgJDEICg5DAICQwCAkMQgKDkMAgJDAI' +
    'CQxCAoOQwCAkMAgNC+w//5iGv1gwCAkMQgKDkMAgJDAICQxCAoOQwCAkMAgNC+x8Oo96ig+W6zL7' +
    'BL5gwSAkMAgJDEICg5DAICQwCAkMQgKDkMAgNCwwPwzgnQWDkMAgJDAICQxCAoOQwCAkMAgJDEIC' +
    'g5DAICQwCAkMQgKDkMAgJDAICQxCAoOQwCAkMAgJDEICg5DAICQwCAkMQgKDkMAgJDAICQxCAoOQ' +
    'wCAkMAgJDEICg5DAICQwCAkMQgKDkMAgJDAIvQAZVQ6Cn07dSwAAAABJRU5ErkJggg==';

const PANEL_2_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAASAAAACiCAIAAABu7oewAAAACXBIWXMAAAABAAAAAQBPJcTWAAAC' +
    'CUlEQVR4nO3aoQ0CQRRFUUi2oS0BjaApOtge6ACNwyBoCUcDzM2EzTkFTL65eWaOl9vzADSW2QfA' +
    'ngkMQgKDkMAgJDAICQxCAoOQwCAkMAgJDEICg5DAICQwCAkMQgKDkMAgJDAICQxCAoOQwCAkMAgJ' +
    'DEICg5DAICQwCAkMQgKDkMAgJDAICQxCAoOQwCAkMAgJDEICg5DAICQwCAkMQgKDkMAgJDAICQxC' +
    'AoOQwCAkMAgJDEICg5DAICQwCAkMQgKDkMAgJDAICQxCAoOQwCAkMAgJDEICg9Dy2q6zb4DdsmAQ' +
    'EhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIY' +
    'hAQGIYFBSGAQEhiEBAahYYG9H/dRT8HXejrPPuEnFgxCAoOQwCAkMAgJDEICg5DAICQwCAkMQgKD' +
    'kMAgJDAICQxCwwL791/PULBgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQG' +
    'IYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGB' +
    'QUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFI' +
    'YBASGIQEBqEPmYYJ4HxXoqkAAAAASUVORK5CYII=';

const PANEL_3_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAASAAAACiCAIAAABu7oewAAAACXBIWXMAAAABAAAAAQBPJcTWAAAC' +
    'B0lEQVR4nO3asQkCQRRFUYXtaGMTQzuxFEvZJkQwNrccCzCdy+hyTgHDTy4vmeP1cjsAjWX2AbBn' +
    'AoOQwCAkMAgJDEICg5DAICQwCAkMQgKDkMAgJDAICQxCAoOQwCAkMAgJDEICg5DAICQwCAkMQgKD' +
    'kMAgJDAICQxCAoOQwCAkMAgJDEICg5DAICQwCAkMQgKDkMAgJDAICQxCAoOQwCAkMAgJDEICg5DA' +
    'ICQwCAkMQgKDkMAgJDAICQxCAoOQwCAkMAgJDEICg5DAICQwCAkMQgKDkMAgtDze2+wbYLcsGIQE' +
    'BiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYh' +
    'gUFIYBASGIQEBiGBQWhYYPfna9RT/J3zaZ19wo+yYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQEhiE' +
    'BAYhgUFIYBAaFpj/1PDNgkFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQE' +
    'BiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYh' +
    'gUFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQGIYFB' +
    'SGAQEhiEPo6gCbUPalLFAAAAAElFTkSuQmCC';

const PANEL_4_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAASAAAACiCAIAAABu7oewAAAACXBIWXMAAAABAAAAAQBPJcTWAAAC' +
    'BklEQVR4nO3awQlCMRRFQYVfkujSYqzCtmzBlWIL9vJ7kBwCcaaA8DaHu8nxer8dgMY2+wBYmcAg' +
    'JDAICQxCAoOQwCAkMAgJDEICg5DAICQwCAkMQgKDkMAgJDAICQxCAoOQwCAkMAgJDEICg5DAICQw' +
    'CAkMQgKDkMAgJDAICQxCAoOQwCAkMAgJDEICg5DAICQwCAkMQgKDkMAgJDAICQxCAoOQwCAkMAgJ' +
    'DEICg5DAICQwCAkMQgKDkMAgJDAICQxCAoOQwCAkMAgJDEICg5DAICQwCG3fx3P2DbAsCwYhgUFI' +
    'YBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQ' +
    'EhiEBAYhgUFIYBAaFtj78xr1FH/lfLrMPiFkwSAkMAgJDEICg5DAICQwCAkMQgKDkMAgJDAICQxC' +
    'AoOQwCA0LLC1/0TDbywYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQ' +
    'EhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIY' +
    'hAQGIYFBSGAQEhiEBAYhgUFIYBASGIQEBiGBQUhgEBIYhAQGIYFBSGAQEhiEBAYhgUFIYBASGIQE' +
    'BiGBQWgHaRAJlCVEVpwAAAAASUVORK5CYII=';

const POSTER_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAIAAACwpMoFAAAACXBIWXMAAAABAAAAAQBPJcTWAAAA' +
    '7ElEQVR4nO3RAQkAIQDAwBc+hYawfztTiDDuEgw21twfXf/rAO4yOM7gOIPjDI4zOM7gOIPjDI4z' +
    'OM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7g' +
    'OIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPj' +
    'DI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4zOM7gOIPjDI4z' +
    'OM7gOIPjDI47/lwBykmR8GAAAAAASUVORK5CYII=';

const EPISODE_MP4_BASE64 =
    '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' +
    'AAA5AAAAMwAAADEAAAAuAAAAMAAAADAAAAAxAAAAMgAAAD0AAAAyAAAAOwAAADIAAAAyAAAAMgAA' +
    'ADUAAAAuAAAAMgAAADgAAAAwAAAAMgAAADwAAAAuAAAAMgAAADQAAAAyAAAALQAAADsAAAA7AAAA' +
    'LQAAADAAAAAsAAAALgAAAC4AAAA3AAAAMAAAADEAAAAwAAAALAAAADEAAAA3AAAALQAAADYAAAAx' +
    'AAAANAAAADQAAABEAAAABQAAAGRzdGNvAAAAAAAAABUAAAh0AAALfQAADKcAAA1+AAAOUgAAD1MA' +
    'ABAmAAAQ/AAAEgEAABLVAAATowAAFLMAABWAAAAWZgAAFzcAABhJAAAZGQAAGfMAABrsAAAbswAA' +
    'HIgAAAAac2dwZAEAAAByb2xsAAAAAgAAAAH//wAAABxzYmdwAAAAAHJvbGwAAAABAAAAWAAAAAEA' +
    'AABhdWR0YQAAAFltZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAACxp' +
    'bHN0AAAAJKl0b28AAAAcZGF0YQAAAAEAAAAATGF2ZjYzLjEuMTAyAAAACGZyZWUAABT+bWRhdNwA' +
    'TGF2YzYzLjEuMTAyAAKglzHKCV9vPF3L1NLlpZAz0yXyHnWjs7TTZflxqq+WWaLjx48flly5YuNV' +
    'WXLliiqqQREUSOAAAAJ/BgX//3vcRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY1IHIzMjIy' +
    'IGIzNTYwNWEgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDI1IC0g' +
    'aHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MCByZWY9' +
    'MyBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgxOjB4MTExIG1lPWhleCBzdWJtZT03IHBzeT0xIHBz' +
    'eV9yZD0xLjAwOjAuMDAgbWl4ZWRfcmVmPTEgbWVfcmFuZ2U9MTYgY2hyb21hX21lPTEgdHJlbGxp' +
    'cz0xIDh4OGRjdD0wIGNxbT0wIGRlYWR6b25lPTIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBf' +
    'b2Zmc2V0PS0yIHRocmVhZHM9MyBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAg' +
    'bnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRf' +
    'aW50cmE9MCBiZnJhbWVzPTAgd2VpZ2h0cD0wIGtleWludD0yNTAga2V5aW50X21pbj0xMCBzY2Vu' +
    'ZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTQwIHJjPWFiciBtYnRyZWU9MSBi' +
    'aXRyYXRlPTIwIHJhdGV0b2w9MS4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9' +
    'NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAPGWIhBPEYoAAidxwACnk5OTk5OTk5OTrrrrr' +
    'rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrwE2jNrI2yNslbKV9fHHF//Tj9fOuP/r' +
    'x9+uL/+NffrjQ/+VZove93RW7OevIK+/wjGKOxHYjsItmxF/g5/8Mz8mmMY1GuijXRr+lA1j6Uct' +
    '8mrOBISEnOABQOuK7nn/p9/9JfHmTU1Lu71LDvv7pN7+/voL4+Mwd94Qf4bCffQB8Nh33hD/xmDv' +
    'v7jhw4ABCCuRoqT/+z/+Hx//H1xqXIb84iwCSlli1hISEhLRU4s4JnG00oyKWkWSE4kp5OABAiuJ' +
    'oqP/H/9zX/8ftrWpdzLJF7Hy5joIoooooooi5kXXuvEVtS3OvG14rxuvDJwA/iuG7x//F/+H6//x' +
    '3xq3S93ly+/Ox/OUpaO2/fv372hSmCumKERa1J9tqqCafOt7cAAAAAZBmjgvg9gBCCuRwpT/+z/+' +
    'H1/+/ri7lyZapHXpoZkck8M30QACSlli1hISEhJW6JKrE3YU3aIpwEr5UdkY+ojbgAEEK4mipP7/' +
    '/09f/x+2tXqNbz793WWHy5n0EUUUURRcyCiaqwUhQk7+2lFBQohbgAD6K4bvf/+L/8Px//HxrWpd' +
    'tpdXnWD+cpS0dvw379+92N11YqQFpyXtOSEKNUpwnwEIK5FixP/7X/p9f/x8a1bhe7tu9+3YCSll' +
    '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' +
    '8AEYgbRw';

/** One demo byte stream, with the headers the real route would answer. */
export interface MockMediaFile {
  mime: string;
  bytes: Uint8Array;
  /** `Accept-Ranges` the route advertises — `bytes` here, always. */
  acceptRanges: 'bytes';
  etag: string;
}

/** `b64` → bytes without a runtime-specific decoder (node + browser both have atob). */
function fromBase64(value: string): Uint8Array {
  const binary = atob(value.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * A two-second 8-bit PCM tone. Synthesised rather than embedded: 16 KB of PCM
 * is not something to paste as base64, and a WAV header is 44 bytes of maths.
 */
function buildWav(seconds = 2, rate = 8000, frequency = 330): Uint8Array {
  const samples = Math.round(seconds * rate);
  const bytes = new Uint8Array(44 + samples);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      bytes[offset + index] = text.charCodeAt(index);
    }
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // format = PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate, true); // byte rate = rate × channels × 1 byte
  view.setUint16(32, 1, true); // block align
  view.setUint16(34, 8, true); // bits per sample
  ascii(36, 'data');
  view.setUint32(40, samples, true);
  for (let index = 0; index < samples; index += 1) {
    // A soft fade in/out so autoplay-style surprises are not the only thing
    // you hear; 8-bit PCM is unsigned, so bias to 128.
    const fade = Math.min(1, index / 400, (samples - index) / 400);
    const value = Math.sin((2 * Math.PI * frequency * index) / rate) * 40 * fade;
    bytes[44 + index] = 128 + Math.round(value);
  }
  return bytes;
}

/** Workspace-relative paths the demo turnout references (and the seed writes). */
export const MOCK_MEDIA_PATHS = {
  cover: 'nini-works/rainy-bookstore/assets/cover.png',
  panels: [
    'nini-works/rainy-bookstore/assets/panel-01.png',
    'nini-works/rainy-bookstore/assets/panel-02.png',
    'nini-works/rainy-bookstore/assets/panel-03.png',
    'nini-works/rainy-bookstore/assets/panel-04.png',
  ],
  episode: 'nini-works/rainy-bookstore/assets/episode.wav',
  video: 'nini-works/rainy-bookstore/assets/episode.mp4',
  poster: 'nini-works/rainy-bookstore/assets/poster.png',
} as const;

function etagOf(mime: string, bytes: Uint8Array): string {
  const ext = mime.split('/').pop() ?? 'bin';
  return `W/"mock-${bytes.length}-${ext}"`;
}

const FILES: Record<string, { mime: string; bytes: Uint8Array }> = {
  [MOCK_MEDIA_PATHS.cover]: { mime: 'image/png', bytes: fromBase64(COVER_PNG_BASE64) },
  [MOCK_MEDIA_PATHS.panels[0]]: { mime: 'image/png', bytes: fromBase64(PANEL_1_PNG_BASE64) },
  [MOCK_MEDIA_PATHS.panels[1]]: { mime: 'image/png', bytes: fromBase64(PANEL_2_PNG_BASE64) },
  [MOCK_MEDIA_PATHS.panels[2]]: { mime: 'image/png', bytes: fromBase64(PANEL_3_PNG_BASE64) },
  [MOCK_MEDIA_PATHS.panels[3]]: { mime: 'image/png', bytes: fromBase64(PANEL_4_PNG_BASE64) },
  [MOCK_MEDIA_PATHS.episode]: { mime: 'audio/wav', bytes: buildWav() },
  [MOCK_MEDIA_PATHS.video]: { mime: 'video/mp4', bytes: fromBase64(EPISODE_MP4_BASE64) },
  [MOCK_MEDIA_PATHS.poster]: { mime: 'image/png', bytes: fromBase64(POSTER_PNG_BASE64) },
};

/** The demo's byte table, keyed by workspace-relative path. */
export const MOCK_MEDIA_FILES: Record<string, MockMediaFile> = Object.fromEntries(
  Object.entries(FILES).map(([path, file]) => [
    path,
    {
      mime: file.mime,
      bytes: file.bytes,
      acceptRanges: 'bytes' as const,
      etag: etagOf(file.mime, file.bytes),
    },
  ]),
);

export function mockMediaBytes(path: string): Uint8Array | null {
  return MOCK_MEDIA_FILES[path]?.bytes ?? null;
}

/** `{ mime, size, etag, acceptRanges }` — what a `HEAD` would answer. */
export function mockMediaMeta(
  path: string,
): { mime: string; size: number; etag: string; acceptRanges: 'bytes' } | null {
  const file = MOCK_MEDIA_FILES[path];
  if (!file) return null;
  return {
    mime: file.mime,
    size: file.bytes.length,
    etag: file.etag,
    acceptRanges: file.acceptRanges,
  };
}

export interface MockRawRead {
  status: number;
  headers: Record<string, string>;
  bytes: Uint8Array;
}

/**
 * `GET /api/files/raw` against the demo bytes, Range included.
 *
 * `null` range → 200 + the whole file; `bytes=a-b` / `bytes=a-` → 206 with
 * `Content-Range`; an unsatisfiable start → 416 with the star-form
 * `Content-Range` (`bytes` star slash total size); an unknown path → 404. This
 * is what makes 「支持拖动」 a fact rather than a flag.
 */
export function mockRawRead(path: string, rangeHeader: string | null | undefined): MockRawRead {
  const file = MOCK_MEDIA_FILES[path];
  if (!file) {
    return { status: 404, headers: { 'content-type': 'text/plain' }, bytes: new Uint8Array() };
  }
  const size = file.bytes.length;
  const base: Record<string, string> = {
    'content-type': file.mime,
    etag: file.etag,
    'accept-ranges': file.acceptRanges,
  };
  const match = /^bytes=(\d*)-(\d*)$/.exec((rangeHeader ?? '').trim());
  if (!match || (!match[1] && !match[2])) {
    return {
      status: 200,
      headers: { ...base, 'content-length': String(size) },
      bytes: file.bytes,
    };
  }
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  if (start >= size) {
    return { status: 416, headers: { ...base, 'content-range': `bytes */${size}` }, bytes: new Uint8Array() };
  }
  const end = match[2] && match[1] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return {
    status: 206,
    headers: {
      ...base,
      'content-length': String(end - start + 1),
      'content-range': `bytes ${start}-${end}/${size}`,
    },
    bytes: file.bytes.slice(start, end + 1),
  };
}

/**
 * `bytes` → base64. The demo's only byte-encoding seam: the transport is JSON
 * (so the route answers `bytes_base64`) and a `data:` URL needs the same string.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

/**
 * `data:` URL for one demo byte stream (browser only — `btoa` is the seam).
 * `null` for an unknown path; cached so a re-render does not rebuild the string.
 */
const dataUrlCache = new Map<string, string>();
export function mockMediaDataUrl(path: string): string | null {
  const cached = dataUrlCache.get(path);
  if (cached) return cached;
  const file = MOCK_MEDIA_FILES[path];
  if (!file) return null;
  const url = `data:${file.mime};base64,${bytesToBase64(file.bytes)}`;
  dataUrlCache.set(path, url);
  return url;
}
