import AppKit
import XCTest
@testable import MDEditor

/// A click on a link opens it in the browser; inside a link that is being edited it only moves the caret.
/// Clicks are native mouse events sent to the web view.
@MainActor
final class LinkClickTests: XCTestCase {
    private var h: EditorHarness!

    override func tearDown() async throws { h?.close(); h = nil }

    /// Center of `text` in the page; `dx` > 0 is a point that far to the right of its end.
    private func point(of text: String, rightBy dx: Double? = nil) async throws -> NSPoint {
        let xy = try await h.js("""
        const walker = document.createTreeWalker(mdeditor.root(), NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const i = walker.currentNode.textContent.indexOf(text);
          if (i < 0) continue;
          const r = document.createRange(); r.setStart(walker.currentNode, i); r.setEnd(walker.currentNode, i + text.length);
          const b = r.getBoundingClientRect();
          if (b.width) return [dx === null ? b.left + b.width / 2 : b.right + dx, b.top + b.height / 2];
        }
        return null;
        """, ["text": text, "dx": dx.map { $0 as Any } ?? NSNull()]) as? [Double]
        let p = try XCTUnwrap(xy, "\(text) is not visible")
        return h.controller.webView.convert(NSPoint(x: p[0], y: p[1]), to: nil)
    }

    private func click(_ text: String, rightBy dx: Double? = nil, flags: NSEvent.ModifierFlags = []) async throws {
        let p = try await point(of: text, rightBy: dx)
        func event(_ type: NSEvent.EventType) -> NSEvent {
            NSEvent.mouseEvent(with: type, location: p, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
                               windowNumber: h.window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
        }
        h.controller.webView.mouseDown(with: event(.leftMouseDown))
        h.controller.webView.mouseUp(with: event(.leftMouseUp))
        try await Task.sleep(for: .milliseconds(300))
    }

    private func caretText() async throws -> String? {
        try await h.js("return getSelection().focusNode?.textContent") as? String
    }

    func testClickOpensEveryKindOfLink() async throws {
        h = try await EditorHarness(text: """
        Start here.

        Inline [site](https://example.com/a "T") and **bold [inner](https://example.com/b)**.

        Bare https://example.com/c_d_e, then (https://example.com/f) and https://example.com/g_(h).

        Reference [docs][Ref] and [short].

        | a | b |
        |---|---|
        | [cell](https://example.com/i) | https://example.com/j |

        [ref]: https://example.com/k "title"
        [short]: https://example.com/l

        """)
        try await h.focus()
        try await h.select("Start", collapseToEnd: true)
        let before = h.controller.webView.url
        for (text, path) in [("site", "a"), ("inner", "b"), ("https://example.com/c_d_e", "c_d_e"),
                             ("https://example.com/f", "f"), ("https://example.com/g", "g_(h)"), ("docs", "k"),
                             ("short", "l"), ("cell", "i"), ("https://example.com/j", "j")] {
            h.opened = []
            try await click(text)
            XCTAssertEqual(h.opened.map(\.absoluteString), ["https://example.com/\(path)"], "click on \(text)")
            let caret = try await caretText()
            XCTAssertEqual(caret, "Start", "the caret moved after a click on \(text)")
        }
        XCTAssertEqual(h.controller.webView.url, before)
        XCTAssertTrue(h.changes.isEmpty)
    }

    func testLinkedImageOpensTheLinkNotTheImage() async throws {
        h = try await EditorHarness(text: "[see ![p](https://example.com/pic.png)](https://example.com/page)\n")
        try await click("see")
        XCTAssertEqual(h.opened.map(\.absoluteString), ["https://example.com/page"])
    }

    func testClickInsideEditedLinkOnlyMovesTheCaret() async throws {
        h = try await EditorHarness(text: "Inline [website](https://example.com/a) text\n\nBare https://zone.test/b text\n")
        try await h.focus()
        try await h.select("webs", collapseToEnd: true)
        try await h.js("mdeditor.root().dispatchEvent(new KeyboardEvent('keyup', {key: 'ArrowRight', bubbles: true}))")
        try await waitUntil(3, "link source shown") {
            try await self.h.js("return !!document.querySelector('[data-type=a].vditor-ir__node--expand')") as? Bool == true
        }
        try await click("ite") // each click splits the text where it lands, so every click aims at its own piece
        XCTAssertEqual(h.opened, [])
        try await click("web", flags: .command)
        XCTAssertEqual(h.opened.map(\.absoluteString), ["https://example.com/a"])

        h.opened = []
        try await h.select("https://zone", collapseToEnd: true)
        try await click(".test")
        XCTAssertEqual(h.opened, [])
        try await click("//zo", flags: .command)
        XCTAssertEqual(h.opened.map(\.absoluteString), ["https://zone.test/b"])

        // The caret has left the URL: its text node stays split, the whole URL still opens.
        h.opened = []
        let pieces = try await h.js("""
        const p = Array.from(mdeditor.root().querySelectorAll('p')).find(p => p.textContent.startsWith('Bare'));
        p.firstChild.splitText(12);
        getSelection().collapse(p.lastChild, p.lastChild.length);
        return p.childNodes.length;
        """) as? Int
        XCTAssertGreaterThan(try XCTUnwrap(pieces), 1)
        try await click("htt")
        XCTAssertEqual(h.opened.map(\.absoluteString), ["https://zone.test/b"])
    }

    func testClicksThatMustNotOpen() async throws {
        h = try await EditorHarness(text: """
        Plain words `https://example.com/code` tail

        https://example.com/end

        ```
        https://example.com/block
        ```

        [local](other.md)

        """)
        try await h.focus()
        try await click("Plain words")
        try await click("https://example.com/code")
        try await click("https://example.com/end", rightBy: 60)
        try await click("https://example.com/block")
        try await click("local")
        XCTAssertEqual(h.opened, [])
        let caret = try await caretText()
        XCTAssertEqual(caret.map { "local".contains($0) }, true, "a link the app does not open takes the caret")
    }

    func testBareURLsAreMarkedAndFollowEdits() async throws {
        h = try await EditorHarness(text: "One https://example.com/a and `https://example.com/code`\n\nlast\n")
        func marked() async throws -> [String]? {
            try await h.js("return Array.from(CSS.highlights.get('mdedit-url') || [], r => r.toString())") as? [String]
        }
        let initial = try await marked()
        XCTAssertEqual(initial, ["https://example.com/a"])
        try await h.focus()
        try await h.select("last", collapseToEnd: true)
        try await h.insertText(" https://example.com/new")
        try await waitUntil(5, "new URL marked") { try await marked() == ["https://example.com/a", "https://example.com/new"] }
        h.controller.setMode(.source)
        try await waitUntil(20, "no marks in Source mode") { try await marked() == [] }
    }

    func testMarkingBigFileIsFast() async throws {
        h = try await EditorHarness(text: try Samples.text("big.md") + String(repeating: "See https://example.com/x here.\n\n", count: 500))
        let ms = try await h.js("const t = performance.now(); mdeditor.markBareURLs(); return performance.now() - t") as? Double
        print("markBareURLs big.md: \(ms ?? -1) ms")
        XCTAssertLessThan(try XCTUnwrap(ms), 50)
    }
}
