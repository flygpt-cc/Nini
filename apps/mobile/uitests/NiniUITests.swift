//
//  NiniUITests.swift
//
//  XCUITest smoke coverage for the Nini mobile shell.
//
//  This file is *not* compiled from here directly: `apps/mobile/scripts/add-uitest-target.mjs`
//  copies it into `apps/mobile/ios/NiniUITests/NiniUITests.swift` and wires the
//  `NiniUITests` target into the generated Xcode project (see that script and
//  `plugins/withUITestTarget.js`). Keep this file dependency-free.
//
//  Covered flows:
//    1. cold start reaches the session list, and the first session row exists;
//    2. tapping the first session row opens the conversation and the composer
//       input is on screen.
//
//  Every failure attaches the full element tree and a screenshot (XCTAttachment,
//  lifetime .keepAlways). `scripts/run-uitest.sh` exports those attachments to
//  apps/mobile/screenshots/xcuitest/<timestamp>/.
//
//  Identifiers asserted here come from the app (React Native `testID` becomes
//  the iOS accessibilityIdentifier):
//    session-list                 — SessionList's SectionList container
//    session-row-<id>             — one row in SessionList
//    composer-input               — ChatScreen's composer TextInput
//    Try the demo →               — ConnectScreen's demo entry (static text)
//
//  A fresh install has no persisted connection, so cold start lands on the
//  connect screen. The demo walkthrough is the only zero-service path into the
//  session list, so the helper below taps it when the list is not already up.
//  If a previous run persisted a connection, the list is already visible and
//  the helper proceeds without touching the connect screen.
//

import XCTest

final class NiniUITests: XCTestCase {
  private var app: XCUIApplication!

  override func setUpWithError() throws {
    continueAfterFailure = false
    app = XCUIApplication()
    // Never talk to a real service from tests; the demo transport is in-memory.
    app.launchEnvironment["NINI_UITEST"] = "1"
    app.launch()
  }

  // MARK: - Test 1: cold start → session list

  func testColdStartShowsSessionList() throws {
    XCTAssertTrue(
      waitForSessionList(),
      "Session list did not appear within the timeout.\n\n\(app.debugDescription)"
    )
    attachScreenshot(named: "01-session-list")

    // The row is the contract-level assertion: it is a Pressable (accessible
    // button), so XCUITest always exposes it. The `session-list` container is
    // an RN SectionList and is asserted opportunistically.
    let firstRow = firstSessionRow
    let rowReady = firstRow.waitForExistence(timeout: 15)
    if !rowReady {
      attachTree(named: "failure-element-tree")
      attachScreenshot(named: "failure-first-session-row")
    }
    XCTAssertTrue(
      rowReady,
      "No `session-row-*` element on the session list.\n\n\(app.debugDescription)"
    )
    attachScreenshot(named: "02-first-session-row")
  }

  // MARK: - Test 2: first row → conversation composer

  func testOpenFirstSessionShowsComposer() throws {
    XCTAssertTrue(
      waitForSessionList(),
      "Session list did not appear within the timeout.\n\n\(app.debugDescription)"
    )

    let firstRow = firstSessionRow
    let rowReady = firstRow.waitForExistence(timeout: 15)
    if !rowReady {
      attachTree(named: "failure-element-tree")
      attachScreenshot(named: "failure-first-session-row")
    }
    XCTAssertTrue(
      rowReady,
      "No `session-row-*` element to tap.\n\n\(app.debugDescription)"
    )
    firstRow.tap()

    let composer = element("composer-input")
    let composerReady = composer.waitForExistence(timeout: 30)
    if !composerReady {
      attachTree(named: "failure-element-tree")
      attachScreenshot(named: "failure-chat-composer")
    }
    XCTAssertTrue(
      composerReady,
      "Composer input (`composer-input`) did not appear after opening the first session.\n\n\(app.debugDescription)"
    )
    attachScreenshot(named: "03-chat-composer")
  }

  // MARK: - T821: 导出 = 整目录 zip

  /// Drives 创作 → 最近作品 → 导出 → 导出 zip, and attaches screenshots while the
  /// bundle is being sealed (so the 「第 n/总数」 progress line is on the record),
  /// after the outcome line, and while the system share sheet is up.
  ///
  /// Not part of the default smoke run: it needs a prepared simulator (a reachable
  /// daemon + the seeded recents entry). Enable with `NINI_EXPORT_UITEST=1` and
  /// name the work with `NINI_EXPORT_SLUG` (default `t821-book`).
  func testExportBundleFlow() throws {
    try requireExportSeed()
    let slug = ProcessInfo.processInfo.environment["NINI_EXPORT_SLUG"] ?? "t821-book"
    try openExportTab(slug: slug)

    element("creation-export").tap()

    // Catch the progress line: 274 files over loopback still take a few seconds,
    // and the point of the screenshot is that the screen says 「第 n/总数」.
    var sawProgress = false
    for index in 0 ..< 24 {
      attachScreenshot(named: String(format: "10-export-progress-%02d", index))
      if element("creation-export-progress").exists {
        sawProgress = true
      }
      usleep(250_000)
      if element("creation-export-outcome").exists, index > 3 {
        break
      }
    }

    let outcome = element("creation-export-outcome")
    XCTAssertTrue(outcome.waitForExistence(timeout: 180), "no export outcome line\(app.debugDescription)")
    attachScreenshot(named: "11-export-outcome")
    XCTAssertTrue(sawProgress, "「第 n/总数」 never appeared while sealing")

    let line = outcome.label
    XCTAssertFalse(line.contains("导出失败"), "the bundle export failed: \(line)")

    // The system share sheet is presented by a remote view service; give it a
    // moment and photograph the whole screen, not just the app window.
    Thread.sleep(forTimeInterval: 3)
    attachScreenshot(named: "12-share-sheet")
  }

  /// The failure path: one chapter is unreadable on the daemon, so **no** zip may
  /// be produced and the screen must say 导出失败 (never 已生成).
  func testExportFailureFlow() throws {
    try requireExportSeed()
    let slug = ProcessInfo.processInfo.environment["NINI_EXPORT_FAIL_SLUG"] ?? "t821-fail"
    try openExportTab(slug: slug)
    element("creation-export").tap()

    let outcome = element("creation-export-outcome")
    XCTAssertTrue(outcome.waitForExistence(timeout: 120), "no export outcome line\(app.debugDescription)")
    attachScreenshot(named: "20-export-failed")
    let line = outcome.label
    XCTAssertTrue(line.contains("导出失败"), "a failed bundle must read as a failure, got: \(line)")
    XCTAssertFalse(line.contains("已生成"), "a failed bundle must not claim it wrote a file: \(line)")
  }

  /// The old-daemon path: a daemon without `files.raw` must degrade to T774's
  /// copy + paths **with the reason on screen**, never offer a zip it cannot fill.
  func testExportDegradedFlow() throws {
    try requireExportSeed()
    let slug = ProcessInfo.processInfo.environment["NINI_EXPORT_SLUG"] ?? "t821-book"
    try openExportTab(slug: slug)

    let reason = element("creation-export-reason")
    XCTAssertTrue(reason.waitForExistence(timeout: 15), "no degradation reason\n\(app.debugDescription)")
    attachScreenshot(named: "30-export-degraded")
    let line = reason.label
    XCTAssertTrue(line.contains("files.raw"), "the reason must name the missing capability: \(line)")
    XCTAssertFalse(line.contains("已生成"), "a degraded export wrote nothing: \(line)")
  }

  // MARK: - T821 helpers

  private func requireExportSeed() throws {
    guard ProcessInfo.processInfo.environment["NINI_EXPORT_UITEST"] == "1" else {
      throw XCTSkip("export UI test needs a seeded simulator (NINI_EXPORT_UITEST=1)")
    }
  }

  /// 创作 tab → 最近作品 row → 导出 tab.
  private func openExportTab(slug: String) throws {
    let tab = element("bottom-tab-creation")
    XCTAssertTrue(tab.waitForExistence(timeout: 60), "no creation tab\(app.debugDescription)")
    tab.tap()

    let home = element("creation-home")
    XCTAssertTrue(home.waitForExistence(timeout: 30), "no creation home\(app.debugDescription)")
    attachScreenshot(named: "00-creation-home")

    let row = element("creation-recent-\(slug)")
    XCTAssertTrue(row.waitForExistence(timeout: 15), "no recent work \(slug)\(app.debugDescription)")
    row.tap()

    let work = element("creation-work")
    XCTAssertTrue(work.waitForExistence(timeout: 30), "work screen did not open\(app.debugDescription)")
    attachScreenshot(named: "01-work")

    let exportTab = element("creation-tab-export")
    XCTAssertTrue(exportTab.waitForExistence(timeout: 15), "no export tab")
    exportTab.tap()

    let button = element("creation-export")
    XCTAssertTrue(button.waitForExistence(timeout: 15), "no export button")
    attachScreenshot(named: "02-export-tab")
  }

  // MARK: - Helpers

  /// Any element carrying `identifier`, regardless of the XCUIElement type RN
  /// mapped it to (View → otherElement, TextInput → textView, …).
  private func element(_ identifier: String) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: identifier).firstMatch
  }

  private var firstSessionRow: XCUIElement {
    app.descendants(matching: .any)
      .matching(NSPredicate(format: "identifier BEGINSWITH %@", "session-row-"))
      .firstMatch
  }

  /// Waits for the `session-list` container or a `session-row-*`, tapping the
  /// demo entry on the connect screen when this launch starts disconnected
  /// (fresh install). Returns true when either the container or a row is up.
  @discardableResult
  private func waitForSessionList(timeout: TimeInterval = 60) -> Bool {
    let list = element("session-list")
    let row = firstSessionRow
    if list.waitForExistence(timeout: 5) || row.exists {
      return true
    }

    // Fresh install: ConnectScreen with the "Try the demo →" card at the
    // bottom of a ScrollView. The card title is a StaticText with the same
    // words, so match the button's own label ("Try the demo →") and not the
    // title ("Try the demo").
    let demo = app.descendants(matching: .any)
      .matching(NSPredicate(format: "label CONTAINS[c] %@ AND label != %@", "Try the demo", "Try the demo"))
      .firstMatch
    if demo.waitForExistence(timeout: timeout / 2) {
      for _ in 0 ..< 6 where !demo.isHittable {
        app.swipeUp()
      }
      if demo.isHittable {
        demo.tap()
      }
    }

    let appeared = list.waitForExistence(timeout: timeout) || row.waitForExistence(timeout: 10)
    if !appeared {
      attachTree(named: "failure-element-tree")
      attachScreenshot(named: "failure-session-list")
    }
    return appeared
  }

  private func attachScreenshot(named name: String) {
    let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }

  private func attachTree(named name: String) {
    let attachment = XCTAttachment(string: app.debugDescription)
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }
}
