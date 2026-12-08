import Foundation

public enum DSHReaderError: Error, CustomStringConvertible {
    case rootMissing(String)
    case zstdMissing
    case decompressFailed(String)
    case unreadable(String)
    case incompleteInventory(limit: Int, found: Int)

    public var description: String {
        switch self {
        case .rootMissing(let path):
            return "DSH sessions directory not found: " + path
        case .zstdMissing:
            return "zstd is required to read .zstd session files (brew install zstd)"
        case .decompressFailed(let message):
            return "zstd failed: " + message
        case .unreadable(let message):
            return "cannot read session: " + message
        case let .incompleteInventory(limit, found):
            return "full sync found \(found) sessions, exceeding --limit \(limit); omit --limit to send the complete inventory"
        }
    }
}

/// Reads DeepSeek Harness session files (v4 JSONL, optionally zstd-compressed)
/// and maps them onto the hub session model.
///
/// The on-disk format is owned by DSH and may change; this adapter is best-effort
/// and only consumes: the session header, session/title, user/message (text parts
/// from real user turns) and assistant/message (text parts only).
public struct DSHReader {
    public var root: URL
    public var zstdCommand: String

    public init(root: URL, zstdCommand: String = "zstd") {
        self.root = root
        self.zstdCommand = zstdCommand
    }

    public static func defaultRoot() -> URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".dsh")
            .appendingPathComponent("sessions")
    }

    public struct SessionFile: Hashable {
        public var url: URL
        public var sessionId: String
        public var modified: Date
        var version: SyncCheckpoint.Version?
    }

    public func sessionFiles(requireComplete: Bool = false) throws -> [SessionFile] {
        let fm = FileManager.default
        guard fm.fileExists(atPath: root.path) else {
            throw DSHReaderError.rootMissing(root.path)
        }
        var files: [SessionFile] = []
        let filenames = ["session.v4.jsonl.zstd", "session.v4.jsonl", "session.jsonl"]
        let workspaces = try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
        for workspace in workspaces where workspace.hasDirectoryPath {
            let sessions: [URL]
            do {
                sessions = try fm.contentsOfDirectory(at: workspace, includingPropertiesForKeys: nil)
            } catch {
                if requireComplete { throw error }
                continue
            }
            for sessionDir in sessions where sessionDir.hasDirectoryPath {
                let name: String?
                if requireComplete {
                    // fileExists also returns false for inaccessible files.
                    let entries = try fm.contentsOfDirectory(atPath: sessionDir.path)
                    name = filenames.first(where: entries.contains)
                } else {
                    name = filenames.first { fm.fileExists(atPath: sessionDir.appendingPathComponent($0).path) }
                }
                guard let name else { continue }
                let candidate = sessionDir.appendingPathComponent(name)
                let attrs = try? candidate.resourceValues(forKeys: [.contentModificationDateKey, .attributeModificationDateKey, .fileSizeKey])
                var version: SyncCheckpoint.Version?
                if let modified = attrs?.contentModificationDate, let changed = attrs?.attributeModificationDate, let size = attrs?.fileSize {
                    version = .init(modified: modified, changed: changed, size: size)
                }
                files.append(SessionFile(url: candidate, sessionId: sessionDir.lastPathComponent,
                                         modified: attrs?.contentModificationDate ?? .distantPast, version: version))
            }
        }
        return files.sorted { $0.modified > $1.modified }
    }

    public func readRecent(limit: Int = 50) throws -> [HubSession] {
        var result: [HubSession] = []
        for file in try sessionFiles().prefix(max(0, limit)) {
            if let session = try? read(file.url) {
                result.append(session)
            }
        }
        return result
    }

    /// A full sync removes absent sessions at the Hub. Never provide a partial inventory.
    public func readAll(limit: Int? = nil) throws -> [HubSession] {
        let files = try sessionFiles(requireComplete: true)
        if let limit, files.count > limit {
            throw DSHReaderError.incompleteInventory(limit: limit, found: files.count)
        }
        return try files.map { try read($0.url, requireComplete: true) }
    }

    public func readSession(id: String) throws -> HubSession {
        let files = try sessionFiles()
        if let match = files.first(where: { $0.sessionId == id }) {
            return try read(match.url)
        }
        // Fall back to scanning headers when the directory name differs from the session id.
        for file in files.prefix(200) {
            if let session = try? read(file.url), session.id == id {
                return session
            }
        }
        throw DSHReaderError.unreadable("session " + id + " not found under " + root.path)
    }

    // MARK: - Parsing

    public func read(_ url: URL, requireComplete: Bool = false) throws -> HubSession {
        let data = try load(url)
        guard let text = String(data: data, encoding: .utf8) else {
            throw DSHReaderError.unreadable("not UTF-8: " + url.lastPathComponent)
        }

        var header: [String: Any]?
        var title: String?
        var messages: [HubMessage] = []
        var lastEventMillis: Double?

        for rawLine in text.split(separator: "\n", omittingEmptySubsequences: true) {
            guard let lineData = rawLine.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any],
                  let type = object["type"] as? String
            else {
                if requireComplete && !rawLine.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    throw DSHReaderError.unreadable("invalid session event in " + url.path)
                }
                continue
            }

            if let time = object["time"] as? Double { lastEventMillis = time }
            let payload = object["data"] as? [String: Any]

            switch type {
            case "session":
                header = object
            case "session/title":
                if let value = payload?["title"] as? String, !value.isEmpty { title = value }
            case "user/message":
                let source = payload?["source"] as? [String: Any]
                let kind = source?["kind"] as? String
                if let kind, kind != "user" { continue }
                let text = extractText(payload?["content"])
                if !text.isEmpty {
                    messages.append(HubMessage(role: "user", text: text, createdAt: isoString(lastEventMillis)))
                }
            case "assistant/message":
                let message = payload?["message"] as? [String: Any]
                let text = extractText(message?["content"], allowed: ["text"])
                if !text.isEmpty {
                    messages.append(HubMessage(role: "assistant", text: text, createdAt: isoString(lastEventMillis)))
                }
            default:
                continue
            }
        }

        guard let header else {
            throw DSHReaderError.unreadable("no session header in " + url.lastPathComponent)
        }
        let id = (header["id"] as? String) ?? url.deletingLastPathComponent().lastPathComponent
        let cwd = (header["cwd"] as? String) ?? ""
        let createdAt = isoString(header["createdAt"] as? Double) ?? isoString(lastEventMillis) ?? isoNow()
        let updatedAt = isoString(lastEventMillis) ?? createdAt
        let resolvedTitle = title ?? fallbackTitle(messages: messages, id: id)

        return HubSession(
            id: id,
            title: resolvedTitle,
            workspace: cwd,
            engine: "dsh",
            createdAt: createdAt,
            updatedAt: updatedAt,
            messages: messages
        )
    }

    private func load(_ url: URL) throws -> Data {
        if url.pathExtension != "zstd" {
            return try Data(contentsOf: url)
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = [zstdCommand, "-dc", url.path]
        let stdout = Pipe()
        let stderr = Pipe()
        process.standardOutput = stdout
        process.standardError = stderr
        do {
            try process.run()
        } catch {
            throw DSHReaderError.zstdMissing
        }
        let output = stdout.fileHandleForReading.readDataToEndOfFile()
        let errorData = stderr.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else {
            let message = String(data: errorData, encoding: .utf8) ?? "exit " + String(process.terminationStatus)
            if message.contains("not found") || message.contains("No such file") {
                throw DSHReaderError.zstdMissing
            }
            throw DSHReaderError.decompressFailed(message.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return output
    }

    private func extractText(_ content: Any?, allowed: Set<String> = ["text"]) -> String {
        guard let parts = content as? [[String: Any]] else { return "" }
        var chunks: [String] = []
        for part in parts {
            guard let kind = part["type"] as? String, allowed.contains(kind) else { continue }
            if let text = part["text"] as? String, !text.isEmpty { chunks.append(text) }
        }
        return chunks.joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func fallbackTitle(messages: [HubMessage], id: String) -> String {
        if let first = messages.first(where: { $0.role == "user" }), !first.text.isEmpty {
            let line = first.text.split(separator: "\n").first.map(String.init) ?? first.text
            return String(line.prefix(80))
        }
        return id
    }

    private func isoString(_ millis: Double?) -> String? {
        guard let millis else { return nil }
        let date = Date(timeIntervalSince1970: millis / 1000)
        return ISO8601DateFormatter.hub.string(from: date)
    }

    private func isoNow() -> String {
        ISO8601DateFormatter.hub.string(from: Date())
    }
}

extension ISO8601DateFormatter {
    static let hub: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
}
