import { memo } from "react";

import type {
  SnapshotAssistantMessage,
  SnapshotBashMessage,
  SnapshotBranchSummaryMessage,
  SnapshotCompactionMessage,
  SnapshotContentBlock,
  SnapshotCustomMessage,
  SnapshotMessage,
  SnapshotToolResultMessage,
  SnapshotUserMessage,
} from "@steermate/protocol";

import { compactJson } from "../lib/format.js";
import { Markdown } from "./Markdown.js";

export interface MessageProps {
  message: SnapshotMessage;
  streaming?: boolean;
}

function MessageView({ message, streaming = false }: MessageProps) {
  switch (message.kind) {
    case "user":
      return <UserMessage message={message} />;
    case "assistant":
      return <AssistantMessage message={message} streaming={streaming} />;
    case "toolResult":
      return <ToolResultMessageView message={message} />;
    case "bash":
      return <BashMessage message={message} />;
    case "custom":
      return <CustomMessage message={message} />;
    case "compaction":
      return <CompactionMessage message={message} />;
    case "branchSummary":
      return <BranchSummaryMessage message={message} />;
  }
}

function UserMessage({ message }: { message: SnapshotUserMessage }) {
  return (
    <article className="message message--user" aria-label="Your message">
      <header className="message__meta">
        <span>You</span>
      </header>
      <ContentBlocks content={message.content} />
      {message.truncated ? <TruncatedNote /> : null}
    </article>
  );
}

function AssistantMessage({
  message,
  streaming,
}: {
  message: SnapshotAssistantMessage;
  streaming: boolean;
}) {
  return (
    <article
      className={`message message--assistant${streaming ? " message--streaming" : ""}`}
      aria-label="Pi response"
    >
      <header className="message__meta">
        <span>Pi</span>
        {message.model ? <span>{message.model}</span> : null}
        {streaming ? <span className="message__streaming">streaming</span> : null}
      </header>
      <ContentBlocks content={message.content} />
      {message.errorMessage ? (
        <p className="message__error" role="alert">
          {message.errorMessage}
        </p>
      ) : null}
      {message.truncated ? <TruncatedNote /> : null}
    </article>
  );
}

function ToolResultMessageView({ message }: { message: SnapshotToolResultMessage }) {
  return (
    <article
      className={`message message--tool-result${message.isError ? " message--error" : ""}`}
      aria-label={`Tool result from ${message.toolName}`}
    >
      <header className="message__meta">
        <span>Tool result</span>
        <span>{message.toolName}</span>
      </header>
      <div className="tool-result__output">
        {message.content.map((block, index) => (
          <Block key={index} block={block} />
        ))}
      </div>
      {message.truncated ? <TruncatedNote /> : null}
    </article>
  );
}

function BashMessage({ message }: { message: SnapshotBashMessage }) {
  return (
    <article className="message message--system" aria-label="Bash command">
      <header className="message__meta">
        <span>Bash</span>
        {message.exitCode !== undefined ? <span>exit {message.exitCode}</span> : null}
        {message.cancelled ? <span>canceled</span> : null}
      </header>
      <pre className="bash__command">$ {message.command}</pre>
      {message.output ? <pre className="bash__output">{message.output}</pre> : null}
      {message.truncated ? <TruncatedNote /> : null}
    </article>
  );
}

function CustomMessage({ message }: { message: SnapshotCustomMessage }) {
  return (
    <article className="message message--custom" aria-label={message.customType}>
      <header className="message__meta">
        <span>{message.customType}</span>
      </header>
      <ContentBlocks content={message.content} />
      {message.truncated ? <TruncatedNote /> : null}
    </article>
  );
}

function CompactionMessage({ message }: { message: SnapshotCompactionMessage }) {
  return (
    <article className="message message--system" aria-label="Context compaction">
      <header className="message__meta">
        <span>Context compacted</span>
        {message.tokensBefore !== undefined ? (
          <span>{message.tokensBefore} tokens before</span>
        ) : null}
      </header>
      <Markdown>{message.summary}</Markdown>
      {message.truncated ? <TruncatedNote /> : null}
    </article>
  );
}

function BranchSummaryMessage({ message }: { message: SnapshotBranchSummaryMessage }) {
  return (
    <article className="message message--system" aria-label="Branch summary">
      <header className="message__meta">
        <span>Branch summary</span>
      </header>
      <Markdown>{message.summary}</Markdown>
      {message.truncated ? <TruncatedNote /> : null}
    </article>
  );
}

function ContentBlocks({ content }: { content: SnapshotContentBlock[] }) {
  if (content.length === 0) {
    return <p className="message__empty">No textual content.</p>;
  }

  return (
    <div className="message__content">
      {content.map((block, index) => (
        <Block key={`${block.type}-${index}`} block={block} />
      ))}
    </div>
  );
}

function Block({ block }: { block: SnapshotContentBlock }) {
  if (block.type === "text") {
    return <Markdown>{block.text}</Markdown>;
  }

  if (block.type === "thinking") {
    return (
      <details className="thinking">
        <summary>Thinking</summary>
        <p>{block.text}</p>
      </details>
    );
  }

  if (block.type === "toolCall") {
    return (
      <div className="tool-call-chip">
        <span className="tool-call-chip__name">{block.name}</span>
        <code>{compactJson(block.arguments, 220)}</code>
        {block.truncated ? <span className="tool-call-chip__note">truncated</span> : null}
      </div>
    );
  }

  return <p className="unsupported-content">Image content ({block.mimeType}) is not previewed.</p>;
}

function TruncatedNote() {
  return <p className="message__truncated">Content was truncated by Pi.</p>;
}

export const Message = memo(MessageView);
