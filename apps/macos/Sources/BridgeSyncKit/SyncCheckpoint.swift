import Darwin
import Foundation

/// Shared by the CLI and the window for the same config. Hold the lock through
/// the Hub reply so a concurrent full reconciliation cannot invalidate a later receipt.
struct SyncCheckpoint: Codable, Equatable {
    struct Version: Codable, Hashable {
        var modified: Date
        var changed: Date
        var size: Int
    }

    let identity: String
    let root: String
    let maxMessages: Int
    var checkpoint: String?
    var files: [String: Version] = [:]

    func load(from url: URL) -> Self {
        guard let data = try? Data(contentsOf: url),
              let previous = try? JSONDecoder().decode(Self.self, from: data),
              previous.identity == identity, previous.root == root, previous.maxMessages == maxMessages, previous.checkpoint != nil
        else { return self }
        return previous
    }

    static func acquire(_ url: URL) async throws -> FileHandle {
        let fd = open(url.appendingPathExtension("lock").path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        while flock(fd, LOCK_EX | LOCK_NB) != 0 {
            guard errno == EWOULDBLOCK || errno == EINTR else {
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        return handle
    }

    func save(to url: URL) throws {
        // The temporary file is already private before the atomic rename.
        let tmp = url.deletingLastPathComponent().appendingPathComponent(UUID().uuidString)
        let data = try JSONEncoder().encode(self)
        guard FileManager.default.createFile(atPath: tmp.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        defer { try? FileManager.default.removeItem(at: tmp) }
        let file = try FileHandle(forWritingTo: tmp)
        try file.write(contentsOf: data)
        try file.close()
        guard rename(tmp.path, url.path) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    }
}
