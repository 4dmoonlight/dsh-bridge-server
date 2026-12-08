import Foundation
import CryptoKit
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct HubError: Error, CustomStringConvertible, Sendable {
    public var status: Int
    public var code: String
    public var message: String

    public init(status: Int, code: String, message: String) {
        self.status = status
        self.code = code
        self.message = message
    }

    public var description: String { "hub error \(status) \(code): \(message)" }
}

public final class HubClient: @unchecked Sendable {
    public let baseURL: URL
    var syncIdentity: String {
        SHA256.hash(data: Data((baseURL.absoluteString + "\0" + token).utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private let token: String
    private let session: URLSession
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    public convenience init(baseURL: URL, token: String, timeout: TimeInterval = 30) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = timeout
        configuration.timeoutIntervalForResource = timeout + 10
        configuration.waitsForConnectivity = false
        self.init(baseURL: baseURL, token: token, session: URLSession(configuration: configuration))
    }

    init(baseURL: URL, token: String, session: URLSession) {
        self.baseURL = baseURL
        self.token = token
        self.session = session
    }

    public func health() async throws -> [String: Any] {
        let data = try await rawRequest(method: "GET", path: "/healthz")
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
    }

    public func register(name: String, platform: String = "macos", hostname: String? = nil) async throws -> RegisterResponse {
        struct Body: Encodable { var name: String; var platform: String; var hostname: String? }
        return try await request(
            method: "POST",
            path: "/v1/devices/register",
            body: Body(name: name, platform: platform, hostname: hostname)
        )
    }

    func currentCheckpoint() async throws -> String? {
        struct Response: Decodable { let checkpoint: String }
        do {
            let response: Response = try await request(method: "GET", path: "/v1/sync/checkpoint")
            return response.checkpoint
        } catch let error as HubError where error.status == 404 {
            return nil
        }
    }

    public func sync(sessions: [HubSession], full: Bool = false, deleted: [String] = []) async throws -> SyncResponse {
        try await request(
            method: "POST",
            path: "/v1/sessions/sync",
            body: SyncRequest(full: full, sessions: sessions, deleted: deleted)
        )
    }

    public func listSessions(limit: Int = 50, query: String? = nil, deviceId: String? = nil) async throws -> SessionListResponse {
        var items = [URLQueryItem(name: "limit", value: String(limit))]
        if let query, !query.isEmpty { items.append(URLQueryItem(name: "q", value: query)) }
        if let deviceId, !deviceId.isEmpty { items.append(URLQueryItem(name: "device", value: deviceId)) }
        return try await request(method: "GET", path: "/v1/sessions", query: items)
    }

    public func session(id: String) async throws -> HubSession {
        let response: SessionResponse = try await request(method: "GET", path: "/v1/sessions/" + escaped(id))
        return response.session
    }

    public func devices() async throws -> [DeviceInfo] {
        struct Envelope: Decodable { var devices: [DeviceInfo] }
        let envelope: Envelope = try await request(method: "GET", path: "/v1/devices")
        return envelope.devices
    }

    /// Ask the hub to fetch a session from an online host; can fall back to the stored copy.
    public func hubFetch(sessionId: String, deviceId: String, fallbackStored: Bool = true) async throws -> HubFetchResponse {
        struct Body: Encodable { var deviceId: String; var fallback: String?; var timeoutMs: Int }
        return try await request(
            method: "POST",
            path: "/v1/hub/sessions/" + escaped(sessionId) + "/fetch",
            body: Body(deviceId: deviceId, fallback: fallbackStored ? "stored" : nil, timeoutMs: 5000)
        )
    }

    /// Park one host command poll. Returns nil when the hub has nothing within waitSeconds.
    public func pollHostCommand(waitSeconds: Int = 20) async throws -> HostCommand? {
        var request = makeRequest(
            method: "GET",
            path: "/v1/host/commands",
            query: [URLQueryItem(name: "wait", value: String(waitSeconds))]
        )
        request.timeoutInterval = TimeInterval(waitSeconds + 15)
        let (data, response) = try await session.data(for: request)
        try validate(response, data: data)
        guard let http = response as? HTTPURLResponse, http.statusCode != 204, !data.isEmpty else { return nil }
        return try decoder.decode(HostCommandEnvelope.self, from: data).command
    }

    public func reportHostResult(commandId: String, session: HubSession?) async throws {
        let envelope = HostResultEnvelope(
            ok: session != nil,
            result: session.map { SessionFetchResult(session: $0) },
            error: session == nil ? HostError(code: "session_not_found", message: "host could not read the session") : nil
        )
        _ = try await rawRequest(
            method: "POST",
            path: "/v1/host/commands/" + escaped(commandId) + "/result",
            bodyData: try encoder.encode(envelope)
        )
    }

    // MARK: - Transport

    private func request<Response: Decodable>(
        method: String,
        path: String,
        query: [URLQueryItem] = []
    ) async throws -> Response {
        let data = try await rawRequest(method: method, path: path, query: query)
        do {
            return try decoder.decode(Response.self, from: data)
        } catch {
            throw HubError(status: 0, code: "decode_failed", message: String(describing: error))
        }
    }

    private func request<Response: Decodable>(
        method: String,
        path: String,
        body: some Encodable
    ) async throws -> Response {
        let data = try await rawRequest(method: method, path: path, bodyData: try encoder.encode(body))
        do {
            return try decoder.decode(Response.self, from: data)
        } catch {
            throw HubError(status: 0, code: "decode_failed", message: String(describing: error))
        }
    }

    private func rawRequest(
        method: String,
        path: String,
        query: [URLQueryItem] = [],
        bodyData: Data? = nil
    ) async throws -> Data {
        var request = makeRequest(method: method, path: path, query: query)
        if let bodyData {
            request.httpBody = bodyData
            request.setValue("application/json", forHTTPHeaderField: "content-type")
        }
        let (data, response) = try await session.data(for: request)
        try validate(response, data: data)
        return data
    }

    private func makeRequest(method: String, path: String, query: [URLQueryItem] = []) -> URLRequest {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        components.percentEncodedPath = path
        if !query.isEmpty { components.queryItems = query }
        var request = URLRequest(url: components.url!)
        request.httpMethod = method
        request.setValue("Bearer " + token, forHTTPHeaderField: "authorization")
        request.setValue("application/json", forHTTPHeaderField: "accept")
        request.setValue("dsh-bridge-macos/" + HubProtocol.version, forHTTPHeaderField: "user-agent")
        return request
    }

    private func validate(_ response: URLResponse, data: Data) throws {
        guard let http = response as? HTTPURLResponse else {
            throw HubError(status: 0, code: "no_response", message: "not an HTTP response")
        }
        guard (200..<300).contains(http.statusCode) else {
            if let envelope = try? decoder.decode(ErrorEnvelope.self, from: data) {
                throw HubError(status: http.statusCode, code: envelope.error.code, message: envelope.error.message ?? "")
            }
            throw HubError(status: http.statusCode, code: "http_error", message: "HTTP " + String(http.statusCode))
        }
    }

    private func escaped(_ value: String) throws -> String {
        let segment = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/%"))
        guard let encoded = value.addingPercentEncoding(withAllowedCharacters: segment) else {
            throw HubError(status: 0, code: "invalid_path_segment", message: "cannot encode path segment")
        }
        return encoded
    }
}
