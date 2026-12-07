import { memo } from "react";

import type { SnapshotContentBlock } from "@steermate/protocol";

import { compactJson, prettyJson } from "../lib/format.js";
import type { ToolExecutionState } from "../sessions/conversation.js";

export interface ToolExecutionProps {
  tool: ToolExecutionState;
}

function ToolExecutionView({ tool }: ToolExecutionProps) {
  const summary = tool.arguments === undefined ? "" : compactJson(tool.arguments);
  const duration =
    tool.durationMs !== undefined ? `${Math.max(1, Math.round(tool.durationMs))}ms` : undefined;

  return (
    <details className={`tool tool--${tool.status}`} open={tool.status === "running"}>
      <summary className="tool__summary">
        <span className="tool__glyph" aria-hidden="true">
          {glyph(tool.status)}
        </span>
        <span className="tool__name">{tool.name}</span>
        {summary ? <span className="tool__args">{summary}</span> : null}
        <span className="tool__meta">
          {statusLabel(tool.status)}
          {duration ? ` · ${duration}` : ""}
        </span>
      </summary>
      <div className="tool__body">
        {tool.arguments !== undefined ? (
          <section className="tool__section">
            <h4>Arguments</h4>
            <pre>{prettyJson(tool.arguments)}</pre>
          </section>
        ) : null}
        {tool.content && tool.content.length > 0 ? (
          <section className="tool__section">
            <h4>Output</h4>
            <ToolContent content={tool.content} />
          </section>
        ) : null}
        {tool.details !== undefined ? (
          <section className="tool__section">
            <h4>Details</h4>
            <pre>{prettyJson(tool.details)}</pre>
          </section>
        ) : null}
        {tool.truncated ? <p className="tool__truncated">Output was truncated by Pi.</p> : null}
        {tool.parentToolCallId ? (
          <p className="tool__parent">Nested in tool call {tool.parentToolCallId}</p>
        ) : null}
      </div>
    </details>
  );
}

function ToolContent({ content }: { content: SnapshotContentBlock[] }) {
  return (
    <div className="tool__content">
      {content.map((block, index) => {
        if (block.type === "text") {
          return (
            <pre key={`text-${index}`} className="tool__output">
              {block.text}
            </pre>
          );
        }

        if (block.type === "thinking") {
          return (
            <details key={`thinking-${index}`} className="thinking">
              <summary>Thinking</summary>
              <p>{block.text}</p>
            </details>
          );
        }

        if (block.type === "toolCall") {
          return (
            <div key={`call-${index}`} className="tool__nested-call">
              <span>{block.name}</span>
              <code>{compactJson(block.arguments, 240)}</code>
            </div>
          );
        }

        return (
          <p key={`image-${index}`} className="unsupported-content">
            Image content ({block.mimeType}) is not previewed.
          </p>
        );
      })}
    </div>
  );
}

function glyph(status: ToolExecutionState["status"]): string {
  switch (status) {
    case "running":
      return "●";
    case "completed":
      return "✓";
    case "failed":
      return "!";
    case "canceled":
      return "–";
  }
}

function statusLabel(status: ToolExecutionState["status"]): string {
  switch (status) {
    case "running":
      return "running";
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "canceled":
      return "canceled";
  }
}

export const ToolExecution = memo(ToolExecutionView);
