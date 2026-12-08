import Combine
import Foundation
import XCTest
@testable import BridgeSyncViewer

final class ViewerTests: XCTestCase {
  func testMessagesUseOnePathSegmentForASessionID() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [MessageRoute.self]
    let session = URLSession(configuration: configuration)
    defer { session.invalidateAndCancel() }
    let hub = HubClient(hubURL: URL(string: "https://viewer.test")!, token: "test", session: session)
    let page = try await hub.messages(sessionId: "work/notes%2F?#", sinceSeq: 41)
    XCTAssertEqual(page.session_id, "work/notes%2F?#")
  }

  @MainActor
  func testSwitchingSessionsIgnoresLatePageAndError() async throws {
    for oldRequestFails in [false, true] {
      let transcript = SessionTranscript()
      let requested = expectation(description: "first session request started")
      var pending: CheckedContinuation<MessagesResponse, Error>?
      let old = Task {
        await transcript.follow { _ in
          try await withCheckedThrowingContinuation { continuation in
            pending = continuation
            requested.fulfill()
          }
        }
      }
      await fulfillment(of: [requested], timeout: 5)
      let continuation = try XCTUnwrap(pending)
      old.cancel() // A load may still produce a response after the view disappears.

      let displayed = expectation(description: "second session displayed")
      let observer = transcript.$messages.sink { rows in
        if rows.map(\.msg_id) == ["b"] { displayed.fulfill() }
      }
      let current = Task {
        await transcript.follow { cursor in
          cursor == 0 ? self.page("b", seq: 2) : MessagesResponse(
            session_id: "b", latest_seq: 2, messages: [], has_more: false)
        }
      }
      await fulfillment(of: [displayed], timeout: 5)
      observer.cancel()
      if oldRequestFails { continuation.resume(throwing: URLError(.timedOut)) }
      else { continuation.resume(returning: page("a", seq: 99)) }
      await old.value
      XCTAssertEqual(transcript.messages.map(\.msg_id), ["b"])
      XCTAssertNil(transcript.error)
      current.cancel()
      await current.value
    }
  }

  private func page(_ id: String, seq: Int) -> MessagesResponse {
    let row = Message(seq: seq, msg_id: id, device_id: nil, role: "user", content: id, created_at: nil)
    return MessagesResponse(session_id: id, latest_seq: seq, messages: [row], has_more: false)
  }
}

private final class MessageRoute: URLProtocol {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    let url = request.url!
    let expectedURL = "https://viewer.test/api/v1/sessions/work%2Fnotes%252F%3F%23/messages?since_seq=41&limit=200"
    let response = HTTPURLResponse(url: url, statusCode: url.absoluteString == expectedURL ? 200 : 404,
                                   httpVersion: "HTTP/1.1", headerFields: nil)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(#"{"session_id":"work/notes%2F?#","messages":[]}"#.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
}
