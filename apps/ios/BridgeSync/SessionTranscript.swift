import Combine
import Foundation

/// Messages and cursor belong to a single, cancellable detail-view task.
@MainActor
final class SessionTranscript: ObservableObject {
  @Published private(set) var messages: [Message] = []
  @Published private(set) var error: String?

  func follow(loadPage: (Int) async throws -> MessagesResponse) async {
    guard !Task.isCancelled else { return }
    messages = []
    error = nil
    var cursor = 0
    var seen = Set<String>()

    while !Task.isCancelled {
      do {
        let page = try await loadPage(cursor)
        guard !Task.isCancelled else { return }
        let fresh = page.messages.filter { seen.insert($0.msg_id).inserted }
        if !fresh.isEmpty { messages.append(contentsOf: fresh) }
        cursor = page.messages.last?.seq ?? cursor
        error = nil
      } catch {
        guard !Task.isCancelled else { return }
        self.error = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
      }
      do { try await Task.sleep(nanoseconds: 3_000_000_000) }
      catch { return }
    }
  }
}
