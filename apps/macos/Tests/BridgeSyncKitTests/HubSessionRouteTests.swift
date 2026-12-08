import Foundation
import XCTest
@testable import BridgeSyncKit

final class HubSessionRouteTests: XCTestCase {
    func testStoredAndLiveRequestsKeepTheIDInOnePathSegment() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SessionRouteProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let client = HubClient(baseURL: URL(string: "https://hub.example.test")!, token: "test", session: session)
        let id = "work/100% done"
        let stored = try await client.session(id: id)
        XCTAssertEqual(stored.id, id)
        let live = try await client.hubFetch(sessionId: id, deviceId: "mac", fallbackStored: false)
        XCTAssertEqual(live.session?.id, id)
    }
}

private final class SessionRouteProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let url = request.url!
        let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath
        let body = #"{"source":"live","session":{"id":"work/100% done","title":"test","workspace":"/work","engine":"dsh","createdAt":"","updatedAt":"","messages":[]}}"#
        let status: Int
        switch (request.httpMethod, path) {
        case ("GET", "/v1/sessions/work%2F100%25%20done"),
             ("POST", "/v1/hub/sessions/work%2F100%25%20done/fetch"):
            status = 200
        default:
            status = 404
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}
