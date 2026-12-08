import SwiftUI

/// 会话消息:进入时拉全量,之后每 3 秒增量拉取。
struct SessionView: View {
  @EnvironmentObject private var store: Store
  @StateObject private var transcript = SessionTranscript()
  let session: SessionSummary

  var body: some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 10) {
          if let err = transcript.error {
            Text(err).font(.footnote).foregroundStyle(.red)
          }
          if transcript.messages.isEmpty && transcript.error == nil {
            ProgressView().padding()
          }
          ForEach(transcript.messages) { message in
            MessageRow(message: message).id(message.id)
          }
        }
        .padding(12)
      }
      .onChange(of: transcript.messages.count) { _, _ in
        if let last = transcript.messages.last {
          withAnimation { proxy.scrollTo(last.id, anchor: .bottom) }
        }
      }
    }
    .navigationTitle(session.title.isEmpty ? "会话" : session.title)
    .navigationBarTitleDisplayMode(.inline)
    .task(id: session.session_id) {
      guard let client = store.client else { return }
      await transcript.follow { sinceSeq in
        try await client.messages(sessionId: session.session_id, sinceSeq: sinceSeq)
      }
    }
  }
}

struct MessageRow: View {
  let message: Message

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(message.role == "user" ? "用户" : "助手")
        .font(.caption2)
        .foregroundStyle(.secondary)
      Text(message.content)
        .font(.callout)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    .padding(10)
    .background(
      RoundedRectangle(cornerRadius: 10)
        .fill(message.isUser ? Color.accentColor.opacity(0.12) : Color(uiColor: .secondarySystemBackground))
    )
  }
}
