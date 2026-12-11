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
