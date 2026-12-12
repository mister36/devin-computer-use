import AppKit
import Darwin
import Foundation
import SwiftUI

/// Entry point used by the executable target: installs the delegate and runs
/// the AppKit loop.
public func runHelperApp() -> Never {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular) // dock icon + menu-bar status item
    let delegate = AppDelegate()
    app.delegate = delegate
    app.run()
    exit(0)
}

// Regular windowed app (dock icon + menu-bar status item): the main window
// hosts the chat UI; the socket server keeps running when it is closed.
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var statusItem: NSStatusItem!
    private var server: SocketServer!
    private let statusMenuItem = NSMenuItem()
    private var mainWindow: NSWindow?

    var socketPath: String {
        Approval.shared.supportDir.appendingPathComponent("helper.sock").path
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMainMenu()
        let hosting = NSHostingController(rootView: RootView())
        let window = NSWindow(contentViewController: hosting)
        window.title = "Devin Computer Use"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.minSize = NSSize(width: 860, height: 560)
        window.setContentSize(NSSize(width: 1080, height: 760))
        window.delegate = self
        window.center()
        window.makeKeyAndOrderFront(nil)
        mainWindow = window
        NSApp.activate(ignoringOtherApps: true)

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.title = "◉"
        statusItem.button?.toolTip = "Devin Computer Use"

        let menu = NSMenu()
        let open = NSMenuItem(title: "Open Devin Computer Use", action: #selector(showMainWindow), keyEquivalent: "")
        open.target = self
        menu.addItem(open)
        statusMenuItem.title = statusLine()
        statusMenuItem.isEnabled = false
        menu.addItem(statusMenuItem)
        menu.addItem(.separator())
        let allowed = NSMenuItem(title: "Allowed apps…", action: #selector(showAllowedApps), keyEquivalent: "")
        allowed.target = self
        menu.addItem(allowed)
        let accessibility = NSMenuItem(title: "Open Accessibility Settings", action: #selector(openAccessibilitySettings), keyEquivalent: "")
        accessibility.target = self
        menu.addItem(accessibility)
        let screen = NSMenuItem(title: "Open Screen Recording Settings", action: #selector(openScreenRecordingSettings), keyEquivalent: "")
        screen.target = self
        menu.addItem(screen)
        menu.addItem(.separator())
        let quit = NSMenuItem(title: "Quit Devin Computer Use", action: #selector(quitApp), keyEquivalent: "q")
        quit.target = self
        menu.addItem(quit)
        statusItem.menu = menu

        RequestHandler.shared.statusChanged = { [weak self] in
            self?.statusMenuItem.title = self?.statusLine() ?? ""
        }

        do {
            server = SocketServer(socketPath: socketPath)
            try server.start()
        } catch {
            let alert = NSAlert()
            alert.messageText = "Devin Computer Use failed to start"
            alert.informativeText = "\(error)"
            alert.runModal()
        }

        // Warm the TCC prompts lazily: do not request permissions until the
        // first request needs them, but surface a clear status in the menu.
        statusMenuItem.title = statusLine()
    }

    private func installMainMenu() {
        func add(_ menu: NSMenu, _ title: String, _ key: String, _ action: Selector?,
                 _ modifiers: NSEvent.ModifierFlags = .command, target: AnyObject? = nil) {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
            item.keyEquivalentModifierMask = modifiers
            item.target = target
            menu.addItem(item)
        }

        let mainMenu = NSMenu()

        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        appItem.submenu = appMenu
        add(appMenu, "Hide Devin Computer Use", "h", #selector(NSApplication.hide(_:)))
        add(appMenu, "Hide Others", "h", #selector(NSApplication.hideOtherApplications(_:)), [.command, .option])
        add(appMenu, "Show All", "", #selector(NSApplication.unhideAllApplications(_:)))
        appMenu.addItem(.separator())
        add(appMenu, "Quit Devin Computer Use", "q", #selector(quitApp), target: self)

        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "Edit")
        editItem.submenu = editMenu
        add(editMenu, "Undo", "z", Selector(("undo:")))
        add(editMenu, "Redo", "z", Selector(("redo:")), [.command, .shift])
        editMenu.addItem(.separator())
        add(editMenu, "Cut", "x", #selector(NSText.cut(_:)))
        add(editMenu, "Copy", "c", #selector(NSText.copy(_:)))
        add(editMenu, "Paste", "v", #selector(NSText.paste(_:)))
        add(editMenu, "Paste and Match Style", "v", #selector(NSTextView.pasteAsPlainText(_:)),
            [.command, .option, .shift])
        add(editMenu, "Delete", "", #selector(NSText.delete(_:)))
        add(editMenu, "Select All", "a", #selector(NSText.selectAll(_:)))

        let windowItem = NSMenuItem()
        mainMenu.addItem(windowItem)
        let windowMenu = NSMenu(title: "Window")
        windowItem.submenu = windowMenu
        add(windowMenu, "Minimize", "m", #selector(NSWindow.performMiniaturize(_:)))
        add(windowMenu, "Close", "w", #selector(NSWindow.performClose(_:)))

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    private func statusLine() -> String {
        let ax = Screenshot.accessibilityGranted() ? "Accessibility ✓" : "Accessibility ✗"
        let sr = Screenshot.screenRecordingGranted() ? "Screen Recording ✓" : "Screen Recording ✗"
        let busy = RequestHandler.shared.isBusy ? " — working…" : ""
        return "\(ax) · \(sr)\(busy)"
    }

    @objc private func showAllowedApps() {
        let apps = Approval.shared.alwaysAllowed.sorted()
        guard !apps.isEmpty else {
            let alert = NSAlert()
            alert.messageText = "No always-allowed apps"
            alert.informativeText = "Apps Devin has been allowed to use will appear here."
            alert.runModal()
            return
        }
        let alert = NSAlert()
        alert.messageText = "Always-allowed apps"
        alert.informativeText = apps.joined(separator: "\n")
        alert.addButton(withTitle: "Reset all")
        alert.addButton(withTitle: "Done")
        if alert.runModal() == .alertFirstButtonReturn {
            Approval.shared.reset()
        }
    }

    @objc private func openAccessibilitySettings() {
        NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")!)
    }

    @objc private func openScreenRecordingSettings() {
        NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")!)
    }

    @objc private func quitApp() {
        server?.stop()
        NSApp.terminate(nil)
    }

    @objc private func showMainWindow() {
        mainWindow?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // Closing the window hides it; the app keeps running for the socket.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    // Dock click re-shows the main window.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            showMainWindow()
        }
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        MainActor.assumeIsolated { ChatStore.shared.flushToDisk() }
        server?.stop()
    }
}

// Dispatches helper methods to AX/screenshot/input work. Runs on the main
// thread (the socket server hops via DispatchQueue.main.sync).
final class RequestHandler {
    static let shared = RequestHandler()

    var statusChanged: (() -> Void)?
    private(set) var isBusy = false

    private let reader = TreeReader()

    // Apps already approved on the socket thread, keyed by request id.
    private var approvedApps: [Int: ResolvedApp] = [:]
    private let approvalLock = NSLock()

    /// Runs on the socket thread BEFORE the main hop: resolves the app param
    /// and passes it through the approval gate (which may block on a
    /// semaphore waiting for a chat-window card — safe off-main only).
    /// Returns an error response on denial/failure, nil to proceed.
    func preflight(_ request: HelperRequest) -> HelperResponse? {
        switch request.method {
        case "ping", "list_apps", "open_app":
            return nil
        default:
            break
        }
        guard let spec = request.params?["app"]?.stringValue else {
            return nil // let dispatch report bad_request on the main thread
        }
        do {
            let app = try AppResolver.resolve(spec)
            try Approval.shared.check(appName: app.name, bundleId: app.bundleId)
            approvalLock.lock()
            approvedApps[request.id] = app
            approvalLock.unlock()
            return nil
        } catch let error as HelperException {
            return .failure(id: request.id, code: error.code, message: error.message)
        } catch {
            return .failure(id: request.id, code: "internal", message: "\(error)")
        }
    }

    func handle(_ request: HelperRequest) -> HelperResponse {
        isBusy = true
        statusChanged?()
        defer {
            isBusy = false
            statusChanged?()
        }
        do {
            let result = try dispatch(request)
            return .ok(id: request.id, result)
        } catch let error as HelperException {
            return .failure(id: request.id, code: error.code, message: error.message)
        } catch {
            return .failure(id: request.id, code: "internal", message: "\(error)")
        }
    }

    private func param(_ request: HelperRequest, _ name: String) -> JSONValue? {
        request.params?[name]
    }

    private func requireString(_ request: HelperRequest, _ name: String) throws -> String {
        guard let value = param(request, name)?.stringValue else {
            throw HelperException("bad_request", "Missing string param \"\(name)\".")
        }
        return value
    }

    private func dispatch(_ request: HelperRequest) throws -> [String: JSONValue] {
        switch request.method {
        case "ping":
            return [
                "version": .string("0.1.0"),
                "accessibility": .bool(Screenshot.accessibilityGranted()),
                "screenRecording": .bool(Screenshot.screenRecordingGranted()),
                "screenLocked": .bool(Screenshot.screenLocked()),
                "displayAsleep": .bool(Screenshot.displayAsleep()),
            ]
        case "list_apps":
            return try listApps()
        case "open_app":
            let app = try requireString(request, "app")
            return try openApp(app)
        case "get_app_state":
            let app = try gatedApp(request)
            return try appState(app, request: request)
        case "click":
            let app = try gatedApp(request)
            try doClick(app: app, request: request)
            return ["ok": .bool(true)]
        case "type_text":
            let app = try gatedApp(request)
            try doType(app: app, request: request)
            return ["ok": .bool(true)]
        case "press_key":
            let app = try gatedApp(request)
            try Input.key(pid: app.pid,
                          name: requireString(request, "key"),
                          modifiers: param(request, "modifiers")?.arrayValue?.compactMap { $0.stringValue } ?? [])
            return ["ok": .bool(true)]
        case "scroll":
            let app = try gatedApp(request)
            try doScroll(app: app, request: request)
            return ["ok": .bool(true)]
        case "drag":
            let app = try gatedApp(request)
            try doDrag(app: app, request: request)
            return ["ok": .bool(true)]
        case "set_value":
            let app = try gatedApp(request)
            try doSetValue(app: app, request: request)
            return ["ok": .bool(true)]
        default:
            throw HelperException("unknown_method", "Unknown method \"\(request.method)\".")
        }
    }

    /// Resolve the app param (reusing the pre-approved app from preflight
    /// when present) and check Accessibility permission.
    private func gatedApp(_ request: HelperRequest) throws -> ResolvedApp {
        guard Screenshot.requestAccessibility() else {
            throw HelperException("permission_required",
                                  "Accessibility access is not granted. Enable \"Devin Computer Use\" in System Settings > Privacy & Security > Accessibility.")
        }
        approvalLock.lock()
        let approved = approvedApps.removeValue(forKey: request.id)
        approvalLock.unlock()
        if let approved {
            return approved
        }
        // No preflight (e.g. missing app param resolved by spec validation).
        let spec = try requireString(request, "app")
        let app = try AppResolver.resolve(spec)
        try Approval.shared.check(appName: app.name, bundleId: app.bundleId)
        return app
    }

    private func listApps() throws -> [String: JSONValue] {
        var apps: [JSONValue] = []
        let frontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier
        for running in NSWorkspace.shared.runningApplications where running.activationPolicy == .regular {
            let windows = windowList(pid: running.processIdentifier)
            guard !windows.isEmpty else { continue }
            apps.append(.object([
                "pid": .number(Double(running.processIdentifier)),
                "name": .string(running.localizedName ?? ""),
                "bundleId": running.bundleIdentifier.map { .string($0) } ?? .null,
                "active": .bool(running.processIdentifier == frontmost),
                "windows": .array(windows),
            ]))
        }
        return ["apps": .array(apps)]
    }

    private func windowList(pid: pid_t) -> [JSONValue] {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else {
            return []
        }
        return list.compactMap { info in
            guard let owner = info[kCGWindowOwnerPID as String] as? Int32, owner == pid,
                  let id = info[kCGWindowNumber as String] as? UInt32 else { return nil }
            let title = info[kCGWindowName as String] as? String ?? ""
            var bounds: [Double] = [0, 0, 0, 0]
            if let rect = info[kCGWindowBounds as String] as? [String: CGFloat] {
                bounds = [Double(rect["X"] ?? 0), Double(rect["Y"] ?? 0),
                          Double(rect["Width"] ?? 0), Double(rect["Height"] ?? 0)]
            }
            return .object([
                "id": .number(Double(id)),
                "title": .string(title),
                "bounds": .array(bounds.map { .number($0) }),
            ])
        }
    }

    private func appState(_ app: ResolvedApp, request: HelperRequest) throws -> [String: JSONValue] {
        let windowId = param(request, "windowId")?.doubleValue.map { CGWindowID(UInt32($0)) }
        let maxNodes = param(request, "maxNodes")?.intValue ?? AX.maxNodesDefault
        let maxDepth = param(request, "maxDepth")?.intValue ?? AX.maxDepthDefault
        let wantScreenshot = param(request, "screenshot")?.boolValue ?? true

        let menuBar = param(request, "menuBar")?.boolValue ?? false

        let (window, info, elements, truncated) = reader.flatten(
            app: app, windowId: windowId, maxNodes: maxNodes, maxDepth: maxDepth, includeMenuBar: menuBar)

        var result: [String: JSONValue] = [
            "app": .object([
                "pid": .number(Double(app.pid)),
                "name": .string(app.name),
                "bundleId": app.bundleId.map { .string($0) } ?? .null,
            ]),
            "window": .object([
                "id": .number(Double(info.id)),
                "title": .string(info.title),
                "bounds": .rect(info.bounds),
            ]),
            "elements": .array(elements.map { .object($0.json) }),
            "truncated": .bool(truncated),
        ]
        if wantScreenshot, Screenshot.requestScreenRecording(),
           let shot = Screenshot.captureWindow(info.id, windowBounds: info.bounds) {
            result["screenshot"] = .object(shot)
        }
        if CFEqual(window, app.element) {
            var why = "Accessibility reported no windows for \(app.name); the element tree has no window content"
            why += menuBar ? " beyond the menu bar" : " (pass menuBar: true to list the menu bar)"
            why += info.id != 0 ? "; the screenshot is of its front on-screen window." : "."
            if Screenshot.screenLocked() { why += " The screen is locked." }
            if Screenshot.displayAsleep() { why += " The display is asleep." }
            result["warning"] = .string(why)
        }
        return result
    }

    // Resolve click target: elementId -> AX element centre on screen, or x,y
    // (window-relative points) -> screen point.
    private func targetPoint(app: ResolvedApp, request: HelperRequest) throws -> (point: CGPoint, element: AXUIElement?) {
        if let id = param(request, "elementId")?.intValue {
            guard let element = reader.cache.element(pid: app.pid, id: id) else {
                throw HelperException("stale_element", "Element \(id) is gone; call get_app_state again.")
            }
            if let point = reader.screenPoint(for: element) {
                return (point, element)
            }
            throw HelperException("stale_element", "Element \(id) has no bounds.")
        }
        guard let x = param(request, "x")?.doubleValue, let y = param(request, "y")?.doubleValue else {
            throw HelperException("bad_request", "click/scroll needs elementId or x,y.")
        }
        let origin = reader.frontWindowOrigin(app: app)
        return (CGPoint(x: origin.x + x, y: origin.y + y), nil)
    }

    private func doClick(app: ResolvedApp, request: HelperRequest) throws {
        let button = param(request, "button")?.stringValue ?? "left"
        let count = param(request, "count")?.intValue ?? 1
        let (point, element) = try targetPoint(app: app, request: request)
        if let element, count == 1, button == "left", Input.press(element) {
            return
        }
        Input.click(pid: app.pid, point: point, button: button, count: count)
    }

    private func doType(app: ResolvedApp, request: HelperRequest) throws {
        let text = try requireString(request, "text")
        let replace = param(request, "replace")?.boolValue ?? false
        let submit = param(request, "submit")?.boolValue ?? false
        if let id = param(request, "elementId")?.intValue {
            guard let element = reader.cache.element(pid: app.pid, id: id) else {
                throw HelperException("stale_element", "Element \(id) is gone; call get_app_state again.")
            }
            if replace {
                // Prefer setting the value directly when supported.
                if AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFString) == .success {
                    if submit { try Input.key(pid: app.pid, name: "return", modifiers: []) }
                    return
                }
            }
            Input.focus(element)
        }
        if replace {
            Input.selectAll(pid: app.pid)
        }
        Input.typeText(pid: app.pid, text: text)
        if submit {
            try Input.key(pid: app.pid, name: "return", modifiers: [])
        }
    }

    private func doScroll(app: ResolvedApp, request: HelperRequest) throws {
        let dx = param(request, "dx")?.doubleValue ?? 0
        let dy = param(request, "dy")?.doubleValue ?? 0
        let (point, _) = try targetPoint(app: app, request: request)
        Input.scroll(pid: app.pid, point: point, dx: dx, dy: dy)
    }

    private func doDrag(app: ResolvedApp, request: HelperRequest) throws {
        guard let from = param(request, "from")?.objectValue,
              let to = param(request, "to")?.objectValue,
              let fx = from["x"]?.doubleValue, let fy = from["y"]?.doubleValue,
              let tx = to["x"]?.doubleValue, let ty = to["y"]?.doubleValue else {
            throw HelperException("bad_request", "drag needs from:{x,y} and to:{x,y}.")
        }
        let origin = reader.frontWindowOrigin(app: app)
        Input.drag(pid: app.pid,
                   from: CGPoint(x: origin.x + fx, y: origin.y + fy),
                   to: CGPoint(x: origin.x + tx, y: origin.y + ty))
    }

    private func doSetValue(app: ResolvedApp, request: HelperRequest) throws {
        guard let id = param(request, "elementId")?.intValue,
              let element = reader.cache.element(pid: app.pid, id: id) else {
            throw HelperException("stale_element", "Element is gone; call get_app_state again.")
        }
        guard let value = param(request, "value") else {
            throw HelperException("bad_request", "set_value needs a value.")
        }
        let cf: CFTypeRef
        switch value {
        case .string(let s): cf = s as CFString
        case .number(let n): cf = n as CFNumber
        case .bool(let b): cf = b as CFBoolean
        default: cf = "\(value)" as CFString
        }
        guard AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, cf) == .success else {
            throw HelperException("action_failed", "Element does not accept AXValue.")
        }
    }

    private func openApp(_ spec: String) throws -> [String: JSONValue] {
        if let existing = try? AppResolver.resolve(spec) {
            NSRunningApplication(processIdentifier: existing.pid)?.activate()
            return ["pid": .number(Double(existing.pid))]
        }
        var url: URL?
        if spec.contains(".") {
            url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: spec)
        }
        if url == nil {
            url = NSWorkspace.shared.urlForApplication(toOpen: URL(fileURLWithPath: "/\(spec)"))
        }
        if url == nil {
            // Try "open -a <name>" as a fallback.
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            process.arguments = ["-a", spec]
            try? process.run()
            process.waitUntilExit()
        } else {
            let semaphore = DispatchSemaphore(value: 0)
            var launchedPid: pid_t = 0
            NSWorkspace.shared.openApplication(at: url!, configuration: NSWorkspace.OpenConfiguration()) { app, _ in
                launchedPid = app?.processIdentifier ?? 0
                semaphore.signal()
            }
            _ = semaphore.wait(timeout: .now() + 10)
            if launchedPid > 0 {
                return ["pid": .number(Double(launchedPid))]
            }
        }
        if let resolved = try? AppResolver.resolve(spec) {
            return ["pid": .number(Double(resolved.pid))]
        }
        throw HelperException("app_not_found", "Could not launch \"\(spec)\".")
    }
}
