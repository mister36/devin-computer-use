import XCTest
@testable import DevinComputerUseCore

final class WindowServerTests: XCTestCase {
    private func entry(_ id: UInt32, pid: pid_t = 1, layer: Int = 0, title: String = "",
                       _ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> WindowServer.Entry {
        WindowServer.Entry(id: id, pid: pid, layer: layer, title: title,
                           bounds: CGRect(x: x, y: y, width: w, height: h))
    }

    func testFrontWindowSkipsPopupsAndOtherApps() {
        let entries = [
            entry(9, pid: 2, title: "Other", 0, 0, 800, 600),
            entry(3, layer: 101, 100, 100, 300, 200),
            entry(2, 100, 100, 300, 60),
            entry(1, title: "Main", 20, 50, 1000, 900),
            entry(4, title: "Behind", 0, 0, 1000, 900),
        ]
        XCTAssertEqual(WindowServer.frontWindow(pid: 1, in: entries)?.id, 1)
        XCTAssertNil(WindowServer.frontWindow(pid: 3, in: entries))
    }

    func testOverlaysAreSameAppWindowsInFrontInsideTheBounds() {
        let entries = [
            entry(9, pid: 2, 100, 100, 200, 200),          // another app
            entry(5, layer: 101, 200, 300, 250, 120),      // menu
            entry(6, 300, 400, 280, 150),                  // autofill dropdown
            entry(7, 5000, 5000, 100, 100),                // elsewhere on screen
            entry(1, title: "Main", 20, 50, 1000, 900),
            entry(8, 100, 100, 200, 200),                  // behind the target
        ]
        XCTAssertEqual(WindowServer.windowWithOverlays(1, in: entries), [1, 6, 5])
        XCTAssertEqual(WindowServer.windowWithOverlays(42, in: entries), [42])
    }

    func testAnotherFullWindowInFrontIsNotAnOverlay() {
        let entries = [
            entry(2, title: "Front", 40, 70, 1000, 900),
            entry(1, title: "Main", 20, 50, 1000, 900),
        ]
        XCTAssertEqual(WindowServer.windowWithOverlays(1, in: entries), [1])
    }
}
