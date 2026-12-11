// fixture.swift — render a deterministic PNG of chat-like text at known y positions.
//
// Exists so `selftest.sh` can validate the OCR pipeline (line ordering, Chinese+English
// recognition, latency) on machines where Screen Recording is unavailable. It is test-only:
// drive.py never uses it, and nothing here touches the real Doubao window.
//
// usage: fixture <out.png> [--variant a|b|c|d]
//   a = reply present (+ echoed user turn)        b = streaming, no answer yet
//   c = reply + completion footer + extra body    d = pending: no echo, no answer

import Foundation
import CoreGraphics
import CoreText
import ImageIO
import UniformTypeIdentifiers

var argv = Array(CommandLine.arguments.dropFirst())
guard let outPath = argv.first else {
    FileHandle.standardError.write("usage: fixture <out.png> [--variant a|b]\n".data(using: .utf8)!)
    exit(2)
}
var variant = "a"
if let idx = argv.firstIndex(of: "--variant"), idx + 1 < argv.count { variant = argv[idx + 1] }

let W = 900, H = 700
let cs = CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(data: nil, width: W, height: H, bitsPerComponent: 8, bytesPerRow: 0,
                          space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
    exit(4)
}

// light background like a chat panel
ctx.setFillColor(CGColor(colorSpace: cs, components: [0.98, 0.98, 0.97, 1])!)
ctx.fill(CGRect(x: 0, y: 0, width: W, height: H))

func draw(_ text: String, x: CGFloat, yTop: CGFloat, size: CGFloat) {
    let font = CTFontCreateUIFontForLanguage(.system, size, "zh-Hans" as CFString)!
    let attrs: [NSAttributedString.Key: Any] = [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTForegroundColorAttributeName as String):
            CGColor(colorSpace: cs, components: [0.1, 0.1, 0.1, 1])!,
    ]
    let attr = NSAttributedString(string: text, attributes: attrs)
    let line = CTLineCreateWithAttributedString(attr)
    ctx.textPosition = CGPoint(x: x, y: CGFloat(H) - yTop - size)   // CG origin is bottom-left
    CTLineDraw(line, ctx)
}

// lines are laid out in the order drive.py should read them back
draw("豆包", x: 24, yTop: 20, size: 26)
if variant != "d" {
    draw("只回复 ok", x: 620, yTop: 150, size: 22)          // the echoed user turn
}
if variant == "b" || variant == "d" {
    // streaming / pending: the model has not produced the answer yet
    draw("正在生成中……", x: 24, yTop: 200, size: 22)
} else if variant == "c" {
    draw("好的，ok", x: 24, yTop: 200, size: 22)              // the reply
    draw("已完成 (用时 3 秒)", x: 24, yTop: 250, size: 18)
    draw("这是完整的回复正文，包含更多内容。", x: 24, yTop: 285, size: 18)
} else {
    draw("好的，ok", x: 24, yTop: 200, size: 22)              // the reply
    draw("已深度思考 (用时 3 秒)", x: 24, yTop: 250, size: 18)
}
if variant != "d" { draw("随便聊聊", x: 24, yTop: 330, size: 18) }
draw("输入你想问的问题", x: 24, yTop: 640, size: 18)

guard let img = ctx.makeImage() else { exit(4) }
let url = URL(fileURLWithPath: outPath) as CFURL
guard let dest = CGImageDestinationCreateWithURL(url, UTType.png.identifier as CFString, 1, nil) else { exit(4) }
CGImageDestinationAddImage(dest, img, nil)
guard CGImageDestinationFinalize(dest) else { exit(4) }
exit(0)
