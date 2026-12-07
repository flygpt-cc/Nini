// ocr.swift — macOS Vision OCR, headless, no third-party deps.
//
// Usage:
//   ocr <image.png>                 plain text, one detected line per stdout line, top -> bottom
//   ocr <image.png> --json          same + per-line bbox / confidence
//   ocr <image.png> --json --pretty
//   ocr <image.png> --min-confidence 0.3
//   ocr <image.png> --lang zh-Hans,en-US
//
// Why this exists: the CUA spike needs to read a Chromium desktop client (Doubao) that
// exposes no AX tree and no CLI. `nini-cu` has no OCR and osascript/System Events is not
// authorized (-1743 on this box). Vision ships with macOS and needs zero TCC grants, so it
// is the only text source available at all.
//
// Output contract (stable, depended on by drive.py):
//   * lines are emitted in reading order: top of image first
//   * fragments that Vision splits on one visual row are merged into one line
//   * JSON: {"ok":true,"count":N,"lines":[{"text":..,"confidence":..,"x":..,"y":..,"w":..,"h":..}]}
//     boxes are normalized 0..1 with origin at TOP-LEFT (Vision gives bottom-left; flipped here)

import Foundation
import Vision
import ImageIO
import CoreGraphics

// MARK: - exit codes (drive.py maps these)
// 0 ok · 2 usage · 3 unreadable image · 4 Vision failed

func die(_ msg: String, _ code: Int32) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    exit(code)
}

// MARK: - args
var argv = Array(CommandLine.arguments.dropFirst())
var jsonOut = false
var pretty = false
var minConfidence: Float = 0.0
var languages: [String] = ["zh-Hans", "en-US"]

var inputPath: String? = nil
var i = 0
while i < argv.count {
    let a = argv[i]
    switch a {
    case "--json": jsonOut = true
    case "--pretty": pretty = true
    case "--min-confidence":
        i += 1
        guard i < argv.count, let v = Float(argv[i]) else { die("ocr: --min-confidence needs a number", 2) }
        minConfidence = v
    case "--lang":
        i += 1
        guard i < argv.count else { die("ocr: --lang needs a value", 2) }
        languages = argv[i].split(separator: ",").map { String($0).trimmingCharacters(in: .whitespaces) }
    case "-h", "--help":
        print("usage: ocr <image.png> [--json] [--pretty] [--min-confidence 0.0] [--lang zh-Hans,en-US]")
        exit(0)
    default:
        if a.hasPrefix("-") { die("ocr: unknown flag \(a)", 2) }
        if inputPath != nil { die("ocr: only one image path allowed", 2) }
        inputPath = a
    }
    i += 1
}

guard let path = inputPath else {
    die("usage: ocr <image.png> [--json] [--pretty] [--min-confidence 0.0] [--lang zh-Hans,en-US]", 2)
}

// MARK: - load image
let url = URL(fileURLWithPath: path)
guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
      let cg = CGImageSourceCreateImageAtIndex(src, 0, nil)
else {
    die("ocr: cannot read image at \(path)", 3)
}

// MARK: - recognize
struct Line {
    let text: String
    let confidence: Float
    let x: CGFloat      // normalized, top-left origin
    let y: CGFloat
    let w: CGFloat
    let h: CGFloat
}

// text, confidence, bbox (Vision: bottom-left origin)
var observations: [(String, Float, CGRect)] = []

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
// Chinese needs a newer revision than the default on some releases; ask for the newest and fall
// back if the language set is rejected.
request.revision = VNRecognizeTextRequestRevision3
request.recognitionLanguages = languages

func run(_ languages: [String]) -> Bool {
    request.recognitionLanguages = languages
    do {
        try VNImageRequestHandler(cgImage: cg, options: [:]).perform([request])
    } catch {
        FileHandle.standardError.write("ocr: perform failed for \(languages): \(error.localizedDescription)\n".data(using: .utf8)!)
        return false
    }
    observations = []
    for r in request.results ?? [] {
        guard let top = r.topCandidates(1).first else { continue }
        observations.append((top.string, top.confidence, r.boundingBox))
    }
    return true
}

if !run(languages) {
    // Retry once with English-only in case the zh-Hans language set is unsupported here.
    if languages == ["en-US"] || !run(["en-US"]) {
        die("ocr: Vision failed to recognize \(path)", 4)
    }
}

// MARK: - assemble lines
// Vision returns one observation per visual line most of the time, but splits long rows and
// short UI labels. Group observations whose vertical centers are within half a line height,
// then order the groups top -> bottom, and within a group left -> right.
let raw = observations.filter { $0.1 >= minConfidence }

var groups: [[(String, Float, CGRect)]] = []
for o in raw.sorted(by: { $0.2.midY > $1.2.midY }) {   // Vision y grows upward
    if var last = groups.last, let anchor = last.first {
        let tol = max(anchor.2.height, o.2.height) * 0.5
        if abs(anchor.2.midY - o.2.midY) <= tol {
            last.append(o)
            groups[groups.count - 1] = last
            continue
        }
    }
    groups.append([o])
}

var lines: [Line] = []
for g in groups {
    let ordered = g.sorted { $0.2.minX < $1.2.minX }
    let text = ordered.map { $0.0 }.joined(separator: " ")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    if text.isEmpty { continue }
    let boxes = ordered.map { $0.2 }
    let minX = boxes.map { $0.minX }.min()!
    let maxX = boxes.map { $0.maxX }.max()!
    let minY = boxes.map { $0.minY }.min()!      // Vision bottom-left
    let maxY = boxes.map { $0.maxY }.max()!
    let conf = ordered.map { $0.1 }.min()!        // weakest fragment decides the line's confidence
    lines.append(Line(
        text: text,
        confidence: conf,
        x: minX,
        y: 1.0 - maxY,                            // flip to top-left origin
        w: maxX - minX,
        h: maxY - minY
    ))
}

// MARK: - output
func f(_ v: CGFloat) -> String { String(format: "%.4f", Double(v)) }
func esc(_ s: String) -> String {
    var o = ""
    for ch in s.unicodeScalars {
        switch ch {
        case "\"": o += "\\\""
        case "\\": o += "\\\\"
        case "\n": o += "\\n"
        case "\r": o += "\\r"
        case "\t": o += "\\t"
        default:
            if ch.value < 0x20 { o += String(format: "\\u%04x", ch.value) } else { o.unicodeScalars.append(ch) }
        }
    }
    return o
}

if jsonOut {
    var parts: [String] = []
    for l in lines {
        parts.append("{\"text\":\"\(esc(l.text))\",\"confidence\":\(String(format: "%.3f", Double(l.confidence))),"
            + "\"x\":\(f(l.x)),\"y\":\(f(l.y)),\"w\":\(f(l.w)),\"h\":\(f(l.h))}")
    }
    let body = "{\"ok\":true,\"count\":\(lines.count),\"lines\":[" + parts.joined(separator: pretty ? ",\n  " : ",") + "]}"
    print(body)
} else {
    for l in lines { print(l.text) }
}
exit(0)
