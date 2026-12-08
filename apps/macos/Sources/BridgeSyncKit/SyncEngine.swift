import Foundation

public struct SyncReport: Sendable {
    public var pushed: Int
    public var skipped: Int
    public var removed: Int
    public var scanned: Int
}

/// Drives the two halves of the hub protocol from the Mac:
/// host mode pushes local DSH sessions and answers live hub commands;
/// client mode reads sessions other devices pushed.
public final class SyncEngine: @unchecked Sendable {
    public let reader: DSHReader
    public let client: HubClient

    private let checkpointURL: URL?

    public init(reader: DSHReader, client: HubClient, checkpointURL: URL? = nil) {
        self.checkpointURL = checkpointURL
        self.reader = reader
        self.client = client
    }

    /// Incremental pushes default to the 50 most recent sessions. A full push
    /// must read the entire inventory before it can authorize deletions on the Hub.
    public func push(limit: Int? = nil, full: Bool = false, maxMessages: Int = 200) async throws -> SyncReport {
        let lock: FileHandle?
        if let checkpointURL {
            do {
                lock = try await SyncCheckpoint.acquire(checkpointURL)
            } catch is POSIXError {
                // Read-only config directories still support an ordinary, uncached push.
                lock = nil
            }
        } else {
            lock = nil
        }
        defer { try? lock?.close() }

        let empty = SyncCheckpoint(identity: client.syncIdentity, root: reader.root.standardizedFileURL.path, maxMessages: maxMessages)
        let cache = lock == nil ? nil : checkpointURL
        let previous = cache.map { empty.load(from: $0) } ?? empty
        var next = previous
        if !full, let saved = next.checkpoint, try await client.currentCheckpoint() != saved {
            next = empty
        }
        let inventory = try reader.sessionFiles(requireComplete: full)
        if full, let limit, inventory.count > limit {
            throw DSHReaderError.incompleteInventory(limit: limit, found: inventory.count)
        }
        let files = full ? inventory[...] : inventory.prefix(max(0, limit ?? 50))
        var cached = 0
        var pending: [(DSHReader.SessionFile, HubSession)] = []
        for file in files {
            if !full, let version = file.version, next.files[file.url.path] == version {
                cached += 1
                continue
            }
            if full {
                pending.append((file, try reader.read(file.url, requireComplete: true).trimmed(maxMessages: maxMessages)))
            } else if let session = try? reader.read(file.url) {
                pending.append((file, session.trimmed(maxMessages: maxMessages)))
            }
        }
        guard !pending.isEmpty else {
            return SyncReport(pushed: 0, skipped: cached, removed: 0, scanned: cached)
        }
        let response = try await client.sync(sessions: pending.map { $0.1 }, full: full)
        let confirmed = Set(response.accepted + response.skipped)
        // A concurrent write between the probe and upload invalidates prior receipts.
        if full || response.baseCheckpoint != next.checkpoint { next.files.removeAll() }
        next.checkpoint = response.checkpoint
        for (file, session) in pending where response.ok && confirmed.contains(session.id) {
            next.files[file.url.path] = file.version
        }
        if let cache, next != previous {
            if next.checkpoint != nil { try? next.save(to: cache) }
            else if previous.checkpoint != nil { try? FileManager.default.removeItem(at: cache) }
        }
        return SyncReport(pushed: response.accepted.count, skipped: cached + response.skipped.count,
                          removed: response.removed.count, scanned: cached + pending.count)
    }

    /// Host loop: keep a command poll parked and re-push periodically until cancelled.
    public func serveHost(
        pushEverySeconds: Double = 30,
        pollWaitSeconds: Int = 20,
        onLog: @escaping @Sendable (String) -> Void = { _ in }
    ) async {
        var lastPush = Date.distantPast
        while !Task.isCancelled {
            do {
                if Date().timeIntervalSince(lastPush) > pushEverySeconds {
                    let report = try await push()
                    lastPush = Date()
                    onLog("pushed \(report.pushed) session(s), skipped \(report.skipped), scanned \(report.scanned)")
                }
                let command = try await client.pollHostCommand(waitSeconds: pollWaitSeconds)
                guard let command else { continue }
                onLog("hub command " + command.method + " (" + command.id + ")")
                if command.method == "session.fetch", let sessionId = command.params?.sessionId {
                    let session = try? reader.readSession(id: sessionId)
                    try await client.reportHostResult(commandId: command.id, session: session?.trimmed())
                } else {
                    try await client.reportHostResult(commandId: command.id, session: nil)
                }
            } catch {
                onLog("host loop error: " + String(describing: error))
                try? await Task.sleep(nanoseconds: 3_000_000_000)
            }
        }
    }
}
